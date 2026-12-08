#!/usr/bin/env node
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
