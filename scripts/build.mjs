#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const extraNodePaths = (process.env.NODE_PATH ?? '')
  .split(path.delimiter)
  .map((p) => p.trim())
  .filter(Boolean);

const localEsbuild = path.join(ROOT, 'node_modules', 'esbuild');
const req = fs.existsSync(localEsbuild)
  ? createRequire(import.meta.url)
  : extraNodePaths.length > 0
    ? createRequire(path.join(extraNodePaths[0], '_noop.js'))
    : createRequire(import.meta.url);

const esbuild = req('esbuild');
const outFile = path.join(ROOT, 'bin', 'wenmai-email-mcp.cjs');

await esbuild.build({
  entryPoints: [path.join(ROOT, 'src', 'index.ts')],
  outfile: outFile,
  bundle: true,
  minify: true,
  treeShaking: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  banner: {
    js: '#!/usr/bin/env node',
  },
  nodePaths: extraNodePaths,
  tsconfig: path.join(ROOT, 'tsconfig.json'),
  define: {
    'import.meta.url': JSON.stringify('file:///C:/wenmai-email-mcp'),
  },
});

fs.chmodSync(outFile, 0o755);
const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
console.log(`Built bin/wenmai-email-mcp.cjs (${sizeKb} KB)`);

// Assemble clean distributable Codex plugin directory + zip archive from repo root
const codexManifestFile = path.join(ROOT, '.codex-plugin', 'plugin.json');
if (fs.existsSync(codexManifestFile)) {
  const distDir = path.join(ROOT, 'dist');
  const pluginDir = path.join(distDir, 'wenmai-email');
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(pluginDir, { recursive: true });

  for (const item of ['.codex-plugin', '.mcp.json', 'assets', 'skills']) {
    fs.cpSync(path.join(ROOT, item), path.join(pluginDir, item), { recursive: true });
  }
  fs.mkdirSync(path.join(pluginDir, 'bin'), { recursive: true });
  fs.copyFileSync(outFile, path.join(pluginDir, 'bin', 'wenmai-email-mcp.cjs'));

  const zipPath = path.join(distDir, 'wenmai-email.zip');
  execFileSync('zip', ['-r', '-q', zipPath, 'wenmai-email'], { cwd: distDir });

  const zipBuffer = fs.readFileSync(zipPath);
  const sha512Sri = `sha512-${crypto.createHash('sha512').update(zipBuffer).digest('base64')}`;
  const sha256Hex = crypto.createHash('sha256').update(zipBuffer).digest('hex');

  function calcDirBytes(dir) {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      total += entry.isDirectory() ? calcDirBytes(full) : fs.statSync(full).size;
    }
    return total;
  }

  const unpackedSize = calcDirBytes(pluginDir);
  const pluginManifest = JSON.parse(fs.readFileSync(codexManifestFile, 'utf8'));
  const versionedZipPath = path.join(distDir, `wenmai-email-${pluginManifest.version}.zip`);
  fs.copyFileSync(zipPath, versionedZipPath);

  const hubEntry = {
    name: pluginManifest.name,
    displayName: pluginManifest.interface.displayName,
    shortDescription: pluginManifest.interface.shortDescription,
    description: pluginManifest.description,
    version: pluginManifest.version,
    author: pluginManifest.interface.developerName,
    developerName: pluginManifest.interface.developerName,
    category: pluginManifest.interface.category,
    brandColor: pluginManifest.interface.brandColor,
    format: 'codex-plugin',
    dist: {
      tarball: `/api/client-extensions/${pluginManifest.name}/releases/${pluginManifest.version}/packages/any/any/download`,
      bundledTarball: 'wenmai-email.zip',
      integrity: sha512Sri,
      sha256: sha256Hex,
      unpackedSize,
    },
    engines: {
      wenmaiAgent: '>=1.2.0',
    },
    hubs: ['clientPlugin'],
    contributes: {
      codexPlugin: ['codex'],
      mcpServers: ['wenmai-email'],
      skills: ['wenmai-email'],
    },
  };

  fs.writeFileSync(
    path.join(distDir, 'index.json'),
    `${JSON.stringify(
      { schemaVersion: 1, generatedAt: new Date().toISOString(), extensions: { 'wenmai-email': hubEntry } },
      null,
      2
    )}\n`,
    'utf8'
  );

  console.log(
    `Packaged Codex plugin dist/wenmai-email.zip (${(zipBuffer.length / 1024).toFixed(1)} KB, integrity=${sha512Sri})`
  );
}
