/**
 * @license
 * Copyright 2025 Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { convert as htmlToText } from 'html-to-text';
import type { EmailAttachmentMeta, EmailOutgoingAttachment } from './types';

export type ParsedMimeAttachment = EmailAttachmentMeta & {
  content: Buffer;
};

export type ParsedMimeMessage = {
  headers: Record<string, string>;
  subject: string;
  from: string;
  to: string[];
  cc: string[];
  date: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  textBody: string;
  htmlBody: string;
  cleanBodyText: string;
  attachments: ParsedMimeAttachment[];
};

export type BuildMimeMessageOptions = {
  fromAddress: string;
  fromName?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: EmailOutgoingAttachment[];
  date?: Date;
  messageId?: string;
};

const MAX_CLEAN_BODY_CHARS = 80_000;

/** Normalize email charset aliases to labels supported by V8 ICU `TextDecoder`. */
export function normalizeCharsetLabel(charset?: string): string {
  const raw = (charset ?? 'utf-8')
    .trim()
    .toLowerCase()
    .replace(/^["']|["']$/g, '');
  if (!raw || raw === 'utf8' || raw === 'utf-8') return 'utf-8';
  if (raw === 'gb2312' || raw === 'gbk' || raw === 'gb_2312-80' || raw === 'cp936' || raw === 'ms936') {
    return 'gb18030';
  }
  if (raw === 'us-ascii' || raw === 'ascii' || raw === 'iso-8859-1' || raw === 'latin1') {
    return 'windows-1252';
  }
  return raw;
}

/** Decode raw byte buffer using the specified MIME charset, falling back safely to UTF-8. */
export function decodeBytesWithCharset(bytes: Buffer, charset?: string): string {
  const normalized = normalizeCharsetLabel(charset);
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

/** Decode Quoted-Printable transfer encoding into raw bytes before charset decoding. */
export function decodeQuotedPrintableBytes(input: string, isHeaderWord = false): Buffer {
  const normalized = isHeaderWord ? input.replace(/_/g, ' ') : input.replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '=' && i + 2 < normalized.length) {
      const hex = normalized.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        out.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out.push(normalized.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

/**
 * Decode RFC 2047 encoded-words (`=?charset?B?...?=` and `=?charset?Q?...?=`),
 * joining adjacent encoded-words separated only by whitespace so multi-chunk UTF-8/GBK
 * Chinese characters are never split mid-codepoint.
 */
export function decodeRfc2047Header(raw: string): string {
  if (!raw || !raw.includes('=?')) return raw.trim();

  const collapsed = raw.replace(/(\?=)\s+(=\?)/g, '$1$2');
  const pattern = /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g;

  let result = '';
  let lastIndex = 0;
  let pendingCharset: string | null = null;
  let pendingChunks: Buffer[] = [];

  const flushPending = () => {
    if (pendingChunks.length > 0) {
      result += decodeBytesWithCharset(Buffer.concat(pendingChunks), pendingCharset ?? 'utf-8');
      pendingChunks = [];
      pendingCharset = null;
    }
  };

  let match: RegExpExecArray | null = pattern.exec(collapsed);
  while (match) {
    const [full, charset, encoding, payload] = match;
    const prefix = collapsed.slice(lastIndex, match.index);
    const normalizedCharset = normalizeCharsetLabel(charset);
    if (prefix.length > 0) {
      flushPending();
      result += prefix;
    } else if (pendingCharset && pendingCharset !== normalizedCharset) {
      flushPending();
    }

    const bytes =
      encoding.toUpperCase() === 'B'
        ? Buffer.from(payload.replace(/\s+/g, ''), 'base64')
        : decodeQuotedPrintableBytes(payload, true);
    pendingCharset = normalizedCharset;
    pendingChunks.push(bytes);

    lastIndex = match.index + full.length;
    match = pattern.exec(collapsed);
  }

  flushPending();
  result += collapsed.slice(lastIndex);
  return result.trim();
}

/** Encode a UTF-8 header value using RFC 2047 Base64 when non-ASCII characters are present. */
export function encodeRfc2047Word(value: string): string {
  const cleaned = value.replace(/[\r\n]+/g, ' ').trim();
  if (!cleaned) return '';
  if (/^[\x20-\x7E]*$/.test(cleaned)) return cleaned;
  return `=?UTF-8?B?${Buffer.from(cleaned, 'utf8').toString('base64')}?=`;
}

/** Format an email address header entry, escaping non-ASCII display names safely. */
export function formatAddressHeader(address: string, displayName?: string): string {
  const trimmedAddr = address.trim().replace(/[\r\n<>]/g, '');
  if (!displayName?.trim()) return trimmedAddr;
  const encodedName = encodeRfc2047Word(displayName);
  const needsQuotes = !encodedName.startsWith('=?') && /[,;:"<>@()]/.test(encodedName);
  return needsQuotes ? `"${encodedName.replace(/"/g, '\\"')}" <${trimmedAddr}>` : `${encodedName} <${trimmedAddr}>`;
}

/** Extract clean address entries from a comma-separated RFC 5322 address header. */
export function parseAddressList(rawHeader?: string): string[] {
  if (!rawHeader?.trim()) return [];
  const decoded = decodeRfc2047Header(rawHeader);
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let angleDepth = 0;

  for (let i = 0; i < decoded.length; i += 1) {
    const ch = decoded[i];
    if (ch === '"' && decoded[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (!inQuotes && ch === '<') {
      angleDepth += 1;
      current += ch;
    } else if (!inQuotes && ch === '>' && angleDepth > 0) {
      angleDepth -= 1;
      current += ch;
    } else if (!inQuotes && angleDepth === 0 && ch === ',') {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** Split raw RFC 822 message bytes into unfolded header map and body byte slice. */
export function splitHeadersAndBody(raw: Buffer): { headers: Record<string, string>; body: Buffer } {
  let separatorIndex = raw.indexOf('\r\n\r\n');
  let sepLength = 4;
  const lfIndex = raw.indexOf('\n\n');
  if (separatorIndex === -1 || (lfIndex !== -1 && lfIndex < separatorIndex)) {
    separatorIndex = lfIndex;
    sepLength = 2;
  }

  const headerSlice = separatorIndex === -1 ? raw : raw.subarray(0, separatorIndex);
  const bodySlice = separatorIndex === -1 ? Buffer.alloc(0) : raw.subarray(separatorIndex + sepLength);

  const headerText = headerSlice.toString('latin1');
  const unfolded = headerText.replace(/\r?\n[ \t]+/g, ' ');
  const headers: Record<string, string> = {};

  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
  }

  return { headers, body: bodySlice };
}

function parseHeaderParams(rawHeader?: string): { main: string; params: Record<string, string> } {
  if (!rawHeader) return { main: '', params: {} };
  const segments: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < rawHeader.length; i += 1) {
    const ch = rawHeader[i];
    if (ch === '"' && rawHeader[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (!inQuotes && ch === ';') {
      segments.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) segments.push(current.trim());

  const main = (segments[0] ?? '').toLowerCase();
  const rawParams: Record<string, string> = {};
  for (const seg of segments.slice(1)) {
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const k = seg.slice(0, eq).trim().toLowerCase();
    let v = seg.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
      v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    rawParams[k] = v;
  }

  const params: Record<string, string> = {};
  const continuations = new Map<string, Array<{ index: number; encoded: boolean; value: string }>>();

  for (const [key, value] of Object.entries(rawParams)) {
    const contMatch = /^([^*]+)\*(\d+)(\*)?$/.exec(key);
    if (contMatch) {
      const base = contMatch[1];
      const index = Number.parseInt(contMatch[2], 10);
      const encoded = Boolean(contMatch[3]);
      const list = continuations.get(base) ?? [];
      list.push({ index, encoded, value });
      continuations.set(base, list);
      continue;
    }
    if (key.endsWith('*')) {
      const base = key.slice(0, -1);
      params[base] = decodeRfc2231Value(value);
      continue;
    }
    if (!(key in params)) {
      params[key] = decodeRfc2047Header(decodeLatin1ToUtf8IfRaw(value));
    }
  }

  for (const [base, parts] of continuations.entries()) {
    if (base in params) continue;
    const sorted = parts.toSorted((a, b) => a.index - b.index);
    const joined = sorted.map((p) => p.value).join('');
    params[base] = sorted.some((p) => p.encoded) ? decodeRfc2231Value(joined) : decodeRfc2047Header(joined);
  }

  return { main, params };
}

function decodeLatin1ToUtf8IfRaw(value: string): string {
  if (!/[\x80-\xFF]/.test(value)) return value;
  const buf = Buffer.from(value, 'latin1');
  const utf8 = buf.toString('utf8');
  return utf8.includes('\uFFFD') ? decodeBytesWithCharset(buf, 'gb18030') : utf8;
}

function decodeRfc2231Value(value: string): string {
  const match = /^([^']*)'[^']*'(.*)$/.exec(value);
  const charset = match ? match[1] || 'utf-8' : 'utf-8';
  const encoded = match ? match[2] : value;
  const out: number[] = [];
  for (let i = 0; i < encoded.length; i += 1) {
    if (encoded[i] === '%' && i + 2 < encoded.length && /^[0-9A-Fa-f]{2}$/.test(encoded.slice(i + 1, i + 3))) {
      out.push(Number.parseInt(encoded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out.push(encoded.charCodeAt(i) & 0xff);
    }
  }
  return decodeBytesWithCharset(Buffer.from(out), charset);
}

function decodeTransferBody(body: Buffer, transferEncoding?: string): Buffer {
  const enc = (transferEncoding ?? '7bit').trim().toLowerCase();
  if (enc === 'base64') {
    const cleaned = body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, '');
    return Buffer.from(cleaned, 'base64');
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintableBytes(body.toString('latin1'), false);
  }
  return body;
}

function splitMultipartParts(body: Buffer, boundary: string): Buffer[] {
  const delim = Buffer.from(`--${boundary}`, 'latin1');
  const parts: Buffer[] = [];
  let searchFrom = 0;
  const positions: number[] = [];

  while (searchFrom < body.length) {
    const idx = body.indexOf(delim, searchFrom);
    if (idx === -1) break;
    if (idx === 0 || body[idx - 1] === 0x0a) {
      positions.push(idx);
    }
    searchFrom = idx + delim.length;
  }

  for (let i = 0; i < positions.length - 1; i += 1) {
    let start = positions[i] + delim.length;
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break;
    while (start < body.length && (body[start] === 0x20 || body[start] === 0x09)) start += 1;
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
    else if (body[start] === 0x0a) start += 1;

    let end = positions[i + 1];
    if (end >= 2 && body[end - 2] === 0x0d && body[end - 1] === 0x0a) end -= 2;
    else if (end >= 1 && body[end - 1] === 0x0a) end -= 1;

    if (end > start) {
      parts.push(body.subarray(start, end));
    }
  }

  return parts;
}

/**
 * Sanitize HTML email body into clean plain text while stripping scripts, styles,
 * tracking images, and hidden prompt-injection elements.
 */
export function sanitizeEmailHtmlToText(html: string): string {
  if (!html?.trim()) return '';
  try {
    const withoutHiddenInline = html.replace(
      /<([a-z0-9]+)\b[^>]*style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:px|pt|em|rem)?)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi,
      ''
    );
    const converted = htmlToText(withoutHiddenInline, {
      wordwrap: false,
      selectors: [
        { selector: 'script', format: 'skip' },
        { selector: 'style', format: 'skip' },
        { selector: 'head', format: 'skip' },
        { selector: 'img', format: 'skip' },
        { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
      ],
    });
    return converted
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, MAX_CLEAN_BODY_CHARS);
  } catch {
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_CLEAN_BODY_CHARS);
  }
}

/** Parse a complete RFC 822 / MIME email buffer into decoded headers, clean body, and attachments. */
export function parseMimeMessage(raw: Buffer): ParsedMimeMessage {
  const { headers, body } = splitHeadersAndBody(raw);
  const textParts: string[] = [];
  const htmlParts: string[] = [];
  const attachments: ParsedMimeAttachment[] = [];
  let attachmentSeq = 1;

  const walkPart = (partHeaders: Record<string, string>, partBody: Buffer) => {
    const ct = parseHeaderParams(partHeaders['content-type'] || 'text/plain; charset=utf-8');
    const disp = parseHeaderParams(partHeaders['content-disposition']);
    const mimeType = ct.main || 'text/plain';

    if (mimeType.startsWith('multipart/') && ct.params.boundary) {
      const subParts = splitMultipartParts(partBody, ct.params.boundary);
      for (const sub of subParts) {
        const parsedSub = splitHeadersAndBody(sub);
        walkPart(parsedSub.headers, parsedSub.body);
      }
      return;
    }

    const decodedBytes = decodeTransferBody(partBody, partHeaders['content-transfer-encoding']);
    const filename = disp.params.filename || ct.params.name;
    const isAttachment =
      disp.main === 'attachment' ||
      Boolean(filename) ||
      (!mimeType.startsWith('text/') && mimeType !== 'application/pgp-signature');

    if (isAttachment) {
      const safeName = (filename || `attachment-${attachmentSeq}`)
        .split('\0')
        .join('_')
        .replace(/[/\\:]/g, '_');
      attachments.push({
        id: `att-${attachmentSeq}`,
        filename: safeName,
        contentType: mimeType || 'application/octet-stream',
        sizeBytes: decodedBytes.length,
        content: decodedBytes,
      });
      attachmentSeq += 1;
      return;
    }

    const decodedText = decodeBytesWithCharset(decodedBytes, ct.params.charset);
    if (mimeType === 'text/html') {
      htmlParts.push(decodedText);
    } else {
      textParts.push(decodedText);
    }
  };

  walkPart(headers, body);

  const textBody = textParts.join('\n\n').trim();
  const htmlBody = htmlParts.join('\n\n').trim();
  const cleanBodyText = (textBody || sanitizeEmailHtmlToText(htmlBody)).slice(0, MAX_CLEAN_BODY_CHARS);

  const referencesRaw = headers.references ?? '';
  const references = referencesRaw.match(/<[^>]+>/g) ?? [];

  return {
    headers,
    subject: decodeRfc2047Header(decodeLatin1ToUtf8IfRaw(headers.subject ?? '')),
    from: parseAddressList(decodeLatin1ToUtf8IfRaw(headers.from ?? ''))[0] ?? '',
    to: parseAddressList(decodeLatin1ToUtf8IfRaw(headers.to ?? '')),
    cc: parseAddressList(decodeLatin1ToUtf8IfRaw(headers.cc ?? '')),
    date: headers.date ?? '',
    messageId: headers['message-id']?.trim(),
    inReplyTo: headers['in-reply-to']?.trim(),
    references,
    textBody,
    htmlBody,
    cleanBodyText,
    attachments,
  };
}

function wrapBase64Lines(buffer: Buffer): string {
  const b64 = buffer.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join('\r\n');
}

/** Build an RFC 5322 compliant MIME message buffer for SMTP sending or IMAP Drafts APPEND. */
export function buildMimeMessage(options: BuildMimeMessageOptions): Buffer {
  const domain = options.fromAddress.split('@')[1]?.trim() || 'email-mcp.local';
  const msgId = options.messageId ?? `<${randomUUID()}@${domain}>`;
  const dateHeader = (options.date ?? new Date()).toUTCString();

  const headerLines: string[] = [
    `From: ${formatAddressHeader(options.fromAddress, options.fromName)}`,
    `To: ${options.to.map((addr) => addr.trim().replace(/[\r\n]/g, '')).join(', ')}`,
  ];

  if (options.cc && options.cc.length > 0) {
    headerLines.push(`Cc: ${options.cc.map((addr) => addr.trim().replace(/[\r\n]/g, '')).join(', ')}`);
  }
  headerLines.push(`Subject: ${encodeRfc2047Word(options.subject || '(No Subject)')}`);
  headerLines.push(`Date: ${dateHeader}`);
  headerLines.push(`Message-ID: ${msgId}`);
  if (options.inReplyTo) {
    headerLines.push(`In-Reply-To: ${options.inReplyTo.replace(/[\r\n]/g, '')}`);
  }
  if (options.references && options.references.length > 0) {
    headerLines.push(`References: ${options.references.map((r) => r.replace(/[\r\n]/g, '')).join(' ')}`);
  }
  headerLines.push('MIME-Version: 1.0');

  const hasAttachments = Boolean(options.attachments && options.attachments.length > 0);
  const hasHtml = Boolean(options.bodyHtml?.trim());

  const buildBodyAlternative = (): string => {
    if (!hasHtml) {
      return (
        `Content-Type: text/plain; charset=UTF-8\r\n` +
        `Content-Transfer-Encoding: base64\r\n\r\n` +
        `${wrapBase64Lines(Buffer.from(options.bodyText ?? '', 'utf8'))}`
      );
    }
    const altBoundary = `alt_${randomUUID().replace(/-/g, '')}`;
    return (
      `Content-Type: multipart/alternative; boundary="${altBoundary}"\r\n\r\n` +
      `--${altBoundary}\r\n` +
      `Content-Type: text/plain; charset=UTF-8\r\n` +
      `Content-Transfer-Encoding: base64\r\n\r\n` +
      `${wrapBase64Lines(Buffer.from(options.bodyText ?? '', 'utf8'))}\r\n` +
      `--${altBoundary}\r\n` +
      `Content-Type: text/html; charset=UTF-8\r\n` +
      `Content-Transfer-Encoding: base64\r\n\r\n` +
      `${wrapBase64Lines(Buffer.from(options.bodyHtml ?? '', 'utf8'))}\r\n` +
      `--${altBoundary}--`
    );
  };

  if (!hasAttachments) {
    const content = `${headerLines.join('\r\n')}\r\n${buildBodyAlternative()}\r\n`;
    return Buffer.from(content, 'utf8');
  }

  const mixedBoundary = `mix_${randomUUID().replace(/-/g, '')}`;
  const chunks: string[] = [
    `${headerLines.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${mixedBoundary}"\r\n\r\n`,
    `--${mixedBoundary}\r\n${buildBodyAlternative()}\r\n`,
  ];

  for (const att of options.attachments ?? []) {
    const encodedName = encodeRfc2047Word(att.filename);
    const rfc2231Name = encodeURIComponent(att.filename);
    const ct = (att.contentType || 'application/octet-stream').replace(/[\r\n]/g, '');
    chunks.push(
      `--${mixedBoundary}\r\n` +
        `Content-Type: ${ct}; name="${encodedName}"\r\n` +
        `Content-Disposition: attachment; filename="${encodedName}"; filename*=UTF-8''${rfc2231Name}\r\n` +
        `Content-Transfer-Encoding: base64\r\n\r\n` +
        `${wrapBase64Lines(att.content)}\r\n`
    );
  }
  chunks.push(`--${mixedBoundary}--\r\n`);
  return Buffer.from(chunks.join(''), 'utf8');
}

/** Apply RFC 5321 Section 4.5.2 transparency dot-stuffing for SMTP DATA transmission. */
export function dotStuffSmtpData(rawMessage: Buffer): Buffer {
  const normalized = rawMessage.toString('latin1').replace(/\r?\n/g, '\r\n');
  const stuffed = normalized.replace(/(^|\r\n)\./g, '$1..');
  const terminated = stuffed.endsWith('\r\n') ? `${stuffed}.\r\n` : `${stuffed}\r\n.\r\n`;
  return Buffer.from(terminated, 'latin1');
}
