/**
 * @license
 * Copyright 2025 Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import { sanitizeEmailHtmlToText } from './mimeCodec';
import {
  EmailConnectorStageError,
  type EmailAttachmentMeta,
  type EmailComposeInput,
  type EmailFolderItem,
  type EmailMessageDetail,
  type EmailMessageSummary,
  type EmailSearchOptions,
  type EmailUpdateFlagsInput,
} from './types';

export const OUTLOOK_CONSUMER_AUTHORIZE_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize';
export const OUTLOOK_CONSUMER_TOKEN_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token';
export const OUTLOOK_GRAPH_V1_BASE_URL = 'https://graph.microsoft.com/v1.0';
export const OUTLOOK_DELEGATED_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'User.Read',
  'Mail.ReadWrite',
  'Mail.Send',
].join(' ');

export type OutlookOAuthTokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
};

export type OutlookUserProfile = {
  email: string;
  displayName?: string;
};

export type OutlookPkceFlowHandle = {
  authorizationUrl: string;
  waitForTokens: () => Promise<OutlookOAuthTokens>;
  cancel: () => void;
};

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

function toBase64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Validate that an Outlook authorization URL targets the official Microsoft login host over HTTPS. */
export function validateOutlookAuthorizationUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
    if (parsed.hostname !== 'login.microsoftonline.com' && parsed.hostname !== 'login.live.com') {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** Resolve the builtin personal Outlook Public Client ID from runtime environment if configured. */
export function getBuiltinOutlookClientId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.OUTLOOK_CLIENT_ID?.trim();
  return value || undefined;
}

function buildCallbackHtml(ok: boolean, message: string): string {
  const escaped = message.replace(/[&<>"']/g, (ch) => {
    const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return map[ch] ?? ch;
  });
  const badgeColor = ok ? '#16a34a' : '#dc2626';
  return `<!doctype html><html><head><meta charset="utf-8"/><title>Outlook Authorization</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a">
<div style="background:#fff;padding:32px 36px;border-radius:16px;box-shadow:0 8px 30px rgba(15,23,42,0.08);max-width:440px;text-align:center">
<div style="font-size:15px;font-weight:600;color:${badgeColor};margin-bottom:10px">${ok ? 'Outlook Connected' : 'Authorization Failed'}</div>
<div style="font-size:14px;color:#475569;line-height:1.6">${escaped}</div>
</div></body></html>`;
}

/**
 * Start a loopback OAuth 2.0 Authorization Code + PKCE flow for personal Microsoft accounts
 * (`/consumers` endpoint, no client_secret required).
 */
export async function startOutlookPkceLoopbackFlow(options: {
  clientId: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}): Promise<OutlookPkceFlowHandle> {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const codeVerifier = toBase64Url(randomBytes(32));
  const codeChallenge = toBase64Url(createHash('sha256').update(codeVerifier).digest());
  const expectedState = toBase64Url(randomBytes(24));

  let resolveCode: ((value: { code: string; redirectUri: string }) => void) | undefined;
  let rejectCode: ((error: Error) => void) | undefined;
  let settled = false;

  const codePromise = new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://localhost');
      if (reqUrl.pathname !== '/oauth/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const returnedState = reqUrl.searchParams.get('state') ?? '';
      const errorParam = reqUrl.searchParams.get('error');
      const errorDesc = reqUrl.searchParams.get('error_description');
      const code = reqUrl.searchParams.get('code');

      if (returnedState !== expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildCallbackHtml(false, 'State verification failed. Please retry from your MCP client.'));
        if (!settled) {
          settled = true;
          rejectCode?.(new EmailConnectorStageError('AUTHORIZATION_FAILED', 'Outlook OAuth state mismatch'));
        }
        return;
      }

      if (errorParam || !code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildCallbackHtml(false, 'Authorization was declined or incomplete. You may close this window.'));
        if (!settled) {
          settled = true;
          rejectCode?.(
            new EmailConnectorStageError(
              'AUTHORIZATION_FAILED',
              'Outlook authorization failed',
              errorDesc || errorParam || 'Missing authorization code'
            )
          );
        }
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        buildCallbackHtml(true, 'Authorization succeeded. You may close this browser tab and return to your assistant.')
      );
      if (!settled) {
        settled = true;
        resolveCode?.({ code, redirectUri });
      }
    } catch (error) {
      if (!settled) {
        settled = true;
        rejectCode?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new EmailConnectorStageError('UNKNOWN', 'Failed to allocate loopback port for Outlook OAuth');
  }

  const redirectUri = `http://localhost:${addr.port}/oauth/callback`;
  const authUrl = new URL(OUTLOOK_CONSUMER_AUTHORIZE_URL);
  authUrl.searchParams.set('client_id', options.clientId);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_mode', 'query');
  authUrl.searchParams.set('scope', OUTLOOK_DELEGATED_SCOPES);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', expectedState);
  authUrl.searchParams.set('prompt', 'select_account');

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectCode?.(new EmailConnectorStageError('AUTHORIZATION_FAILED', 'Outlook OAuth login timed out'));
    }
    server.close();
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(timer);
    server.close();
  };

  return {
    authorizationUrl: authUrl.toString(),
    cancel: () => {
      if (!settled) {
        settled = true;
        rejectCode?.(new EmailConnectorStageError('CANCELED', 'Outlook authorization was canceled'));
      }
      cleanup();
    },
    waitForTokens: async () => {
      try {
        const { code, redirectUri: callbackUri } = await codePromise;
        return await exchangeOutlookCodeForTokens({
          clientId: options.clientId,
          code,
          redirectUri: callbackUri,
          codeVerifier,
          fetchImpl: fetchFn,
        });
      } finally {
        cleanup();
      }
    },
  };
}

