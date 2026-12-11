/**
 * @license
 * Copyright 2025 Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as net from 'node:net';
import type * as tls from 'node:tls';
import {
  buildMimeMessage,
  decodeRfc2047Header,
  dotStuffSmtpData,
  parseAddressList,
  parseMimeMessage,
  splitHeadersAndBody,
  type ParsedMimeAttachment,
} from './mimeCodec';
import { connectTlsSocket, upgradeSocketToTls, type TlsConnectOptions } from './proxySocket';
import {
  EmailConnectorStageError,
  type EmailComposeInput,
  type EmailFolderItem,
  type EmailMessageDetail,
  type EmailMessageSummary,
  type EmailSearchOptions,
  type EmailUpdateFlagsInput,
  type ImapSmtpStoredCredential,
} from './types';

export type ImapSmtpPreset = {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
};

export type ImapSmtpClientDependencies = {
  connectTls?: (options: TlsConnectOptions) => Promise<tls.TLSSocket>;
  connectTcp?: (host: string, port: number, timeoutMs: number) => Promise<net.Socket>;
  proxyUrl?: string;
  timeoutMs?: number;
};

const DEFAULT_COMMAND_TIMEOUT_MS = 25_000;
const MAX_IMAP_LITERAL_BYTES = 25 * 1024 * 1024;

/** Resolve default IMAPS (993) and SMTPS (465) endpoints for personal 163/126/yeah and Gmail accounts. */
export function resolveImapSmtpPreset(provider: '163' | 'gmail', email: string): ImapSmtpPreset {
  if (provider === 'gmail') {
    return {
      imapHost: 'imap.gmail.com',
      imapPort: 993,
      smtpHost: 'smtp.gmail.com',
      smtpPort: 465,
    };
  }
  const domain = email.split('@')[1]?.trim().toLowerCase() ?? '163.com';
  if (domain === '126.com') {
    return {
      imapHost: 'imap.126.com',
      imapPort: 993,
      smtpHost: 'smtp.126.com',
      smtpPort: 465,
    };
  }
  if (domain === 'yeah.net') {
    return {
      imapHost: 'imap.yeah.net',
      imapPort: 993,
      smtpHost: 'smtp.yeah.net',
      smtpPort: 465,
    };
  }
  return {
    imapHost: 'imap.163.com',
    imapPort: 993,
    smtpHost: 'smtp.163.com',
    smtpPort: 465,
  };
}

/** Decode IMAP Modified UTF-7 mailbox names (RFC 3501 Section 5.1.3), e.g. `&g0l6P3ux-` -> `草稿箱`. */
export function decodeImapUtf7(mailbox: string): string {
  return mailbox.replace(/&([^-]*)-/g, (_full, encoded: string) => {
    if (encoded === '') return '&';
    const b64 = encoded.replace(/,/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const bytes = Buffer.from(padded, 'base64');
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode(bytes.readUInt16BE(i));
    }
    return out;
  });
}

/** Encode Unicode mailbox names into IMAP Modified UTF-7 (RFC 3501 Section 5.1.3). */
export function encodeImapUtf7(mailbox: string): string {
  let result = '';
  let nonAsciiChars: number[] = [];

  const flush = () => {
    if (nonAsciiChars.length === 0) return;
    const buf = Buffer.alloc(nonAsciiChars.length * 2);
    for (let i = 0; i < nonAsciiChars.length; i += 1) {
      buf.writeUInt16BE(nonAsciiChars[i], i * 2);
    }
    const b64 = buf.toString('base64').replace(/=+$/, '').replace(/\//g, ',');
    result += `&${b64}-`;
    nonAsciiChars = [];
  };

  for (let i = 0; i < mailbox.length; i += 1) {
    const code = mailbox.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      result += code === 0x26 ? '&-' : mailbox[i];
    } else {
      nonAsciiChars.push(code);
    }
  }
  flush();
  return result;
}

type ImapResponseLine = {
  text: string;
  literals: Buffer[];
};

type ImapCommandPart = string | { literal: Buffer };

class ImapProtocolConnection {
  private buffer = Buffer.alloc(0);
  private tagCounter = 1;
  private closed = false;
  private waiters: Array<() => void> = [];
  private socketError: Error | null = null;

