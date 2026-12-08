/**
 * @license
 * Copyright 2025 Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import { sanitizeSecretMessage, type StandaloneEmailManager } from './store';
import type { EmailConnectorPermissionMode, EmailConnectorProviderId } from './types';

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
        const permissionMode: EmailConnectorPermissionMode =
          body.permissionMode === 'allow_send' ? 'allow_send' : 'read_and_draft';
        await this.manager.configureImapAccount({
          provider,
          email,
          authCode,
          permissionMode,
          imapHost: typeof body.imapHost === 'string' ? body.imapHost : undefined,
          imapPort: typeof body.imapPort === 'number' ? body.imapPort : undefined,
          smtpHost: typeof body.smtpHost === 'string' ? body.smtpHost : undefined,
          smtpPort: typeof body.smtpPort === 'number' ? body.smtpPort : undefined,
        });
        this.sendJson(res, 200, { ok: true, data: await this.manager.getPublicStatus() });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/outlook-start') {
        const body = await readJsonBody(req);
        const clientId = typeof body.clientId === 'string' ? body.clientId : undefined;
        const permissionMode: EmailConnectorPermissionMode =
          body.permissionMode === 'allow_send' ? 'allow_send' : 'read_and_draft';
        const started = await this.manager.startOutlookOAuth({
          clientId,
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
        const provider = body.provider as EmailConnectorProviderId;
        const permissionMode: EmailConnectorPermissionMode =
          body.permissionMode === 'allow_send' ? 'allow_send' : 'read_and_draft';
        await this.manager.setPermissionMode(provider, permissionMode);
        this.sendJson(res, 200, { ok: true, data: await this.manager.getPublicStatus() });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/toggle') {
        const body = await readJsonBody(req);
        const provider = body.provider as EmailConnectorProviderId;
        await this.manager.setEnabled(provider, Boolean(body.enabled));
        this.sendJson(res, 200, { ok: true, data: await this.manager.getPublicStatus() });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/test') {
        const body = await readJsonBody(req);
        const provider = body.provider as EmailConnectorProviderId;
        await this.manager.testConnection(provider);
        this.sendJson(res, 200, { ok: true, data: await this.manager.getPublicStatus() });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/disconnect') {
        const body = await readJsonBody(req);
        const provider = body.provider as EmailConnectorProviderId;
        await this.manager.disconnect(provider);
        this.sendJson(res, 200, { ok: true, data: await this.manager.getPublicStatus() });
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
  .wrap { max-width: 920px; margin: 0 auto; padding: 28px 20px 56px; }
  .hero {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
    margin-bottom: 18px;
  }
  .hero h1 { font-size: 22px; margin: 0; font-weight: 700; }
  .hero p { margin: 4px 0 0; font-size: 13px; color: var(--text-2); }
  .badge-vault {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 6px 12px; border-radius: 999px; font-size: 12px; font-weight: 600;
    background: var(--ok-bg); color: var(--ok);
  }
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
    padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
    background: var(--fill); color: var(--text-2);
  }
  .pill.on { background: var(--ok-bg); color: var(--ok); }
  .guide {
    background: var(--fill); border-radius: 10px; padding: 13px 15px; margin-bottom: 16px;
  }
  .guide-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
  .guide-title { font-size: 13px; font-weight: 600; }
  .guide ol { margin: 0; padding-left: 18px; font-size: 12.5px; color: var(--text-2); }
  .guide li { margin-bottom: 3px; }
  .link-btn {
    font-size: 12px; font-weight: 600; color: var(--accent); text-decoration: none;
  }
  .link-btn:hover { text-decoration: underline; }
  .field { margin-bottom: 14px; }
  .field label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 5px; }
  input[type="text"], input[type="password"], input[type="email"] {
    width: 100%; padding: 9px 12px; border-radius: 8px; border: 1px solid var(--border);
    font-size: 13.5px; outline: none; transition: border-color .15s;
  }
  input:focus { border-color: var(--accent); }
  .perm-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .perm-item {
    border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; cursor: pointer;
    display: flex; gap: 8px; align-items: flex-start;
  }
  .perm-item.selected { border-color: var(--accent); background: var(--accent-bg); }
  .perm-title { font-size: 13px; font-weight: 600; }
  .perm-desc { font-size: 11.5px; color: var(--text-2); margin-top: 2px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; align-items: center; }
  button.btn {
    padding: 9px 18px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--card); font-size: 13px; font-weight: 600; cursor: pointer;
  }
  button.btn-primary { background: var(--primary); color: #fff; border-color: var(--primary); }
  button.btn-primary:hover { background: var(--primary-hover); }
  button.btn-danger { color: var(--danger); border-color: #fecaca; background: var(--danger-bg); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .msg {
    padding: 10px 13px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; display: none;
  }
  .msg.error { display: block; background: var(--danger-bg); color: var(--danger); border: 1px solid #fecaca; }
  .msg.ok { display: block; background: var(--ok-bg); color: var(--ok); border: 1px solid #bbf7d0; }
  .prompts-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 10px; }
  .prompt-chip {
    padding: 10px 12px; border-radius: 9px; background: var(--fill); font-size: 12.5px;
    color: var(--text-1); cursor: pointer; border: 1px solid transparent;
  }
  .prompt-chip:hover { border-color: var(--accent); background: var(--accent-bg); }
  @media (max-width: 680px) {
    .tabs, .perm-grid, .prompts-grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <div>
      <h1>稳卖邮箱 MCP · 本地安全配置向导</h1>
      <p>配置完成后立即生效，无需修改 JSON 文件、无需重启浏览器或对话。</p>
    </div>
    <span class="badge-vault">🔒 AES-256 本机加密 · 凭证不经过大模型</span>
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
        <div class="tab-name">网易 163 邮箱</div>
        <div class="tab-sub">支持 163 / 126 / yeah.net</div>
      </div>
      <span class="pill" id="pill-163">未连接</span>
    </button>
    <button class="tab-btn" id="tab-gmail" onclick="selectTab('gmail')">
      <div>
        <div class="tab-name">个人 Gmail</div>
        <div class="tab-sub">Google 应用专用密码</div>
      </div>
      <span class="pill" id="pill-gmail">未连接</span>
    </button>
    <button class="tab-btn" id="tab-outlook" onclick="selectTab('outlook')">
      <div>
        <div class="tab-name">个人 Outlook</div>
        <div class="tab-sub">微软官方 OAuth 2.0</div>
      </div>
      <span class="pill" id="pill-outlook">未连接</span>
    </button>
  </div>

  <div class="card">
    <div id="feedbackBox" class="msg"></div>
    <div id="panelBody"></div>
  </div>

  <div class="card">
    <div style="font-size:14px;font-weight:700;">💡 连接成功后，回对话框可以直接这样问 AI（点击即可复制）：</div>
    <div class="prompts-grid">
      <div class="prompt-chip" onclick="copyPrompt(this)">帮我看看收件箱里最近 5 封未读邮件并总结重点</div>
      <div class="prompt-chip" onclick="copyPrompt(this)">搜索发件人或主题包含“报价”的邮件，并下载里面的附件</div>
      <div class="prompt-chip" onclick="copyPrompt(this)">针对最新一封询盘邮件，帮我起草一封礼貌的回复存入草稿箱</div>
      <div class="prompt-chip" onclick="copyPrompt(this)">列出我当前已连接的全部邮箱和各个文件夹的未读邮件数</div>
    </div>
  </div>
</div>

<script>
  const TOKEN = ${JSON.stringify(token)};
  let currentTab = new URLSearchParams(location.search).get('provider') || '163';
  if (!['163', 'gmail', 'outlook'].includes(currentTab)) currentTab = '163';
  let state = null;
  let draftPerm = 'read_and_draft';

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

  function showMsg(type, text) {
    const box = document.getElementById('feedbackBox');
    if (!text) { box.className = 'msg'; box.textContent = ''; return; }
    box.className = 'msg ' + type;
    box.textContent = text;
  }

  function selectTab(tab) {
    currentTab = tab;
    showMsg('', '');
    if (state && state.providers[tab]) {
      draftPerm = state.providers[tab].permissionMode || 'read_and_draft';
    }
    render();
  }

  function setPerm(mode) {
    draftPerm = mode;
    renderPanel();
  }

  async function loadStatus() {
    const res = await api('/api/status');
    state = res.data;
    document.getElementById('proxyInput').value = state.proxyUrl || '';
    document.getElementById('configDirHint').textContent = '本地加密凭据目录：' + state.configDir;
    draftPerm = state.providers[currentTab]?.permissionMode || 'read_and_draft';
    render();
  }

  function render() {
    if (!state) return;
    for (const id of ['163', 'gmail', 'outlook']) {
      document.getElementById('tab-' + id).classList.toggle('active', currentTab === id);
      const p = state.providers[id];
      const pill = document.getElementById('pill-' + id);
      if (p.connected && p.enabled) {
        pill.textContent = '已连接';
        pill.className = 'pill on';
      } else if (p.connected && !p.enabled) {
        pill.textContent = '已停用';
        pill.className = 'pill';
      } else {
        pill.textContent = '未连接';
        pill.className = 'pill';
      }
    }
    renderPanel();
  }

  function renderPermSelector() {
    return \`
      <div class="field">
        <label>Agent 邮箱操作权限</label>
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

  function renderConnectedBar(p) {
    if (!p.connected) return '';
    return \`
      <div class="msg ok" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <span>✅ 当前已绑定：<strong>\${escapeHtml(p.email || '')}</strong>（\${p.permissionMode === 'allow_send' ? '允许直接发信' : '仅读取与草稿'}\${p.enabled ? '' : ' · 已停用'}）</span>
        <span style="display:flex;gap:8px;">
          <button class="btn" onclick="testConn('\${p.provider}')">测试连接</button>
          <button class="btn" onclick="savePermOnly('\${p.provider}')">更新权限</button>
          <button class="btn" onclick="toggleConn('\${p.provider}', \${!p.enabled})">\${p.enabled ? '暂时停用' : '重新启用'}</button>
          <button class="btn btn-danger" onclick="disconnectConn('\${p.provider}')">断开移除</button>
        </span>
      </div>
    \`;
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }

  function renderPanel() {
    const p = state.providers[currentTab];
    const root = document.getElementById('panelBody');

    if (currentTab === '163') {
      root.innerHTML = \`
        \${renderConnectedBar(p)}
        <div class="guide">
          <div class="guide-top">
            <span class="guide-title">📖 网易 163 / 126 / yeah.net 授权码获取步骤（内置 RFC 2971 免拦截握手）</span>
            <a class="link-btn" href="https://mail.163.com/" target="_blank" rel="noreferrer">打开 163 邮箱网页版 ↗</a>
          </div>
          <ol>
            <li>登录网页版邮箱，点击顶部 <strong>「设置 → POP3/SMTP/IMAP」</strong>。</li>
            <li>找到 <strong>「IMAP/SMTP 服务」</strong> 点击开启，按提示生成 16 位 <strong>「新增授权密码」</strong>。</li>
            <li>将邮箱地址与 16 位客户端授权码填入下方（注意：不是网页登录密码）。</li>
          </ol>
        </div>
        <div class="field">
          <label>个人邮箱地址</label>
          <input id="emailInput" type="email" value="\${escapeHtml(p.email || '')}" placeholder="yourname@163.com（支持 @163.com / @126.com / @yeah.net）" />
        </div>
        <div class="field">
          <label>16 位客户端授权码</label>
          <input id="codeInput" type="password" placeholder="\${p.connected ? '如需更换授权码请重新输入' : '请输入 16 位网易客户端授权码'}" />
        </div>
        \${renderPermSelector()}
        <div class="actions">
          <button class="btn btn-primary" id="submitBtn" onclick="submitImap('163')">验证并连接 163 邮箱</button>
        </div>
      \`;
      return;
    }

    if (currentTab === 'gmail') {
      root.innerHTML = \`
        \${renderConnectedBar(p)}
        <div class="guide">
          <div class="guide-top">
            <span class="guide-title">📖 个人 Gmail 应用专用密码获取步骤（长期有效，无 7 天掉线限制）</span>
            <a class="link-btn" href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">打开 Google 应用专用密码页 ↗</a>
          </div>
          <ol>
            <li>确认您的个人 Google 账号已开启 <strong>「两步验证（2-Step Verification）」</strong>。</li>
            <li>点击右上角链接进入「应用专用密码」，输入名称（如 <code>wenmai</code>）点创建，复制 16 位密码。</li>
            <li>国内网络环境请先在上方保存本机代理地址（如 <code>http://127.0.0.1:7890</code>），再点击下方验证连接。</li>
          </ol>
        </div>
        <div class="field">
          <label>个人 Gmail 地址</label>
          <input id="emailInput" type="email" value="\${escapeHtml(p.email || '')}" placeholder="yourname@gmail.com" />
        </div>
        <div class="field">
          <label>16 位 Google 应用专用密码</label>
          <input id="codeInput" type="password" placeholder="\${p.connected ? '如需更换应用专用密码请重新输入' : '请输入 16 位 Google 应用专用密码（含空格也可自动识别）'}" />
        </div>
        \${renderPermSelector()}
        <div class="actions">
          <button class="btn btn-primary" id="submitBtn" onclick="submitImap('gmail')">验证并连接 Gmail</button>
        </div>
      \`;
      return;
    }

    root.innerHTML = \`
      \${renderConnectedBar(p)}
      <div class="guide">
        <div class="guide-top">
          <span class="guide-title">📖 个人 Outlook / Hotmail 官方 OAuth 2.0 授权步骤</span>
          <a class="link-btn" href="https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade" target="_blank" rel="noreferrer">打开 Azure 应用注册 ↗</a>
        </div>
        <ol>
          <li>微软已彻底停用个人 Outlook 密码直连 IMAP，必须使用微软官方 OAuth 2.0 授权。</li>
          <li>在 Azure「应用注册 → 新注册」创建支持 <strong>「个人 Microsoft 账号」</strong> 的应用，平台选 <strong>「移动和桌面应用程序」</strong> 并勾选/填入回调地址 <code>http://localhost</code>，复制 <strong>Application (client) ID</strong>。</li>
          <li>填入下方 Client ID 并点击「前往浏览器授权」，登录 <code>@outlook.com</code> / <code>@hotmail.com</code> 点允许即可自动完成绑定。</li>
        </ol>
      </div>
      <div class="field">
        <label>应用程序（客户端）ID (Application Client ID)</label>
        <input id="clientIdInput" type="text" value="\${escapeHtml(p.oauthClientId || '')}" placeholder="例如 00000000-0000-0000-0000-000000000000（公开客户端 PKCE，无需密钥）" />
      </div>
      \${renderPermSelector()}
      \${p.authorizationUrl ? \`<div class="msg ok" style="display:block;">等待浏览器完成微软登录，若未弹出请 <a href="\${escapeHtml(p.authorizationUrl)}" target="_blank" rel="noreferrer">点击此处打开微软授权页 ↗</a>（授权完成后点击下方刷新状态）。</div>\` : ''}
      <div class="actions">
        <button class="btn btn-primary" id="submitBtn" onclick="submitOutlook()">前往浏览器授权 Outlook</button>
        <button class="btn" onclick="loadStatus()">刷新授权状态</button>
      </div>
    \`;
  }

  async function saveProxy() {
    const btn = document.getElementById('saveProxyBtn');
    btn.disabled = true;
    try {
      const proxyUrl = document.getElementById('proxyInput').value.trim();
      const res = await api('/api/proxy', 'POST', { proxyUrl });
      state = res.data;
      showMsg('ok', proxyUrl ? '已保存网络代理：' + proxyUrl : '已清除网络代理配置（直连模式）');
    } catch (e) {
      showMsg('error', e.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function submitImap(provider) {
    const email = document.getElementById('emailInput').value.trim();
    const authCode = document.getElementById('codeInput').value.trim();
    const btn = document.getElementById('submitBtn');
    btn.disabled = true;
    btn.textContent = '正在验证 IMAPS / SMTPS 连接...';
    showMsg('', '');
    try {
      const res = await api('/api/configure-imap', 'POST', {
        provider,
        email,
        authCode,
        permissionMode: draftPerm,
      });
      state = res.data;
      render();
      showMsg('ok', '🎉 连接验证成功！凭证已加密保存在本机，现在可以直接回到对话中使用该邮箱了。');
    } catch (e) {
      showMsg('error', '连接验证失败：' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = provider === '163' ? '验证并连接 163 邮箱' : '验证并连接 Gmail';
    }
  }

  async function submitOutlook() {
    const clientId = document.getElementById('clientIdInput').value.trim();
    const btn = document.getElementById('submitBtn');
    btn.disabled = true;
    showMsg('', '');
    try {
      const res = await api('/api/outlook-start', 'POST', {
        clientId,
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
        if (state.providers.outlook.connected) {
          clearInterval(poll);
          render();
          showMsg('ok', '🎉 Outlook 授权绑定成功！现在可以回到对话中使用 Outlook 邮箱了。');
        }
      }, 2000);
      setTimeout(() => clearInterval(poll), 180000);
    } catch (e) {
      showMsg('error', e.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function savePermOnly(provider) {
    try {
      const res = await api('/api/permission', 'POST', { provider, permissionMode: draftPerm });
      state = res.data;
      render();
      showMsg('ok', '已更新 Agent 邮箱操作权限。');
    } catch (e) {
      showMsg('error', e.message);
    }
  }

  async function testConn(provider) {
    showMsg('ok', '正在测试服务器连接...');
    try {
      const res = await api('/api/test', 'POST', { provider });
      state = res.data;
      render();
      showMsg('ok', '✅ 邮箱服务器连接测试正常！');
    } catch (e) {
      showMsg('error', '测试失败：' + e.message);
    }
  }

  async function toggleConn(provider, enabled) {
    try {
      const res = await api('/api/toggle', 'POST', { provider, enabled });
      state = res.data;
      render();
      showMsg('ok', enabled ? '已重新启用该邮箱。' : '已暂时停用该邮箱。');
    } catch (e) {
      showMsg('error', e.message);
    }
  }

  async function disconnectConn(provider) {
    if (!confirm('确认从本机断开并移除该邮箱的本地加密凭证吗？')) return;
    try {
      const res = await api('/api/disconnect', 'POST', { provider });
      state = res.data;
      render();
      showMsg('ok', '已断开并清除本地加密凭证。');
    } catch (e) {
      showMsg('error', e.message);
    }
  }

  function copyPrompt(el) {
    navigator.clipboard.writeText(el.textContent.trim()).then(() => {
      showMsg('ok', '已复制提问示例：「' + el.textContent.trim() + '」，回对话框粘贴发送即可！');
    });
  }

  loadStatus().catch((e) => showMsg('error', e.message));
</script>
</body>
</html>`;
}