export async function exchangeOutlookCodeForTokens(params: {
  clientId: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  fetchImpl?: FetchLike;
}): Promise<OutlookOAuthTokens> {
  const fetchFn = params.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    client_id: params.clientId,
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
    scope: OUTLOOK_DELEGATED_SCOPES,
  });

  let response: Response;
  try {
    response = await fetchFn(OUTLOOK_CONSUMER_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  } catch (error) {
    throw new EmailConnectorStageError(
      'NETWORK_ERROR',
      'Failed to contact Microsoft OAuth token endpoint',
      error instanceof Error ? error.message : String(error),
      { cause: error }
    );
  }

  const payload = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!response.ok || !payload.access_token) {
    throw new EmailConnectorStageError(
      'AUTHORIZATION_FAILED',
      'Microsoft OAuth token exchange failed',
      payload.error_description || payload.error || `HTTP ${response.status}`
    );
  }

  const expiresInSec = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 3600;
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + expiresInSec * 1000,
  };
}

export async function refreshOutlookAccessToken(params: {
  clientId: string;
  refreshToken: string;
  fetchImpl?: FetchLike;
}): Promise<OutlookOAuthTokens> {
  const fetchFn = params.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    client_id: params.clientId,
    grant_type: 'refresh_token',
    refresh_token: params.refreshToken,
    scope: OUTLOOK_DELEGATED_SCOPES,
  });

  let response: Response;
  try {
    response = await fetchFn(OUTLOOK_CONSUMER_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  } catch (error) {
    throw new EmailConnectorStageError(
      'NETWORK_ERROR',
      'Failed to contact Microsoft OAuth token refresh endpoint',
      error instanceof Error ? error.message : String(error),
      { cause: error }
    );
  }

  const payload = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!response.ok || !payload.access_token) {
    throw new EmailConnectorStageError(
      'AUTHORIZATION_FAILED',
      'Outlook session expired; please reauthorize',
      payload.error_description || payload.error || `HTTP ${response.status}`
    );
  }

  const expiresInSec = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 3600;
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token ?? params.refreshToken,
    expiresAt: Date.now() + expiresInSec * 1000,
  };
}

async function graphRequest<T>(
  accessToken: string,
  endpointPath: string,
  init: RequestInit = {},
  fetchFn: FetchLike = fetch
): Promise<T> {
  const url = endpointPath.startsWith('https://') ? endpointPath : `${OUTLOOK_GRAPH_V1_BASE_URL}${endpointPath}`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch (error) {
    throw new EmailConnectorStageError(
      'NETWORK_ERROR',
      'Failed to reach Microsoft Graph API',
      error instanceof Error ? error.message : String(error),
      { cause: error }
    );
  }

  if (response.status === 202 || response.status === 204) {
    return undefined as T;
  }

  const data = (await response.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string };
  };

  if (!response.ok) {
    const code = response.status === 401 || response.status === 403 ? 'AUTHORIZATION_FAILED' : 'UNKNOWN';
    throw new EmailConnectorStageError(
      code,
      'Microsoft Graph API request failed',
      data.error?.message || data.error?.code || `HTTP ${response.status}`
    );
  }

  return data as T;
}

