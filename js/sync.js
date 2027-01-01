// Streams the notes to the InkNotes sync server (server/ in this repo), where
// Claude sessions can see them through the server's MCP connector, and brings
// back the text Claude writes into notes, live.
//
// What goes up, a moment after each change: the folder and note list, an image
// of each page that changed (what Claude looks at), and that page's ink (a
// backup). What comes down, over a WebSocket: Claude's text, and notes Claude
// creates. Uploads wait while offline and go when the connection is back.

import { PAGE_H, pageTop, packStrokes, unpackStrokes, renderPageImage, pagesUsed } from './editor.js';
import { ensureMath, textHeight } from './text.js';

// The app is served by the sync server itself; a copy elsewhere (or a test,
// with localStorage 'inknotes.server') talks to it across the web.
export const HOME = 'https://inknotes.huggeli123.workers.dev';
const SERVER = localStorage.getItem('inknotes.server')
  || (location.hostname.endsWith('.workers.dev') ? location.origin : HOME);
const IMAGE_SCALE = 1.25;          // page images 1025 × 1450 pixels
const CONFIG = 'inknotes.sync', TEXTS = 'inknotes.texts', SENT = 'inknotes.sync.sent';

export class Sync {
  /**
   * strokesOf(id): the open note's strokes, or null for other notes (read from storage).
   * onTexts(noteId): Claude's text for a note changed. onCreated(note): Claude made a note.
   * onStatus(text): a short line saying how syncing is going.
   */
  constructor({ store, strokesOf, onTexts, onCreated, onStatus }) {
    Object.assign(this, { store, strokesOf, onTexts, onCreated, onStatus });
    this.config = load(CONFIG, null);                 // {key, mcp}
    this.texts = new Map(Object.entries(load(TEXTS, {})));
    this.sent = load(SENT, {});                       // noteId → {pages, sigs: {page: signature}}
    this.dirtyLibrary = false;
    this.dirtyNotes = new Set();
    this.timers = new Map();
    this.retry = 0;
  }

  /** Call once the notes have loaded from storage (an empty list sent early would delete them on the server). */
  resume() { if (this.on) this.start(); }

  get on() { return !!this.config?.mcp; }
  get connectorUrl() { return this.config?.mcp; }

