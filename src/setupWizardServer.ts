/**
 * @license
 * Copyright 2025 Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { sanitizeSecretMessage, type StandaloneEmailManager } from './store';
import { buildBatchImportTemplateXlsx } from './tableImport';
import type { EmailConnectorPermissionMode } from './types';

const IDLE_SHUTDOWN_MS = 30 * 60 * 1000;
const ALL_WIZARD_PROVIDERS = ['163', 'gmail', 'outlook'] as const;
type WizardProviderId = (typeof ALL_WIZARD_PROVIDERS)[number];

function resolveEnabledWizardProviders(env: NodeJS.ProcessEnv = process.env): WizardProviderId[] {
  const raw = (env.WENMAI_EMAIL_ENABLED_PROVIDERS ?? '').trim();
  if (!raw) return [...ALL_WIZARD_PROVIDERS];
  const requested = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item): item is WizardProviderId => (ALL_WIZARD_PROVIDERS as readonly string[]).includes(item));
  const unique = [...new Set(requested)];
  return unique.length > 0 ? unique : [...ALL_WIZARD_PROVIDERS];
}

function verifyToken(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('请求内容过大，请分批导入');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

export type WizardApiDispatchResult = {
  status: number;
  payload: Record<string, unknown>;
};

/**
 * Shared business dispatcher used by both the standalone loopback HTTP wizard (`SetupWizardServer`)
 * and the in-app MCP App console (`email_console_dispatch` via `window.openai.callTool`).
 */
export async function dispatchWizardApi(
  manager: StandaloneEmailManager,
  enabledProviders: readonly WizardProviderId[],
  pathname: string,
  method = 'GET',
  body: Record<string, unknown> = {}
): Promise<WizardApiDispatchResult> {
  const upperMethod = method.toUpperCase();
  try {
    if (upperMethod === 'GET' && pathname === '/api/status') {
      return { status: 200, payload: { ok: true, data: await manager.getPublicStatus() } };
    }

    if (upperMethod === 'POST' && pathname === '/api/proxy') {
      const proxyUrl = typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined;
      await manager.setProxyUrl(proxyUrl);
      return { status: 200, payload: { ok: true, data: await manager.getPublicStatus() } };
    }

    if (upperMethod === 'POST' && pathname === '/api/configure-imap') {
      const provider = body.provider === '163' || body.provider === 'gmail' ? body.provider : null;
      if (!provider || !enabledProviders.includes(provider)) {
        return { status: 400, payload: { ok: false, error: '无效的邮箱类型' } };
      }
      const email = typeof body.email === 'string' ? body.email : '';
      const authCode = typeof body.authCode === 'string' ? body.authCode : '';
      const displayName = typeof body.displayName === 'string' ? body.displayName : undefined;
      const permissionMode: EmailConnectorPermissionMode =
        body.permissionMode === 'allow_send' ? 'allow_send' : 'read_and_draft';
      const added = await manager.configureImapAccount({
        provider,
        email,
        authCode,
        displayName,
        permissionMode,
        imapHost: typeof body.imapHost === 'string' ? body.imapHost : undefined,
        imapPort: typeof body.imapPort === 'number' ? body.imapPort : undefined,
        smtpHost: typeof body.smtpHost === 'string' ? body.smtpHost : undefined,
        smtpPort: typeof body.smtpPort === 'number' ? body.smtpPort : undefined,
      });
      return { status: 200, payload: { ok: true, account: added, data: await manager.getPublicStatus() } };
    }

    if (upperMethod === 'POST' && pathname === '/api/outlook-start') {
      if (!enabledProviders.includes('outlook')) {
        return { status: 403, payload: { ok: false, error: '当前版本暂未启用 Outlook 授权' } };
      }
      const clientId = typeof body.clientId === 'string' ? body.clientId : undefined;
      const displayName = typeof body.displayName === 'string' ? body.displayName : undefined;
      const permissionMode: EmailConnectorPermissionMode =
        body.permissionMode === 'allow_send' ? 'allow_send' : 'read_and_draft';
      const started = await manager.startOutlookOAuth({
        clientId,
        displayName,
        permissionMode,
        waitForCompletion: false,
      });
      return {
        status: 200,
        payload: {
          ok: true,
          authorizationUrl: started.authorizationUrl,
          data: await manager.getPublicStatus(),
        },
      };
    }

    if (upperMethod === 'POST' && pathname === '/api/permission') {
      const selector = String(body.accountId || body.provider || '');
      const permissionMode: EmailConnectorPermissionMode =
        body.permissionMode === 'allow_send' ? 'allow_send' : 'read_and_draft';
      return { status: 200, payload: { ok: true, data: await manager.setPermissionMode(selector, permissionMode) } };
    }

    if (upperMethod === 'POST' && pathname === '/api/default') {
      const selector = String(body.accountId || '');
      return { status: 200, payload: { ok: true, data: await manager.setDefaultAccount(selector) } };
    }

    if (upperMethod === 'POST' && pathname === '/api/toggle') {
      const selector = String(body.accountId || body.provider || '');
      return { status: 200, payload: { ok: true, data: await manager.setEnabled(selector, Boolean(body.enabled)) } };
    }

    if (upperMethod === 'POST' && pathname === '/api/test') {
      const selector = String(body.accountId || body.provider || '');
      return { status: 200, payload: { ok: true, data: await manager.testConnection(selector) } };
    }

    if (upperMethod === 'POST' && pathname === '/api/disconnect') {
      const selector = String(body.accountId || body.provider || '');
      return { status: 200, payload: { ok: true, data: await manager.disconnect(selector) } };
    }

    if (upperMethod === 'POST' && pathname === '/api/batch-toggle') {
      const ids = Array.isArray(body.accountIds)
        ? body.accountIds.filter((v): v is string => typeof v === 'string')
        : [];
      const result = await manager.batchSetEnabled(ids, Boolean(body.enabled));
      return { status: 200, payload: { ok: true, updatedCount: result.updatedCount, data: result.status } };
    }

    if (upperMethod === 'POST' && pathname === '/api/batch-remove') {
      const ids = Array.isArray(body.accountIds)
        ? body.accountIds.filter((v): v is string => typeof v === 'string')
        : [];
      const result = await manager.batchRemoveAccounts(ids);
      return { status: 200, payload: { ok: true, removedCount: result.removedCount, data: result.status } };
    }

    if (upperMethod === 'POST' && pathname === '/api/batch-import') {
      const result = await manager.batchImportImapAccounts({
        fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
        fileBase64: typeof body.fileBase64 === 'string' ? body.fileBase64 : undefined,
        text: typeof body.text === 'string' ? body.text : undefined,
        verifyConnections: body.verifyConnections === true,
      });
      return {
        status: 200,
        payload: {
          ok: true,
          summary: {
            totalRows: result.totalRows,
            importedCount: result.importedCount,
            updatedCount: result.updatedCount,
            failedCount: result.failedCount,
            failures: result.failures,
          },
          data: result.status,
        },
      };
    }

    if (upperMethod === 'POST' && pathname === '/api/save-import-template') {
      const downloadsDir = path.join(os.homedir(), 'Downloads');
      await fs.mkdir(downloadsDir, { recursive: true });
      const targetPath = path.join(downloadsDir, 'email-import-template.xlsx');
      await fs.writeFile(targetPath, buildBatchImportTemplateXlsx());
      return {
        status: 200,
        payload: {
          ok: true,
          savedPath: targetPath,
        },
      };
    }

    return { status: 404, payload: { ok: false, error: 'Not Found' } };
  } catch (error) {
    return { status: 400, payload: { ok: false, error: sanitizeSecretMessage(error) } };
  }
}

