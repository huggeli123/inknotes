// Shared by the tests, which run the app in Chromium with made-up notes.
//
//   cd server && npm install
//   cd ../tests && npm install && npx playwright install chromium && npm test
//
// APP_ROOT=<folder> tests another copy of the app, to see a test fail on older code.

const { chromium } = require('playwright');
const { test, after } = require('node:test');
const { spawn, execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');

const ROOT = path.resolve(process.env.APP_ROOT ?? path.join(__dirname, '..'));
const SERVER = path.join(ROOT, 'server');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Waits until check() gives something true, and returns that. */
async function until(check, what, ms = 10000) {
  for (const end = Date.now() + ms; ;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`waited ${ms / 1000} s in vain: ${what}`);
    await sleep(50);
  }
}

// ----- the app in a browser -----

/**
 * Serves the app's files, from the folder root() gives. change(path, text) may alter one on the way.
 * requests lists the paths asked for.
 */
async function serveApp({ change, root = () => ROOT } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let name = decodeURIComponent(req.url.split('?')[0]);
    requests.push(name);
    if (name.endsWith('/')) name += 'index.html';
    fs.readFile(path.join(root(), name), (err, data) => {
      if (err) return res.writeHead(404).end();
      const type = TYPES[path.extname(name)] ?? 'text/plain';
      if (change && /javascript|html/.test(type)) data = change(name, String(data)) ?? data;
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' }).end(data);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() };
}

let browser = null, app = null;
after(async () => { await browser?.close(); app?.close(); });

/** A device: its own storage, with a page for the app. */
async function device({ origin, width = 1366, height = 1024 } = {}) {
  browser ??= await chromium.launch();
  app ??= await serveApp();
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('dialog', d => d.accept());
  await page.addInitScript(inPage);
  const t = { context, page, errors, origin: origin ?? app.origin };
  t.launch = async (open = '.tiles canvas') => { await page.goto(`${t.origin}/`); if (open) await page.waitForSelector(open); };
  t.close = () => context.close();
  return t;
}

/** A test on one device. It also fails if the app threw an error (unless it clears t.errors). */
function appTest(name, fn) {
  test(name, async () => {
    const t = await device();
    try {
      await fn(t);
      assert.deepEqual(t.errors, [], 'errors in the app');
    } finally {
      await t.close();
    }
  });
}

/** Runs in every page, before the app: pointer input, and a count of tile drawing. */
function inPage() {
  window.sleep = ms => new Promise(r => setTimeout(r, ms));
  window.frame = () => new Promise(r => requestAnimationFrame(r));
  Element.prototype.setPointerCapture = () => {};
  window.pointer = (type, id, x, y, kind = 'pen') => {
    const size = kind === 'touch' ? 30 : 1;
    document.querySelector('#canvas').dispatchEvent(new PointerEvent(`pointer${type}`, {
      pointerId: id, pointerType: kind, clientX: x, clientY: y, pressure: 0.5, width: size, height: size, bubbles: true, cancelable: true }));
  };
  /** Draws (or drags) through these points with the Pencil, one a frame. */
  window.pencil = async (points, id = 1) => {
    pointer('down', id, ...points[0]);
    for (const p of points.slice(1)) { pointer('move', id, ...p); await frame(); }
    pointer('up', id, ...points.at(-1));
  };
  window.line = (x, y, n = 10) => pencil(Array.from({ length: n + 1 }, (_, i) => [x + i * 6, y + 8 * Math.sin(i / 2)]));
  window.tap = async (x, y, id = 1) => { pointer('down', id, x, y); await sleep(20); pointer('up', id, x, y); };
  // Each tile, or part of one, starts with the desk's colour.
  window.draws = [];
  const fillRect = CanvasRenderingContext2D.prototype.fillRect;
  CanvasRenderingContext2D.prototype.fillRect = function (...rect) {
    if (this.fillStyle === '#dbdbdb') {
      draws.push(rect);
      for (const end = performance.now() + (window.slowTiles ?? 0); performance.now() < end;);
    }
    return fillRect.apply(this, rect);
  };
}

/** Handwriting-like strokes, as storage has them. */
function makeInk(pages, strokesPerPage, seed = 1) {
  let s = seed * 7919 + 1;
  const random = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const round = v => Math.round(v * 100) / 100;
  const ink = [];
  for (let page = 0; page < pages; page++) {
    for (let k = 0; k < strokesPerPage; k++) {
      const x0 = 90 + Math.floor(k / 32) * 42 + random() * 6, y0 = 28 + page * 1188 + 96 + (k % 32) * 32 - 10 * random();
      const n = 40 + Math.floor(random() * 40), size = 5 + random() * 5, turn = 0.25 + random() * 0.2, p = [];
      let pressure = 0.3 + random() * 0.3;
      for (let i = 0; i < n; i++) {
        pressure = Math.min(0.9, Math.max(0.15, pressure + (random() - 0.5) * 0.04));
        p.push(round(x0 + i * 0.5 + size * 0.5 * Math.cos(i * turn)), round(y0 + size * Math.sin(i * turn)), round(pressure));
      }
      ink.push({ t: 'pen', c: '#000000', w: 3, p });
    }
  }
  return ink;
}

/**
 * Puts notes on the device, before the app starts. notes: [{id, ink, title, folderId, modified}],
 * ink stored as version 23 and older did; the first note is open. local: more for localStorage.
 */
async function seed(t, { notes, folders = [], local = {} }) {
  const library = {
    folders,
    notes: notes.map((n, i) => ({
      id: n.id, title: n.title ?? n.id, folderId: n.folderId ?? null, paper: 'lined', created: 1e12 + i, modified: n.modified ?? 1.7e12 + i * 6e4 })),
  };
  if (notes.length) local = { 'inknotes.current': notes[0].id, ...local };
  await t.page.goto(`${t.origin}/manifest.webmanifest`);
  await t.page.evaluate(async ({ library, drawings, local }) => {
    for (const [k, v] of Object.entries(local)) localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    const open = indexedDB.open('inknotes', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('kv'); open.result.createObjectStore('drawings'); };
    await new Promise(r => { open.onsuccess = r; });
    const tx = open.result.transaction(['kv', 'drawings'], 'readwrite');
    tx.objectStore('kv').put(library, 'library');
    for (const [id, ink] of drawings) tx.objectStore('drawings').put(ink, id);
    await new Promise(r => { tx.oncomplete = r; });
    open.result.close();
  }, { library, drawings: notes.filter(n => n.ink).map(n => [n.id, n.ink]), local });
}

/** What's in storage: {library, records: [[key, value]], ink(id): the note's strokes}. */
async function stored(t) {
  const { library, records } = await t.page.evaluate(() => new Promise(done => {
    const open = indexedDB.open('inknotes');
    open.onsuccess = () => {
      const tx = open.result.transaction(['kv', 'drawings']), drawings = tx.objectStore('drawings');
      const library = tx.objectStore('kv').get('library'), keys = drawings.getAllKeys(), values = drawings.getAll();
      tx.oncomplete = () => { open.result.close(); done({ library: library.result, records: keys.result.map((k, i) => [k, values.result[i]]) }); };
    };
  }));
  return { library, records, ink: id => records.filter(([k]) => k === id || k[0] === id).flatMap(([, v]) => v) };
}
const note = async (t, id) => (await stored(t)).library.notes.find(n => n.id === id);

// ----- a stand-in for the sync server, to make it fail or wait -----

const MOCK = 'http://sync.test';
/** localStorage of a device that's connected to it. */
const CONNECTED = { 'inknotes.server': MOCK, 'inknotes.sync': { key: 'k'.repeat(48), mcp: `${MOCK}/mcp/x` } };

/** answer(request) may give a response of its own; hello() what the socket says first. Returns the requests and sockets so far. */
async function mockServer(t, { answer, hello } = {}) {
  const log = [], sockets = [];
  await t.context.route(`${MOCK}/**`, async route => {
    const req = route.request();
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Bottom, X-Modified', 'Access-Control-Allow-Methods': '*' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const entry = { method: req.method(), path: new URL(req.url()).pathname, body: req.postDataBuffer() };
    log.push(entry);
    const own = await answer?.(entry);
    await route.fulfill({ status: own?.status ?? 200, headers, contentType: 'application/json',
      body: JSON.stringify(own?.body ?? { ok: true, need: { notes: [], folders: [] } }) }).catch(() => {});   // (the test may be over)
  });
  await t.context.routeWebSocket(/sync\.test/, ws => { sockets.push(ws); ws.send(JSON.stringify(hello?.() ?? { type: 'all', texts: [], created: [] })); });
  const sent = end => log.filter(e => e.method === 'PUT' && e.path.endsWith(end));
  return { log, sockets, sent, clear: () => { log.length = 0; } };
}

/** The ink in an upload of a page. */
const inkIn = entry => JSON.parse(entry.body[0] === 0x1f ? require('node:zlib').gunzipSync(entry.body) : entry.body);

// ----- the real sync server, run locally -----

async function syncServer() {
  execFileSync(process.execPath, ['build-app.mjs'], { cwd: SERVER });   // the app as it is now
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inknotes-'));
  const port = await new Promise(r => { const s = http.createServer().listen(0, () => { const { port } = s.address(); s.close(() => r(port)); }); });
  const child = spawn(process.execPath, [path.join(SERVER, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--local', '--ip', '127.0.0.1',
    '--port', port, '--inspector-port', 0, '--persist-to', dir, '--show-interactive-dev-session=false'],
  { cwd: SERVER, detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  let output = '';
  for (const out of [child.stdout, child.stderr]) out.on('data', d => { output += d; });
  const origin = `http://127.0.0.1:${port}`;
  const close = () => { try { process.kill(-child.pid); } catch {} fs.rmSync(dir, { recursive: true, force: true }); };
  try {
    await until(() => fetch(`${origin}/index.html`).then(r => r.ok, () => false), 'the server to start', 60000);
  } catch (err) { close(); throw new Error(`${err.message}\n${output}`); }
  return { origin, close };
}

module.exports = { assert, test, after, appTest, device, serveApp, seed, stored, note, makeInk, mockServer, CONNECTED, inkIn, syncServer, sleep, until, ROOT, SERVER };