  constructor(
    private readonly socket: net.Socket,
    private readonly timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS
  ) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.notifyWaiters();
    });
    socket.on('error', (err: Error) => {
      this.socketError = err;
      this.notifyWaiters();
    });
    socket.on('close', () => {
      this.closed = true;
      this.notifyWaiters();
    });
  }

  private notifyWaiters(): void {
    const current = this.waiters;
    this.waiters = [];
    for (const wake of current) wake();
  }

  private waitForData(timeoutMs: number): Promise<void> {
    if (this.socketError) return Promise.reject(this.socketError);
    if (this.closed) return Promise.reject(new Error('IMAP connection closed unexpectedly'));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`IMAP response timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push(() => {
        clearTimeout(timer);
        if (this.socketError) reject(this.socketError);
        else resolve();
      });
    });
  }

  private async readRawLine(timeoutMs: number): Promise<string> {
    while (true) {
      const idx = this.buffer.indexOf('\r\n');
      if (idx !== -1) {
        const line = this.buffer.subarray(0, idx).toString('latin1');
        this.buffer = this.buffer.subarray(idx + 2);
        return line;
      }
      if (this.closed) {
        throw new Error('IMAP connection closed before line completion');
      }
      await this.waitForData(timeoutMs);
    }
  }

  private async readExactBytes(length: number, timeoutMs: number): Promise<Buffer> {
    if (!Number.isFinite(length) || length < 0 || length > MAX_IMAP_LITERAL_BYTES) {
      throw new EmailConnectorStageError(
        'UNKNOWN',
        `IMAP 邮件内容过大（${length} 字节，超出 25MB 安全上限）`
      );
    }
    while (this.buffer.length < length) {
      if (this.closed) {
        throw new Error('IMAP connection closed during literal transfer');
      }
      await this.waitForData(timeoutMs);
    }
    const slice = Buffer.from(this.buffer.subarray(0, length));
    this.buffer = this.buffer.subarray(length);
    return slice;
  }

  /** Read one complete IMAP logical response line, absorbing any `{N}\r\n` literal blocks. */
  async readLogicalResponse(timeoutMs = this.timeoutMs): Promise<ImapResponseLine> {
    let text = '';
    const literals: Buffer[] = [];
    while (true) {
      const segment = await this.readRawLine(timeoutMs);
      text += segment;
      const litMatch = /\{(\d+)\}$/.exec(segment);
      if (!litMatch) {
        return { text, literals };
      }
      const byteCount = Number.parseInt(litMatch[1], 10);
      const literalBytes = await this.readExactBytes(byteCount, timeoutMs);
      literals.push(literalBytes);
      text += `<literal:${literals.length - 1}>`;
    }
  }

  async command(
    parts: ImapCommandPart[],
    timeoutMs = this.timeoutMs
  ): Promise<{
    tag: string;
    status: 'OK' | 'NO' | 'BAD';
    statusText: string;
    lines: ImapResponseLine[];
  }> {
    const tag = `A${String(this.tagCounter++).padStart(4, '0')}`;
    const segments: ImapCommandPart[] = [`${tag} `, ...parts];

    let pendingText = '';
    for (const part of segments) {
      if (typeof part === 'string') {
        pendingText += part;
      } else {
        this.socket.write(`${pendingText}{${part.literal.length}}\r\n`);
        pendingText = '';
        let cont = await this.readLogicalResponse(timeoutMs);
        while (cont.text.startsWith('* ')) {
          cont = await this.readLogicalResponse(timeoutMs);
        }
        if (!cont.text.startsWith('+')) {
          throw classifyImapError(cont.text);
        }
        this.socket.write(part.literal);
      }
    }
    this.socket.write(`${pendingText}\r\n`);

    const lines: ImapResponseLine[] = [];
    while (true) {
      const line = await this.readLogicalResponse(timeoutMs);
      if (line.text.startsWith(`${tag} `)) {
        const rest = line.text.slice(tag.length + 1).trim();
        const spaceIdx = rest.indexOf(' ');
        const rawStatus = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).toUpperCase();
        const statusText = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim();
        const status = rawStatus === 'OK' || rawStatus === 'NO' || rawStatus === 'BAD' ? rawStatus : 'BAD';
        if (status !== 'OK') {
          throw classifyImapError(`${status} ${statusText}`);
        }
        return { tag, status, statusText, lines };
      }
      lines.push(line);
    }
  }

  destroy(): void {
    this.closed = true;
    this.socket.destroy();
  }
}

function formatImapString(value: string): ImapCommandPart[] {
  if (/^[\x20-\x7E]*$/.test(value) && !/["\\]/.test(value)) {
    return [`"${value}"`];
  }
  return [{ literal: Buffer.from(value, 'utf8') }];
}

function classifyImapError(rawMessage: string): EmailConnectorStageError {
  const lower = rawMessage.toLowerCase();
  if (lower.includes('unsafe login')) {
    return new EmailConnectorStageError(
      'UNSAFE_LOGIN',
      'IMAP server rejected login due to security policy (Unsafe Login)',
      rawMessage
    );
  }
  if (
    lower.includes('authenticationfailed') ||
    lower.includes('invalid credentials') ||
    lower.includes('login failed') ||
    lower.includes('auth') ||
    lower.includes('password') ||
    lower.includes('用户名或密码') ||
    lower.includes('授权码')
  ) {
    return new EmailConnectorStageError('INVALID_CREDENTIALS', 'Email authentication failed', rawMessage);
  }
  if (
    lower.includes('timed out') ||
    lower.includes('econn') ||
    lower.includes('enotfound') ||
    lower.includes('proxy')
  ) {
    return new EmailConnectorStageError('NETWORK_ERROR', 'Email server network connection failed', rawMessage);
  }
  return new EmailConnectorStageError('UNKNOWN', 'Email server operation failed', rawMessage);
}

function classifyNetworkOrStageError(error: unknown): EmailConnectorStageError {
  if (error instanceof EmailConnectorStageError) return error;
  const msg = error instanceof Error ? error.message : String(error);
  const lower = msg.toLowerCase();
  if (
    lower.includes('timed out') ||
    lower.includes('econn') ||
    lower.includes('enotfound') ||
    lower.includes('ehostunreach') ||
    lower.includes('enetunreach') ||
    lower.includes('proxy') ||
    lower.includes('socket') ||
    lower.includes('tls')
  ) {
    return new EmailConnectorStageError('NETWORK_ERROR', 'Failed to reach email server', msg, { cause: error });
  }
  return classifyImapError(msg);
}

function detectFolderRole(rawName: string, decodedName: string, attrs: string[]): EmailFolderItem['role'] {
  const lowerAttrs = attrs.map((a) => a.toLowerCase());
  const lowerDecoded = decodedName.toLowerCase();
  const lowerRaw = rawName.toLowerCase();
  if (lowerRaw === 'inbox' || lowerAttrs.includes('\\inbox')) return 'inbox';
  if (lowerAttrs.includes('\\sent') || lowerDecoded.includes('已发送') || lowerDecoded.includes('sent')) return 'sent';
  if (lowerAttrs.includes('\\drafts') || lowerDecoded.includes('草稿') || lowerDecoded.includes('draft')) {
    return 'drafts';
  }
  if (
    lowerAttrs.includes('\\trash') ||
    lowerDecoded.includes('已删除') ||
    lowerDecoded.includes('trash') ||
    lowerDecoded.includes('bin')
  ) {
    return 'trash';
  }
  if (
    lowerAttrs.includes('\\junk') ||
    lowerAttrs.includes('\\spam') ||
    lowerDecoded.includes('垃圾') ||
    lowerDecoded.includes('spam')
  ) {
    return 'junk';
  }
  if (
    lowerAttrs.includes('\\archive') ||
    lowerAttrs.includes('\\all') ||
    lowerDecoded.includes('归档') ||
    lowerDecoded.includes('all mail')
  ) {
    return 'archive';
  }
  return 'custom';
}

function parseListLine(line: ImapResponseLine): { attrs: string[]; rawMailbox: string } | null {
  const match = /^\*\s+LIST\s+\(([^)]*)\)\s+(?:"(?:\\.|[^"])*"|NIL)\s+(.+)$/i.exec(line.text.trim());
  if (!match) return null;
  const attrs = match[1].split(/\s+/).filter(Boolean);
  let mailboxPart = match[2].trim();
  const litMatch = /^<literal:(\d+)>$/.exec(mailboxPart);
  if (litMatch) {
    const lit = line.literals[Number.parseInt(litMatch[1], 10)];
    mailboxPart = lit ? lit.toString('latin1') : '';
  } else if (mailboxPart.startsWith('"') && mailboxPart.endsWith('"')) {
    mailboxPart = mailboxPart.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return mailboxPart ? { attrs, rawMailbox: mailboxPart } : null;
}

async function withAuthenticatedImap<T>(
  credential: ImapSmtpStoredCredential,
  deps: ImapSmtpClientDependencies,
  fn: (conn: ImapProtocolConnection) => Promise<T>
): Promise<T> {
  const connectTls = deps.connectTls ?? connectTlsSocket;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  let socket: tls.TLSSocket | undefined;
  let conn: ImapProtocolConnection | undefined;

  try {
    socket = await connectTls({
      host: credential.imapHost,
      port: credential.imapPort,
      proxyUrl: deps.proxyUrl,
      timeoutMs,
    });
    conn = new ImapProtocolConnection(socket, timeoutMs);
    const greeting = await conn.readLogicalResponse(timeoutMs);
    if (!greeting.text.startsWith('* OK')) {
      throw classifyImapError(greeting.text);
    }

    await conn.command([
      'LOGIN ',
      ...formatImapString(credential.email),
      ' ',
      ...formatImapString(credential.authCode),
    ]);

    // RFC 2971 IMAP ID extension: mandatory for NetEase 163/126/yeah servers to prevent "Unsafe Login" errors.
    try {
      await conn.command([
        'ID ("name" "wenmai-email-mcp" "version" "1.0.0" "vendor" "Wenmai")',
      ]);
    } catch {
      // Non-RFC2971 servers may return BAD for ID; ignore and continue safely.
    }

    const result = await fn(conn);
    try {
      await conn.command(['LOGOUT'], 3_000);
    } catch {
      // Ignore logout close races.
    }
    return result;
  } catch (error) {
    throw classifyNetworkOrStageError(error);
  } finally {
    conn?.destroy();
    socket?.destroy();
  }
}

async function listFoldersOnConnection(
  conn: ImapProtocolConnection,
  includeCounts = false
): Promise<Array<EmailFolderItem & { rawMailbox: string }>> {
  const res = await conn.command(['LIST "" "*"']);
  const folders: Array<EmailFolderItem & { rawMailbox: string }> = [];

  for (const line of res.lines) {
    const parsed = parseListLine(line);
    if (!parsed) continue;
    if (parsed.attrs.some((a) => a.toLowerCase() === '\\noselect')) continue;
    const decodedName = decodeImapUtf7(parsed.rawMailbox);
    const role = detectFolderRole(parsed.rawMailbox, decodedName, parsed.attrs);
    folders.push({
      id: decodedName,
      name: decodedName,
      rawMailbox: parsed.rawMailbox,
      role,
    });
  }

  if (includeCounts) {
    for (const folder of folders.slice(0, 12)) {
      try {
        const statusRes = await conn.command(['STATUS ', ...formatImapString(folder.rawMailbox), ' (MESSAGES UNSEEN)']);
        for (const sLine of statusRes.lines) {
          const m = /\(MESSAGES\s+(\d+)\s+UNSEEN\s+(\d+)\)/i.exec(sLine.text);
          if (m) {
            folder.totalMessages = Number.parseInt(m[1], 10);
            folder.unreadMessages = Number.parseInt(m[2], 10);
          }
        }
      } catch {
        // Skip counts for restricted virtual folders.
      }
    }
  }

  return folders;
}

function resolveRawMailbox(
  folders: Array<EmailFolderItem & { rawMailbox: string }>,
  requested?: string,
  role?: EmailFolderItem['role']
): { rawMailbox: string; displayName: string } {
  if (role) {
    const byRole = folders.find((f) => f.role === role);
    if (byRole) return { rawMailbox: byRole.rawMailbox, displayName: byRole.name };
  }
  const target = (requested ?? 'INBOX').trim();
  if (!target || target.toUpperCase() === 'INBOX') {
    const inbox = folders.find((f) => f.role === 'inbox');
    return { rawMailbox: inbox?.rawMailbox ?? 'INBOX', displayName: inbox?.name ?? 'INBOX' };
  }
  const exact = folders.find(
    (f) => f.id.toLowerCase() === target.toLowerCase() || f.rawMailbox.toLowerCase() === target.toLowerCase()
  );
  if (exact) return { rawMailbox: exact.rawMailbox, displayName: exact.name };
  const byRoleName = folders.find((f) => f.role === target.toLowerCase());
  if (byRoleName) return { rawMailbox: byRoleName.rawMailbox, displayName: byRoleName.name };
  return { rawMailbox: encodeImapUtf7(target), displayName: target };
}

function formatImapDate(isoOrDate: string): string | null {
  const parsed = new Date(isoOrDate);
  if (Number.isNaN(parsed.getTime())) return null;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${parsed.getUTCDate()}-${months[parsed.getUTCMonth()]}-${parsed.getUTCFullYear()}`;
}