export class SetupWizardServer {
  private server: http.Server | null = null;
  private port = 0;
  private token = randomBytes(24).toString('hex');
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly manager: StandaloneEmailManager,
    private readonly options: { keepAlive?: boolean } = {}
  ) {}

  async ensureStarted(): Promise<string> {
    this.bumpIdleTimer();
    if (this.server && this.port > 0) {
      return `http://127.0.0.1:${this.port}/?token=${this.token}`;
    }

    this.token = randomBytes(24).toString('hex');
    const server = http.createServer((req, res) => {
      this.bumpIdleTimer();
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    if (!this.options.keepAlive) {
      server.unref();
    }
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind local setup wizard port');
    }
    this.server = server;
    this.port = addr.port;
    return `http://127.0.0.1:${this.port}/?token=${this.token}`;
  }

  async stop(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private bumpIdleTimer(): void {
    if (this.options.keepAlive) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.stop();
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    if (hostHeader !== `127.0.0.1:${this.port}` && hostHeader !== `localhost:${this.port}`) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden host');
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);

    if (req.method === 'GET' && reqUrl.pathname === '/') {
      const qToken = reqUrl.searchParams.get('token') ?? '';
      if (!verifyToken(this.token, qToken)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Unauthorized: missing or expired setup token. Re-run email_open_setup_wizard from chat.');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(renderWizardHtml(this.token, resolveEnabledWizardProviders()));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/import-template') {
      const qToken = reqUrl.searchParams.get('token') ?? '';
      const hToken = typeof req.headers['x-wizard-token'] === 'string' ? req.headers['x-wizard-token'] : '';
      if (!verifyToken(this.token, qToken) && !verifyToken(this.token, hToken)) {
        this.sendJson(res, 401, { ok: false, error: '安全令牌已失效，请重新打开配置页。' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': 'attachment; filename="email-import-template.xlsx"',
        'Cache-Control': 'no-store',
      });
      res.end(buildBatchImportTemplateXlsx());
      return;
    }

    const headerToken = typeof req.headers['x-wizard-token'] === 'string' ? req.headers['x-wizard-token'] : '';
    if (!verifyToken(this.token, headerToken)) {
      this.sendJson(res, 401, { ok: false, error: '安全令牌已失效，请在对话中重新打开配置向导。' });
      return;
    }

    try {
      const maxBytes = reqUrl.pathname === '/api/batch-import' ? 4 * 1024 * 1024 : 64 * 1024;
      const body = req.method === 'POST' ? await readJsonBody(req, maxBytes) : {};
      const result = await dispatchWizardApi(
        this.manager,
        resolveEnabledWizardProviders(),
        reqUrl.pathname,
        req.method ?? 'GET',
        body
      );
      this.sendJson(res, result.status, result.payload);
    } catch (error) {
      this.sendJson(res, 400, { ok: false, error: sanitizeSecretMessage(error) });
    }
  }
}

const ICON_MAIL =
  '<svg class="ico" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3.5 7l8.5 6 8.5-6"/></svg>';
const ICON_GLOBE =
  '<svg class="ico" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18"/></svg>';
const ICON_SHIELD_LOCK =
  '<svg class="ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.8-3 8.8-7 10-4-1.2-7-5.2-7-10V6l7-3z"/><path d="M9.5 12.2l1.8 1.8 3.4-3.6"/></svg>';
const ICON_BOOK =
  '<svg class="ico" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 0 4 22V5.5z"/><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20"/></svg>';
const ICON_SPARK =
  '<svg class="ico" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/></svg>';
const ICON_TOAST_OK =
  '<svg class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#16a34a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.2l2.3 2.3 4.7-4.8"/></svg>';
const ICON_TOAST_ERR =
  '<svg class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#dc2626" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v4.5M12 16h.01"/></svg>';
const ICON_TOAST_INFO =
  '<svg class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#2563eb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>';
const ICON_UPLOAD =
  '<svg class="ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
const ICON_DOWNLOAD =
  '<svg class="ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

export function renderEmailConsoleHtml(options?: {
  token?: string;
  enabledProviders?: readonly WizardProviderId[];
}): string {
  return renderWizardHtml(options?.token ?? '', options?.enabledProviders ?? resolveEnabledWizardProviders());
}

function renderWizardHtml(
  token: string,
  enabledProviders: readonly WizardProviderId[] = ALL_WIZARD_PROVIDERS
): string {
  const show163 = enabledProviders.includes('163');
  const showGmail = enabledProviders.includes('gmail');
  const showOutlook = enabledProviders.includes('outlook');
  const tabColumns = Math.max(1, enabledProviders.length);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>个人邮箱配置与管理</title>
<style>
  :root {
    --bg: #f6f7f9;
    --card: #ffffff;
    --text-1: #14161a;
    --text-2: #4e5666;
    --text-3: #86909c;
    --border: #e5e8ef;
    --primary: #1b1b20;
    --primary-hover: #32323a;
    --primary-fg: #ffffff;
    --accent: #2563eb;
    --accent-bg: #eff6ff;
    --ok: #16a34a;
    --ok-bg: #dcfce7;
    --danger: #dc2626;
    --danger-bg: #fef2f2;
    --fill: #f2f4f7;
  }
  html[data-theme="dark"] {
    --bg: #121316;
    --card: #1a1c21;
    --text-1: #f2f4f8;
    --text-2: #a8b0bf;
    --text-3: #768094;
    --border: #2a2e37;
    --primary: #f2f4f8;
    --primary-hover: #dce1ea;
    --primary-fg: #14161a;
    --accent: #60a5fa;
    --accent-bg: rgba(59, 130, 246, 0.16);
    --ok: #4ade80;
    --ok-bg: rgba(34, 197, 94, 0.16);
    --danger: #f87171;
    --danger-bg: rgba(239, 68, 68, 0.16);
    --fill: #23262e;
  }
  html.mcp-app .wrap {
    padding-top: 52px;
  }
  html[data-theme="dark"] input,
  html[data-theme="dark"] select,
  html[data-theme="dark"] textarea {
    background: #14161b;
    color: var(--text-1);
    border-color: var(--border);
  }
  html[data-theme="dark"] .btn {
    background: var(--card);
    color: var(--text-1);
    border-color: var(--border);
  }
  html[data-theme="dark"] .btn-primary {
    background: var(--primary);
    color: var(--primary-fg);
    border-color: var(--primary);
  }
  html[data-theme="dark"] .toast-item {
    background: #1e2128;
    border-color: var(--border);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  }
  html[data-theme="dark"] .proxy-trigger:hover {
    border-color: var(--primary);
    background: var(--fill);
  }
  html[data-theme="dark"] .guide,
  html[data-theme="dark"] .dropzone,
  html[data-theme="dark"] .acc-table thead th,
  html[data-theme="dark"] .modal-footer {
    background: #16181d;
    border-color: var(--border);
  }
  * { box-sizing: border-box; }
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: transparent; border-radius: 3px; transition: background 0.3s; }
  html:hover::-webkit-scrollbar-thumb, body:hover::-webkit-scrollbar-thumb, *:hover::-webkit-scrollbar-thumb {
    background: rgba(0, 0, 0, 0.12);
  }
  ::-webkit-scrollbar-thumb:hover { background: rgba(0, 0, 0, 0.22); }
  html[data-theme="dark"]:hover::-webkit-scrollbar-thumb,
  html[data-theme="dark"] body:hover::-webkit-scrollbar-thumb,
  html[data-theme="dark"] *:hover::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.14);
  }
  html[data-theme="dark"]::-webkit-scrollbar-thumb:hover,
  html[data-theme="dark"] ::-webkit-scrollbar-thumb:hover {
    background: rgba(255, 255, 255, 0.24);
  }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text-1);
    line-height: 1.55;
  }
  .wrap { max-width: 920px; margin: 0 auto; padding: 26px 20px 56px; }
  .hero {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
    margin-bottom: 18px;
  }
  .hero h1 { font-size: 22px; margin: 0; font-weight: 700; }
  .hero p { margin: 4px 0 0; font-size: 13px; color: var(--text-2); }
  .hero-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .ico { display: inline-block; flex-shrink: 0; vertical-align: middle; }
  .inline-title { display: inline-flex; align-items: center; gap: 6px; }
  .proxy-trigger {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 7px 13px; border-radius: 999px; border: 1px solid var(--border);
    background: var(--card); color: var(--text-1); font-size: 13px; font-weight: 600;
    cursor: pointer; transition: border-color .15s, background-color .15s;
  }
  .proxy-trigger:hover { border-color: var(--primary); background: #fcfcfd; }
  .proxy-dot {
    width: 7px; height: 7px; border-radius: 50%; background: var(--ok); display: none;
  }
  .proxy-dot.on { display: inline-block; }
  .proxy-status-box {
    background: var(--fill); border-radius: 10px; padding: 11px 13px;
    font-size: 12.5px; color: var(--text-2); margin-bottom: 14px; line-height: 1.55;
  }
  .proxy-status-box strong { color: var(--text-1); }
  .badge-vault {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 6px 12px; border-radius: 999px; font-size: 12px; font-weight: 600;
    background: var(--ok-bg); color: var(--ok);
  }
  .accounts-trigger {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 7px 14px; border-radius: 999px; font-size: 13px; font-weight: 600;
    background: var(--card); color: var(--text-1); border: 1.5px solid var(--border);
    cursor: pointer; transition: all .15s; box-shadow: 0 1px 4px rgba(15,23,42,0.04);
  }
  .accounts-trigger:hover { border-color: var(--primary); }
  .accounts-count {
    display: inline-flex; align-items: center; justify-content: center;
    min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px;
    font-size: 11.5px; font-weight: 700; background: var(--fill); color: var(--text-2);
  }
  .accounts-count.has { background: var(--primary); color: var(--primary-fg); }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 14px;
    padding: 18px 20px; margin-bottom: 16px; box-shadow: 0 2px 8px rgba(15,23,42,0.03);
  }
  .proxy-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .proxy-bar label { font-size: 13px; font-weight: 600; white-space: nowrap; }
  .proxy-bar input { flex: 1; min-width: 240px; }
  .hint { font-size: 12px; color: var(--text-3); margin-top: 6px; }
  .tabs { display: grid; grid-template-columns: repeat(${tabColumns}, 1fr); gap: 10px; margin-bottom: 16px; }
  .tab-btn {
    display: flex; align-items: center; justify-content: space-between;
    padding: 13px 16px; border-radius: 12px; border: 1.5px solid var(--border);
    background: var(--card); cursor: pointer; text-align: left; transition: all .15s;
  }
  .tab-btn.active { border-color: var(--primary); box-shadow: 0 4px 12px rgba(0,0,0,0.06); }
  .tab-name { font-size: 14px; font-weight: 600; color: var(--text-1); }
  .tab-sub { font-size: 12px; color: var(--text-3); margin-top: 2px; }
  .pill {
    padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 600;
    background: var(--fill); color: var(--text-2); white-space: nowrap;
  }
  .pill.on { background: var(--ok-bg); color: var(--ok); }
  .guide {
    background: var(--fill); border-radius: 10px; padding: 13px 15px; margin-bottom: 16px;
  }
  .guide-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
  .guide-title { font-size: 13px; font-weight: 600; }
  .guide ol { margin: 0; padding-left: 18px; font-size: 12.5px; color: var(--text-2); }
  .guide li { margin-bottom: 3px; }
  .link-btn { font-size: 12px; font-weight: 600; color: var(--accent); text-decoration: none; }
  .link-btn:hover { text-decoration: underline; }
  .form-row-2 { display: grid; grid-template-columns: 1.4fr 1fr; gap: 12px; }
  .field { margin-bottom: 14px; }
  .field label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 5px; }
  input[type="text"], input[type="password"], input[type="email"], select {
    width: 100%; padding: 9px 12px; border-radius: 8px; border: 1px solid var(--border);
    font-size: 13.5px; outline: none; transition: border-color .15s; background: #fff;
  }
  input:focus, select:focus { border-color: var(--accent); }
  .perm-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .perm-item {
    border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; cursor: pointer;
    display: flex; gap: 8px; align-items: flex-start;
  }
  .perm-item.selected { border-color: var(--accent); background: var(--accent-bg); }
  .perm-title { font-size: 13px; font-weight: 600; }
  .perm-desc { font-size: 11.5px; color: var(--text-2); margin-top: 2px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; align-items: center; justify-content: space-between; }
  .actions-left { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  button.btn {
    padding: 9px 16px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--card); font-size: 13px; font-weight: 600; cursor: pointer;
  }
  button.btn-sm { padding: 5px 10px; font-size: 12px; border-radius: 6px; }
  button.btn-primary { background: var(--primary); color: #fff; border-color: var(--primary); }
  button.btn-primary:hover { background: var(--primary-hover); }
  button.btn-danger { color: var(--danger); border-color: #fecaca; background: var(--danger-bg); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .toast-stack {
    position: fixed; top: 18px; left: 50%; transform: translateX(-50%);
    z-index: 2000; display: flex; flex-direction: column; align-items: center; gap: 8px;
    pointer-events: none; max-width: calc(100vw - 32px);
  }
  .toast-item {
    pointer-events: auto; display: inline-flex; align-items: center; gap: 8px;
    padding: 10px 16px; border-radius: 10px; background: #ffffff; color: var(--text-1);
    border: 1px solid rgba(15, 23, 42, 0.08);
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.12), 0 2px 6px rgba(15, 23, 42, 0.06);
    font-size: 13px; line-height: 1.45; max-width: 560px;
    opacity: 0; transform: translateY(-8px);
    transition: opacity 180ms ease, transform 180ms ease;
  }
  .toast-item.show { opacity: 1; transform: translateY(0); }
  .toast-item.hide { opacity: 0; transform: translateY(-6px); }
  .toast-body { display: inline-flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .prompts-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 10px; }
  .prompt-chip {
    padding: 10px 12px; border-radius: 9px; background: var(--fill); font-size: 12.5px;
    color: var(--text-1); cursor: pointer; border: 1px solid transparent;
  }
  .prompt-chip:hover { border-color: var(--accent); background: var(--accent-bg); }

  /* ── Bound Accounts Modal ─────────────────────────────────────────── */
  .modal-mask {
    position: fixed; inset: 0; background: rgba(15, 23, 42, 0.45);
    backdrop-filter: blur(3px); z-index: 1000;
    display: none; align-items: center; justify-content: center; padding: 16px;
  }
  .modal-mask.open { display: flex; }
  .modal-dialog {
    width: 100%; max-width: 960px; max-height: 86vh;
    background: var(--card); border-radius: 16px; border: 1px solid var(--border);
    box-shadow: 0 20px 50px rgba(15, 23, 42, 0.18);
    display: flex; flex-direction: column; overflow: hidden;
  }
  .modal-header {
    padding: 15px 20px; border-bottom: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
  }
  .modal-title { font-size: 16px; font-weight: 700; margin: 0; }
  .modal-close {
    width: 30px; height: 30px; border-radius: 8px; border: none;
    background: transparent; font-size: 18px; color: var(--text-2); cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .modal-close:hover { background: var(--fill); color: var(--text-1); }
  .modal-toolbar {
    padding: 12px 20px; border-bottom: 1px solid var(--border); background: #fafbfc;
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
  }
  .toolbar-left { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .toolbar-right { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .filter-select {
    width: auto !important; min-width: 126px; height: 32px;
    padding: 4px 10px !important; font-size: 12.5px !important;
    border-radius: 8px !important; color: var(--text-1); background: #fff; cursor: pointer;
  }
  .modal-search { width: 240px !important; max-width: 100%; height: 32px; padding: 5px 11px !important; font-size: 12.5px !important; }
  .modal-body { padding: 0; overflow-y: auto; flex: 1; min-height: 240px; }
  .modal-body-padded { padding: 16px 20px; overflow-y: auto; flex: 1; }
  .table-wrap { width: 100%; overflow-x: auto; }
  table.acc-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  table.acc-table thead th {
    position: sticky; top: 0; z-index: 2; background: #f8fafc;
    text-align: left; font-size: 12px; font-weight: 600; color: var(--text-2);
    padding: 10px 12px; border-bottom: 1px solid var(--border); white-space: nowrap;
  }
  table.acc-table tbody td {
    padding: 10px 12px; border-bottom: 1px solid #f1f3f7; vertical-align: middle;
  }
  table.acc-table tbody tr:hover td { background: #fafbfd; }
  table.acc-table tbody tr.disabled td { opacity: 0.62; background: #fafbfc; }
  table.acc-table th:first-child, table.acc-table td:first-child { padding-left: 20px; width: 38px; }
  table.acc-table th:last-child, table.acc-table td:last-child { padding-right: 20px; text-align: right; }
  .cell-check { width: 15px; height: 15px; accent-color: var(--primary); cursor: pointer; }
  .prov-tag {
    display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; color: #fff;
  }
  .prov-163 { background: #d4282d; }
  .prov-gmail { background: #ea4335; }
  .prov-outlook { background: #0078d4; }
  .email-cell { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .acc-email { font-size: 13px; font-weight: 600; color: var(--text-1); word-break: break-all; }
  .remark-text { color: var(--text-2); max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; vertical-align: middle; }
  .acc-remark {
    padding: 1px 7px; border-radius: 5px; font-size: 11px; background: var(--fill); color: var(--text-2);
  }
  .acc-default {
    padding: 1px 7px; border-radius: 5px; font-size: 11px; font-weight: 600;
    background: var(--accent-bg); color: var(--accent);
  }
  .row-actions { display: inline-flex; align-items: center; justify-content: flex-end; gap: 5px; white-space: nowrap; }
  .acc-perm-select {
    width: auto !important; padding: 3px 7px !important; font-size: 12px !important;
    border-radius: 6px !important; height: 28px;
  }
  .empty-box {
    text-align: center; padding: 48px 16px; color: var(--text-3); font-size: 13px;
  }
  .modal-footer {
    padding: 11px 20px; border-top: 1px solid var(--border); background: #fff;
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    font-size: 12px; color: var(--text-3);
  }
  .batch-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; color: var(--text-2); font-size: 12.5px; }
  .pager-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-variant-numeric: tabular-nums; margin-left: auto; }
  .pager-size { width: auto !important; height: 28px; padding: 2px 7px !important; font-size: 12px !important; border-radius: 6px !important; }
  .pager-btn {
    min-width: 28px; height: 28px; padding: 0 8px; border-radius: 6px;
    border: 1px solid var(--border); background: #fff; color: var(--text-2);
    font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .pager-btn.active { background: var(--primary); color: #fff; border-color: var(--primary); }
  .pager-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .dropzone {
    border: 1.5px dashed #cbd5e1; border-radius: 12px; padding: 18px 16px;
    text-align: center; background: #f8fafc; cursor: pointer; transition: border-color .15s, background-color .15s;
    margin-bottom: 14px;
  }
  .dropzone:hover, .dropzone.dragover { border-color: var(--accent); background: var(--accent-bg); }
  .dropzone-title { font-size: 13.5px; font-weight: 600; color: var(--text-1); margin-bottom: 4px; }
  .dropzone-sub { font-size: 12px; color: var(--text-3); }
  .import-textarea {
    width: 100%; min-height: 110px; padding: 10px 12px; border-radius: 8px;
    border: 1px solid var(--border); font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px; line-height: 1.5; resize: vertical; outline: none;
  }
  .import-textarea:focus { border-color: var(--accent); }
  .import-opt { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--text-2); margin-top: 10px; cursor: pointer; }
  .import-failures {
    margin-top: 12px; max-height: 130px; overflow-y: auto; border-radius: 8px;
    background: var(--danger-bg); border: 1px solid #fecaca; padding: 8px 12px;
    font-size: 12px; color: var(--danger); line-height: 1.55;
  }

  @media (max-width: 680px) {
    .tabs, .perm-grid, .prompts-grid, .form-row-2 { grid-template-columns: 1fr; }
    .modal-search { width: 100%; }
  }
</style>
</head>
<body>
<div class="toast-stack" id="toastStack" aria-live="polite"></div>
<div class="wrap">
  <div class="hero">
    <div>
      <h1>个人邮箱配置</h1>
      <p>支持同时绑定多个个人邮箱，保存后立即生效，无需重启对话。</p>
    </div>
    <div class="hero-right">
      <button class="accounts-trigger" onclick="openAccountsModal('all')">
        ${ICON_MAIL}
        <span>已绑定邮箱</span>
        <span class="accounts-count" id="headerAccCount">0</span>
      </button>
      <button class="proxy-trigger" onclick="openImportModal()">
        ${ICON_UPLOAD}
        <span>表格批量导入</span>
      </button>
      <button class="proxy-trigger" id="proxyTriggerBtn" onclick="openProxyModal()">
        ${ICON_GLOBE}
        <span>代理设置</span>
        <span class="proxy-dot" id="proxyActiveDot"></span>
      </button>
      <span class="badge-vault inline-title">${ICON_SHIELD_LOCK}<span>本机加密存储</span></span>
    </div>
  </div>

  <div class="tabs">
    ${
      show163
        ? `<button class="tab-btn active" id="tab-163" onclick="selectTab('163')">
      <div>
        <div class="tab-name">添加网易 163 邮箱</div>
        <div class="tab-sub">支持 163 / 126 / yeah.net</div>
      </div>
      <span class="pill" id="pill-163" onclick="onPillClick(event, '163')">未绑定</span>
    </button>`
        : ''
    }
    ${
      showGmail
        ? `<button class="tab-btn" id="tab-gmail" onclick="selectTab('gmail')">
      <div>
        <div class="tab-name">添加个人 Gmail</div>
        <div class="tab-sub">Google 应用专用密码</div>
      </div>
      <span class="pill" id="pill-gmail" onclick="onPillClick(event, 'gmail')">未绑定</span>
    </button>`
        : ''
    }
    ${
      showOutlook
        ? `<button class="tab-btn" id="tab-outlook" onclick="selectTab('outlook')">
      <div>
        <div class="tab-name">添加个人 Outlook</div>
        <div class="tab-sub">微软官方 OAuth 2.0</div>
      </div>
      <span class="pill" id="pill-outlook" onclick="onPillClick(event, 'outlook')">未绑定</span>
    </button>`
        : ''
    }
  </div>

  <div class="card">
    <div id="panelBody"></div>
  </div>

  <div class="card">
    <div class="inline-title" style="font-size:14px;font-weight:700;">${ICON_SPARK}<span>连接成功后，回对话框可以直接这样问 AI（点击即可复制）：</span></div>
    <div class="prompts-grid">
      <div class="prompt-chip" onclick="copyPrompt(this)">帮我看看默认邮箱收件箱里最近 5 封未读邮件并总结重点</div>
      <div class="prompt-chip" onclick="copyPrompt(this)">搜索发件人或主题包含“报价”的邮件，并下载里面的附件</div>
      <div class="prompt-chip" onclick="copyPrompt(this)">针对最新一封询盘邮件，帮我起草一封礼貌的回复存入草稿箱</div>
      <div class="prompt-chip" onclick="copyPrompt(this)">列出我当前已绑定的全部邮箱和各个文件夹的未读邮件数</div>
    </div>
  </div>
</div>

<!-- 已绑定邮箱集中管理弹窗（表格 + 分页 + 批量操作） -->
<div class="modal-mask" id="accountsModalMask" onclick="onMaskClick(event)">
  <div class="modal-dialog" role="dialog" aria-modal="true">
    <div class="modal-header">
      <h3 class="modal-title inline-title">${ICON_MAIL}<span>已绑定邮箱管理</span></h3>
      <button class="modal-close" onclick="closeAccountsModal()" aria-label="关闭">×</button>
    </div>
    <div class="modal-toolbar">
      <div class="toolbar-left">
        <select class="filter-select" id="modalFilterSelect" onchange="setModalFilter(this.value)" aria-label="按邮箱平台筛选"></select>
        <input class="modal-search" id="modalSearchInput" type="text" placeholder="搜索邮箱地址或备注..." oninput="onModalSearchInput()" />
      </div>
      <div class="toolbar-right">
        <button class="btn btn-sm inline-title" onclick="openImportModal()">${ICON_UPLOAD}<span>表格导入</span></button>
      </div>
    </div>
    <div class="modal-body">
      <div class="table-wrap" id="modalAccList"></div>
    </div>
    <div class="modal-footer">
      <div class="batch-bar" id="batchActionsBar" style="display:none;">
        <span id="batchSelectedCount">已选 0 项</span>
        <button class="btn btn-sm" onclick="batchToggleSelected(false)">批量停用</button>
        <button class="btn btn-sm" onclick="batchToggleSelected(true)">批量启用</button>
        <button class="btn btn-sm btn-danger" onclick="batchRemoveSelected()">批量移除</button>
      </div>
      <div class="pager-bar" id="modalPagerBar"></div>
    </div>
  </div>
</div>

<!-- 表格批量导入弹窗（支持 .xlsx / .csv 上传） -->
<div class="modal-mask" id="importModalMask" style="z-index:1100;" onclick="onImportMaskClick(event)">
  <div class="modal-dialog" style="max-width:540px;" role="dialog" aria-modal="true">
    <div class="modal-header">
      <h3 class="modal-title inline-title">${ICON_UPLOAD}<span>表格批量导入邮箱</span></h3>
      <button class="modal-close" onclick="closeImportModal()" aria-label="关闭">×</button>
    </div>
    <div class="modal-body-padded">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;">
        <span style="font-size:12.5px;color:var(--text-2);">支持 Excel (.xlsx) 或 CSV，模板中「发信权限」已内置下拉选择</span>
        <button type="button" class="btn btn-sm inline-title" style="flex-shrink:0;" onclick="downloadImportTemplate()">${ICON_DOWNLOAD}<span>下载模板 (.xlsx)</span></button>
      </div>
      <div class="dropzone" id="importDropzone" style="padding:28px 16px;" onclick="document.getElementById('importFileInput').click()" ondragover="onImportDragOver(event)" ondragleave="onImportDragLeave(event)" ondrop="onImportDrop(event)">
        <div class="dropzone-title inline-title" style="justify-content:center;">${ICON_UPLOAD}<span id="importFileLabel">点击选择或拖拽上传 Excel (.xlsx) / CSV 文件</span></div>
        <div class="dropzone-sub">自动识别网易 163 / 126 / yeah.net 与 Gmail 邮箱，单文件最大 3 MB</div>
        <input id="importFileInput" type="file" accept=".xlsx,.csv" style="display:none;" onchange="onImportFileSelected(event)" />
      </div>
      <label class="import-opt">
        <input id="importVerifyCheck" type="checkbox" class="cell-check" />
        <span>导入前逐个验证邮箱连接（账号较多时建议取消勾选，导入后再按需测试）</span>
      </label>
      <div id="importFailureBox" class="import-failures" style="display:none;"></div>
    </div>
    <div class="modal-footer">
      <span style="color:var(--text-3);">重复邮箱将自动更新其授权码与备注</span>
      <div style="display:flex;gap:8px;">
        <button class="btn btn-sm" onclick="closeImportModal()">取消</button>
        <button class="btn btn-sm btn-primary" id="importSubmitBtn" onclick="submitBatchImport()">开始导入</button>
      </div>
    </div>
  </div>
</div>

<!-- 网络代理设置弹窗（高级选项） -->
<div class="modal-mask" id="proxyModalMask" onclick="onProxyMaskClick(event)">
  <div class="modal-dialog" style="max-width:520px;" role="dialog" aria-modal="true">
    <div class="modal-header">
      <h3 class="modal-title inline-title">${ICON_GLOBE}<span>网络代理设置（高级）</span></h3>
      <button class="modal-close" onclick="closeProxyModal()" aria-label="关闭">×</button>
    </div>
    <div class="modal-body-padded" style="min-height:auto;">
      <div class="proxy-status-box" id="proxyStatusBox">正在检测系统代理状态...</div>
      <div class="field" style="margin-bottom:6px;">
        <label for="proxyInput">手动指定本地代理地址（可选，留空自动识别）</label>
        <input id="proxyInput" type="text" placeholder="例如 http://127.0.0.1:7890 或 http://127.0.0.1:10809" />
      </div>
      <div class="hint">仅用于连接 Gmail 等海外邮箱；网易 163 / 126 / yeah.net 始终自动直连，不受代理影响。</div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-sm" id="clearProxyBtn" onclick="clearProxy()">恢复自动检测</button>
      <div style="display:flex;gap:8px;">
        <button class="btn btn-sm" onclick="closeProxyModal()">取消</button>
        <button class="btn btn-sm btn-primary" id="saveProxyBtn" onclick="saveProxy()">保存代理</button>
      </div>
    </div>
  </div>
</div>

<!-- 通用二次确认弹窗（兼容沙箱 iframe） -->
<div class="modal-mask" id="confirmModalMask" style="z-index:120;">
  <div class="modal-dialog" style="max-width:420px;" role="dialog" aria-modal="true">
    <div class="modal-header">
      <h3 class="modal-title" id="confirmModalTitle">确认操作</h3>
      <button class="modal-close" onclick="resolveConfirmModal(false)" aria-label="关闭">×</button>
    </div>
    <div class="modal-body-padded" style="min-height:auto;font-size:13.5px;color:var(--text-2);" id="confirmModalMessage"></div>
    <div class="modal-footer" style="justify-content:flex-end;">
      <div style="display:flex;gap:8px;">
        <button class="btn btn-sm" onclick="resolveConfirmModal(false)">取消</button>
        <button class="btn btn-sm btn-danger" id="confirmModalOkBtn" onclick="resolveConfirmModal(true)">确认移除</button>
      </div>
    </div>
  </div>
</div>

<script>
  const TOKEN = ${JSON.stringify(token)};
  const ENABLED_PROVIDERS = ${JSON.stringify(enabledProviders)};
  const IS_MCP_APP = Boolean(window.openai && typeof window.openai.callTool === 'function');
  if (IS_MCP_APP) {
    document.documentElement.classList.add('mcp-app');
  }
  function syncHostTheme(theme) {
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.setAttribute('data-theme', theme);
    }
  }
  if (window.openai && window.openai.theme) {
    syncHostTheme(window.openai.theme);
  }
  const initParams = new URLSearchParams(location.search);
  let currentTab =
    (window.openai && window.openai.toolInput && window.openai.toolInput.provider) ||
    initParams.get('provider') ||
    ENABLED_PROVIDERS[0] ||
    '163';
  if (!ENABLED_PROVIDERS.includes(currentTab)) currentTab = ENABLED_PROVIDERS[0] || '163';
  let state = null;
  let draftPerm = 'read_and_draft';
  let modalFilter = 'all';
  let pendingConfirmResolver = null;

  function askConfirm(message, title = '确认移除') {
    const mask = document.getElementById('confirmModalMask');
    const titleEl = document.getElementById('confirmModalTitle');
    const msgEl = document.getElementById('confirmModalMessage');
    if (!mask || !msgEl) return Promise.resolve(true);
    if (titleEl) titleEl.textContent = title;
    msgEl.textContent = message;
    mask.classList.add('open');
    return new Promise((resolve) => {
      pendingConfirmResolver = resolve;
    });
  }

  function resolveConfirmModal(confirmed) {
    const mask = document.getElementById('confirmModalMask');
    if (mask) mask.classList.remove('open');
    const resolver = pendingConfirmResolver;
    pendingConfirmResolver = null;
    if (resolver) resolver(Boolean(confirmed));
  }

  window.addEventListener('openai:set_globals', (event) => {
    const globals = (event && event.detail && event.detail.globals) || {};
    if (globals.theme) syncHostTheme(globals.theme);
    if (globals.toolInput && typeof globals.toolInput === 'object') {
      const p = globals.toolInput.provider;
      if (p && ENABLED_PROVIDERS.includes(p)) {
        currentTab = p;
        if (state) render();
      }
      if (globals.toolInput.open_accounts_modal === true && state) {
        openAccountsModal('all');
      }
    }
  });

  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape') return;
      const confirmMask = document.getElementById('confirmModalMask');
      if (confirmMask && confirmMask.classList.contains('open')) {
        event.preventDefault();
        event.stopPropagation();
        resolveConfirmModal(false);
        return;
      }
      const importMask = document.getElementById('importModalMask');
      if (importMask && importMask.classList.contains('open')) {
        event.preventDefault();
        event.stopPropagation();
        closeImportModal();
        return;
      }
      const accountsMask = document.getElementById('accountsModalMask');
      if (accountsMask && accountsMask.classList.contains('open')) {
        event.preventDefault();
        event.stopPropagation();
        closeAccountsModal();
        return;
      }
      const proxyMask = document.getElementById('proxyModalMask');
      if (proxyMask && proxyMask.classList.contains('open')) {
        event.preventDefault();
        event.stopPropagation();
        closeProxyModal();
        return;
      }
      if (window.openai && typeof window.openai.requestClose === 'function') {
        event.preventDefault();
        window.openai.requestClose();
      }
    },
    true
  );

  document.addEventListener('click', (event) => {
    const anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (
      (href.startsWith('http://') || href.startsWith('https://')) &&
      window.openai &&
      typeof window.openai.openExternal === 'function'
    ) {
      event.preventDefault();
      window.openai.openExternal(href);
    }
  });

  async function api(path, method = 'GET', body) {
    if (window.openai && typeof window.openai.callTool === 'function') {
      const toolRes = await window.openai.callTool('email_console_dispatch', {
        path,
        method,
        body: body || {},
      });
      const textItem = Array.isArray(toolRes && toolRes.content)
        ? toolRes.content.find((item) => item && item.type === 'text' && typeof item.text === 'string')
        : null;
      const json = (toolRes && toolRes.structuredContent) || (textItem ? JSON.parse(textItem.text) : null);
      if (!json || !json.ok || (toolRes && toolRes.isError)) {
        throw new Error((json && json.error) || (textItem && textItem.text) || '请求失败');
      }
      return json;
    }
    const res = await fetch(path, {
      method,
      headers: {
        'X-Wizard-Token': TOKEN,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || '请求失败');
    return json;
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }

  const TOAST_ICONS = {
    ok: ${JSON.stringify(ICON_TOAST_OK)},
    error: ${JSON.stringify(ICON_TOAST_ERR)},
    info: ${JSON.stringify(ICON_TOAST_INFO)},
  };

  function showMsg(type, htmlContent) {
    if (!htmlContent) return;
    const stack = document.getElementById('toastStack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = 'toast-item';
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    const icon = TOAST_ICONS[type] || TOAST_ICONS.info;
    el.innerHTML = icon + '<div class="toast-body">' + htmlContent + '</div>';
    stack.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    const duration = type === 'error' ? 4500 : 2800;
    setTimeout(() => {
      el.classList.remove('show');
      el.classList.add('hide');
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  function selectTab(tab) {
    currentTab = tab;
    showMsg('', '');
    render();
  }

  function onPillClick(e, provider) {
    if (state && state.providerCounts[provider] > 0) {
      e.stopPropagation();
      openAccountsModal(provider);
    }
  }

  function setPerm(mode) {
    draftPerm = mode;
    const items = document.querySelectorAll('#panelBody .perm-item');
    items.forEach((el, idx) => {
      const active = (idx === 0 && mode === 'read_and_draft') || (idx === 1 && mode === 'allow_send');
      el.classList.toggle('selected', active);
      const radio = el.querySelector('input[type="radio"]');
      if (radio) radio.checked = active;
    });
  }

  async function loadStatus() {
    const res = await api('/api/status');
    state = res.data;
    const proxyInput = document.getElementById('proxyInput');
    if (proxyInput) proxyInput.value = state.manualProxyUrl || '';
    render();
    if (
      initParams.get('modal') === 'accounts' ||
      (window.openai && window.openai.toolInput && window.openai.toolInput.open_accounts_modal === true)
    ) {
      initParams.delete('modal');
      openAccountsModal('all');
    }
  }

  function renderHeaderAndTabs() {
    if (!state) return;
    const countBadge = document.getElementById('headerAccCount');
    countBadge.textContent = String(state.totalConnected || 0);
    countBadge.classList.toggle('has', (state.totalConnected || 0) > 0);
    const proxyDot = document.getElementById('proxyActiveDot');
    if (proxyDot) proxyDot.classList.toggle('on', Boolean(state.proxyUrl));
    renderProxyStatusBox();

    for (const id of ENABLED_PROVIDERS) {
      const tab = document.getElementById('tab-' + id);
      const pill = document.getElementById('pill-' + id);
      if (!tab || !pill) continue;
      tab.classList.toggle('active', currentTab === id);
      const cnt = state.providerCounts?.[id] || 0;
      if (cnt > 0) {
        pill.textContent = '已绑 ' + cnt;
        pill.className = 'pill on';
        pill.title = '点击查看管理已绑定的邮箱';
      } else {
        pill.textContent = '未绑定';
        pill.className = 'pill';
        pill.title = '';
      }
    }
  }

  function render() {
    if (!state) return;
    renderHeaderAndTabs();
    renderPanel();
    if (document.getElementById('accountsModalMask').classList.contains('open')) {
      renderAccountsModalList();
    }
  }

  function renderPermSelector() {
    return \`
      <div class="field">
        <label>新绑定邮箱默认操作权限（绑定后也可在右上角「已绑定邮箱」弹窗随时修改）</label>
        <div class="perm-grid">
          <div class="perm-item \${draftPerm === 'read_and_draft' ? 'selected' : ''}" onclick="setPerm('read_and_draft')">
            <input type="radio" \${draftPerm === 'read_and_draft' ? 'checked' : ''} />
            <div>
              <div class="perm-title">读取与创建草稿（推荐）</div>
              <div class="perm-desc">允许检索阅读邮件、下载附件并把拟好的邮件存入草稿箱，禁止 AI 直接对外发信。</div>
            </div>
          </div>
          <div class="perm-item \${draftPerm === 'allow_send' ? 'selected' : ''}" onclick="setPerm('allow_send')">
            <input type="radio" \${draftPerm === 'allow_send' ? 'checked' : ''} />
            <div>
              <div class="perm-title">允许直接发送与回复邮件</div>
              <div class="perm-desc">除读取与存草稿外，允许 AI 直接代发邮件或回复收件。</div>
            </div>
          </div>
        </div>
      </div>
    \`;
  }

  function renderManageLinkIfAny(provider) {
    const cnt = state?.providerCounts?.[provider] || 0;
    if (cnt === 0) return '<span></span>';
    return \`<button class="btn" type="button" onclick="openAccountsModal('\${provider}')">查看已绑定的 \${cnt} 个账号</button>\`;
  }

  function renderPanel() {
    const root = document.getElementById('panelBody');

    if (currentTab === '163') {
      root.innerHTML = \`
        <div class="guide">
          <div class="guide-top">
            <span class="guide-title inline-title">${ICON_BOOK}<span>网易 163 / 126 / yeah.net 授权码获取步骤</span></span>
            <a class="link-btn" href="https://mail.163.com/" target="_blank" rel="noreferrer">打开 163 邮箱网页版 ↗</a>
          </div>
          <ol>
            <li>登录网页版邮箱，点击顶部 <strong>「设置 → POP3/SMTP/IMAP」</strong>。</li>
            <li>找到 <strong>「IMAP/SMTP 服务」</strong> 点击开启，按提示生成 16 位 <strong>「新增授权密码」</strong>。</li>
            <li>将邮箱地址与 16 位客户端授权码填入下方即可（支持连续添加多个网易邮箱账号）。</li>
          </ol>
        </div>
        <div class="form-row-2">
          <div class="field">
            <label>个人邮箱地址</label>
            <input id="emailInput" type="email" placeholder="yourname@163.com（支持 163 / 126 / yeah.net）" />
          </div>
          <div class="field">
            <label>备注名称（可选，多邮箱易区分）</label>
            <input id="remarkInput" type="text" placeholder="例如：主邮箱 / 供应商采购号" />
          </div>
        </div>
        <div class="field">
          <label>16 位客户端授权码</label>
          <input id="codeInput" type="password" placeholder="请输入 16 位网易客户端授权码（非网页登录密码）" />
        </div>
        \${renderPermSelector()}
        <div class="actions">
          <div class="actions-left">
            <button class="btn btn-primary" id="submitBtn" onclick="submitImap('163')">验证并添加 163 邮箱</button>
          </div>
          \${renderManageLinkIfAny('163')}
        </div>
      \`;
      return;
    }

    if (currentTab === 'gmail') {
      root.innerHTML = \`
        <div class="guide">
          <div class="guide-top">
            <span class="guide-title inline-title">${ICON_BOOK}<span>个人 Gmail 应用专用密码获取步骤</span></span>
            <a class="link-btn" href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">打开 Google 应用专用密码页 ↗</a>
          </div>
          <ol>
            <li>确认您的个人 Google 账号已开启 <strong>「两步验证（2-Step Verification）」</strong>。</li>
            <li>点击右上角链接进入「应用专用密码」，输入名称（如 <code>wenmai</code>）点创建，复制 16 位密码。</li>
            <li>如已开启本机代理工具会自动识别；若仍连接失败，可点右上角 <strong>「代理设置」</strong> 手动指定。</li>
          </ol>
        </div>
        <div class="form-row-2">
          <div class="field">
            <label>个人 Gmail 地址</label>
            <input id="emailInput" type="email" placeholder="yourname@gmail.com" />
          </div>
          <div class="field">
            <label>备注名称（可选，多店铺易区分）</label>
            <input id="remarkInput" type="text" placeholder="例如：美区店铺A / 客服邮箱" />
          </div>
        </div>
        <div class="field">
          <label>16 位 Google 应用专用密码</label>
          <input id="codeInput" type="password" placeholder="请输入 16 位 Google 应用专用密码（含空格也可自动识别）" />
        </div>
        \${renderPermSelector()}
        <div class="actions">
          <div class="actions-left">
            <button class="btn btn-primary" id="submitBtn" onclick="submitImap('gmail')">验证并添加 Gmail</button>
          </div>
          \${renderManageLinkIfAny('gmail')}
        </div>
      \`;
      return;
    }

    root.innerHTML = \`
      <div class="guide">
        <div class="guide-top">
          <span class="guide-title inline-title">${ICON_BOOK}<span>个人 Outlook / Hotmail 官方 OAuth 2.0 授权步骤</span></span>
          <a class="link-btn" href="https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade" target="_blank" rel="noreferrer">打开 Azure 应用注册 ↗</a>
        </div>
        <ol>
          <li>微软已彻底停用个人 Outlook 密码直连 IMAP，必须使用微软官方 OAuth 2.0 授权。</li>
          <li>在 Azure「应用注册 → 新注册」创建支持 <strong>「个人 Microsoft 账号」</strong> 的应用，平台选 <strong>「移动和桌面应用程序」</strong> 并添加回调地址 <code>http://localhost</code>，复制 <strong>Application (client) ID</strong>。</li>
          <li>填入下方 Client ID 并点击「前往浏览器添加 Outlook」，登录 <code>@outlook.com</code> / <code>@hotmail.com</code> 点允许即可自动绑定。</li>
        </ol>
      </div>
      <div class="form-row-2">
        <div class="field">
          <label>应用程序（客户端）ID (Application Client ID)</label>
          <input id="clientIdInput" type="text" value="\${escapeHtml(state.defaultOutlookClientId || '')}" placeholder="00000000-0000-0000-0000-000000000000" />
        </div>
        <div class="field">
          <label>备注名称（可选）</label>
          <input id="remarkInput" type="text" placeholder="例如：欧洲站买家邮箱" />
        </div>
      </div>
      \${renderPermSelector()}
      \${state.outlookAuthorizationUrl ? \`<div class="msg ok" style="display:block;">等待浏览器完成微软登录，若未弹出请 <a href="\${escapeHtml(state.outlookAuthorizationUrl)}" target="_blank" rel="noreferrer">点击此处打开微软授权页 ↗</a></div>\` : ''}
      <div class="actions">
        <div class="actions-left">
          <button class="btn btn-primary" id="submitBtn" onclick="submitOutlook()">前往浏览器添加 Outlook</button>
          <button class="btn" onclick="loadStatus()">刷新状态</button>
        </div>
        \${renderManageLinkIfAny('outlook')}
      </div>
    \`;
  }

  /* ── Modal Logic ─────────────────────────────────────────────────── */

  let modalPage = 1;
  let modalPageSize = 10;
  let selectedIds = new Set();
  let pendingImportFile = null;

  function openAccountsModal(filter = 'all') {
    modalFilter = filter;
    modalPage = 1;
    selectedIds = new Set();
    document.getElementById('modalSearchInput').value = '';
    document.getElementById('accountsModalMask').classList.add('open');
    renderAccountsModalList();
  }

  function closeAccountsModal() {
    document.getElementById('accountsModalMask').classList.remove('open');
  }

  function onMaskClick(e) {
    if (e.target.id === 'accountsModalMask') closeAccountsModal();
  }

  const IMPORT_TEMPLATE_XLSX_B64 = ${JSON.stringify(buildBatchImportTemplateXlsx().toString('base64'))};

  async function downloadImportTemplate() {
    if (window.openai && typeof window.openai.callTool === 'function') {
      try {
        const res = await api('/api/save-import-template', 'POST', {});
        showMsg(
          'ok',
          '<span>已将 Excel 模板保存至：' +
            escapeHtml(res.savedPath || '~/Downloads/email-import-template.xlsx') +
            '</span>'
        );
      } catch (e) {
        showMsg('error', '保存模板失败：' + escapeHtml(e.message));
      }
      return;
    }
    const binary = atob(IMPORT_TEMPLATE_XLSX_B64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'email-import-template.xlsx';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showMsg('ok', '<span>已下载 Excel 模板 email-import-template.xlsx（发信权限支持下拉选择）</span>');
  }

  function openImportModal() {
    pendingImportFile = null;
    document.getElementById('importFileInput').value = '';
    document.getElementById('importFileLabel').textContent = '点击选择或拖拽上传 Excel (.xlsx) / CSV 文件';
    document.getElementById('importVerifyCheck').checked = false;
    const failBox = document.getElementById('importFailureBox');
    failBox.style.display = 'none';
    failBox.innerHTML = '';
    document.getElementById('importModalMask').classList.add('open');
  }

  function closeImportModal() {
    document.getElementById('importModalMask').classList.remove('open');
  }

  function onImportMaskClick(e) {
    if (e.target.id === 'importModalMask') closeImportModal();
  }

  function onImportDragOver(e) {
    e.preventDefault();
    document.getElementById('importDropzone').classList.add('dragover');
  }

  function onImportDragLeave() {
    document.getElementById('importDropzone').classList.remove('dragover');
  }

  function loadSelectedFile(file) {
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) {
      showMsg('error', '<span>文件不能超过 3 MB，请分批导入。</span>');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : '';
      pendingImportFile = { name: file.name, base64 };
      document.getElementById('importFileLabel').textContent = '已选择文件：' + file.name + ' (' + Math.max(1, Math.round(file.size / 1024)) + ' KB)';
    };
    reader.readAsDataURL(file);
  }

  function onImportFileSelected(e) {
    loadSelectedFile(e.target.files?.[0]);
  }

  function onImportDrop(e) {
    e.preventDefault();
    document.getElementById('importDropzone').classList.remove('dragover');
    loadSelectedFile(e.dataTransfer?.files?.[0]);
  }

  function renderProxyStatusBox() {
    const box = document.getElementById('proxyStatusBox');
    if (!box || !state) return;
    if (state.manualProxyUrl) {
      box.innerHTML = '当前已手动指定代理：<strong>' + escapeHtml(state.manualProxyUrl) + '</strong>，清空后将恢复自动识别。';
    } else if (state.detectedSystemProxy) {
      box.innerHTML = '已自动识别本机系统代理：<strong>' + escapeHtml(state.detectedSystemProxy) + '</strong>';
    } else if (state.proxyUrl) {
      box.innerHTML = '已自动识别本机系统代理：<strong>' + escapeHtml(state.proxyUrl) + '</strong>';
    } else {
      box.innerHTML = '当前未检测到本机系统代理（如当前网络可直接访问，无需填写）。';
    }
  }

  function openProxyModal() {
    const proxyInput = document.getElementById('proxyInput');
    if (proxyInput && state) proxyInput.value = state.manualProxyUrl || '';
    renderProxyStatusBox();
    document.getElementById('proxyModalMask').classList.add('open');
  }

  function closeProxyModal() {
    document.getElementById('proxyModalMask').classList.remove('open');
  }

  function onProxyMaskClick(e) {
    if (e.target.id === 'proxyModalMask') closeProxyModal();
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (document.getElementById('importModalMask').classList.contains('open')) {
        closeImportModal();
      } else {
        closeAccountsModal();
        closeProxyModal();
      }
    }
  });

  function setModalFilter(f) {
    modalFilter = f;
    modalPage = 1;
    renderAccountsModalList();
  }

  function onModalSearchInput() {
    modalPage = 1;
    renderAccountsModalList();
  }

  function setModalPage(p) {
    modalPage = p;
    renderAccountsModalList();
  }

  function setModalPageSize(size) {
    modalPageSize = Number(size) || 10;
    modalPage = 1;
    renderAccountsModalList();
  }

  function toggleRowSelection(id, checked) {
    if (checked) selectedIds.add(id);
    else selectedIds.delete(id);
    updateBatchRemoveButton();
  }

  function togglePageSelection(checked, pageIdsJson) {
    const pageIds = JSON.parse(pageIdsJson);
    for (const id of pageIds) {
      if (checked) selectedIds.add(id);
      else selectedIds.delete(id);
    }
    renderAccountsModalList();
  }

  function updateBatchRemoveButton() {
    const bar = document.getElementById('batchActionsBar');
    const countEl = document.getElementById('batchSelectedCount');
    if (!bar) return;
    if (selectedIds.size > 0) {
      bar.style.display = 'flex';
      if (countEl) countEl.textContent = '已选 ' + selectedIds.size + ' 项';
    } else {
      bar.style.display = 'none';
    }
  }

  function buildPageNumbers(current, total) {
    if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
    const pages = [1];
    if (current > 3) pages.push('...');
    for (let p = Math.max(2, current - 1); p <= Math.min(total - 1, current + 1); p += 1) pages.push(p);
    if (current < total - 2) pages.push('...');
    pages.push(total);
    return pages;
  }

  function renderAccountsModalList() {
    if (!state) return;
    const all = state.accounts || [];
    const existingIds = new Set(all.map((a) => a.id));
    for (const id of [...selectedIds]) {
      if (!existingIds.has(id)) selectedIds.delete(id);
    }
    updateBatchRemoveButton();

    const c163 = state.providerCounts?.['163'] || 0;
    const cGmail = state.providerCounts?.gmail || 0;
    const cOutlook = state.providerCounts?.outlook || 0;

    const filters = [['all', '全部平台 (' + all.length + ')']];
    if (ENABLED_PROVIDERS.includes('163') || c163 > 0) filters.push(['163', '网易 163 (' + c163 + ')']);
    if (ENABLED_PROVIDERS.includes('gmail') || cGmail > 0) filters.push(['gmail', 'Gmail (' + cGmail + ')']);
    if (ENABLED_PROVIDERS.includes('outlook') || cOutlook > 0) filters.push(['outlook', 'Outlook (' + cOutlook + ')']);
    const filterSelect = document.getElementById('modalFilterSelect');
    if (filterSelect) {
      filterSelect.innerHTML = filters
        .map(([k, label]) => \`<option value="\${k}" \${modalFilter === k ? 'selected' : ''}>\${label}</option>\`)
        .join('');
    }

    const q = (document.getElementById('modalSearchInput').value || '').trim().toLowerCase();
    const filtered = all.filter((acc) => {
      if (modalFilter !== 'all' && acc.provider !== modalFilter) return false;
      if (q && !acc.email.toLowerCase().includes(q) && !(acc.displayName || '').toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });

    const listEl = document.getElementById('modalAccList');
    const pagerEl = document.getElementById('modalPagerBar');
    if (filtered.length === 0) {
      listEl.innerHTML = \`<div class="empty-box">\${all.length === 0 ? '暂未绑定任何邮箱，可直接点击右上角「表格导入」批量添加，或在主页面逐个添加。' : '没有匹配筛选条件的已绑定邮箱。'}</div>\`;
      pagerEl.innerHTML = '<span>共 0 条</span>';
      return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / modalPageSize));
    if (modalPage > totalPages) modalPage = totalPages;
    const startIdx = (modalPage - 1) * modalPageSize;
    const pageRows = filtered.slice(startIdx, startIdx + modalPageSize);
    const pageIds = pageRows.map((a) => a.id);
    const allPageSelected = pageRows.length > 0 && pageIds.every((id) => selectedIds.has(id));
    const provLabels = { '163': '163', gmail: 'Gmail', outlook: 'Outlook' };

    listEl.innerHTML = \`
      <table class="acc-table">
        <thead>
          <tr>
            <th><input type="checkbox" class="cell-check" \${allPageSelected ? 'checked' : ''} onchange="togglePageSelection(this.checked, '\${escapeHtml(JSON.stringify(pageIds))}')" /></th>
            <th style="width:74px;">平台</th>
            <th>邮箱地址</th>
            <th style="width:155px;">备注名称</th>
            <th style="width:136px;">发信权限</th>
            <th style="width:220px;">操作</th>
          </tr>
        </thead>
        <tbody>
          \${pageRows.map((acc) => {
            const idAttr = escapeHtml(acc.id);
            const checked = selectedIds.has(acc.id);
            return \`
              <tr class="\${acc.enabled ? '' : 'disabled'}">
                <td><input type="checkbox" class="cell-check" \${checked ? 'checked' : ''} onchange="toggleRowSelection('\${idAttr}', this.checked)" /></td>
                <td><span class="prov-tag prov-\${acc.provider}">\${provLabels[acc.provider] || acc.provider}</span></td>
                <td>
                  <div class="email-cell">
                    <span class="acc-email">\${escapeHtml(acc.email)}</span>
                    \${acc.isDefault ? '<span class="acc-default">默认</span>' : ''}
                    \${!acc.enabled ? '<span class="acc-remark">已停用</span>' : ''}
                  </div>
                </td>
                <td><span class="remark-text" title="\${escapeHtml(acc.displayName || '')}">\${acc.displayName ? escapeHtml(acc.displayName) : '—'}</span></td>
                <td>
                  <select class="acc-perm-select" onchange="changeAccPerm('\${idAttr}', this.value)">
                    <option value="read_and_draft" \${acc.permissionMode === 'read_and_draft' ? 'selected' : ''}>仅读取与草稿</option>
                    <option value="allow_send" \${acc.permissionMode === 'allow_send' ? 'selected' : ''}>允许直接发信</option>
                  </select>
                </td>
                <td>
                  <div class="row-actions">
                    \${!acc.isDefault ? \`<button class="btn btn-sm" onclick="makeAccDefault('\${idAttr}')">设为默认</button>\` : ''}
                    <button class="btn btn-sm" onclick="testConn('\${idAttr}')">测试</button>
                    <button class="btn btn-sm" onclick="toggleConn('\${idAttr}', \${!acc.enabled})">\${acc.enabled ? '停用' : '启用'}</button>
                    <button class="btn btn-sm btn-danger" onclick="disconnectConn('\${idAttr}', '\${escapeHtml(acc.email)}')">移除</button>
                  </div>
                </td>
              </tr>
            \`;
          }).join('')}
        </tbody>
      </table>
    \`;

    const pageButtons = buildPageNumbers(modalPage, totalPages)
      .map((item) =>
        item === '...'
          ? '<span style="padding:0 4px;">...</span>'
          : \`<button class="pager-btn \${item === modalPage ? 'active' : ''}" onclick="setModalPage(\${item})">\${item}</button>\`
      )
      .join('');

    pagerEl.innerHTML = \`
      <span>共 <strong>\${filtered.length}</strong> 条</span>
      <select class="pager-size" onchange="setModalPageSize(this.value)">
        \${[10, 20, 50, 100].map((n) => \`<option value="\${n}" \${modalPageSize === n ? 'selected' : ''}>\${n} 条/页</option>\`).join('')}
      </select>
      <button class="pager-btn" \${modalPage <= 1 ? 'disabled' : ''} onclick="setModalPage(\${modalPage - 1})">上一页</button>
      \${pageButtons}
      <button class="pager-btn" \${modalPage >= totalPages ? 'disabled' : ''} onclick="setModalPage(\${modalPage + 1})">下一页</button>
    \`;
  }

  async function batchToggleSelected(enabled) {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    try {
      const res = await api('/api/batch-toggle', 'POST', { accountIds: ids, enabled });
      state = res.data;
      selectedIds.clear();
      render();
      showMsg('ok', '<span>' + (enabled ? '已批量启用 ' : '已批量停用 ') + ids.length + ' 个邮箱。</span>');
    } catch (e) {
      showMsg('error', escapeHtml(e.message));
    }
  }

  async function batchRemoveSelected() {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    if (!(await askConfirm('确定要批量移除选中的 ' + ids.length + ' 个邮箱吗？', '确认批量移除'))) return;
    try {
      const res = await api('/api/batch-remove', 'POST', { accountIds: ids });
      state = res.data;
      selectedIds.clear();
      render();
      showMsg('ok', '<span>已批量移除 ' + res.removedCount + ' 个邮箱。</span>');
    } catch (e) {
      showMsg('error', escapeHtml(e.message));
    }
  }

  async function submitBatchImport() {
    const verifyConnections = document.getElementById('importVerifyCheck').checked;
    if (!pendingImportFile) {
      showMsg('error', '<span>请先选择或拖拽上传 Excel (.xlsx) / CSV 文件。</span>');
      return;
    }
    const btn = document.getElementById('importSubmitBtn');
    const failBox = document.getElementById('importFailureBox');
    btn.disabled = true;
    btn.textContent = verifyConnections ? '正在验证并导入...' : '正在导入...';
    failBox.style.display = 'none';
    failBox.innerHTML = '';
    try {
      const res = await api('/api/batch-import', 'POST', {
        fileName: pendingImportFile.name,
        fileBase64: pendingImportFile.base64,
        verifyConnections,
      });
      state = res.data;
      render();
      const s = res.summary || {};
      const okTotal = (s.importedCount || 0) + (s.updatedCount || 0);
      if (okTotal > 0) {
        showMsg(
          'ok',
          '<span>导入完成：新增 ' + (s.importedCount || 0) + ' 个，更新 ' + (s.updatedCount || 0) + ' 个' +
          (s.failedCount ? '，失败 ' + s.failedCount + ' 条' : '') + '。</span>'
        );
      }
      if (s.failedCount > 0 && Array.isArray(s.failures) && s.failures.length > 0) {
        failBox.innerHTML = '<strong>以下 ' + s.failedCount + ' 行未能导入：</strong><br/>' +
          s.failures.map((f) => '第 ' + f.rowNumber + ' 行' + (f.email ? ' (' + escapeHtml(f.email) + ')' : '') + '：' + escapeHtml(f.reason)).join('<br/>');
        failBox.style.display = 'block';
        if (okTotal === 0) {
          showMsg('error', '<span>未成功导入任何邮箱，请查看下方失败原因。</span>');
        }
      } else {
        closeImportModal();
        if (!document.getElementById('accountsModalMask').classList.contains('open')) {
          openAccountsModal('all');
        }
      }
    } catch (e) {
      showMsg('error', '导入失败：' + escapeHtml(e.message));
    } finally {
      btn.disabled = false;
      btn.textContent = '开始导入';
    }
  }

  /* ── API Actions ─────────────────────────────────────────────────── */

  async function saveProxy() {
    const btn = document.getElementById('saveProxyBtn');
    btn.disabled = true;
    try {
      const proxyUrl = document.getElementById('proxyInput').value.trim();
      const res = await api('/api/proxy', 'POST', { proxyUrl });
      state = res.data;
      renderHeaderAndTabs();
      showMsg('ok', \`<span>\${proxyUrl ? '已保存手动代理：' + escapeHtml(proxyUrl) : '已恢复自动识别'}</span>\`, 'proxyModalFeedback');
    } catch (e) {
      showMsg('error', escapeHtml(e.message), 'proxyModalFeedback');
    } finally {
      btn.disabled = false;
    }
  }

  async function clearProxy() {
    document.getElementById('proxyInput').value = '';
    await saveProxy();
  }

  async function submitImap(provider) {
    const email = document.getElementById('emailInput').value.trim();
    const authCode = document.getElementById('codeInput').value.trim();
    const displayName = (document.getElementById('remarkInput')?.value || '').trim();
    const btn = document.getElementById('submitBtn');
    btn.disabled = true;
    btn.textContent = '正在验证 IMAPS / SMTPS 连接...';
    showMsg('', '');
    try {
      const res = await api('/api/configure-imap', 'POST', {
        provider,
        email,
        authCode,
        displayName,
        permissionMode: draftPerm,
      });
      state = res.data;
      renderHeaderAndTabs();
      document.getElementById('emailInput').value = '';
      document.getElementById('codeInput').value = '';
      if (document.getElementById('remarkInput')) document.getElementById('remarkInput').value = '';
      renderPanel();
      showMsg(
        'ok',
        \`<span>已验证并绑定 <strong>\${escapeHtml(email)}</strong>，现在可回对话使用。</span>
         <button class="btn btn-sm" onclick="openAccountsModal('all')">管理已绑邮箱 (\${state.totalConnected})</button>\`
      );
    } catch (e) {
      showMsg('error', '连接验证失败：' + escapeHtml(e.message));
    } finally {
      btn.disabled = false;
      btn.textContent = provider === '163' ? '验证并添加 163 邮箱' : '验证并添加 Gmail';
    }
  }

  async function submitOutlook() {
    const clientId = document.getElementById('clientIdInput').value.trim();
    const displayName = (document.getElementById('remarkInput')?.value || '').trim();
    const btn = document.getElementById('submitBtn');
    const prevCount = state?.providerCounts?.outlook || 0;
    btn.disabled = true;
    showMsg('', '');
    try {
      const res = await api('/api/outlook-start', 'POST', {
        clientId,
        displayName,
        permissionMode: draftPerm,
      });
      state = res.data;
      render();
      if (res.authorizationUrl) {
        window.open(res.authorizationUrl, '_blank');
      }
      const poll = setInterval(async () => {
        const latest = await api('/api/status');
        state = latest.data;
        if (!state.outlookAwaitingAuth && (state.providerCounts?.outlook || 0) >= prevCount && state.totalConnected > 0) {
          clearInterval(poll);
          render();
          showMsg(
            'ok',
            \`<span>Outlook 账号授权绑定成功。</span>
             <button class="btn btn-sm" onclick="openAccountsModal('outlook')">查看已绑邮箱 (\${state.totalConnected})</button>\`
          );
        }
      }, 2000);
      setTimeout(() => clearInterval(poll), 180000);
    } catch (e) {
      showMsg('error', escapeHtml(e.message));
    } finally {
      btn.disabled = false;
    }
  }

  async function changeAccPerm(accountId, permissionMode) {
    try {
      const res = await api('/api/permission', 'POST', { accountId, permissionMode });
      state = res.data;
      render();
      showMsg('ok', '<span>已更新该邮箱的发信权限。</span>', 'modalFeedback');
    } catch (e) {
      showMsg('error', escapeHtml(e.message), 'modalFeedback');
    }
  }

  async function makeAccDefault(accountId) {
    try {
      const res = await api('/api/default', 'POST', { accountId });
      state = res.data;
      render();
      showMsg('ok', '<span>已设为默认邮箱。</span>', 'modalFeedback');
    } catch (e) {
      showMsg('error', escapeHtml(e.message), 'modalFeedback');
    }
  }

  async function testConn(accountId) {
    showMsg('info', '<span>正在测试该邮箱连接...</span>');
    try {
      const res = await api('/api/test', 'POST', { accountId });
      state = res.data;
      render();
      showMsg('ok', '<span>邮箱连接测试正常。</span>', 'modalFeedback');
    } catch (e) {
      showMsg('error', '测试失败：' + escapeHtml(e.message), 'modalFeedback');
    }
  }

  async function toggleConn(accountId, enabled) {
    try {
      const res = await api('/api/toggle', 'POST', { accountId, enabled });
      state = res.data;
      render();
      showMsg('ok', \`<span>\${enabled ? '已启用该邮箱。' : '已停用该邮箱。'}</span>\`, 'modalFeedback');
    } catch (e) {
      showMsg('error', escapeHtml(e.message), 'modalFeedback');
    }
  }

  async function disconnectConn(accountId, emailLabel) {
    if (!(await askConfirm('确认从本机移除邮箱 ' + emailLabel + ' 的加密凭证吗？', '确认移除邮箱'))) return;
    try {
      const res = await api('/api/disconnect', 'POST', { accountId });
      state = res.data;
      render();
      showMsg('ok', '<span>已移除邮箱 ' + escapeHtml(emailLabel) + '。</span>');
    } catch (e) {
      showMsg('error', escapeHtml(e.message), 'modalFeedback');
    }
  }

  function copyPrompt(el) {
    navigator.clipboard.writeText(el.textContent.trim()).then(() => {
      showMsg('ok', '<span>已复制提问示例：「' + escapeHtml(el.textContent.trim()) + '」，回对话框粘贴发送即可。</span>');
    });
  }

  loadStatus().catch((e) => showMsg('error', escapeHtml(e.message)));
</script>
</body>
</html>`;
}