  /** Claims the server for this iPad (the first time) and starts syncing. Returns the connector address. */
  async connect() {
    const key = this.config?.key ?? randomKey();
    const res = await fetch(`${SERVER}/api/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
    this.config = { key, mcp: data.mcp };
    save(CONFIG, this.config);
    this.start();
    return data.mcp;
  }

  /** A 6-digit code another device can link with (for 10 minutes). */
  async pairCode() {
    return (await this.#request('/api/pair', { method: 'POST' })).json();
  }

  /**
   * Links this copy of the app to the server with a code from a connected
   * device, then downloads the notes it doesn't have.
   */
  async link(code) {
    const res = await fetch(`${SERVER}/api/link`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
    // Syncing stays off (no mcp) until every note is here: sending this device's
    // shorter list before that, or after a failed download, would delete the others.
    const before = this.config;
    this.config = { key: data.key };
    try { await this.restore(); } catch (err) { this.config = before; throw err; }
    this.config = { key: data.key, mcp: data.mcp };
    save(CONFIG, this.config);
    this.start();
  }

  /** Downloads the folders and notes on the server that aren't on this device. */
  async restore(onProgress) {
    const lib = await (await this.#request('/api/library')).json();
    const have = new Set(this.store.notes.map(n => n.id));
    const missing = lib.notes.filter(n => !have.has(n.id));
    const drawings = {};
    for (const [i, n] of missing.entries()) {
      onProgress?.(i + 1, missing.length);
      const strokes = [];
      for (let p = 0; p < (n.pages || 1); p++) {
        const res = await fetch(`${SERVER}/api/notes/${n.id}/pages/${p}/ink`, { headers: { Authorization: `Bearer ${this.config.key}` } });
        if (res.ok) strokes.push(...JSON.parse(await gunzip(await res.blob())));
        // 404: nothing on that page. Anything else must stop here: a note taken
        // without one of its pages would then replace the whole one on the server.
        else if (res.status !== 404) throw new Error(`Couldn't download "${n.title}" (${res.status}). Show a new code and try again.`);
      }
      drawings[n.id] = strokes;
    }
    const folders = lib.folders.filter(f => !this.store.folder(f.id)).map(f => ({ ...f, expanded: true }));
    const notes = missing.map(({ id, title, folderId, paper, modified }) => ({ id, title, folderId, paper, created: modified, modified }));
    await this.store.importBackup({ app: 'InkNotes', folders, notes, drawings });
    return missing.length;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.#socket();
    this.dirtyLibrary = true;
    // Anything not sent yet goes now.
    for (const n of this.store.notes) if (this.sent[n.id]?.state !== this.#stateOf(n)) this.dirtyNotes.add(n.id);
    this.#pump();
    addEventListener('online', () => { this.#socket(); this.#pump(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { this.#socket(); this.#pump(); } });
  }

  textsFor(noteId) { return this.texts.get(noteId) ?? []; }

  libraryChanged() {
    if (!this.on) return;
    this.dirtyLibrary = true;
    this.#later('library', 1000);
  }

  noteChanged(id) {
    if (!this.on) return;
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => { this.dirtyNotes.add(id); this.#pump(); }, 1500));
  }

  #later(name, ms) {
    clearTimeout(this.timers.get(name));
    this.timers.set(name, setTimeout(() => this.#pump(), ms));
  }

  // ----- sending -----

  async #pump() {
    if (this.pumping || !this.on) return;
    this.pumping = true;
    try {
      while (this.dirtyNotes.size || this.dirtyLibrary) {
        this.onStatus?.('Syncing…');
        let failed = null;
        for (const id of [...this.dirtyNotes]) {
          this.dirtyNotes.delete(id);   // before sending: a change during the upload marks it again
          try {
            await this.#sendNote(id);
          } catch (err) {
            this.dirtyNotes.add(id);
            if (!err.status) throw err;   // no connection
            failed = err;                 // the server refused this one: the others still go
          }
        }
        if (this.dirtyLibrary) {
          this.dirtyLibrary = false;
          await this.#sendLibrary().catch(err => { this.dirtyLibrary = true; throw err; });
        }
        if (failed) throw failed;
      }
      this.retry = 0;
      this.onStatus?.(this.socketOpen ? 'Synced with Claude' : 'Synced');
    } catch (err) {
      // Offline or the server's unwell: try again in a while.
      this.retry = Math.min((this.retry || 2) * 2, 60);
      this.onStatus?.(navigator.onLine ? 'Sync paused, retrying…' : 'Offline, will sync later');
      this.#later('retry', this.retry * 1000);
      console.warn('sync', err);
    } finally {
      this.pumping = false;
    }
  }

  async #request(path, init = {}) {
    const res = await fetch(SERVER + path, {
      ...init, headers: { Authorization: `Bearer ${this.config.key}`, ...init.headers },
    });
    if (!res.ok) throw Object.assign(new Error(`${path}: ${res.status}`), { status: res.status });
    return res;
  }

  async #sendLibrary() {
    // The server drops the pages of deleted notes, so if one comes back (from a backup) it has to go up again.
    for (const id of Object.keys(this.sent)) if (!this.store.note(id)) delete this.sent[id];
    save(SENT, this.sent);
    const body = JSON.stringify({
      folders: this.store.folders.map(({ id, name, parentId }) => ({ id, name, parentId })),
      notes: this.store.notes.map(({ id, title, folderId, paper, modified }) => ({
        id, title, folderId, paper, modified, pages: this.sent[id]?.pages,
      })),
    });
    if (body === this.sentLibrary) return;   // e.g. only a folder opened or closed
    await this.#request('/api/library', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
    this.sentLibrary = body;
  }

  /** Changes whenever a note's ink, text or paper does: tells at launch, without reading the ink, if it was sent. */
  #stateOf(note) { return `${note.modified}.${signature([], this.textsFor(note.id), note.paper)}`; }

  /** Sends part of a page. One the server finds too big is left out: trying it again won't help. */
  async #sendPage(path, init) {
    await this.#request(path, { method: 'PUT', ...init }).catch(err => { if (err.status !== 413) throw err; console.warn('sync', err); });
  }