export async function listImapFolders(
  credential: ImapSmtpStoredCredential,
  deps: ImapSmtpClientDependencies = {}
): Promise<EmailFolderItem[]> {
  return withAuthenticatedImap(credential, deps, async (conn) => {
    const items = await listFoldersOnConnection(conn, true);
    return items.map(({ rawMailbox: _raw, ...rest }) => rest);
  });
}

export async function searchImapMessages(
  credential: ImapSmtpStoredCredential,
  options: EmailSearchOptions = {},
  deps: ImapSmtpClientDependencies = {}
): Promise<EmailMessageSummary[]> {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
  return withAuthenticatedImap(credential, deps, async (conn) => {
    const folders = await listFoldersOnConnection(conn, false);
    const { rawMailbox, displayName } = resolveRawMailbox(folders, options.folder);
    await conn.command(['EXAMINE ', ...formatImapString(rawMailbox)]);

    const criteriaParts: ImapCommandPart[] = [];
    if (options.unreadOnly) criteriaParts.push(' UNSEEN');
    if (options.sinceDate) {
      const formatted = formatImapDate(options.sinceDate);
      if (formatted) criteriaParts.push(` SINCE ${formatted}`);
    }

    const hasNonAsciiFilter =
      (options.query && !/^[\x20-\x7E]*$/.test(options.query)) ||
      (options.from && !/^[\x20-\x7E]*$/.test(options.from));

    let uids: number[] = [];
    let needsClientFilter = false;

    const extractSearchUids = (lines: ImapResponseLine[]): number[] => {
      const found: number[] = [];
      for (const line of lines) {
        const m = /^\*\s+SEARCH(?:\s+(.+))?$/i.exec(line.text.trim());
        if (m?.[1]) {
          for (const token of m[1].trim().split(/\s+/)) {
            const num = Number.parseInt(token, 10);
            if (Number.isInteger(num) && num > 0) found.push(num);
          }
        }
      }
      return found;
    };

    try {
      const searchCmd: ImapCommandPart[] = ['UID SEARCH'];
      if (hasNonAsciiFilter) searchCmd.push(' CHARSET UTF-8');
      searchCmd.push(...criteriaParts);
      if (options.from?.trim()) {
        searchCmd.push(' FROM ', ...formatImapString(options.from.trim()));
      }
      if (options.query?.trim()) {
        searchCmd.push(' TEXT ', ...formatImapString(options.query.trim()));
      }
      if (searchCmd.length === 1) searchCmd.push(' ALL');
      const searchRes = await conn.command(searchCmd);
      uids = extractSearchUids(searchRes.lines);
      // NetEase 163 UID SEARCH TEXT/FROM frequently returns empty `* SEARCH` on newly arrived
      // messages or RFC 2047 Base64-encoded headers without throwing; fall back to decoded header scan.
      if (uids.length === 0 && Boolean(options.query?.trim() || options.from?.trim())) {
        needsClientFilter = true;
        const fallbackCmd: ImapCommandPart[] = ['UID SEARCH', ...criteriaParts];
        if (fallbackCmd.length === 1) fallbackCmd.push(' ALL');
        const fallbackRes = await conn.command(fallbackCmd);
        uids = extractSearchUids(fallbackRes.lines);
      }
    } catch {
      // Fallback for IMAP servers (such as older NetEase nodes) that reject CHARSET UTF-8 SEARCH:
      // search by basic flags/date and filter recent decoded message headers in memory.
      needsClientFilter = Boolean(options.query?.trim() || options.from?.trim());
      const fallbackCmd: ImapCommandPart[] = ['UID SEARCH', ...criteriaParts];
      if (fallbackCmd.length === 1) fallbackCmd.push(' ALL');
      const fallbackRes = await conn.command(fallbackCmd);
      uids = extractSearchUids(fallbackRes.lines);
    }

    if (uids.length === 0) return [];
    const candidateWindow = needsClientFilter ? Math.min(uids.length, Math.max(limit * 4, 80)) : limit;
    const targetUids = uids.slice(-candidateWindow).toReversed();
    const uidSet = targetUids.join(',');

    const fetchRes = await conn.command([
      `UID FETCH ${uidSet} (UID FLAGS RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID)])`,
    ]);

    const byUid = new Map<number, EmailMessageSummary>();
    for (const line of fetchRes.lines) {
      if (!/^\*\s+\d+\s+FETCH\b/i.test(line.text)) continue;
      const uidMatch = /\bUID\s+(\d+)\b/i.exec(line.text);
      if (!uidMatch) continue;
      const uid = Number.parseInt(uidMatch[1], 10);
      const flagsMatch = /\bFLAGS\s+\(([^)]*)\)/i.exec(line.text);
      const flags = (flagsMatch?.[1] ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const sizeMatch = /\bRFC822\.SIZE\s+(\d+)\b/i.exec(line.text);
      const headerBuf = line.literals[0] ?? Buffer.alloc(0);
      const { headers } = splitHeadersAndBody(headerBuf);

      const subject = decodeRfc2047Header(headers.subject ?? '');
      const from = parseAddressList(headers.from ?? '')[0] ?? '';
      const to = parseAddressList(headers.to ?? '');
      const cc = parseAddressList(headers.cc ?? '');

      byUid.set(uid, {
        id: `${displayName}:${uid}`,
        provider: credential.provider,
        folder: displayName,
        subject: subject || '(No Subject)',
        from,
        to,
        ...(cc.length > 0 ? { cc } : {}),
        date: headers.date ?? '',
        unread: !flags.includes('\\seen'),
        flagged: flags.includes('\\flagged'),
        sizeBytes: sizeMatch ? Number.parseInt(sizeMatch[1], 10) : undefined,
        internetMessageId: headers['message-id']?.trim(),
      });
    }

    let ordered = targetUids.map((uid) => byUid.get(uid)).filter((item): item is EmailMessageSummary => Boolean(item));
    if (needsClientFilter) {
      const qLower = options.query?.trim().toLowerCase() ?? '';
      const fromLower = options.from?.trim().toLowerCase() ?? '';
      ordered = ordered.filter((item) => {
        if (fromLower && !item.from.toLowerCase().includes(fromLower)) return false;
        if (qLower && !`${item.subject} ${item.from} ${item.to.join(' ')}`.toLowerCase().includes(qLower)) {
          return false;
        }
        return true;
      });
    }

    return ordered.slice(0, limit);
  });
}