export async function getOutlookProfile(accessToken: string, fetchFn: FetchLike = fetch): Promise<OutlookUserProfile> {
  const data = await graphRequest<{
    displayName?: string;
    mail?: string;
    userPrincipalName?: string;
  }>(accessToken, '/me?$select=id,displayName,mail,userPrincipalName', {}, fetchFn);

  const email = (data.mail || data.userPrincipalName || '').trim();
  if (!email) {
    throw new EmailConnectorStageError('AUTHORIZATION_FAILED', 'Outlook profile did not return an email address');
  }
  return { email, displayName: data.displayName?.trim() || undefined };
}

function mapOutlookFolderRole(name: string): EmailFolderItem['role'] {
  const lower = name.trim().toLowerCase();
  if (lower === 'inbox' || lower === '收件箱') return 'inbox';
  if (lower === 'sent items' || lower === '已发送邮件') return 'sent';
  if (lower === 'drafts' || lower === '草稿') return 'drafts';
  if (lower === 'deleted items' || lower === '已删除邮件') return 'trash';
  if (lower === 'junk email' || lower === '垃圾邮件') return 'junk';
  if (lower === 'archive' || lower === '存档') return 'archive';
  return 'custom';
}

export async function listOutlookFolders(accessToken: string, fetchFn: FetchLike = fetch): Promise<EmailFolderItem[]> {
  const data = await graphRequest<{
    value?: Array<{
      id: string;
      displayName: string;
      totalItemCount?: number;
      unreadItemCount?: number;
    }>;
  }>(accessToken, '/me/mailFolders?$top=50&$select=id,displayName,totalItemCount,unreadItemCount', {}, fetchFn);

  return (data.value ?? []).map((item) => ({
    id: item.id,
    name: item.displayName,
    role: mapOutlookFolderRole(item.displayName),
    totalMessages: item.totalItemCount,
    unreadMessages: item.unreadItemCount,
  }));
}

type GraphRecipient = {
  emailAddress?: { name?: string; address?: string };
};

type GraphMessageItem = {
  id: string;
  parentFolderId?: string;
  subject?: string;
  from?: GraphRecipient;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  receivedDateTime?: string;
  sentDateTime?: string;
  isRead?: boolean;
  flag?: { flagStatus?: string };
  hasAttachments?: boolean;
  bodyPreview?: string;
  internetMessageId?: string;
  body?: { contentType?: string; content?: string };
};

function formatGraphRecipient(recipient?: GraphRecipient): string {
  const addr = recipient?.emailAddress?.address?.trim() ?? '';
  const name = recipient?.emailAddress?.name?.trim() ?? '';
  if (!addr) return name;
  return name && name !== addr ? `${name} <${addr}>` : addr;
}

function toGraphRecipientObjects(addresses?: string[]) {
  return (addresses ?? [])
    .map((entry) => {
      const match = /^(.*?)<([^>]+)>$/.exec(entry.trim());
      if (match) {
        return {
          emailAddress: {
            name: match[1].trim().replace(/^"|"$/g, '') || undefined,
            address: match[2].trim(),
          },
        };
      }
      return { emailAddress: { address: entry.trim() } };
    })
    .filter((item) => Boolean(item.emailAddress.address));
}

function resolveWellKnownGraphFolder(folder?: string): string | undefined {
  if (!folder?.trim()) return undefined;
  const lower = folder.trim().toLowerCase();
  const wellKnown: Record<string, string> = {
    inbox: 'inbox',
    收件箱: 'inbox',
    drafts: 'drafts',
    草稿: 'drafts',
    草稿箱: 'drafts',
    sent: 'sentitems',
    'sent items': 'sentitems',
    已发送: 'sentitems',
    已发送邮件: 'sentitems',
    trash: 'deleteditems',
    'deleted items': 'deleteditems',
    已删除: 'deleteditems',
    已删除邮件: 'deleteditems',
    junk: 'junkemail',
    'junk email': 'junkemail',
    垃圾邮件: 'junkemail',
    archive: 'archive',
    归档: 'archive',
    存档: 'archive',
  };
  return wellKnown[lower] ?? folder.trim();
}

