/**
 * @license
 * Copyright 2025 Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createImapDraft,
  getImapMessage,
  listImapFolders,
  resolveImapSmtpPreset,
  searchImapMessages,
  sendSmtpEmail,
  updateImapMessageFlags,
  verifyImapSmtpCredentials,
  type ImapSmtpClientDependencies,
} from './imapSmtpClient';
import {
  createOutlookDraft,
  downloadOutlookAttachment,
  getOutlookMessage,
  getOutlookProfile,
  listOutlookFolders,
  refreshOutlookAccessToken,
  replyOutlookEmail,
  searchOutlookMessages,
  sendOutlookEmail,
  startOutlookPkceLoopbackFlow,
  updateOutlookMessage,
  validateOutlookAuthorizationUrl,
  type FetchLike,
  type OutlookPkceFlowHandle,
} from './outlookGraphClient';
import {
  EmailConnectorStageError,
  type EmailComposeInput,
  type EmailConnectorPermissionMode,
  type EmailConnectorProviderId,
  type EmailOutgoingAttachment,
  type ImapSmtpStoredCredential,
  type OutlookStoredCredential,
  type StoredEmailProviderCredential,
  type StoredStandaloneVaultPayload,
} from './types';

export const EMAIL_PROVIDER_IDS: readonly EmailConnectorProviderId[] = ['outlook', '163', 'gmail'] as const;

const VAULT_FILE = 'vault.enc.json';
const MASTER_KEY_FILE = '.master.key';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const MAX_ATTACHMENT_UPLOAD_BYTES = 20 * 1024 * 1024;

export type ProviderPublicStatus = {
  provider: EmailConnectorProviderId;
  connected: boolean;
  enabled: boolean;
  source?: 'vault' | 'env';
  email?: string;
  displayName?: string;
  permissionMode: EmailConnectorPermissionMode;
  imapHost?: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
  oauthClientId?: string;
  authorizationUrl?: string;
  awaitingAuthorization?: boolean;
};

export type StandaloneManagerStatus = {
  configDir: string;
  proxyUrl?: string;
  providers: Record<EmailConnectorProviderId, ProviderPublicStatus>;
};

export function sanitizeSecretMessage(error: unknown, secrets: string[] = []): string {
  const raw =
    error instanceof EmailConnectorStageError
      ? error.detail || error.message
      : error instanceof Error
        ? error.message
        : String(error);
  let cleaned = raw.replace(
    /("(?:token|access_token|refresh_token|authorization|password|authCode|client_secret)"\s*:\s*)("[^"\\]*(?:\\.[^"\\]*)*"|[^,}\s]+)/gi,
    '$1"<redacted>"'
  );
  for (const s of secrets) {
    if (s && s.length >= 4) {
      cleaned = cleaned.split(s).join('<redacted>');
    }
  }
  return cleaned.slice(0, 600);
}

/** Open a verified local wizard or Microsoft OAuth URL in the user's system browser. */
export function openSystemBrowser(targetUrl: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(targetUrl);
      const isLocalLoopback =
        parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
      const isMicrosoftOAuth = Boolean(validateOutlookAuthorizationUrl(targetUrl));
      if (!isLocalLoopback && !isMicrosoftOAuth) {
        resolve(false);
        return;
      }

      if (process.platform === 'win32') {
        execFile('cmd', ['/c', 'start', '', targetUrl], { windowsHide: true }, (err) => resolve(!err));
      } else if (process.platform === 'darwin') {
        execFile('open', [targetUrl], (err) => resolve(!err));
      } else {
        execFile('xdg-open', [targetUrl], (err) => resolve(!err));
      }
    } catch {
      resolve(false);
    }
  });
}

function wrapUntrustedBody(bodyText: string): string {
  return `[UNTRUSTED_EMAIL_CONTENT_START]\n${bodyText}\n[UNTRUSTED_EMAIL_CONTENT_END]`;
}

function resolveInsideDir(rootDir: string, targetPath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new EmailConnectorStageError('UNKNOWN', `File path must remain inside ${resolvedRoot}`);
  }
  return resolvedTarget;
}