function parseCompoundImapMessageId(messageId: string, fallbackFolder?: string): { folder: string; uid: number } {
  const trimmed = messageId.trim();
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon > 0) {
    const folder = trimmed.slice(0, lastColon).trim();
    const uid = Number.parseInt(trimmed.slice(lastColon + 1), 10);
    if (folder && Number.isInteger(uid) && uid > 0) {
      return { folder, uid };
    }
  }
  const plainUid = Number.parseInt(trimmed, 10);
  if (Number.isInteger(plainUid) && plainUid > 0) {
    return { folder: fallbackFolder?.trim() || 'INBOX', uid: plainUid };
  }
  throw new EmailConnectorStageError('UNKNOWN', `Invalid IMAP message identifier: ${messageId}`);
}

export async function getImapMessage(
  credential: ImapSmtpStoredCredential,
  messageId: string,
  folderHint?: string,
  deps: ImapSmtpClientDependencies = {}
): Promise<{ detail: EmailMessageDetail; rawAttachments: ParsedMimeAttachment[] }> {
  const { folder, uid } = parseCompoundImapMessageId(messageId, folderHint);
  return withAuthenticatedImap(credential, deps, async (conn) => {
    const folders = await listFoldersOnConnection(conn, false);
    const { rawMailbox, displayName } = resolveRawMailbox(folders, folder);
    await conn.command(['EXAMINE ', ...formatImapString(rawMailbox)]);

    const fetchRes = await conn.command([`UID FETCH ${uid} (UID FLAGS RFC822.SIZE BODY.PEEK[])`]);
    const fetchLine = fetchRes.lines.find((line) => /^\*\s+\d+\s+FETCH\b/i.test(line.text) && line.literals.length > 0);
    if (!fetchLine) {
      throw new EmailConnectorStageError('UNKNOWN', `Email message ${messageId} was not found`);
    }

    const flagsMatch = /\bFLAGS\s+\(([^)]*)\)/i.exec(fetchLine.text);
    const flags = (flagsMatch?.[1] ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const sizeMatch = /\bRFC822\.SIZE\s+(\d+)\b/i.exec(fetchLine.text);
    const rawRfc822 = fetchLine.literals[fetchLine.literals.length - 1];
    const parsed = parseMimeMessage(rawRfc822);

    const detail: EmailMessageDetail = {
      id: `${displayName}:${uid}`,
      provider: credential.provider,
      folder: displayName,
      subject: parsed.subject || '(No Subject)',
      from: parsed.from,
      to: parsed.to,
      ...(parsed.cc.length > 0 ? { cc: parsed.cc } : {}),
      date: parsed.date,
      unread: !flags.includes('\\seen'),
      flagged: flags.includes('\\flagged'),
      hasAttachments: parsed.attachments.length > 0,
      sizeBytes: sizeMatch ? Number.parseInt(sizeMatch[1], 10) : rawRfc822.length,
      snippet: parsed.cleanBodyText.slice(0, 240),
      internetMessageId: parsed.messageId,
      bodyText: parsed.cleanBodyText,
      attachments: parsed.attachments.map(({ content: _content, ...meta }) => meta),
    };

    return { detail, rawAttachments: parsed.attachments };
  });
}

