// InkNotes sync server.
//
// The app on the iPad streams its notes here: the folder and note list, an
// image of each page, and the ink itself (as a backup). Claude sessions reach
// the notes through the MCP endpoint, a connector in Claude's settings, with
// tools to list notes, look at their pages, and add typed text to them. Text
// Claude adds is pushed to the app over a WebSocket and appears straight away.
//
// One person, one Durable Object ("main") holding everything in SQLite.
//
// Several devices can send notes here, each knowing only some of them. They
// send what changed (/api/changes), naming what they deleted; nothing is
// deleted for being absent. Times say which device changed something last: a
// page is refused if its ink is older than what's here, and a deleted note
// stays if another device has changed it since.
//
// Keys: the first app to call /api/claim with a key of its own becomes the
// owner; the app API then needs that key. Another device (or a fresh install)
// links with a 6-digit code the connected app shows (/api/pair, /api/link) and
// gets the same key; it then downloads the notes (/api/library, .../ink).
// The MCP endpoint's address holds a second, random key (/mcp/<key>), which
// the app shows for pasting into Claude.

import { DurableObject } from 'cloudflare:workers';
import { APP_FILES } from './app-files.js';

const APP_ORIGINS = ['https://huggeli123.github.io', 'http://localhost:8765', 'http://127.0.0.1:8765'];

// Page geometry, in the same units as the app (see js/editor.js).
const PAGE_W = 820, PAGE_H = 1160, SPACING = 32;
const TEXT_X = SPACING * 2.5 + 10;   // just right of the margin line
const TEXT_SIZE = 20;

export default {
  fetch(req, env) {
    const { pathname } = new URL(req.url);
    // The notes; everything else is the app's own files.
    if (pathname.startsWith('/api/') || pathname.startsWith('/mcp/')) {
      return env.NOTES.get(env.NOTES.idFromName('main')).fetch(req);
    }
    return serveApp(req);
  },
};

/** The app's own files, built into src/app-files.js and src/app/ by build-app.mjs. */
function serveApp(req) {
  let { pathname } = new URL(req.url);
  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = APP_FILES[pathname.replace(/^\/+/, '')];
  if (!file) return new Response('Not found', { status: 404 });
  const headers = { 'Content-Type': file.type, ETag: `"${file.hash}"`, 'Cache-Control': 'no-cache' };
  if (req.headers.get('if-none-match') === headers.ETag) return new Response(null, { status: 304, headers });
  return new Response(file.body, { headers });
}