export async function searchOutlookMessages(
  accessToken: string,
  options: EmailSearchOptions = {},
  fetchFn: FetchLike = fetch
): Promise<EmailMessageSummary[]> {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
  const folderSegment = resolveWellKnownGraphFolder(options.folder);
  const basePath = folderSegment ? `/me/mailFolders/${encodeURIComponent(folderSegment)}/messages` : '/me/messages';

  const params = new URLSearchParams();
  params.set('$top', String(limit));
  params.set(
    '$select',
    'id,parentFolderId,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,flag,hasAttachments,bodyPreview,internetMessageId'
  );

  const searchTerms: string[] = [];
  if (options.query?.trim()) searchTerms.push(options.query.trim().replace(/"/g, ' '));
  if (options.from?.trim()) searchTerms.push(`from:${options.from.trim().replace(/"/g, '')}`);

  if (searchTerms.length > 0) {
    // Microsoft Graph disallows combining `$search` with `$orderby` or complex `$filter` on consumer mailboxes.
    params.set('$search', `"${searchTerms.join(' ')}"`);
  } else {
    params.set('$orderby', 'receivedDateTime desc');
    const filters: string[] = [];
    if (options.unreadOnly) filters.push('isRead eq false');
    if (options.sinceDate) {
      const parsed = new Date(options.sinceDate);
      if (!Number.isNaN(parsed.getTime())) {
        filters.push(`receivedDateTime ge ${parsed.toISOString()}`);
      }
    }
    if (filters.length > 0) {
      params.set('$filter', filters.join(' and '));
    }
  }

  const data = await graphRequest<{ value?: GraphMessageItem[] }>(
    accessToken,
    `${basePath}?${params.toString()}`,
    {},
    fetchFn
  );

  let items = (data.value ?? []).map((msg): EmailMessageSummary => {
    const cc = (msg.ccRecipients ?? []).map(formatGraphRecipient).filter(Boolean);
    return {
      id: msg.id,
      provider: 'outlook',
      folder: options.folder?.trim() || 'INBOX',
      subject: msg.subject?.trim() || '(No Subject)',
      from: formatGraphRecipient(msg.from),
      to: (msg.toRecipients ?? []).map(formatGraphRecipient).filter(Boolean),
      ...(cc.length > 0 ? { cc } : {}),
      date: msg.receivedDateTime || msg.sentDateTime || '',
      unread: msg.isRead === false,
      flagged: msg.flag?.flagStatus === 'flagged',
      hasAttachments: Boolean(msg.hasAttachments),
      snippet: msg.bodyPreview?.trim(),
      internetMessageId: msg.internetMessageId,
    };
  });

  if (searchTerms.length > 0) {
    if (options.unreadOnly) items = items.filter((item) => item.unread);
    if (options.sinceDate) {
      const sinceTs = new Date(options.sinceDate).getTime();
      if (!Number.isNaN(sinceTs)) {
        items = items.filter((item) => {
          const ts = new Date(item.date).getTime();
          return Number.isNaN(ts) || ts >= sinceTs;
        });
      }
    }
  }

  return items.slice(0, limit);
}

export async function getOutlookMessage(
  accessToken: string,
  messageId: string,
  fetchFn: FetchLike = fetch
): Promise<EmailMessageDetail> {
  const encodedId = encodeURIComponent(messageId);
  const msg = await graphRequest<GraphMessageItem>(
    accessToken,
    `/me/messages/${encodedId}?$select=id,parentFolderId,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,flag,hasAttachments,bodyPreview,internetMessageId,body`,
    {},
    fetchFn
  );

  let attachments: EmailAttachmentMeta[] = [];
  if (msg.hasAttachments) {
    const attRes = await graphRequest<{
      value?: Array<{ id: string; name?: string; contentType?: string; size?: number; isInline?: boolean }>;
    }>(accessToken, `/me/messages/${encodedId}/attachments?$select=id,name,contentType,size,isInline`, {}, fetchFn);
    attachments = (attRes.value ?? [])
      .filter((a) => !a.isInline)
      .map((a) => ({
        id: a.id,
        filename: (a.name || a.id)
          .split('\0')
          .join('_')
          .replace(/[/\\:]/g, '_'),
        contentType: a.contentType || 'application/octet-stream',
        sizeBytes: a.size ?? 0,
      }));
  }

  const rawBody = msg.body?.content ?? '';
  const bodyText = msg.body?.contentType?.toLowerCase() === 'html' ? sanitizeEmailHtmlToText(rawBody) : rawBody.trim();
  const cc = (msg.ccRecipients ?? []).map(formatGraphRecipient).filter(Boolean);

  return {
    id: msg.id,
    provider: 'outlook',
    folder: 'INBOX',
    subject: msg.subject?.trim() || '(No Subject)',
    from: formatGraphRecipient(msg.from),
    to: (msg.toRecipients ?? []).map(formatGraphRecipient).filter(Boolean),
    ...(cc.length > 0 ? { cc } : {}),
    date: msg.receivedDateTime || '',
    unread: msg.isRead === false,
    flagged: msg.flag?.flagStatus === 'flagged',
    hasAttachments: attachments.length > 0,
    snippet: msg.bodyPreview?.trim() || bodyText.slice(0, 240),
    internetMessageId: msg.internetMessageId,
    bodyText,
    attachments,
  };
}

export async function downloadOutlookAttachment(
  accessToken: string,
  messageId: string,
  attachmentId: string,
  fetchFn: FetchLike = fetch
): Promise<{ filename: string; contentType: string; content: Buffer }> {
  const data = await graphRequest<{
    name?: string;
    contentType?: string;
    contentBytes?: string;
  }>(
    accessToken,
    `/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    {},
    fetchFn
  );

  if (!data.contentBytes) {
    throw new EmailConnectorStageError('UNKNOWN', 'Outlook attachment does not contain binary file data');
  }

  return {
    filename: (data.name || attachmentId)
      .split('\0')
      .join('_')
      .replace(/[/\\:]/g, '_'),
    contentType: data.contentType || 'application/octet-stream',
    content: Buffer.from(data.contentBytes, 'base64'),
  };
}

function buildGraphMessagePayload(input: EmailComposeInput) {
  return {
    subject: input.subject,
    body: {
      contentType: input.bodyHtml?.trim() ? 'HTML' : 'Text',
      content: input.bodyHtml?.trim() || input.bodyText,
    },
    toRecipients: toGraphRecipientObjects(input.to),
    ...(input.cc && input.cc.length > 0 ? { ccRecipients: toGraphRecipientObjects(input.cc) } : {}),
    ...(input.bcc && input.bcc.length > 0 ? { bccRecipients: toGraphRecipientObjects(input.bcc) } : {}),
    ...(input.attachments && input.attachments.length > 0
      ? {
          attachments: input.attachments.map((att) => ({
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: att.filename,
            contentType: att.contentType || 'application/octet-stream',
            contentBytes: att.content.toString('base64'),
          })),
        }
      : {}),
  };
}

export async function createOutlookDraft(
  accessToken: string,
  input: EmailComposeInput,
  fetchFn: FetchLike = fetch
): Promise<{ draftId: string; subject: string }> {
  const created = await graphRequest<{ id: string; subject?: string }>(
    accessToken,
    '/me/messages',
    {
      method: 'POST',
      body: JSON.stringify(buildGraphMessagePayload(input)),
    },
    fetchFn
  );
  return { draftId: created.id, subject: created.subject ?? input.subject };
}

export async function sendOutlookEmail(
  accessToken: string,
  input: EmailComposeInput,
  fetchFn: FetchLike = fetch
): Promise<{ sent: true }> {
  await graphRequest<void>(
    accessToken,
    '/me/sendMail',
    {
      method: 'POST',
      body: JSON.stringify({
        message: buildGraphMessagePayload(input),
        saveToSentItems: true,
      }),
    },
    fetchFn
  );
  return { sent: true };
}

export async function replyOutlookEmail(
  accessToken: string,
  messageId: string,
  commentText: string,
  replyAll = false,
  fetchFn: FetchLike = fetch
): Promise<{ sent: true }> {
  const action = replyAll ? 'replyAll' : 'reply';
  await graphRequest<void>(
    accessToken,
    `/me/messages/${encodeURIComponent(messageId)}/${action}`,
    {
      method: 'POST',
      body: JSON.stringify({ comment: commentText }),
    },
    fetchFn
  );
  return { sent: true };
}

export async function updateOutlookMessage(
  accessToken: string,
  input: EmailUpdateFlagsInput,
  fetchFn: FetchLike = fetch
): Promise<{ updated: true }> {
  const encodedId = encodeURIComponent(input.messageId);
  const patch: Record<string, unknown> = {};
  if (typeof input.read === 'boolean') patch.isRead = input.read;
  if (typeof input.flagged === 'boolean') {
    patch.flag = { flagStatus: input.flagged ? 'flagged' : 'notFlagged' };
  }

  if (Object.keys(patch).length > 0) {
    await graphRequest(
      accessToken,
      `/me/messages/${encodedId}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
      fetchFn
    );
  }

  const dest =
    input.moveToRole === 'archive'
      ? 'archive'
      : input.moveToRole === 'trash'
        ? 'deleteditems'
        : input.moveToRole === 'inbox'
          ? 'inbox'
          : resolveWellKnownGraphFolder(input.moveToFolder);

  if (dest) {
    await graphRequest(
      accessToken,
      `/me/messages/${encodedId}/move`,
      { method: 'POST', body: JSON.stringify({ destinationId: dest }) },
      fetchFn
    );
  }

  return { updated: true };
}