export async function createImapDraft(
  credential: ImapSmtpStoredCredential,
  input: EmailComposeInput,
  deps: ImapSmtpClientDependencies = {}
): Promise<{ draftFolder: string; subject: string }> {
  const mimeBuffer = buildMimeMessage({
    fromAddress: credential.email,
    fromName: credential.displayName,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    bodyText: input.bodyText,
    bodyHtml: input.bodyHtml,
    attachments: input.attachments,
    inReplyTo: input.inReplyToMessageId,
    references: input.references,
  });

  return withAuthenticatedImap(credential, deps, async (conn) => {
    const folders = await listFoldersOnConnection(conn, false);
    const draftTarget = resolveRawMailbox(folders, undefined, 'drafts');
    const rawDraftMailbox = draftTarget.rawMailbox === 'INBOX' ? 'Drafts' : draftTarget.rawMailbox;
    await conn.command([
      'APPEND ',
      ...formatImapString(rawDraftMailbox),
      ' (\\Draft \\Seen) ',
      { literal: mimeBuffer },
    ]);
    return {
      draftFolder: draftTarget.rawMailbox === 'INBOX' ? 'Drafts' : draftTarget.displayName,
      subject: input.subject,
    };
  });
}

export async function updateImapMessageFlags(
  credential: ImapSmtpStoredCredential,
  input: EmailUpdateFlagsInput,
  deps: ImapSmtpClientDependencies = {}
): Promise<{ updated: true; folder: string }> {
  const { folder, uid } = parseCompoundImapMessageId(input.messageId, input.folder);
  return withAuthenticatedImap(credential, deps, async (conn) => {
    const folders = await listFoldersOnConnection(conn, false);
    const { rawMailbox, displayName } = resolveRawMailbox(folders, folder);
    await conn.command(['SELECT ', ...formatImapString(rawMailbox)]);

    if (typeof input.read === 'boolean') {
      const op = input.read ? '+FLAGS.SILENT' : '-FLAGS.SILENT';
      await conn.command([`UID STORE ${uid} ${op} (\\Seen)`]);
    }
    if (typeof input.flagged === 'boolean') {
      const op = input.flagged ? '+FLAGS.SILENT' : '-FLAGS.SILENT';
      await conn.command([`UID STORE ${uid} ${op} (\\Flagged)`]);
    }

    let finalFolder = displayName;
    if (input.moveToRole || input.moveToFolder) {
      const dest = resolveRawMailbox(folders, input.moveToFolder, input.moveToRole);
      if (dest.rawMailbox && dest.rawMailbox !== rawMailbox) {
        try {
          await conn.command([`UID MOVE ${uid} `, ...formatImapString(dest.rawMailbox)]);
        } catch {
          await conn.command([`UID COPY ${uid} `, ...formatImapString(dest.rawMailbox)]);
          await conn.command([`UID STORE ${uid} +FLAGS.SILENT (\\Deleted)`]);
          await conn.command(['CLOSE']);
        }
        finalFolder = dest.displayName;
      }
    }

    return { updated: true, folder: finalFolder };
  });
}