export class Notes extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    for (const q of [
      'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)',
      'CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, name TEXT, parent TEXT)',
      // pending: created by Claude, not yet seen in the app's list. (pages isn't used any more: the pages table tells.)
      `CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, title TEXT, folder TEXT, paper TEXT,
        modified INTEGER, pages INTEGER DEFAULT 0, pending INTEGER DEFAULT 0)`,
      // bottom: lowest ink on the page, in page units from the page's top.
      `CREATE TABLE IF NOT EXISTS pages (note TEXT, n INTEGER, png BLOB, ink BLOB, bottom REAL DEFAULT 0,
        updated INTEGER, PRIMARY KEY (note, n))`,
      `CREATE TABLE IF NOT EXISTS texts (id TEXT PRIMARY KEY, note TEXT, page INTEGER, x REAL, y REAL,
        w REAL, size REAL, text TEXT, created INTEGER)`,
      // When each page's ink last changed, on the device it came from. Kept when a page
      // is emptied (gone), so that an older copy of it on another device doesn't come back.
      `CREATE TABLE IF NOT EXISTS times (note TEXT, n INTEGER, modified INTEGER, gone INTEGER DEFAULT 0,
        PRIMARY KEY (note, n)) WITHOUT ROWID`,
    ]) this.sql.exec(q);
    // Added later: the text's look (JSON), and its height as the app measured it.
    for (const col of ['style TEXT', 'h REAL']) {
      try { this.sql.exec(`ALTER TABLE texts ADD COLUMN ${col}`); } catch {}
    }
  }

  /** Texts as the app wants them: position, wording and look. */
  #texts(where = '', ...args) {
    return this.sql.exec(`SELECT * FROM texts ${where} ORDER BY created`, ...args).toArray().map(textOut);
  }

  #kv(k, v) {
    if (v === undefined) return this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray()[0]?.v;
    this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, v);
  }

  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path.startsWith('/mcp/')) {
        const key = this.#kv('mcpKey');
        if (!key || path !== `/mcp/${key}`) return new Response('Not found', { status: 404 });
        return await this.#mcp(req);
      }
      if (path.startsWith('/api/')) {
        const cors = corsHeaders(req);
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
        const res = await this.#api(req, url);
        for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
        return res;
      }
      if (path === '/') return new Response('InkNotes sync server\n');
      return new Response('Not found', { status: 404 });
    } catch (err) {
      return Response.json({ error: String(err?.message || err) }, { status: 500 });
    }
  }

  // ----- the app's API -----

  async #api(req, url) {
    const path = url.pathname, m = req.method;

    if (path === '/api/claim' && m === 'POST') {
      const { key } = await req.json();
      if (typeof key !== 'string' || key.length < 32) return Response.json({ error: 'bad key' }, { status: 400 });
      const owner = this.#kv('appKey');
      if (owner && owner !== key) return Response.json({ error: 'This server already belongs to another copy of the app.' }, { status: 403 });
      if (!owner) { this.#kv('appKey', key); this.#kv('mcpKey', randomKey()); }
      return Response.json({ mcp: `${url.origin}/mcp/${this.#kv('mcpKey')}` });
    }

    if (path === '/api/link' && m === 'POST') {
      const { code } = await req.json();
      const pair = JSON.parse(this.#kv('pair') || 'null');
      const tries = +(this.#kv('pairTries') || 0);
      if (!pair || Date.now() > pair.expires || tries >= 5) return Response.json({ error: 'That code has expired. Show a new one on your other device.' }, { status: 403 });
      if (String(code).trim() !== pair.code) {
        this.#kv('pairTries', String(tries + 1));
        return Response.json({ error: 'That code is not right.' }, { status: 403 });
      }
      this.#kv('pair', 'null');
      return Response.json({ key: this.#kv('appKey'), mcp: `${url.origin}/mcp/${this.#kv('mcpKey')}` });
    }

    const given = path === '/api/ws' ? url.searchParams.get('key') : req.headers.get('authorization')?.replace(/^Bearer /, '');
    if (!given || given !== this.#kv('appKey')) return Response.json({ error: 'not allowed' }, { status: 401 });

    if (path === '/api/ws') {
      if (req.headers.get('upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify(this.#everything()));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (path === '/api/pair' && m === 'POST') {
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, '0');
      this.#kv('pair', JSON.stringify({ code, expires: Date.now() + 10 * 60e3 }));
      this.#kv('pairTries', '0');
      return Response.json({ code, minutes: 10 });
    }

    if (path === '/api/library' && m === 'GET') {
      return Response.json({
        folders: this.sql.exec('SELECT id, name, parent AS parentId FROM folders').toArray(),
        notes: this.sql.exec(`SELECT id, title, folder AS folderId, paper, modified,
          (SELECT COALESCE(MAX(n) + 1, 0) FROM pages WHERE note = notes.id) AS pages FROM notes WHERE pending = 0`).toArray(),
      });
    }

    if (path === '/api/changes' && m === 'PUT') {
      const changes = await req.json();
      return Response.json({ need: this.ctx.storage.transactionSync(() => this.#change(changes)) });
    }

    // Version 23 of the app and older send their whole list after every change.
    // A note missing from it may just not be on that device, so it stays.
    if (path === '/api/library' && m === 'PUT') {
      const { folders = [], notes = [] } = await req.json();
      this.ctx.storage.transactionSync(() => this.#change({
        folders: folders.map(f => ({ name: '', parentId: null, ...f })),
        notes: notes.map(n => ({ title: '', folderId: null, paper: 'lined', ...n })),
      }));
      return Response.json({ ok: true });
    }

    if (path === '/api/texts/heights' && m === 'PUT') {
      for (const [id, h] of Object.entries(await req.json())) {
        if (Number.isFinite(h)) this.sql.exec('UPDATE texts SET h = ? WHERE id = ?', h, id);
      }
      return Response.json({ ok: true });
    }

    const page = path.match(/^\/api\/notes\/([\w-]+)\/pages\/(\d+)(?:\/(image|ink))?$/);
    if (page) return await this.#page(req, page[1], +page[2], page[3]);

    return Response.json({ error: 'not found' }, { status: 404 });
  }

  /** One page of a note: its image, its ink, or (to delete it) the page itself. */
  async #page(req, note, n, kind) {
    const body = req.method === 'PUT' && kind ? new Uint8Array(await req.arrayBuffer()) : null;
    const time = this.sql.exec('SELECT modified FROM times WHERE note = ? AND n = ?', note, n).toArray()[0]?.modified;
    if (req.method === 'GET' && kind) {
      const row = this.sql.exec(`SELECT ${kind === 'image' ? 'png' : 'ink'} AS b FROM pages WHERE note = ? AND n = ?`, note, n).toArray()[0];
      if (!row?.b) return new Response(null, { status: 404 });
      return new Response(row.b, { headers: { 'Content-Type': kind === 'image' ? 'image/png' : 'application/octet-stream', 'X-Modified': String(time ?? 0) } });
    }

    // When this page's ink last changed on that device. Version 23 and older don't say: they send it right after.
    const mine = +(req.headers.get('x-modified') ?? Date.now());
    if (!body && (req.method !== 'DELETE' || kind)) return Response.json({ error: 'not found' }, { status: 404 });
    if (time > mine) return Response.json({ error: 'changed since on another device' }, { status: 409 });
    const stamp = gone => this.sql.exec('INSERT OR REPLACE INTO times (note, n, modified, gone) VALUES (?, ?, ?, ?)', note, n, mine, gone);
    if (!body) {
      this.sql.exec('DELETE FROM pages WHERE note = ? AND n = ?', note, n);
      stamp(1);
      return Response.json({ ok: true });
    }
    // (Before the size is checked: a page that's too big isn't one to ask for again.)
    this.sql.exec('INSERT OR IGNORE INTO pages (note, n) VALUES (?, ?)', note, n);
    if (body.length > 1.8e6) return Response.json({ error: 'too big' }, { status: 413 });
    if (kind === 'image') {
      const bottom = +(req.headers.get('x-bottom') || 0);
      this.sql.exec('UPDATE pages SET png = ?, bottom = ?, updated = ? WHERE note = ? AND n = ?', body, bottom, Date.now(), note, n);
    } else {
      this.sql.exec('UPDATE pages SET ink = ? WHERE note = ? AND n = ?', body, note, n);
      stamp(0);
    }
    return Response.json({ ok: true });
  }

  #noteRow(id) { return this.sql.exec('SELECT * FROM notes WHERE id = ?', id).toArray()[0]; }

  /**
   * Takes in a device's changes to the folder and note list: {folders, notes}
   * with the fields that changed, and gone: the ids of the folders deleted, and
   * {id: when that device's copy last changed} for the notes.
   * Returns the ids it needs sent again whole: a change to something that isn't
   * here (another device deleted it), or a note without all the pages it says it has.
   * Writes only rows that differ: there's a daily allowance of writes.
   */
  #change({ folders = [], notes = [], gone = {} }) {
    const need = { folders: [], notes: [] };
    const has = (item, ...fields) => fields.every(f => item[f] !== undefined);
    for (const [id, modified] of Object.entries(gone.notes ?? {})) {
      // Changed since on another device: whoever deleted it hasn't seen that. (Pending: Claude made it, with this clock.)
      const row = this.#noteRow(id);
      if (!row || row.pending || row.modified <= modified) this.#forget(id);
    }
    for (const id of gone.folders ?? []) {
      this.sql.exec('DELETE FROM folders WHERE id = ?', id);
      // What another device put in it stays.
      this.sql.exec('UPDATE folders SET parent = NULL WHERE parent = ?', id);
      this.sql.exec('UPDATE notes SET folder = NULL WHERE folder = ?', id);
    }

    for (const f of folders) {
      const old = this.sql.exec('SELECT * FROM folders WHERE id = ?', f.id).toArray()[0];
      if (!old && !has(f, 'name', 'parentId')) { need.folders.push(f.id); continue; }
      const name = has(f, 'name') ? f.name : old.name, parent = has(f, 'parentId') ? f.parentId : old.parent;
      if (old?.name !== name || old.parent !== parent) this.sql.exec('INSERT OR REPLACE INTO folders VALUES (?, ?, ?)', f.id, name, parent);
    }

    for (const n of notes) {
      const old = this.#noteRow(n.id), modified = n.modified ?? 0, whole = has(n, 'title', 'folderId', 'paper');
      if (!old && !whole) { need.notes.push(n.id); continue; }
      const last = old && !old.pending ? old.modified : 0;   // (pending: that's only when Claude made it)
      const stale = last > modified;
      // A device that sends a note whole doesn't say what it changed: if its copy is older, nothing.
      if (stale && whole) continue;
      const next = {
        title: has(n, 'title') ? n.title : old.title,
        folder: has(n, 'folderId') ? n.folderId : old.folder,
        paper: has(n, 'paper') ? n.paper : old.paper,
        modified: Math.max(modified, last),
        pending: 0,
      };
      if (!old || Object.keys(next).some(k => next[k] !== old[k])) {
        this.sql.exec(`INSERT INTO notes (id, title, folder, paper, modified, pending) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET title = excluded.title, folder = excluded.folder, paper = excluded.paper,
          modified = excluded.modified, pending = excluded.pending`, n.id, ...Object.values(next));
      }
      // (Pages another device emptied count as being here.)
      const here = n.pages && this.sql.exec(`SELECT COUNT(*) AS c FROM (SELECT n FROM pages WHERE note = ?1 AND n < ?2
        UNION SELECT n FROM times WHERE note = ?1 AND n < ?2)`, n.id, n.pages).one().c;
      if (here < n.pages) need.notes.push(n.id);
    }
    return need;
  }

  #forget(id) {
    this.sql.exec('DELETE FROM notes WHERE id = ?', id);
    this.sql.exec('DELETE FROM pages WHERE note = ?', id);
    this.sql.exec('DELETE FROM times WHERE note = ?', id);
    this.sql.exec('DELETE FROM texts WHERE note = ?', id);
  }

  /** What the app is sent when it connects: all of Claude's text, and notes Claude made. */
  #everything() {
    return {
      type: 'all',
      texts: this.#texts(),
      created: this.sql.exec('SELECT id, title, folder FROM notes WHERE pending = 1').toArray(),
    };
  }

  #broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) { try { ws.send(data); } catch {} }
  }

  #textsChanged(note) {
    this.#broadcast({ type: 'texts', note, texts: this.#texts('WHERE note = ?', note) });
  }

  webSocketMessage(ws, msg) { if (msg === 'ping') ws.send('pong'); }
  webSocketClose(ws, code) { try { ws.close(code); } catch {} }

  // ----- MCP (for Claude) -----

  async #mcp(req) {
    if (req.method === 'GET') return new Response('Use POST', { status: 405, headers: { Allow: 'POST' } });
    if (req.method === 'DELETE') return new Response(null, { status: 204 });
    if (req.method !== 'POST') return new Response('Use POST', { status: 405 });
    const body = await req.json();
    const one = async msg => {
      if (msg.id === undefined || msg.id === null) return null; // a notification
      try {
        return { jsonrpc: '2.0', id: msg.id, result: await this.#rpc(msg.method, msg.params ?? {}) };
      } catch (err) {
        return { jsonrpc: '2.0', id: msg.id, error: { code: err.code ?? -32603, message: String(err.message || err) } };
      }
    };
    const out = Array.isArray(body) ? (await Promise.all(body.map(one))).filter(Boolean) : await one(body);
    if (!out || (Array.isArray(out) && !out.length)) return new Response(null, { status: 202 });
    return Response.json(out);
  }

  async #rpc(method, params) {
    if (method === 'initialize') {
      return {
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'inknotes', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      };
    }
    if (method === 'ping') return {};
    if (method === 'tools/list') return { tools: TOOLS };
    if (method === 'tools/call') {
      const fn = this.tools[params.name];
      if (!fn) throw Object.assign(new Error(`Unknown tool ${params.name}`), { code: -32602 });
      try {
        return await fn.call(this, params.arguments ?? {});
      } catch (err) {
        return { content: [{ type: 'text', text: String(err.message || err) }], isError: true };
      }
    }
    throw Object.assign(new Error(`Unknown method ${method}`), { code: -32601 });
  }

  #note(id) {
    const note = this.#noteRow(id);
    if (!note) throw new Error(`No note with id ${id}. Use list_notes to see the notes.`);
    return note;
  }

  #pageCount(id) {
    this.#note(id);   // (throws if it isn't there)
    const p = this.sql.exec('SELECT MAX(n) AS m FROM pages WHERE note = ?', id).toArray()[0]?.m;
    const t = this.sql.exec('SELECT MAX(page) AS m FROM texts WHERE note = ?', id).toArray()[0]?.m;
    return Math.max((p ?? -1) + 1, (t ?? -1) + 1, 1);
  }

  /** Lowest point used on a page (ink or text), in page units. */
  #bottom(note, page) {
    let y = this.sql.exec('SELECT bottom FROM pages WHERE note = ? AND n = ?', note, page).toArray()[0]?.bottom ?? 0;
    for (const t of this.sql.exec('SELECT * FROM texts WHERE note = ? AND page = ?', note, page).toArray()) {
      y = Math.max(y, t.y + (t.h || textHeight(t)));
    }
    return y;
  }

  tools = {
    async list_notes() {
      const folders = this.sql.exec('SELECT * FROM folders').toArray();
      const notes = this.sql.exec('SELECT * FROM notes ORDER BY modified DESC').toArray();
      if (!notes.length) return text('There are no notes yet (or the app has not synced). The app syncs while it is open and online.');
      const lines = [], known = new Set(folders.map(f => f.id));
      const place = id => (known.has(id) ? id : null);   // another device may have deleted the folder
      const list = (folder, depth) => {
        const pad = '  '.repeat(depth);
        for (const n of notes.filter(n => place(n.folder) === folder)) {
          lines.push(`${pad}- "${n.title}" (id ${n.id}, ${this.#pageCount(n.id)} page(s), changed ${when(n.modified)})`);
        }
        for (const f of folders.filter(f => place(f.parent) === folder).sort((a, b) => a.name.localeCompare(b.name))) {
          lines.push(`${pad}Folder "${f.name}" (id ${f.id}):`);
          list(f.id, depth + 1);
        }
      };
      list(null, 0);
      return text(lines.join('\n'));
    },

    async view_note({ note_id, pages }) {
      const note = this.#note(note_id);
      const count = this.#pageCount(note_id);
      let wanted = Array.isArray(pages) && pages.length ? pages.map(p => p - 1) : [...Array(count).keys()];
      wanted = wanted.filter(n => n >= 0 && n < count);
      const more = wanted.length > 4 ? `Showing the last 4 of pages ${wanted.map(n => n + 1).join(', ')}; ask for others with "pages". ` : '';
      wanted = wanted.slice(-4);
      const content = [{ type: 'text', text: `Note "${note.title}" (id ${note.id}), ${count} page(s). ${more}Each page is ${PAGE_W} × ${PAGE_H} units; images are scaled.` }];
      for (const n of wanted) {
        const row = this.sql.exec('SELECT png, updated FROM pages WHERE note = ? AND n = ?', note_id, n).toArray()[0];
        const texts = this.sql.exec('SELECT * FROM texts WHERE note = ? AND page = ? ORDER BY y', note_id, n).toArray();
        let caption = `Page ${n + 1}` + (row?.updated ? ` (image from ${when(row.updated)})` : ' (no image yet: empty, or not synced yet)');
        if (texts.length) caption += '\nYour text on this page:\n' + texts.map(t => `- id ${t.id} at x=${Math.round(t.x)}, y=${Math.round(t.y)}${t.h ? `, ${Math.round(t.h)} tall` : ''}: ${JSON.stringify(t.text)}`).join('\n');
        content.push({ type: 'text', text: caption });
        if (row?.png) content.push({ type: 'image', data: base64(row.png), mimeType: 'image/png' });
      }
      return { content };
    },

    async add_text(args) {
      const { note_id, text: body, page, y, x } = args;
      this.#note(note_id);
      if (typeof body !== 'string' || !body.trim()) throw new Error('text is empty');
      const style = styleFrom(args);
      const size = style.size ?? TEXT_SIZE;
      const left = clampNum(x, 0, PAGE_W - 40) ?? TEXT_X;
      const w = clampNum(args.width, 40, PAGE_W - left - 10) ?? PAGE_W - left - 40;
      const h = textHeight({ text: body, w, size });
      let n = page ? page - 1 : this.#pageCount(note_id) - 1;
      if (n < 0) throw new Error('page starts at 1');
      let top = y ?? Math.max(SPACING * 3 - size, this.#bottom(note_id, n) + SPACING);
      // No room left on the page: start the next one.
      if (y == null && top + h > PAGE_H - 40) { n += 1; top = SPACING * 3 - size; }
      const id = randomKey().slice(0, 10);
      this.sql.exec('INSERT INTO texts (id, note, page, x, y, w, size, text, created, style) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id, note_id, n, left, top, w, size, body, Date.now(), JSON.stringify(style));
      this.#textsChanged(note_id);
      return text(`Added text ${id} on page ${n + 1} at x=${Math.round(left)}, y=${Math.round(top)}, about ${Math.round(h)} tall. It shows in the app right away (if the app is open).`);
    },

    async edit_text(args) {
      const { text_id, text: body, page, x, y } = args;
      const t = this.sql.exec('SELECT * FROM texts WHERE id = ?', text_id).toArray()[0];
      if (!t) throw new Error(`No text with id ${text_id}`);
      const style = { ...JSON.parse(t.style || '{}'), ...styleFrom(args) };
      for (const k of Object.keys(style)) if (style[k] === null) delete style[k];
      const left = clampNum(x, 0, PAGE_W - 40) ?? t.x;
      const w = clampNum(args.width, 40, PAGE_W - left - 10) ?? Math.min(t.w, PAGE_W - left - 10);
      this.sql.exec('UPDATE texts SET text = ?, page = ?, x = ?, y = ?, w = ?, size = ?, style = ?, h = NULL WHERE id = ?',
        body ?? t.text, page ? page - 1 : t.page, left, y ?? t.y, w, args.size === null ? TEXT_SIZE : style.size ?? t.size, JSON.stringify(style), text_id);
      this.#textsChanged(t.note);
      return text(`Changed text ${text_id}.`);
    },

    async delete_text({ text_id }) {
      const t = this.sql.exec('SELECT * FROM texts WHERE id = ?', text_id).toArray()[0];
      if (!t) throw new Error(`No text with id ${text_id}`);
      this.sql.exec('DELETE FROM texts WHERE id = ?', text_id);
      this.#textsChanged(t.note);
      return text(`Deleted text ${text_id}.`);
    },

    async create_note({ title, folder_id }) {
      if (folder_id && !this.sql.exec('SELECT id FROM folders WHERE id = ?', folder_id).toArray().length) {
        throw new Error(`No folder with id ${folder_id}`);
      }
      const id = crypto.randomUUID();
      const t = String(title || 'New note');
      this.sql.exec('INSERT INTO notes (id, title, folder, paper, modified, pending) VALUES (?, ?, ?, ?, ?, 1)',
        id, t, folder_id ?? null, 'lined', Date.now());
      this.#broadcast({ type: 'created', note: { id, title: t, folder: folder_id ?? null } });
      return text(`Created note "${t}" with id ${id}. Add text to it with add_text.`);
    },
  };
}

const INSTRUCTIONS = `InkNotes is a handwriting notes app on the user's iPad. These tools see the same notes: \
pages of handwriting (as images) and typed text you add. Typical use: write questions into a note with add_text, \
let the user answer by hand, then look at their answers with view_note. Text you add appears in the app at once. \
Page images refresh a couple of seconds after the user stops writing, while the app is open and online.`;

const FONT_NAMES = ['sans', 'serif', 'mono', 'rounded', 'hand'];
const STYLE_PROPS = {
  font: { type: 'string', enum: FONT_NAMES, description: 'sans (default, the system font), serif, mono, rounded, or hand (handwriting style).' },
  size: { type: 'number', minimum: 8, maximum: 96, description: `Font size in page units (default ${TEXT_SIZE}; ruled lines are ${SPACING} apart).` },
  color: { type: 'string', description: 'Text colour: a CSS colour name or #hex (default a deep purple, #3a2fb0).' },
  bold: { type: 'boolean' },
  italic: { type: 'boolean' },
  align: { type: 'string', enum: ['left', 'center', 'right'], description: 'Within the text\'s width (default left).' },
  background: { type: 'string', description: 'Highlight colour behind the text (CSS colour or #hex), e.g. #fff3b0. Default none.' },
  width: { type: 'number', description: 'Width the text wraps to. Default: to the right edge, less a margin.' },
};

const TOOLS = [
  {
    name: 'list_notes',
    description: 'Lists the folders and notes, with each note\'s id, page count and when it last changed.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'view_note',
    description: 'Shows pages of a note as images of the handwriting (and your own typed text on them, with ids). By default all pages, up to the last 4.',
    inputSchema: {
      type: 'object',
      properties: {
        note_id: { type: 'string' },
        pages: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Page numbers to show, from 1.' },
      },
      required: ['note_id'],
    },
  },
  {
    name: 'add_text',
    description: `Writes typed text into a note: a question, a hint, a worked solution, a heading. By default it goes \
below everything already on the last page (or on a new page when full), leaving room under it for the user to write.
Formatting: LaTeX maths as $inline$ or $$display$$ (also \\( \\) and \\[ \\]); **bold** and *italic*; new lines are kept.
Pages are ${PAGE_W} units wide and ${PAGE_H} tall, ruled every ${SPACING} units from y=${SPACING * 3}, margin line at x=${SPACING * 2.5}.`,
    inputSchema: {
      type: 'object',
      properties: {
        note_id: { type: 'string' },
        text: { type: 'string', description: 'The text. LaTeX in $…$ or $$…$$; **bold**, *italic*.' },
        ...STYLE_PROPS,
        page: { type: 'integer', minimum: 1, description: 'Page to write on, from 1. Default: the last page.' },
        y: { type: 'number', description: 'Distance from the top of the page to the top of the text. Default: below what is there.' },
        x: { type: 'number', description: `Distance from the left edge. Default ${TEXT_X} (just right of the margin).` },
      },
      required: ['note_id', 'text'],
    },
  },
  {
    name: 'edit_text',
    description: 'Changes text you added earlier: its wording, look, or place. Give only what changes; null resets a style option to its default.',
    inputSchema: {
      type: 'object',
      properties: {
        text_id: { type: 'string' },
        text: { type: 'string' },
        ...STYLE_PROPS,
        page: { type: 'integer', minimum: 1 },
        x: { type: 'number' },
        y: { type: 'number' },
      },
      required: ['text_id'],
    },
  },
  {
    name: 'delete_text',
    description: 'Removes text you added earlier.',
    inputSchema: { type: 'object', properties: { text_id: { type: 'string' } }, required: ['text_id'] },
  },
  {
    name: 'create_note',
    description: 'Creates a new, empty note (in a folder, if given). It appears in the app when the app is open.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, folder_id: { type: 'string' } }, required: ['title'] },
  },
];

// ----- text style -----

const COLOR = /^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\([\d\s.,%]+\))$/i;

