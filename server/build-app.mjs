// Bundles the app's files (the repository's top folder) into src/app-files.js,
// so the Worker serves the app itself. Run before deploying (npm run deploy does).
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, extname } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const skip = new Set(['server', '.git', '.github', '.gitignore', '.assetsignore', 'node_modules']);
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
};
const files = {};
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name) || name.startsWith('.') || name.endsWith('.md')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { walk(path); continue; }
    const type = types[extname(name)];
    if (!type) continue;
    const data = readFileSync(path);
    files[relative(root, path)] = { type, hash: createHash('sha1').update(data).digest('hex').slice(0, 16), body: data.toString('base64') };
  }
})(root);
writeFileSync(new URL('src/app-files.js', import.meta.url), `// Made by build-app.mjs: do not edit.\nexport const APP_FILES = ${JSON.stringify(files)};\n`);
console.log(`Bundled ${Object.keys(files).length} app files:`, Object.keys(files).join(', '));
