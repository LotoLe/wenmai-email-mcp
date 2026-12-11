import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'wenmai-email-mcp.cjs');

/**
 * Minimal newline-delimited JSON-RPC 2.0 stdio client so tests run with ZERO external node_modules,
 * proving `bin/personal-email-mcp.cjs` works on a completely clean customer machine.
 */
class RawMcpStdioTestClient {
  constructor(envOverrides = {}) {
    this.proc = spawn(process.execPath, [BIN_PATH], {
      cwd: os.tmpdir(),
      env: {
        PATH: process.env.PATH ?? '',
        HOME: envOverrides.EMAIL_MCP_CONFIG_DIR ?? os.tmpdir(),
        EMAIL_MCP_NO_BROWSER: '1',
        ...envOverrides,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          }
        }
        idx = this.buffer.indexOf('\n');
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async initialize() {
    const res = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'zero-dep-test', version: '1.0.0' },
    });
    this.notify('notifications/initialized', {});
    return res;
  }

  async close() {
    this.proc.kill();
    await new Promise((resolve) => this.proc.once('exit', resolve));
  }
}

test('standalone bundle boots with zero node_modules and exposes tools, prompts, resources, and local wizard', async () => {
  const tempConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), 'email-mcp-standalone-test-'));
  const client = new RawMcpStdioTestClient({
    EMAIL_MCP_CONFIG_DIR: tempConfigDir,
  });

  try {
    const initRes = await client.initialize();
    assert.equal(initRes.serverInfo.name, 'wenmai-email');

    const toolsRes = await client.request('tools/list');
    const toolNames = toolsRes.tools.map((t) => t.name);
    assert.equal(toolNames.length, 14);
    assert.ok(toolNames.includes('open_email_console'));
    assert.ok(toolNames.includes('email_console_dispatch'));
    assert.ok(toolNames.includes('email_usage_guide'));
    assert.ok(toolNames.includes('email_open_setup_wizard'));
    assert.ok(toolNames.includes('email_outlook_login'));
    assert.ok(toolNames.includes('email_search_messages'));

    const promptsRes = await client.request('prompts/list');
    assert.equal(promptsRes.prompts.length, 3);

    const resourcesRes = await client.request('resources/list');
    const resourceUris = resourcesRes.resources.map((r) => r.uri);
    assert.ok(resourceUris.includes('ui://wenmai-email/console.html'));
    assert.ok(resourceUris.includes('email://guide/quickstart'));

    // Unconfigured onboarding hint check
    const accountsRes = await client.request('tools/call', {
      name: 'email_list_accounts',
      arguments: {},
    });
    const accountsJson = JSON.parse(accountsRes.content[0].text);
    assert.equal(accountsJson.connectedCount, 0);
    assert.match(accountsJson.onboardingHint, /open_email_console/);

    // Launch local setup wizard and test HTTP + CSRF protection
    const wizardRes = await client.request('tools/call', {
      name: 'email_open_setup_wizard',
      arguments: { provider: '163' },
    });
    const wizardJson = JSON.parse(wizardRes.content[0].text);
    assert.equal(wizardJson.ok, true);
    assert.match(wizardJson.wizardUrl, /^http:\/\/127\.0\.0\.1:\d+\/\?token=/);

    const parsedUrl = new URL(wizardJson.wizardUrl);
    const token = parsedUrl.searchParams.get('token');

    // Unauthorized request without token must return 401
    const unauthRes = await fetch(`http://127.0.0.1:${parsedUrl.port}/`);
    assert.equal(unauthRes.status, 401);

    // Valid token renders the Chinese onboarding wizard HTML with Bound Accounts Modal
    const htmlRes = await fetch(wizardJson.wizardUrl);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /个人邮箱配置/);
    assert.match(html, /已绑定邮箱/);
    assert.match(html, /accountsModalMask/);
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(inlineScript, 'inline script must be present');
    assert.doesNotThrow(() => new vm.Script(inlineScript));

    // Saving proxy via wizard API encrypts state in vault.enc.json
    const proxySaveRes = await fetch(`http://127.0.0.1:${parsedUrl.port}/api/proxy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Wizard-Token': token,
      },
      body: JSON.stringify({ proxyUrl: 'http://127.0.0.1:7890' }),
    });
    assert.equal(proxySaveRes.status, 200);
    const proxyData = await proxySaveRes.json();
    assert.equal(proxyData.data.proxyUrl, 'http://127.0.0.1:7890');
  } finally {
    await client.close();
    await fs.rm(tempConfigDir, { recursive: true, force: true });
  }
});
