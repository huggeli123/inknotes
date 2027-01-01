// Bundles the app's files (the repository's top folder) with the Worker, so it
// serves the app itself. Run before deploying (npm run deploy does).
//
// Each file is copied to src/app/<number>.bin and listed in src/app-files.js.
// Wrangler hands .bin files to the Worker as raw bytes, so serving one takes no
// work. (Unpacking MathJax from text took far longer than the 10 ms of CPU a
// request gets on Cloudflare's free plan. Static assets would do as well, but
// wrangler can't upload those through a proxy that fills in the API token.)
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, extname } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const out = new URL('src/app/', import.meta.url).pathname;
const skip = new Set(['server', 'tests', '.git', '.github', '.gitignore', '.assetsignore', 'node_modules']);
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
};
const files = [];
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name) || name.startsWith('.') || name.endsWith('.md')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { walk(path); continue; }
    const type = types[extname(name)];
    if (!type) continue;
    const data = readFileSync(path);
    writeFileSync(join(out, `${files.length}.bin`), data);
    files.push({ path: relative(root, path), type, hash: createHash('sha1').update(data).digest('hex').slice(0, 16) });
  }
})(root);
const q = JSON.stringify;
writeFileSync(new URL('src/app-files.js', import.meta.url), `// Made by build-app.mjs: do not edit.
${files.map((_, i) => `import f${i} from './app/${i}.bin';`).join('\n')}
export const APP_FILES = {
${files.map((f, i) => `  ${q(f.path)}: { type: ${q(f.type)}, hash: ${q(f.hash)}, body: f${i} },`).join('\n')}
};
`);
console.log(`Bundled ${files.length} app files:`, files.map(f => f.path).join(', '));