class SmtpProtocolConnection {
  private buffer = '';
  private closed = false;
  private socketError: Error | null = null;
  private waiters: Array<() => void> = [];

  constructor(
    private socket: net.Socket,
    private readonly timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS
  ) {
    this.bindSocket(socket);
  }

  bindSocket(socket: net.Socket): void {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('latin1');
      this.notify();
    });
    socket.on('error', (err: Error) => {
      this.socketError = err;
      this.notify();
    });
    socket.on('close', () => {
      this.closed = true;
      this.notify();
    });
  }

  private notify(): void {
    const list = this.waiters;
    this.waiters = [];
    for (const wake of list) wake();
  }

  private waitForData(): Promise<void> {
    if (this.socketError) return Promise.reject(this.socketError);
    if (this.closed) return Promise.reject(new Error('SMTP connection closed unexpectedly'));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`SMTP response timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.waiters.push(() => {
        clearTimeout(timer);
        if (this.socketError) reject(this.socketError);
        else resolve();
      });
    });
  }

  private async readLine(): Promise<string> {
    while (true) {
      const idx = this.buffer.indexOf('\r\n');
      if (idx !== -1) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 2);
        return line;
      }
      await this.waitForData();
    }
  }

  async readReply(): Promise<{ code: number; lines: string[]; text: string }> {
    const lines: string[] = [];
    while (true) {
      const line = await this.readLine();
      lines.push(line);
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) {
        throw new Error(`Invalid SMTP response: ${line}`);
      }
      if (match[2] === ' ') {
        return {
          code: Number.parseInt(match[1], 10),
          lines,
          text: lines.join('\n'),
        };
      }
    }
  }

  async sendCommand(command: string, expectedCodes: number[]): Promise<{ code: number; text: string }> {
    this.socket.write(`${command}\r\n`);
    const reply = await this.readReply();
    if (!expectedCodes.includes(reply.code)) {
      if (reply.code === 535 || reply.code === 534 || reply.code === 530) {
        throw new EmailConnectorStageError('INVALID_CREDENTIALS', 'SMTP authentication failed', reply.text);
      }
      throw new EmailConnectorStageError('UNKNOWN', `SMTP command rejected (${reply.code})`, reply.text);
    }
    return reply;
  }

  writeRaw(data: Buffer): void {
    this.socket.write(data);
  }

  destroy(): void {
    this.closed = true;
    this.socket.destroy();
  }
}

async function withAuthenticatedSmtp<T>(
  credential: ImapSmtpStoredCredential,
  deps: ImapSmtpClientDependencies,
  fn: (smtp: SmtpProtocolConnection) => Promise<T>
): Promise<T> {
  const connectTls = deps.connectTls ?? connectTlsSocket;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  let socket: net.Socket | undefined;
  let smtp: SmtpProtocolConnection | undefined;

  try {
    if (credential.smtpPort === 587 && deps.connectTcp) {
      socket = await deps.connectTcp(credential.smtpHost, credential.smtpPort, timeoutMs);
      smtp = new SmtpProtocolConnection(socket, timeoutMs);
      const greeting = await smtp.readReply();
      if (greeting.code !== 220) throw new Error(greeting.text);
      await smtp.sendCommand('EHLO email-mcp.local', [250]);
      await smtp.sendCommand('STARTTLS', [220]);
      socket = await upgradeSocketToTls(socket, credential.smtpHost, timeoutMs);
      smtp.bindSocket(socket);
    } else {
      socket = await connectTls({
        host: credential.smtpHost,
        port: credential.smtpPort,
        proxyUrl: deps.proxyUrl,
        timeoutMs,
      });
      smtp = new SmtpProtocolConnection(socket, timeoutMs);
      const greeting = await smtp.readReply();
      if (greeting.code !== 220) throw new Error(greeting.text);
    }

    await smtp.sendCommand('EHLO email-mcp.local', [250]);

    const plainToken = Buffer.from(`\0${credential.email}\0${credential.authCode}`, 'utf8').toString('base64');
    try {
      await smtp.sendCommand(`AUTH PLAIN ${plainToken}`, [235]);
    } catch (plainErr) {
      if (plainErr instanceof EmailConnectorStageError && plainErr.code === 'INVALID_CREDENTIALS') {
        throw plainErr;
      }
      await smtp.sendCommand('AUTH LOGIN', [334]);
      await smtp.sendCommand(Buffer.from(credential.email, 'utf8').toString('base64'), [334]);
      await smtp.sendCommand(Buffer.from(credential.authCode, 'utf8').toString('base64'), [235]);
    }

    const result = await fn(smtp);
    try {
      await smtp.sendCommand('QUIT', [221]);
    } catch {
      // Ignore close race on QUIT.
    }
    return result;
  } catch (error) {
    throw classifyNetworkOrStageError(error);
  } finally {
    smtp?.destroy();
    socket?.destroy();
  }
}

/** Verify both IMAPS (RFC 2971 ID + INBOX EXAMINE) and SMTPS (AUTH) before saving credentials. */
export async function verifyImapSmtpCredentials(
  credential: ImapSmtpStoredCredential,
  deps: ImapSmtpClientDependencies = {}
): Promise<void> {
  await withAuthenticatedImap(credential, deps, async (conn) => {
    await conn.command(['EXAMINE "INBOX"']);
  });
  await withAuthenticatedSmtp<void>(credential, deps, async (): Promise<void> => undefined);
}

/** Send an email message over SMTPS using the stored app password / authorization code. */
export async function sendSmtpEmail(
  credential: ImapSmtpStoredCredential,
  input: EmailComposeInput,
  deps: ImapSmtpClientDependencies = {}
): Promise<{ sent: true; recipients: number }> {
  const extractBareEmail = (entry: string): string => {
    const match = /<([^>]+)>/.exec(entry);
    return (match ? match[1] : entry).trim().replace(/[\r\n<>]/g, '');
  };

  const allRecipients = [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])].map(extractBareEmail).filter(Boolean);

  if (allRecipients.length === 0) {
    throw new EmailConnectorStageError('UNKNOWN', 'At least one recipient email address is required');
  }

  const rawMime = buildMimeMessage({
    fromAddress: credential.email,
    fromName: credential.displayName,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    bodyText: input.bodyText,
    bodyHtml: input.bodyHtml,
    attachments: input.attachments,
    inReplyTo: input.inReplyToMessageId,
    references: input.references,
  });

  const stuffed = dotStuffSmtpData(rawMime);

  return withAuthenticatedSmtp(credential, deps, async (smtp) => {
    await smtp.sendCommand(`MAIL FROM:<${extractBareEmail(credential.email)}>`, [250]);
    for (const rcpt of allRecipients) {
      await smtp.sendCommand(`RCPT TO:<${rcpt}>`, [250, 251]);
    }
    await smtp.sendCommand('DATA', [354]);
    smtp.writeRaw(stuffed);
    const dataReply = await smtp.readReply();
    if (dataReply.code < 200 || dataReply.code >= 300) {
      throw new EmailConnectorStageError('UNKNOWN', `SMTP DATA rejected (${dataReply.code})`, dataReply.text);
    }
    return { sent: true, recipients: allRecipients.length };
  });
}