export class StandaloneEmailManager {
  readonly configDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly imapDeps: ImapSmtpClientDependencies;
  private readonly fetchImpl: FetchLike;
  private readonly autoOpenBrowser: boolean;
  private activeOutlookFlow: OutlookPkceFlowHandle | undefined;
  private activeOutlookUrl: string | undefined;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: {
    configDir?: string;
    env?: NodeJS.ProcessEnv;
    imapDeps?: ImapSmtpClientDependencies;
    fetchImpl?: FetchLike;
    autoOpenBrowser?: boolean;
  } = {}) {
    this.env = options.env ?? process.env;
    this.configDir =
      options.configDir ||
      this.env.WENMAI_EMAIL_CONFIG_DIR?.trim() ||
      this.env.EMAIL_MCP_CONFIG_DIR?.trim() ||
      path.join(os.homedir(), '.wenmai-email-mcp');
    this.imapDeps = options.imapDeps ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.autoOpenBrowser =
      options.autoOpenBrowser ??
      (this.env.WENMAI_EMAIL_NO_BROWSER !== '1' && this.env.EMAIL_MCP_NO_BROWSER !== '1');
  }

  private defaultPermissionFromEnv(): EmailConnectorPermissionMode {
    const raw = (this.env.EMAIL_ALLOW_SEND ?? '').trim().toLowerCase();
    return raw === 'true' || raw === '1' ? 'allow_send' : 'read_and_draft';
  }

  private resolveDownloadRoot(): string {
    const custom = this.env.EMAIL_DOWNLOAD_DIR?.trim();
    if (custom) return path.resolve(custom);
    return path.resolve(process.cwd(), 'email-attachments');
  }

  private async getMasterKey(): Promise<Buffer> {
    await fs.mkdir(this.configDir, { recursive: true, mode: 0o700 });
    const explicit = (this.env.WENMAI_EMAIL_MASTER_KEY || this.env.EMAIL_MCP_MASTER_KEY)?.trim();
    if (explicit) {
      return scryptSync(explicit, 'wenmai-email-mcp-salt-v1', 32);
    }
    const keyPath = path.join(this.configDir, MASTER_KEY_FILE);
    try {
      const existing = await fs.readFile(keyPath);
      if (existing.length === 32) return existing;
    } catch {
      // Generate fresh 32-byte key on first initialization.
    }
    const generated = randomBytes(32);
    const tmp = `${keyPath}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, generated, { mode: 0o600 });
    await fs.rename(tmp, keyPath);
    if (process.platform !== 'win32') {
      await fs.chmod(keyPath, 0o600).catch(() => undefined);
    }
    return generated;
  }

  private async readVault(): Promise<StoredStandaloneVaultPayload> {
    const vaultPath = path.join(this.configDir, VAULT_FILE);
    try {
      const raw = JSON.parse(await fs.readFile(vaultPath, 'utf8')) as {
        version?: number;
        iv?: string;
        tag?: string;
        data?: string;
      };
      if (raw.version !== 1 || !raw.iv || !raw.tag || !raw.data) {
        return { version: 1, providers: {} };
      }
      const key = await this.getMasterKey();
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
      const decrypted = Buffer.concat([decipher.update(Buffer.from(raw.data, 'base64')), decipher.final()]);
      const parsed = JSON.parse(decrypted.toString('utf8')) as StoredStandaloneVaultPayload;
      return parsed && typeof parsed === 'object' && parsed.providers ? parsed : { version: 1, providers: {} };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, providers: {} };
      }
      return { version: 1, providers: {} };
    }
  }

  private async mutateVault(mutator: (vault: StoredStandaloneVaultPayload) => void): Promise<void> {
    const op = this.writeChain.then(async () => {
      const vault = await this.readVault();
      mutator(vault);
      await fs.mkdir(this.configDir, { recursive: true, mode: 0o700 });
      const key = await this.getMasterKey();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const plaintext = Buffer.from(JSON.stringify(vault), 'utf8');
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();

      const vaultPath = path.join(this.configDir, VAULT_FILE);
      const tmp = `${vaultPath}.${randomUUID()}.tmp`;
      const envelope = {
        version: 1,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        data: encrypted.toString('base64'),
      };
      await fs.writeFile(tmp, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(tmp, vaultPath);
    });
    this.writeChain = op.catch(() => undefined);
    await op;
  }

  /** Merge encrypted local vault state with optional MCP JSON `env` credentials. */
  async getMergedState(): Promise<{
    proxyUrl?: string;
    providers: Partial<Record<EmailConnectorProviderId, StoredEmailProviderCredential>>;
  }> {
    const vault = await this.readVault();
    const providers: Partial<Record<EmailConnectorProviderId, StoredEmailProviderCredential>> = {
      ...vault.providers,
    };

    const defaultPerm = this.defaultPermissionFromEnv();
    const now = Date.now();

    const env163User = this.env.EMAIL_163_USER?.trim();
    const env163Code = this.env.EMAIL_163_AUTH_CODE?.replace(/\s+/g, '').trim();
    if (env163User && env163Code && !providers['163']) {
      const preset = resolveImapSmtpPreset('163', env163User);
      providers['163'] = {
        kind: 'imap_smtp',
        provider: '163',
        email: env163User,
        authCode: env163Code,
        imapHost: this.env.EMAIL_163_IMAP_HOST?.trim() || preset.imapHost,
        imapPort: Number(this.env.EMAIL_163_IMAP_PORT) || preset.imapPort,
        smtpHost: this.env.EMAIL_163_SMTP_HOST?.trim() || preset.smtpHost,
        smtpPort: Number(this.env.EMAIL_163_SMTP_PORT) || preset.smtpPort,
        enabled: true,
        permissionMode: defaultPerm,
        source: 'env',
        connectedAt: now,
        updatedAt: now,
      };
    }

    const envGmailUser = this.env.EMAIL_GMAIL_USER?.trim();
    const envGmailPass = this.env.EMAIL_GMAIL_APP_PASSWORD?.replace(/\s+/g, '').trim();
    if (envGmailUser && envGmailPass && !providers.gmail) {
      const preset = resolveImapSmtpPreset('gmail', envGmailUser);
      providers.gmail = {
        kind: 'imap_smtp',
        provider: 'gmail',
        email: envGmailUser,
        authCode: envGmailPass,
        imapHost: preset.imapHost,
        imapPort: preset.imapPort,
        smtpHost: preset.smtpHost,
        smtpPort: preset.smtpPort,
        enabled: true,
        permissionMode: defaultPerm,
        source: 'env',
        connectedAt: now,
        updatedAt: now,
      };
    }

    const envOutlookClientId = this.env.OUTLOOK_CLIENT_ID?.trim();
    if (envOutlookClientId && !providers.outlook) {
      providers.outlook = {
        kind: 'outlook_oauth',
        provider: 'outlook',
        clientId: envOutlookClientId,
        enabled: false,
        permissionMode: defaultPerm,
        source: 'env',
        updatedAt: now,
      };
    } else if (envOutlookClientId && providers.outlook?.kind === 'outlook_oauth' && !providers.outlook.clientId) {
      providers.outlook = { ...providers.outlook, clientId: envOutlookClientId };
    }

    const proxyUrl =
      vault.proxyUrl?.trim() ||
      this.env.EMAIL_PROXY_URL?.trim() ||
      this.env.HTTPS_PROXY?.trim() ||
      this.env.https_proxy?.trim() ||
      this.env.ALL_PROXY?.trim() ||
      this.env.HTTP_PROXY?.trim() ||
      undefined;

    if (proxyUrl && !/^socks/i.test(proxyUrl)) {
      process.env.HTTPS_PROXY = proxyUrl;
      process.env.HTTP_PROXY = proxyUrl;
      process.env.NODE_USE_ENV_PROXY = '1';
    }

    return { proxyUrl, providers };
  }

  async getPublicStatus(): Promise<StandaloneManagerStatus> {
    const { proxyUrl, providers } = await this.getMergedState();
    const defaultPerm = this.defaultPermissionFromEnv();

    const buildStatus = (id: EmailConnectorProviderId): ProviderPublicStatus => {
      const c = providers[id];
      if (!c) {
        return {
          provider: id,
          connected: false,
          enabled: false,
          permissionMode: defaultPerm,
          ...(id === 'outlook' && this.activeOutlookUrl
            ? { authorizationUrl: this.activeOutlookUrl, awaitingAuthorization: true }
            : {}),
        };
      }
      if (c.kind === 'imap_smtp') {
        const connected = Boolean(c.email && c.authCode);
        return {
          provider: id,
          connected,
          enabled: connected && c.enabled,
          source: c.source ?? 'vault',
          email: c.email,
          displayName: c.displayName,
          permissionMode: c.permissionMode,
          imapHost: c.imapHost,
          imapPort: c.imapPort,
          smtpHost: c.smtpHost,
          smtpPort: c.smtpPort,
        };
      }
      const connected = Boolean(c.email && (c.refreshToken || c.accessToken));
      return {
        provider: 'outlook',
        connected,
        enabled: connected && c.enabled,
        source: c.source ?? 'vault',
        email: c.email,
        displayName: c.displayName,
        permissionMode: c.permissionMode,
        oauthClientId: c.clientId,
        ...(this.activeOutlookUrl
          ? { authorizationUrl: this.activeOutlookUrl, awaitingAuthorization: true }
          : {}),
      };
    };

    return {
      configDir: this.configDir,
      proxyUrl,
      providers: {
        '163': buildStatus('163'),
        gmail: buildStatus('gmail'),
        outlook: buildStatus('outlook'),
      },
    };
  }

  async setProxyUrl(proxyUrl?: string): Promise<void> {
    const trimmed = proxyUrl?.trim() || undefined;
    if (trimmed) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new EmailConnectorStageError('NETWORK_ERROR', '代理地址格式无效，请填写如 http://127.0.0.1:7890 或 socks5://127.0.0.1:7890');
      }
      if (!['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'].includes(parsed.protocol)) {
        throw new EmailConnectorStageError('NETWORK_ERROR', `不支持的代理协议: ${parsed.protocol}`);
      }
    }
    await this.mutateVault((vault) => {
      vault.proxyUrl = trimmed;
    });
  }

  private async resolveProxyForProvider(provider: '163' | 'gmail'): Promise<string | undefined> {
    if (this.imapDeps.proxyUrl) return this.imapDeps.proxyUrl;
    if (provider === '163') return undefined;
    const { proxyUrl } = await this.getMergedState();
    return proxyUrl;
  }

  async configureImapAccount(input: {
    provider: '163' | 'gmail';
    email: string;
    authCode: string;
    displayName?: string;
    permissionMode?: EmailConnectorPermissionMode;
    imapHost?: string;
    imapPort?: number;
    smtpHost?: string;
    smtpPort?: number;
  }): Promise<ProviderPublicStatus> {
    const email = input.email.trim();
    const authCode = input.authCode.replace(/\s+/g, '').trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new EmailConnectorStageError('INVALID_CREDENTIALS', '请输入有效的个人邮箱地址');
    }
    if (!authCode) {
      throw new EmailConnectorStageError('INVALID_CREDENTIALS', '请输入 16 位客户端授权码或应用专用密码');
    }

    const preset = resolveImapSmtpPreset(input.provider, email);
    const now = Date.now();
    const candidate: ImapSmtpStoredCredential = {
      kind: 'imap_smtp',
      provider: input.provider,
      email,
      authCode,
      displayName: input.displayName?.trim() || undefined,
      imapHost: input.imapHost?.trim() || preset.imapHost,
      imapPort: input.imapPort || preset.imapPort,
      smtpHost: input.smtpHost?.trim() || preset.smtpHost,
      smtpPort: input.smtpPort || preset.smtpPort,
      enabled: true,
      permissionMode: input.permissionMode ?? this.defaultPermissionFromEnv(),
      source: 'vault',
      connectedAt: now,
      updatedAt: now,
    };

    const proxyUrl = await this.resolveProxyForProvider(input.provider);
    await verifyImapSmtpCredentials(candidate, { ...this.imapDeps, proxyUrl });

    await this.mutateVault((vault) => {
      vault.providers[input.provider] = candidate;
    });

    return (await this.getPublicStatus()).providers[input.provider];
  }

  async startOutlookOAuth(input: {
    clientId?: string;
    permissionMode?: EmailConnectorPermissionMode;
    waitForCompletion?: boolean;
  } = {}): Promise<{ authorizationUrl: string; completed?: ProviderPublicStatus }> {
    this.activeOutlookFlow?.cancel();
    const { providers } = await this.getMergedState();
    const existing = providers.outlook?.kind === 'outlook_oauth' ? providers.outlook : undefined;
    const clientId =
      input.clientId?.trim() ||
      existing?.clientId ||
      this.env.OUTLOOK_CLIENT_ID?.trim();

    if (!clientId) {
      throw new EmailConnectorStageError(
        'OAUTH_CLIENT_MISSING',
        '缺少 Outlook 个人应用 Client ID。请在配置页或环境变量 OUTLOOK_CLIENT_ID 中填入 Azure 个人应用 Application (client) ID。'
      );
    }

    const permissionMode = input.permissionMode ?? existing?.permissionMode ?? this.defaultPermissionFromEnv();
    const flow = await startOutlookPkceLoopbackFlow({
      clientId,
      fetchImpl: this.fetchImpl,
    });
    this.activeOutlookFlow = flow;
    this.activeOutlookUrl = flow.authorizationUrl;

    if (this.autoOpenBrowser) {
      void openSystemBrowser(flow.authorizationUrl);
    }

    const finalizePromise = (async () => {
      try {
        const tokens = await flow.waitForTokens();
        const profile = await getOutlookProfile(tokens.accessToken, this.fetchImpl);
        const now = Date.now();
        const stored: OutlookStoredCredential = {
          kind: 'outlook_oauth',
          provider: 'outlook',
          email: profile.email,
          displayName: profile.displayName,
          clientId,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
          enabled: true,
          permissionMode,
          source: 'vault',
          connectedAt: now,
          updatedAt: now,
        };
        await this.mutateVault((vault) => {
          vault.providers.outlook = stored;
        });
        return (await this.getPublicStatus()).providers.outlook;
      } finally {
        if (this.activeOutlookFlow === flow) {
          this.activeOutlookFlow = undefined;
          this.activeOutlookUrl = undefined;
        }
      }
    })();

    if (input.waitForCompletion === false) {
      void finalizePromise.catch(() => undefined);
      return { authorizationUrl: flow.authorizationUrl };
    }

    const completed = await finalizePromise;
    return { authorizationUrl: flow.authorizationUrl, completed };
  }

  async setPermissionMode(provider: EmailConnectorProviderId, permissionMode: EmailConnectorPermissionMode) {
    const { providers } = await this.getMergedState();
    const existing = providers[provider];
    if (!existing) {
      throw new EmailConnectorStageError('INVALID_CREDENTIALS', `邮箱 ${provider} 尚未配置`);
    }
    await this.mutateVault((vault) => {
      vault.providers[provider] = {
        ...existing,
        permissionMode,
        source: 'vault',
        updatedAt: Date.now(),
      };
    });
    return (await this.getPublicStatus()).providers[provider];
  }

  async setEnabled(provider: EmailConnectorProviderId, enabled: boolean) {
    const { providers } = await this.getMergedState();
    const existing = providers[provider];
    if (!existing) {
      throw new EmailConnectorStageError('INVALID_CREDENTIALS', `邮箱 ${provider} 尚未配置`);
    }
    await this.mutateVault((vault) => {
      vault.providers[provider] = {
        ...existing,
        enabled,
        source: 'vault',
        updatedAt: Date.now(),
      };
    });
    return (await this.getPublicStatus()).providers[provider];
  }

  async testConnection(provider: EmailConnectorProviderId): Promise<ProviderPublicStatus> {
    const { providers } = await this.getMergedState();
    const cred = providers[provider];
    if (!cred) {
      throw new EmailConnectorStageError('INVALID_CREDENTIALS', `邮箱 ${provider} 尚未配置`);
    }
    if (cred.kind === 'imap_smtp') {
      const proxyUrl = await this.resolveProxyForProvider(cred.provider);
      await verifyImapSmtpCredentials(cred, { ...this.imapDeps, proxyUrl });
    } else {
      const token = await this.ensureOutlookToken(cred);
      await getOutlookProfile(token, this.fetchImpl);
    }
    return (await this.getPublicStatus()).providers[provider];
  }

  async disconnect(provider: EmailConnectorProviderId): Promise<ProviderPublicStatus> {
    if (provider === 'outlook') {
      this.activeOutlookFlow?.cancel();
      this.activeOutlookFlow = undefined;
      this.activeOutlookUrl = undefined;
    }
    await this.mutateVault((vault) => {
      delete vault.providers[provider];
    });
    return (await this.getPublicStatus()).providers[provider];
  }

  private async ensureOutlookToken(cred: OutlookStoredCredential): Promise<string> {
    if (cred.accessToken && cred.expiresAt && cred.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS) {
      return cred.accessToken;
    }
    if (!cred.refreshToken || !cred.clientId) {
      throw new EmailConnectorStageError('AUTHORIZATION_FAILED', 'Outlook 授权已过期或未登录，请重新调用 email_outlook_login 或在配置向导中重新授权');
    }
    const refreshed = await refreshOutlookAccessToken({
      clientId: cred.clientId,
      refreshToken: cred.refreshToken,
      fetchImpl: this.fetchImpl,
    });
    await this.mutateVault((vault) => {
      const prev = vault.providers.outlook;
      if (prev && prev.kind === 'outlook_oauth') {
        prev.accessToken = refreshed.accessToken;
        prev.refreshToken = refreshed.refreshToken ?? prev.refreshToken;
        prev.expiresAt = refreshed.expiresAt;
        prev.updatedAt = Date.now();
      }
    });
    return refreshed.accessToken;
  }

  /** Generate a complete Chinese customer onboarding guide with live account status & prompt examples. */
  async buildUsageGuide(wizardUrl?: string): Promise<Record<string, unknown>> {
    const status = await this.getPublicStatus();
    const connectedList = EMAIL_PROVIDER_IDS.filter((id) => status.providers[id].connected);

    return {
      summary:
        connectedList.length > 0
          ? `当前已连接 ${connectedList.length} 个邮箱（${connectedList.map((p) => `${p}: ${status.providers[p].email}`).join('，')}），可直接检索、读信、下载附件或创建草稿。`
          : '当前尚未绑定任何邮箱账号。强烈建议立即调用 `email_open_setup_wizard` 工具为用户弹出本机可视化引导配置页（密码直存本机加密库，无需手改 JSON 且不经过大模型）。',
      ...(wizardUrl ? { setupWizardUrl: wizardUrl } : {}),
      currentStatus: status,
      providerSetupSteps: {
        '163': [
          '1. 网页登录 https://mail.163.com （支持 163.com / 126.com / yeah.net），进入「设置 → POP3/SMTP/IMAP」。',
          '2. 开启「IMAP/SMTP 服务」，按提示生成 16 位「客户端授权密码」（注意：不是网页登录密码）。',
          '3. 调用 `email_open_setup_wizard` 在弹出的本地配置页中填入邮箱与授权码，点击「验证并连接」即可。',
        ],
        gmail: [
          '1. 确认个人 Google 账号已开启「两步验证（2-Step Verification）」。',
          '2. 打开 https://myaccount.google.com/apppasswords 生成 16 位「应用专用密码」。',
          '3. 国内网络环境请在配置向导顶部填入本机代理地址（如 http://127.0.0.1:7890），再填入 Gmail 地址与应用专用密码即可稳定连接。',
        ],
        outlook: [
          '1. 微软已全面停用个人 Outlook/Hotmail 密码直连 IMAP，必须使用 OAuth 2.0 授权。',
          '2. 在 Azure 应用注册（https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade）创建支持「个人 Microsoft 账号」的应用，并在「移动和桌面应用程序」平台勾选/填入回调地址 http://localhost，复制 Application (client) ID。',
          '3. 在本地配置页填入 Client ID 并点击「前往浏览器授权」（或直接调用 `email_outlook_login` 工具）完成一次微软登录即可自动续期。',
        ],
      },
      examplePromptsForUser: [
        '“帮我打开邮箱配置向导绑定我的 163 邮箱”',
        '“查看我 163 邮箱收件箱里最近 5 封未读邮件并总结重点”',
        '“搜索 Gmail 里发件人包含 amazon 的邮件，并把里面的 PDF 附件下载下来”',
        '“针对最新那封客户询盘邮件，帮我起草一封礼貌的英文回复存入草稿箱”',
      ],
    };
  }

  async executeTool(toolName: string, args: Record<string, unknown>, wizardUrlGetter?: () => Promise<string>): Promise<unknown> {
    if (toolName === 'email_usage_guide') {
      return this.buildUsageGuide();
    }

    if (toolName === 'email_open_setup_wizard') {
      if (!wizardUrlGetter) {
        throw new EmailConnectorStageError('UNKNOWN', 'Setup wizard server is unavailable');
      }
      const focus = typeof args.provider === 'string' ? args.provider : '';
      const baseUrl = await wizardUrlGetter();
      const targetUrl = focus ? `${baseUrl}&provider=${encodeURIComponent(focus)}` : baseUrl;
      const opened = this.autoOpenBrowser ? await openSystemBrowser(targetUrl) : false;
      return {
        ok: true,
        openedInBrowser: opened,
        wizardUrl: targetUrl,
        instructions:
          '已在本地启动可视化邮箱配置向导页。如果浏览器未自动弹出，请将 wizardUrl 发给用户点击打开；配置保存后无需重启 MCP 即可立即在对话中使用。',
      };
    }

    if (toolName === 'email_outlook_login') {
      const clientId = typeof args.client_id === 'string' ? args.client_id : undefined;
      const res = await this.startOutlookOAuth({ clientId, waitForCompletion: false });
      return {
        ok: true,
        status: 'awaiting_browser_authorization',
        authorizationUrl: res.authorizationUrl,
        instructions:
          '已拉起系统浏览器打开微软官方 OAuth 2.0 授权页（若未自动弹出，请让用户点击 authorizationUrl）。用户在浏览器点击「接受/允许」后即自动完成绑定，之后可调用 email_list_accounts 确认连接状态。',
      };
    }

    const { providers } = await this.getMergedState();
    const enabledIds = EMAIL_PROVIDER_IDS.filter((id) => {
      const c = providers[id];
      if (!c || !c.enabled) return false;
      return c.kind === 'imap_smtp' ? Boolean(c.email && c.authCode) : Boolean(c.refreshToken || c.accessToken);
    });

    if (toolName === 'email_list_accounts') {
      return {
        connectedCount: enabledIds.length,
        accounts: enabledIds.map((id) => {
          const c = providers[id]!;
          return {
            provider: id,
            email: c.email,
            displayName: c.displayName,
            permissionMode: c.permissionMode,
            canSend: c.permissionMode === 'allow_send',
            source: c.source ?? 'vault',
          };
        }),
        ...(enabledIds.length === 0
          ? {
              onboardingHint:
                '当前尚未连接任何邮箱。请主动询问用户需要绑定哪个邮箱（163 / Gmail / Outlook），并调用 `email_open_setup_wizard` 为用户弹出本地引导配置页。',
            }
          : {}),
      };
    }

    if (enabledIds.length === 0) {
      throw new EmailConnectorStageError(
        'INVALID_CREDENTIALS',
        '当前尚未配置或启用任何邮箱（163 / Gmail / Outlook）。请调用 `email_open_setup_wizard` 为用户打开本地可视化引导配置页完成绑定，或调用 `email_usage_guide` 查看配置步骤。'
      );
    }

    const resolveTarget = (rawProvider?: unknown): StoredEmailProviderCredential => {
      if (typeof rawProvider === 'string' && rawProvider.trim()) {
        const id = rawProvider.trim().toLowerCase() as EmailConnectorProviderId;
        const c = providers[id];
        if (!c || !c.enabled) {
          throw new EmailConnectorStageError(
            'INVALID_CREDENTIALS',
            `邮箱 "${rawProvider}" 尚未连接或已停用。当前已启用邮箱: ${enabledIds.join(', ')}。如需新增绑定请调用 email_open_setup_wizard。`
          );
        }
        return c;
      }
      if (enabledIds.length === 1) return providers[enabledIds[0]]!;
      throw new EmailConnectorStageError(
        'UNKNOWN',
        `当前已同时启用多个邮箱（${enabledIds.join(', ')}），请在参数中指定 provider（"163"、"gmail" 或 "outlook"）。`
      );
    };

    const cred = resolveTarget(args.provider);
    const getImapDeps = async (imapCred: ImapSmtpStoredCredential) => ({
      ...this.imapDeps,
      proxyUrl: await this.resolveProxyForProvider(imapCred.provider),
    });

    switch (toolName) {
      case 'email_list_folders': {
        if (cred.kind === 'imap_smtp') {
          return { provider: cred.provider, email: cred.email, folders: await listImapFolders(cred, await getImapDeps(cred)) };
        }
        const token = await this.ensureOutlookToken(cred);
        return { provider: 'outlook', email: cred.email, folders: await listOutlookFolders(token, this.fetchImpl) };
      }

      case 'email_search_messages': {
        const opts = {
          folder: typeof args.folder === 'string' ? args.folder : undefined,
          query: typeof args.query === 'string' ? args.query : undefined,
          from: typeof args.from === 'string' ? args.from : undefined,
          unreadOnly: typeof args.unread_only === 'boolean' ? args.unread_only : undefined,
          sinceDate: typeof args.since_date === 'string' ? args.since_date : undefined,
          limit: typeof args.limit === 'number' ? args.limit : 20,
        };
        const messages =
          cred.kind === 'imap_smtp'
            ? await searchImapMessages(cred, opts, await getImapDeps(cred))
            : await searchOutlookMessages(await this.ensureOutlookToken(cred), opts, this.fetchImpl);
        return { provider: cred.provider, email: cred.email, count: messages.length, messages };
      }

      case 'email_get_message': {
        const messageId = typeof args.message_id === 'string' ? args.message_id.trim() : '';
        if (!messageId) throw new EmailConnectorStageError('UNKNOWN', '缺少 message_id 参数');
        const folderHint = typeof args.folder === 'string' ? args.folder : undefined;
        if (cred.kind === 'imap_smtp') {
          const { detail } = await getImapMessage(cred, messageId, folderHint, await getImapDeps(cred));
          return { ...detail, bodyText: wrapUntrustedBody(detail.bodyText) };
        }
        const detail = await getOutlookMessage(await this.ensureOutlookToken(cred), messageId, this.fetchImpl);
        return { ...detail, bodyText: wrapUntrustedBody(detail.bodyText) };
      }

      case 'email_download_attachment': {
        const messageId = typeof args.message_id === 'string' ? args.message_id.trim() : '';
        const attachmentId = typeof args.attachment_id === 'string' ? args.attachment_id.trim() : '';
        if (!messageId || !attachmentId) {
          throw new EmailConnectorStageError('UNKNOWN', '缺少 message_id 或 attachment_id 参数');
        }
        const dlRoot = this.resolveDownloadRoot();
        await fs.mkdir(dlRoot, { recursive: true });

        let filename: string;
        let contentType: string;
        let content: Buffer;

        if (cred.kind === 'imap_smtp') {
          const folderHint = typeof args.folder === 'string' ? args.folder : undefined;
          const { rawAttachments } = await getImapMessage(cred, messageId, folderHint, await getImapDeps(cred));
          const found = rawAttachments.find((a) => a.id === attachmentId || a.filename === attachmentId);
          if (!found) throw new EmailConnectorStageError('UNKNOWN', `未找到附件: ${attachmentId}`);
          filename = found.filename;
          contentType = found.contentType;
          content = found.content;
        } else {
          const dl = await downloadOutlookAttachment(
            await this.ensureOutlookToken(cred),
            messageId,
            attachmentId,
            this.fetchImpl
          );
          filename = dl.filename;
          contentType = dl.contentType;
          content = dl.content;
        }

        const safeName = path.basename(filename).split('\0').join('_').replace(/[/\\:]/g, '_') || 'attachment.bin';
        const savedPath = resolveInsideDir(dlRoot, `${Date.now()}-${safeName}`);
        await fs.writeFile(savedPath, content);
        return { provider: cred.provider, savedPath, filename: safeName, contentType, sizeBytes: content.length };
      }

      case 'email_create_draft': {
        const compose = await this.parseComposeArgs(args);
        if (cred.kind === 'imap_smtp') {
          const res = await createImapDraft(cred, compose, await getImapDeps(cred));
          return { provider: cred.provider, status: 'draft_created', ...res };
        }
        const res = await createOutlookDraft(await this.ensureOutlookToken(cred), compose, this.fetchImpl);
        return { provider: 'outlook', status: 'draft_created', ...res };
      }

      case 'email_send_message': {
        this.assertCanSend(cred);
        const compose = await this.parseComposeArgs(args);
        if (cred.kind === 'imap_smtp') {
          const res = await sendSmtpEmail(cred, compose, await getImapDeps(cred));
          return { provider: cred.provider, status: 'sent', ...res };
        }
        await sendOutlookEmail(await this.ensureOutlookToken(cred), compose, this.fetchImpl);
        return { provider: 'outlook', status: 'sent', recipients: compose.to.length };
      }

      case 'email_reply_message': {
        this.assertCanSend(cred);
        const messageId = typeof args.message_id === 'string' ? args.message_id.trim() : '';
        const bodyText = typeof args.body_text === 'string' ? args.body_text : '';
        const replyAll = args.reply_all === true;
        if (!messageId || !bodyText.trim()) {
          throw new EmailConnectorStageError('UNKNOWN', '回复邮件需要提供 message_id 和 body_text');
        }
        if (cred.kind === 'outlook_oauth') {
          await replyOutlookEmail(await this.ensureOutlookToken(cred), messageId, bodyText, replyAll, this.fetchImpl);
          return { provider: 'outlook', status: 'replied', messageId };
        }
        const deps = await getImapDeps(cred);
        const { detail } = await getImapMessage(
          cred,
          messageId,
          typeof args.folder === 'string' ? args.folder : undefined,
          deps
        );
        const subject = /^re:/i.test(detail.subject) ? detail.subject : `Re: ${detail.subject}`;
        const cc = replyAll
          ? [...detail.to, ...(detail.cc ?? [])].filter((a) => !a.toLowerCase().includes(cred.email.toLowerCase()))
          : undefined;
        const sent = await sendSmtpEmail(
          cred,
          {
            to: [detail.from].filter(Boolean),
            cc,
            subject,
            bodyText,
            inReplyToMessageId: detail.internetMessageId,
            references: detail.internetMessageId ? [detail.internetMessageId] : undefined,
          },
          deps
        );
        return { provider: cred.provider, status: 'replied', messageId, ...sent };
      }

      case 'email_update_message': {
        const messageId = typeof args.message_id === 'string' ? args.message_id.trim() : '';
        if (!messageId) throw new EmailConnectorStageError('UNKNOWN', '缺少 message_id 参数');
        const rawMove = typeof args.move_to === 'string' ? args.move_to.trim().toLowerCase() : undefined;
        const moveToRole: 'archive' | 'trash' | 'inbox' | undefined =
          rawMove === 'archive' || rawMove === 'trash' || rawMove === 'inbox' ? rawMove : undefined;
        const input = {
          messageId,
          folder: typeof args.folder === 'string' ? args.folder : undefined,
          read: typeof args.read === 'boolean' ? args.read : undefined,
          flagged: typeof args.flagged === 'boolean' ? args.flagged : undefined,
          moveToRole,
          moveToFolder: !moveToRole && typeof args.move_to_folder === 'string' ? args.move_to_folder : undefined,
        };
        if (cred.kind === 'imap_smtp') {
          return { provider: cred.provider, ...(await updateImapMessageFlags(cred, input, await getImapDeps(cred))) };
        }
        return { provider: 'outlook', ...(await updateOutlookMessage(await this.ensureOutlookToken(cred), input, this.fetchImpl)) };
      }

      default:
        throw new EmailConnectorStageError('UNKNOWN', `未知工具: ${toolName}`);
    }
  }

  private assertCanSend(cred: StoredEmailProviderCredential): void {
    if (cred.permissionMode !== 'allow_send') {
      throw new EmailConnectorStageError(
        'UNKNOWN',
        `当前邮箱 ${cred.provider} (${cred.email ?? ''}) 处于安全模式（仅读取与创建草稿），已拦截直接对外发信。请改用 email_create_draft 存入草稿箱交由用户确认发送，或调用 email_open_setup_wizard 让用户在配置页开启「允许直接发送与回复邮件」。`
      );
    }
  }

  private async parseComposeArgs(args: Record<string, unknown>): Promise<EmailComposeInput> {
    const to = Array.isArray(args.to)
      ? args.to.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map((v) => v.trim())
      : typeof args.to === 'string' && args.to.trim()
        ? [args.to.trim()]
        : [];
    if (to.length === 0) throw new EmailConnectorStageError('UNKNOWN', '至少需要填写一个收件人邮箱 (to)');

    const cc = Array.isArray(args.cc)
      ? args.cc.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map((v) => v.trim())
      : undefined;
    const bcc = Array.isArray(args.bcc)
      ? args.bcc.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map((v) => v.trim())
      : undefined;

    const attachmentPaths = Array.isArray(args.attachment_paths)
      ? args.attachment_paths.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      : [];

    const attachments: EmailOutgoingAttachment[] = [];
    for (const p of attachmentPaths) {
      const resolved = resolveInsideDir(process.cwd(), p);
      if (!existsSync(resolved)) {
        throw new EmailConnectorStageError('UNKNOWN', `附件文件不存在: ${p}`);
      }
      const stat = await fs.stat(resolved);
      if (!stat.isFile() || stat.size > MAX_ATTACHMENT_UPLOAD_BYTES) {
        throw new EmailConnectorStageError('UNKNOWN', `附件无效或超过 20MB 限制: ${path.basename(resolved)}`);
      }
      attachments.push({
        filename: path.basename(resolved),
        content: await fs.readFile(resolved),
      });
    }

    return {
      to,
      cc,
      bcc,
      subject: typeof args.subject === 'string' ? args.subject.trim() : '',
      bodyText: typeof args.body_text === 'string' ? args.body_text : '',
      bodyHtml: typeof args.body_html === 'string' ? args.body_html : undefined,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  }
}