/** The style options given in a tool call, checked (null where given as null, to reset). */
function styleFrom(a) {
  const out = {};
  if (a.font !== undefined) out.font = a.font === null || FONT_NAMES.includes(a.font) ? a.font : bad('font', a.font);
  if (a.size !== undefined) out.size = a.size === null ? null : clampNum(a.size, 8, 96);
  if (a.color !== undefined) out.color = a.color === null || COLOR.test(a.color) ? a.color : bad('color', a.color);
  if (a.background !== undefined) out.bg = a.background === null || COLOR.test(a.background) ? a.background : bad('background', a.background);
  if (a.bold !== undefined) out.bold = a.bold === null ? null : !!a.bold;
  if (a.italic !== undefined) out.italic = a.italic === null ? null : !!a.italic;
  if (a.align !== undefined) out.align = a.align === null || ['left', 'center', 'right'].includes(a.align) ? a.align : bad('align', a.align);
  return out;
}
function bad(name, v) { throw new Error(`${name} can't be ${JSON.stringify(v)}`); }
const clampNum = (v, lo, hi) => (v == null || !Number.isFinite(+v) ? undefined : Math.min(hi, Math.max(lo, +v)));

function textOut(t) {
  const { style, created, ...rest } = t;
  return { ...rest, ...JSON.parse(style || '{}') };
}

// ----- helpers -----

const text = s => ({ content: [{ type: 'text', text: s }] });

/** Rough height of wrapped text (the app lays it out exactly when drawing). */
function textHeight({ text, w, size }) {
  const perLine = Math.max(1, Math.floor(w / (size * 0.52)));
  const displays = (String(text).match(/\$\$|\\\[/g) || []).length / 2;
  const plain = String(text).replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]/g, '');
  const lines = plain.split('\n').reduce((n, para) => n + Math.max(1, Math.ceil(para.length / perLine)), 0);
  return lines * size * 1.5 + displays * size * 3;
}

function when(ms) {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function randomKey() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}

function base64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function corsHeaders(req) {
  const origin = req.headers.get('origin');
  return {
    'Access-Control-Allow-Origin': APP_ORIGINS.includes(origin) ? origin : APP_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Bottom, X-Modified',
    'Access-Control-Expose-Headers': 'X-Modified',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
