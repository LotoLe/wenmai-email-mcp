/**
 * @license
 * Copyright 2025 Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import { sanitizeSecretMessage, type StandaloneEmailManager } from './store';
import type { EmailConnectorPermissionMode } from './types';

const IDLE_SHUTDOWN_MS = 30 * 60 * 1000;

function verifyToken(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 64 * 1024) throw new Error('Request payload too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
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
      res.end(renderWizardHtml(this.token));
      return;
    }

    const headerToken = typeof req.headers['x-wizard-token'] === 'string' ? req.headers['x-wizard-token'] : '';
    if (!verifyToken(this.token, headerToken)) {
      this.sendJson(res, 401, { ok: false, error: '安全令牌已失效，请在对话中重新打开配置向导。' });
      return;
    }

    try {
      if (req.method === 'GET' && reqUrl.pathname === '/api/status') {
        this.sendJson(res, 200, { ok: true, data: await this.manager.getPublicStatus() });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/proxy') {
        const body = await readJsonBody(req);
        const proxyUrl = typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined;
        await this.manager.setProxyUrl(proxyUrl);
        this.sendJson(res, 200, { ok: true, data: await this.manager.getPublicStatus() });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/configure-imap') {
        const body = await readJsonBody(req);
        const provider = body.provider === '163' || body.provider === 'gmail' ? body.provider : null;
        if (!provider) {
          this.sendJson(res, 400, { ok: false, error: '无效的邮箱类型' });
          return;
        }
        const email = typeof body.email === 'string' ? body.email : '';
        const authCode = typeof body.authCode === 'string' ? body.authCode : '';
        const displayName = typeof body.displayName === 'string' ? body.displayName : undefined;
        const permissionMode: EmailConnectorPermissionMode =
          body.permissionMode === 'allow_send' ? 'allow_send' : 'read_and_draft';
        const added = await this.manager.configureImapAccount({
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
        this.sendJson(res, 200, { ok: true, account: added, data: await this.manager.getPublicStatus() });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/outlook-start') {
        const body = await readJsonBody(req);
        const clientId = typeof body.clientId === 'string' ? body.clientId : undefined;
        const displayName = typeof body.displayName === 'string' ? body.displayName : undefined;
        const permissionMode: EmailConnectorPermissionMode =
          body.permissionMode === 'allow_send' ? 'allow_send' : 'read_and_draft';
        const started = await this.manager.startOutlookOAuth({
          clientId,
          displayName,
          permissionMode,
          waitForCompletion: false,
        });
        this.sendJson(res, 200, {
          ok: true,
          authorizationUrl: started.authorizationUrl,
          data: await this.manager.getPublicStatus(),
        });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/permission') {
        const body = await readJsonBody(req);
        const selector = String(body.accountId || body.provider || '');
        const permissionMode: EmailConnectorPermissionMode =
          body.permissionMode === 'allow_send' ? 'allow_send' : 'read_and_draft';
        this.sendJson(res, 200, { ok: true, data: await this.manager.setPermissionMode(selector, permissionMode) });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/default') {
        const body = await readJsonBody(req);
        const selector = String(body.accountId || '');
        this.sendJson(res, 200, { ok: true, data: await this.manager.setDefaultAccount(selector) });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/toggle') {
        const body = await readJsonBody(req);
        const selector = String(body.accountId || body.provider || '');
        this.sendJson(res, 200, { ok: true, data: await this.manager.setEnabled(selector, Boolean(body.enabled)) });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/test') {
        const body = await readJsonBody(req);
        const selector = String(body.accountId || body.provider || '');
        this.sendJson(res, 200, { ok: true, data: await this.manager.testConnection(selector) });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/disconnect') {
        const body = await readJsonBody(req);
        const selector = String(body.accountId || body.provider || '');
        this.sendJson(res, 200, { ok: true, data: await this.manager.disconnect(selector) });
        return;
      }

      this.sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (error) {
      this.sendJson(res, 400, { ok: false, error: sanitizeSecretMessage(error) });
    }
  }
}

function renderWizardHtml(token: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>稳卖邮箱 MCP · 本地安全配置向导</title>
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
    --accent: #2563eb;
    --accent-bg: #eff6ff;
    --ok: #16a34a;
    --ok-bg: #dcfce7;
    --danger: #dc2626;
    --danger-bg: #fef2f2;
    --fill: #f2f4f7;
  }
  * { box-sizing: border-box; }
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
  .accounts-count.has { background: var(--primary); color: #fff; }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 14px;
    padding: 18px 20px; margin-bottom: 16px; box-shadow: 0 2px 8px rgba(15,23,42,0.03);
  }
  .proxy-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .proxy-bar label { font-size: 13px; font-weight: 600; white-space: nowrap; }
  .proxy-bar input { flex: 1; min-width: 240px; }
  .hint { font-size: 12px; color: var(--text-3); margin-top: 6px; }
  .tabs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 16px; }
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
  .msg {
    padding: 10px 13px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; display: none;
  }
  .msg.error { display: block; background: var(--danger-bg); color: var(--danger); border: 1px solid #fecaca; }
  .msg.ok { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; background: var(--ok-bg); color: var(--ok); border: 1px solid #bbf7d0; }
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
    width: 100%; max-width: 780px; max-height: 84vh;
    background: var(--card); border-radius: 16px; border: 1px solid var(--border);
    box-shadow: 0 20px 50px rgba(15, 23, 42, 0.18);
    display: flex; flex-direction: column; overflow: hidden;
  }
  .modal-header {
    padding: 16px 20px; border-bottom: 1px solid var(--border);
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
  .filter-pills { display: flex; gap: 6px; flex-wrap: wrap; }
  .filter-pill {
    padding: 5px 11px; border-radius: 999px; border: 1px solid var(--border);
    background: #fff; font-size: 12px; font-weight: 600; color: var(--text-2); cursor: pointer;
  }
  .filter-pill.active { background: var(--primary); color: #fff; border-color: var(--primary); }
  .modal-search { width: 230px; max-width: 100%; padding: 6px 11px !important; font-size: 12.5px !important; }
  .modal-body { padding: 14px 20px; overflow-y: auto; flex: 1; min-height: 180px; }
  .acc-list { display: flex; flex-direction: column; gap: 10px; }
  .acc-row {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    padding: 12px 14px; border-radius: 10px; border: 1px solid var(--border); background: #fff;
  }
  .acc-row.disabled { opacity: 0.68; background: var(--fill); }
  .acc-info { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; min-width: 0; }
  .prov-tag {
    padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; color: #fff;
  }
  .prov-163 { background: #d4282d; }
  .prov-gmail { background: #ea4335; }
  .prov-outlook { background: #0078d4; }
  .acc-email { font-size: 13.5px; font-weight: 600; color: var(--text-1); word-break: break-all; }
  .acc-remark {
    padding: 1px 7px; border-radius: 5px; font-size: 11.5px; background: var(--fill); color: var(--text-2);
  }
  .acc-default {
    padding: 1px 7px; border-radius: 5px; font-size: 11px; font-weight: 600;
    background: var(--accent-bg); color: var(--accent);
  }
  .acc-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .acc-perm-select {
    width: auto !important; padding: 4px 8px !important; font-size: 12px !important;
    border-radius: 6px !important; height: 29px;
  }
  .empty-box {
    text-align: center; padding: 38px 16px; color: var(--text-3); font-size: 13px;
  }
  .modal-footer {
    padding: 12px 20px; border-top: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: var(--text-3);
  }

  @media (max-width: 680px) {
    .tabs, .perm-grid, .prompts-grid, .form-row-2 { grid-template-columns: 1fr; }
    .modal-search { width: 100%; }
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <div>
      <h1>稳卖邮箱 MCP · 本地安全配置向导</h1>
      <p>支持绑定多个个人邮箱，配置后立即生效，无需改 JSON、无需重启对话。</p>
    </div>
    <div class="hero-right">
      <button class="accounts-trigger" onclick="openAccountsModal('all')">
        <span>📬 已绑定邮箱</span>
        <span class="accounts-count" id="headerAccCount">0</span>
      </button>
      <span class="badge-vault">🔒 AES-256 本机加密</span>
    </div>
  </div>

  <div class="card">
    <div class="proxy-bar">
      <label for="proxyInput">🌐 本机网络代理（国内连接 Gmail 必填）：</label>
      <input id="proxyInput" type="text" placeholder="例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:7890（163 邮箱自动直连不受影响）" />
      <button class="btn" id="saveProxyBtn" onclick="saveProxy()">保存代理</button>
    </div>
    <div class="hint" id="configDirHint"></div>
  </div>

  <div class="tabs">
    <button class="tab-btn active" id="tab-163" onclick="selectTab('163')">
      <div>
        <div class="tab-name">添加网易 163 邮箱</div>
        <div class="tab-sub">支持 163 / 126 / yeah.net</div>
      </div>
      <span class="pill" id="pill-163" onclick="onPillClick(event, '163')">未绑定</span>
    </button>
    <button class="tab-btn" id="tab-gmail" onclick="selectTab('gmail')">
      <div>
        <div class="tab-name">添加个人 Gmail</div>
        <div class="tab-sub">Google 应用专用密码</div>
      </div>
      <span class="pill" id="pill-gmail" onclick="onPillClick(event, 'gmail')">未绑定</span>
    </button>
    <button class="tab-btn" id="tab-outlook" onclick="selectTab('outlook')">
      <div>
        <div class="tab-name">添加个人 Outlook</div>
        <div class="tab-sub">微软官方 OAuth 2.0</div>
      </div>
      <span class="pill" id="pill-outlook" onclick="onPillClick(event, 'outlook')">未绑定</span>
    </button>
  </div>

  <div class="card">
    <div id="feedbackBox" class="msg"></div>
    <div id="panelBody"></div>
  </div>

  <div class="card">
    <div style="font-size:14px;font-weight:700;">💡 连接成功后，回对话框可以直接这样问 AI（点击即可复制）：</div>
    <div class="prompts-grid">
      <div class="prompt-chip" onclick="copyPrompt(this)">帮我看看默认邮箱收件箱里最近 5 封未读邮件并总结重点</div>
      <div class="prompt-chip" onclick="copyPrompt(this)">搜索发件人或主题包含“报价”的邮件，并下载里面的附件</div>
      <div class="prompt-chip" onclick="copyPrompt(this)">针对最新一封询盘邮件，帮我起草一封礼貌的回复存入草稿箱</div>
      <div class="prompt-chip" onclick="copyPrompt(this)">列出我当前已绑定的全部邮箱和各个文件夹的未读邮件数</div>
    </div>
  </div>
</div>

<!-- 已绑定邮箱集中管理弹窗 -->
<div class="modal-mask" id="accountsModalMask" onclick="onMaskClick(event)">
  <div class="modal-dialog" role="dialog" aria-modal="true">
    <div class="modal-header">
      <h3 class="modal-title">📬 已绑定邮箱管理</h3>
      <button class="modal-close" onclick="closeAccountsModal()" aria-label="关闭">×</button>
    </div>
    <div class="modal-toolbar">
      <div class="filter-pills" id="modalFilterPills"></div>
      <input class="modal-search" id="modalSearchInput" type="text" placeholder="搜索邮箱地址或备注..." oninput="renderAccountsModalList()" />
    </div>
    <div class="modal-body">
      <div id="modalFeedback" class="msg"></div>
      <div id="modalAccList" class="acc-list"></div>
    </div>
    <div class="modal-footer">
      <span>提示：绑定多个邮箱时，AI 默认访问标有「默认」的邮箱，也可在对话中直接指定邮箱地址。</span>
      <button class="btn btn-sm" onclick="closeAccountsModal()">完成</button>
    </div>
  </div>
</div>

<script>
  const TOKEN = ${JSON.stringify(token)};
  const initParams = new URLSearchParams(location.search);
  let currentTab = initParams.get('provider') || '163';
  if (!['163', 'gmail', 'outlook'].includes(currentTab)) currentTab = '163';
  let state = null;
  let draftPerm = 'read_and_draft';
  let modalFilter = 'all';

  async function api(path, method = 'GET', body) {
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

  function showMsg(type, htmlContent, targetId = 'feedbackBox') {
    const box = document.getElementById(targetId);
    if (!htmlContent) { box.className = 'msg'; box.innerHTML = ''; return; }
    box.className = 'msg ' + type;
    box.innerHTML = htmlContent;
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
    document.getElementById('proxyInput').value = state.proxyUrl || '';
    document.getElementById('configDirHint').textContent = '本地加密凭据目录：' + (state.configDirDisplay || state.configDir);
    render();
    if (initParams.get('modal') === 'accounts') {
      initParams.delete('modal');
      openAccountsModal('all');
    }
  }

  function renderHeaderAndTabs() {
    if (!state) return;
    const countBadge = document.getElementById('headerAccCount');
    countBadge.textContent = String(state.totalConnected || 0);
    countBadge.classList.toggle('has', (state.totalConnected || 0) > 0);

    for (const id of ['163', 'gmail', 'outlook']) {
      document.getElementById('tab-' + id).classList.toggle('active', currentTab === id);
      const cnt = state.providerCounts?.[id] || 0;
      const pill = document.getElementById('pill-' + id);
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
            <span class="guide-title">📖 网易 163 / 126 / yeah.net 授权码获取步骤（内置 RFC 2971 免拦截握手）</span>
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
            <span class="guide-title">📖 个人 Gmail 应用专用密码获取步骤（长期有效，无 7 天掉线限制）</span>
            <a class="link-btn" href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">打开 Google 应用专用密码页 ↗</a>
          </div>
          <ol>
            <li>确认您的个人 Google 账号已开启 <strong>「两步验证（2-Step Verification）」</strong>。</li>
            <li>点击右上角链接进入「应用专用密码」，输入名称（如 <code>wenmai</code>）点创建，复制 16 位密码。</li>
            <li>国内网络环境请先在上方保存本机代理地址（如 <code>http://127.0.0.1:7890</code>），再点击下方验证添加。</li>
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
          <span class="guide-title">📖 个人 Outlook / Hotmail 官方 OAuth 2.0 授权步骤</span>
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

  function openAccountsModal(filter = 'all') {
    modalFilter = filter;
    showMsg('', '', 'modalFeedback');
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

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAccountsModal();
  });

  function setModalFilter(f) {
    modalFilter = f;
    renderAccountsModalList();
  }

  function renderAccountsModalList() {
    if (!state) return;
    const all = state.accounts || [];
    const c163 = state.providerCounts?.['163'] || 0;
    const cGmail = state.providerCounts?.gmail || 0;
    const cOutlook = state.providerCounts?.outlook || 0;

    const filters = [
      ['all', '全部 (' + all.length + ')'],
      ['163', '网易 163 (' + c163 + ')'],
      ['gmail', 'Gmail (' + cGmail + ')'],
      ['outlook', 'Outlook (' + cOutlook + ')'],
    ];
    document.getElementById('modalFilterPills').innerHTML = filters
      .map(([k, label]) => \`<button class="filter-pill \${modalFilter === k ? 'active' : ''}" onclick="setModalFilter('\${k}')">\${label}</button>\`)
      .join('');

    const q = (document.getElementById('modalSearchInput').value || '').trim().toLowerCase();
    const filtered = all.filter((acc) => {
      if (modalFilter !== 'all' && acc.provider !== modalFilter) return false;
      if (q && !acc.email.toLowerCase().includes(q) && !(acc.displayName || '').toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });

    const listEl = document.getElementById('modalAccList');
    if (filtered.length === 0) {
      listEl.innerHTML = \`<div class="empty-box">\${all.length === 0 ? '暂未绑定任何邮箱，关闭弹窗后在下方表单添加即可。' : '没有匹配筛选条件的已绑定邮箱。'}</div>\`;
      return;
    }

    const provLabels = { '163': '163', gmail: 'Gmail', outlook: 'Outlook' };
    listEl.innerHTML = filtered.map((acc) => {
      const idAttr = escapeHtml(acc.id);
      return \`
        <div class="acc-row \${acc.enabled ? '' : 'disabled'}">
          <div class="acc-info">
            <span class="prov-tag prov-\${acc.provider}">\${provLabels[acc.provider] || acc.provider}</span>
            <span class="acc-email">\${escapeHtml(acc.email)}</span>
            \${acc.displayName ? \`<span class="acc-remark">\${escapeHtml(acc.displayName)}</span>\` : ''}
            \${acc.isDefault ? \`<span class="acc-default">默认</span>\` : ''}
            \${!acc.enabled ? \`<span class="acc-remark">已停用</span>\` : ''}
          </div>
          <div class="acc-controls">
            <select class="acc-perm-select" onchange="changeAccPerm('\${idAttr}', this.value)">
              <option value="read_and_draft" \${acc.permissionMode === 'read_and_draft' ? 'selected' : ''}>仅读取与草稿</option>
              <option value="allow_send" \${acc.permissionMode === 'allow_send' ? 'selected' : ''}>允许直接发信</option>
            </select>
            \${!acc.isDefault ? \`<button class="btn btn-sm" onclick="makeAccDefault('\${idAttr}')">设为默认</button>\` : ''}
            <button class="btn btn-sm" onclick="testConn('\${idAttr}')">测试</button>
            <button class="btn btn-sm" onclick="toggleConn('\${idAttr}', \${!acc.enabled})">\${acc.enabled ? '停用' : '启用'}</button>
            <button class="btn btn-sm btn-danger" onclick="disconnectConn('\${idAttr}', '\${escapeHtml(acc.email)}')">移除</button>
          </div>
        </div>
      \`;
    }).join('');
  }

  /* ── API Actions ─────────────────────────────────────────────────── */

  async function saveProxy() {
    const btn = document.getElementById('saveProxyBtn');
    btn.disabled = true;
    try {
      const proxyUrl = document.getElementById('proxyInput').value.trim();
      const res = await api('/api/proxy', 'POST', { proxyUrl });
      state = res.data;
      showMsg('ok', \`<span>\${proxyUrl ? '✅ 已保存网络代理：' + escapeHtml(proxyUrl) : '✅ 已清除网络代理配置（直连模式）'}</span>\`);
    } catch (e) {
      showMsg('error', escapeHtml(e.message));
    } finally {
      btn.disabled = false;
    }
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
        \`<span>🎉 已验证并绑定 <strong>\${escapeHtml(email)}</strong>！现在可回对话使用，或继续添加下一个邮箱。</span>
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
            \`<span>🎉 Outlook 账号授权绑定成功！</span>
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
      showMsg('ok', '<span>✅ 已更新该邮箱的发信权限。</span>', 'modalFeedback');
    } catch (e) {
      showMsg('error', escapeHtml(e.message), 'modalFeedback');
    }
  }

  async function makeAccDefault(accountId) {
    try {
      const res = await api('/api/default', 'POST', { accountId });
      state = res.data;
      render();
      showMsg('ok', '<span>✅ 已设为默认邮箱。</span>', 'modalFeedback');
    } catch (e) {
      showMsg('error', escapeHtml(e.message), 'modalFeedback');
    }
  }

  async function testConn(accountId) {
    showMsg('ok', '<span>⏳ 正在测试该邮箱连接...</span>', 'modalFeedback');
    try {
      const res = await api('/api/test', 'POST', { accountId });
      state = res.data;
      render();
      showMsg('ok', '<span>✅ 邮箱连接测试正常！</span>', 'modalFeedback');
    } catch (e) {
      showMsg('error', '测试失败：' + escapeHtml(e.message), 'modalFeedback');
    }
  }

  async function toggleConn(accountId, enabled) {
    try {
      const res = await api('/api/toggle', 'POST', { accountId, enabled });
      state = res.data;
      render();
      showMsg('ok', \`<span>\${enabled ? '✅ 已启用该邮箱。' : '⏸️ 已停用该邮箱。'}</span>\`, 'modalFeedback');
    } catch (e) {
      showMsg('error', escapeHtml(e.message), 'modalFeedback');
    }
  }

  async function disconnectConn(accountId, emailLabel) {
    if (!confirm('确认从本机移除邮箱 ' + emailLabel + ' 的加密凭证吗？')) return;
    try {
      const res = await api('/api/disconnect', 'POST', { accountId });
      state = res.data;
      render();
      showMsg('ok', '<span>🗑️ 已移除邮箱 ' + escapeHtml(emailLabel) + '。</span>', 'modalFeedback');
    } catch (e) {
      showMsg('error', escapeHtml(e.message), 'modalFeedback');
    }
  }

  function copyPrompt(el) {
    navigator.clipboard.writeText(el.textContent.trim()).then(() => {
      showMsg('ok', '<span>✅ 已复制提问示例：「' + escapeHtml(el.textContent.trim()) + '」，回对话框粘贴发送即可！</span>');
    });
  }

  loadStatus().catch((e) => showMsg('error', escapeHtml(e.message)));
</script>
</body>
</html>`;
}