  /** Sends the pages of a note that changed since they were last sent. */
  async #sendNote(id) {
    const note = this.store.note(id);
    if (!note) return;
    const state = this.#stateOf(note);   // before reading the ink, so a change after that counts as not sent
    const strokes = this.strokesOf(id) ?? unpackStrokes(await this.store.loadDrawing(id));
    const texts = this.textsFor(id);
    await ensureMath(texts);   // LaTeX must be ready before the page is drawn
    const pages = pagesUsed(strokes, texts);
    const sent = this.sent[id] ??= { pages: 0, sigs: {} };
    for (let n = 0; n < pages; n++) {
      const top = pageTop(n), bottom = top + PAGE_H;
      const onPage = strokes.filter(s => s.b[3] >= top && s.b[1] <= bottom);
      const textsOnPage = texts.filter(t => t.page === n);
      const sig = signature(onPage, textsOnPage, note.paper);
      if (sent.sigs[n] === sig) continue;
      const canvas = renderPageImage(strokes, texts, note.paper, n, IMAGE_SCALE);
      const png = await new Promise(r => canvas.toBlob(r, 'image/png'));
      canvas.width = canvas.height = 0;   // frees its memory now, not whenever Safari gets to it
      const lowest = onPage.reduce((y, s) => Math.max(y, Math.min(s.b[3], bottom) - top), 0);
      await this.#sendPage(`/api/notes/${id}/pages/${n}/image`, { headers: { 'X-Bottom': String(Math.round(lowest)) }, body: png });
      // The ink starting on this page, as a backup.
      const ink = await gzip(JSON.stringify(packStrokes(onPage.filter(s => s.p[1] >= top - 28 && s.p[1] < bottom))));
      await this.#sendPage(`/api/notes/${id}/pages/${n}/ink`, { body: ink });
      sent.sigs[n] = sig;
      save(SENT, this.sent);
    }
    for (const n of Object.keys(sent.sigs)) if (+n >= pages) delete sent.sigs[n];
    if (sent.pages !== pages) { sent.pages = pages; this.dirtyLibrary = true; }
    // Tell the server how tall each text really is, so Claude places the next one below it.
    const heights = {};
    const known = sent.h ??= {};
    for (const t of texts) {
      const h = Math.round(textHeight(t));
      if (known[t.id] !== h) heights[t.id] = h;
    }
    if (Object.keys(heights).length) {
      await this.#request('/api/texts/heights', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(heights) });
      Object.assign(known, heights);
    }
    sent.state = state;
    save(SENT, this.sent);
  }

  // ----- receiving -----

  #socket() {
    if (!this.on || this.ws?.readyState <= 1 || !navigator.onLine) return;
    const ws = this.ws = new WebSocket(`${SERVER.replace(/^http/, 'ws')}/api/ws?key=${this.config.key}`);
    ws.onopen = () => {
      this.socketOpen = true;
      this.socketRetry = 0;
      if (!this.pumping) this.onStatus?.('Synced with Claude');
    };
    ws.onmessage = e => this.#receive(JSON.parse(e.data));
    ws.onclose = () => {
      this.socketOpen = false;
      if (this.ws !== ws) return;
      this.ws = null;
      // Back again in a bit (and at once when the app comes back to the front).
      this.socketRetry = Math.min((this.socketRetry || 1) * 2, 60);
      clearTimeout(this.socketTimer);
      this.socketTimer = setTimeout(() => this.#socket(), this.socketRetry * 1000);
    };
  }

  #receive(msg) {
    if (msg.type === 'all') {
      const byNote = new Map();
      for (const t of msg.texts) byNote.set(t.note, [...(byNote.get(t.note) ?? []), t]);
      for (const id of new Set([...this.texts.keys(), ...byNote.keys()])) this.#setTexts(id, byNote.get(id) ?? []);
      for (const note of msg.created) this.onCreated?.(note);
    } else if (msg.type === 'texts') {
      this.#setTexts(msg.note, msg.texts);
    } else if (msg.type === 'created') {
      this.onCreated?.(msg.note);
    }
  }

  #setTexts(id, list) {
    const clean = list.map(({ id, page, x, y, w, size, text, font, color, bold, italic, align, bg }) =>
      ({ id, page, x, y, w, size, text, font, color, bold, italic, align, bg }));
    if (JSON.stringify(clean) === JSON.stringify(this.textsFor(id))) return;
    if (clean.length) this.texts.set(id, clean); else this.texts.delete(id);
    if (this.sent[id]) delete this.sent[id].h;   // the server forgets heights of changed texts: send them again
    save(TEXTS, Object.fromEntries(this.texts));
    this.onTexts?.(id);
    this.noteChanged(id);   // so Claude's next look at the page shows the text in place
  }
}

// ----- helpers -----

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function save(key, value) { localStorage.setItem(key, JSON.stringify(value)); }

function randomKey() {
  return [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** A short fingerprint of a page's content, to tell whether it changed since it was sent. */
function signature(strokes, texts, paper) {
  let h = 2166136261;
  const mix = v => { h = Math.imul(h ^ (v | 0), 16777619); };
  for (const s of strokes) { mix(s.p.length); for (const v of s.b) mix(v * 10); mix(s.w * 10); mix(parseInt(s.c.slice(1), 16)); }
  for (const t of texts) for (const ch of JSON.stringify(t, (k, v) => (k[0] === '_' ? undefined : v))) mix(ch.charCodeAt(0));
  for (const ch of paper) mix(ch.charCodeAt(0));
  return `${strokes.length}.${texts.length}.${(h >>> 0).toString(36)}`;
}

async function gunzip(blob) {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] !== 0x1f || head[1] !== 0x8b) return blob.text();   // sent uncompressed
  return new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
}

async function gzip(text) {
  if (!window.CompressionStream) return new Blob([text]);
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
}
