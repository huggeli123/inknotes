// Streams the notes to the InkNotes sync server (server/ in this repo), where
// Claude sessions can see them through the server's MCP connector, and brings
// back the text Claude writes into notes, live.
//
// What goes up, a moment after each change: what changed in the folder and note
// list, an image of each page that changed (what Claude looks at), and that
// page's ink (a backup). What comes down, over a WebSocket: Claude's text, and
// notes Claude creates. Uploads wait while offline and go when the connection is back.
//
// Several devices can share a server, and none of them has to have all the
// notes. So only changes made here are sent, and a note is deleted there only
// because it was deleted here, never because it's missing from this device's
// list. Where two devices changed the ink on the same page, the later change
// counts (for which each page carries the time its ink last changed).

import { renderPageTexts, pagesUsed } from './editor.js';
import { PAGE_H, pageTop, pageOf, unpackStrokes } from './ink.js';
import { pageFiles } from './page-files.js';
import { ensureMath, textHeight } from './text.js';

// The app is served by the sync server itself; a copy elsewhere (or a test,
// with localStorage 'inknotes.server') talks to it across the web.
export const HOME = 'https://inknotes.huggeli123.workers.dev';
const SERVER = localStorage.getItem('inknotes.server')
  || (location.hostname.endsWith('.workers.dev') ? location.origin : HOME);
const IMAGE_SCALE = 1.25;          // page images 1025 × 1450 pixels
const CONFIG = 'inknotes.sync', TEXTS = 'inknotes.texts', SENT = 'inknotes.sync.sent', LIST = 'inknotes.sync.list';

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
    // What the server has of each note: noteId → {pages: how many, sigs: {page: signature}, h: {text: height}, state}
    // and, by page, a signature of the ink here (inks) and when it last changed (at).
    this.sent = load(SENT, {});
    // The notes and folders as the server last got them from here, and ones deleted
    // here that it hasn't been told about yet: {id: when a note last changed}, [folder id].
    this.list = load(LIST, { notes: {}, folders: {}, gone: { notes: {}, folders: [] } });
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
    localStorage.setItem(CONFIG, JSON.stringify(this.config));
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
    // Syncing stays off (no mcp) until every note is here, so that none goes back half downloaded.
    const before = this.config;
    this.config = { key: data.key };
    try { await this.restore(); } catch (err) { this.config = before; throw err; }
    this.config = { key: data.key, mcp: data.mcp };
    localStorage.setItem(CONFIG, JSON.stringify(this.config));
    this.start();
  }

  /** Downloads the folders and notes on the server that aren't on this device. */
  async restore(onProgress) {
    const lib = await (await this.#request('/api/library')).json();
    const have = new Set(this.store.notes.map(n => n.id));
    const missing = lib.notes.filter(n => !have.has(n.id));
    const drawings = {}, times = {};
    for (const [i, n] of missing.entries()) {
      onProgress?.(i + 1, missing.length);
      const strokes = [];
      times[n.id] = {};
      for (let p = 0; p < (n.pages || 1); p++) {
        const res = await fetch(`${SERVER}/api/notes/${n.id}/pages/${p}/ink`, { headers: { Authorization: `Bearer ${this.config.key}` } });
        if (res.ok) {
          strokes.push(...JSON.parse(await gunzip(await res.blob())));
          times[n.id][p] = +res.headers.get('x-modified');
        }
        // 404: nothing on that page. Anything else must stop here: a note taken
        // without one of its pages would then replace the whole one on the server.
        else if (res.status !== 404) throw new Error(`Couldn't download "${n.title}" (${res.status}). Show a new code and try again.`);
      }
      drawings[n.id] = strokes;
    }
    const newFolders = lib.folders.filter(f => !this.store.folder(f.id));
    const folders = newFolders.map(f => ({ ...f, expanded: true }));
    const notes = missing.map(({ id, title, folderId, paper, modified }) => ({ id, title, folderId, paper, created: modified, modified }));
    await this.store.importBackup({ app: 'InkNotes', folders, notes, drawings });
    // The server has all of this: sending it back could only undo what the other device does meanwhile.
    for (const { id, name, parentId } of newFolders) this.list.folders[id] = { name, parentId };
    for (const { id, title, folderId, paper, modified, pages } of missing) {
      this.list.notes[id] = { title, folderId, paper, modified, pages };
      const note = this.store.note(id);
      const here = this.#pages(note, unpackStrokes(drawings[id]));
      this.sent[id] = { pages, sigs: { ...here.map(p => p.sig) }, inks: { ...here.map(p => p.ink) }, at: times[id], state: this.#stateOf(note) };
    }
    save(LIST, this.list);
    save(SENT, this.sent);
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

  /** A note or folder ('notes' or 'folders') was deleted here: the server is to delete it too. */
  deleted(kind, { id, modified }) {
    if (!this.on) return;
    delete this.list[kind][id];
    if (kind === 'notes') this.list.gone.notes[id] = modified; else this.list.gone.folders.push(id);
    save(LIST, this.list);   // now: the app may be closed before the server hears of it
    if (kind === 'notes') { delete this.sent[id]; save(SENT, this.sent); }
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

  /** Tells the server what changed in the folder and note list since it last heard from here. */
  async #sendLibrary() {
    const { store, list } = this;
    // Only the fields that changed: a title another device gave the note meanwhile stays.
    const changes = (kind, id, fields) => {
      const changed = Object.entries(fields).filter(([k, v]) => v !== undefined && list[kind][id]?.[k] !== v);
      return changed.length ? [{ id, ...Object.fromEntries(changed) }] : [];
    };
    const body = {
      // (A field left undefined would look like one that didn't change.)
      folders: store.folders.flatMap(f => changes('folders', f.id, { name: f.name ?? '', parentId: f.parentId ?? null })),
      notes: store.notes.flatMap(({ id, title, folderId, paper, modified }) =>
        changes('notes', id, { title: title ?? '', folderId: folderId ?? null, paper: paper ?? 'lined', modified, pages: this.sent[id]?.pages })
          .map(change => ({ ...change, modified }))),   // always there: it tells which of two devices changed a note last
      gone: { notes: { ...list.gone.notes }, folders: [...list.gone.folders] },
    };
    if (!body.folders.length && !body.notes.length && !Object.keys(body.gone.notes).length && !body.gone.folders.length) return;
    const res = await this.#request('/api/changes', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const { need } = await res.json();
    for (const [id, modified] of Object.entries(body.gone.notes)) if (list.gone.notes[id] === modified) delete list.gone.notes[id];
    list.gone.folders = list.gone.folders.filter(id => !body.gone.folders.includes(id));
    for (const kind of ['folders', 'notes']) {
      const here = new Set(store[kind].map(x => x.id));
      for (const { id, ...fields } of body[kind]) if (here.has(id)) list[kind][id] = { ...list[kind][id], ...fields };
      // It doesn't have these, or not all of them (another device deleted them): send them again, whole.
      for (const id of need[kind]) {
        delete list[kind][id];
        this.dirtyLibrary = true;
        if (kind === 'notes') { this.sent[id] = { ...this.sent[id], pages: 0, sigs: {}, state: null }; this.dirtyNotes.add(id); }
      }
    }
    save(LIST, list);
    save(SENT, this.sent);
  }

  /** Changes whenever a note's ink, text or paper does: tells at launch, without reading the ink, if it was sent. */
  #stateOf(note) { return `${note.modified}.${signature([], this.textsFor(note.id), note.paper)}`; }

  /**
   * Sends part of a page, or deletes one. Left out if the server finds it too big (413), or
   * has that page's ink from a later change on another device (409): trying again won't help.
   */
  async #sendPage(path, init) {
    await this.#request(path, init).catch(err => {
      if (err.status !== 413 && err.status !== 409) throw err;
      console.warn('sync', err);
    });
  }

  /**
   * A note's pages: [{index, onPage: the strokes on it, own: which of those to back up with it, textsOnPage,
   * sig: a signature of all that's sent, ink: one of just the ink backed up}].
   */
  #pages(note, strokes) {
    const texts = this.textsFor(note.id), count = pagesUsed(strokes, texts);
    return Array.from({ length: count }, (_, index) => {
      const top = pageTop(index), bottom = top + PAGE_H;
      const isOwn = s => Math.min(pageOf(s), count - 1) === index;   // (a dot just below the last page goes with it)
      const onPage = strokes.filter(s => (s.b[3] >= top && s.b[1] <= bottom) || isOwn(s));
      const textsOnPage = texts.filter(t => t.page === index);
      const own = onPage.map(isOwn), all = own.every(Boolean);
      // A stroke can be on this page and go with the next one: if that changes, so has what's sent.
      const sig = signature(onPage, textsOnPage, note.paper + (all ? '' : own.map(Number).join('')));
      return { index, onPage, own, textsOnPage, sig, ink: signature(onPage.filter((_, i) => own[i]), [], '') };
    });
  }

  /** Sends the pages of a note that changed since they were last sent. */
  async #sendNote(id) {
    const note = this.store.note(id);
    if (!note) return;
    const state = this.#stateOf(note);   // before reading the ink, so a change after that counts as not sent
    const strokes = this.strokesOf(id) ?? await this.store.loadDrawing(id);
    const texts = this.textsFor(id);
    await ensureMath(texts);   // LaTeX must be ready before the page is drawn
    const pages = this.#pages(note, strokes);
    const sent = this.sent[id] ??= { pages: 0, sigs: {} };
    const inks = sent.inks ??= {}, at = sent.at ??= {};
    // When each page's ink last changed here. Not when its text or paper did: sending it for that,
    // an old copy of its ink would replace what another device has written there since.
    // (All of them before anything's sent, which may have to wait for a connection.)
    for (const { index, ink, sig } of pages) {
      if (inks[index] === ink) continue;
      // Never had ink here, or from before these times were kept: no reason to call it newer than any other copy.
      at[index] = inks[index] === undefined && (ink === NO_INK || sent.sigs[index] === sig) ? 0 : note.modified;
      inks[index] = ink;
    }
    const emptied = Object.keys(sent.sigs).filter(n => +n >= pages.length);
    for (const n of emptied) if (inks[n] !== NO_INK) { at[n] = note.modified; inks[n] = NO_INK; }
    save(SENT, this.sent);
    for (const { index, onPage, own, textsOnPage, sig } of pages) {
      if (sent.sigs[index] === sig) continue;
      const modified = { 'X-Modified': String(at[index]) };
      const layer = textsOnPage.length ? renderPageTexts(textsOnPage, index, IMAGE_SCALE) : null;
      const { png, ink } = await pageFiles({ strokes: onPage, own, paper: note.paper, index, scale: IMAGE_SCALE, texts: layer });
      if (layer) layer.width = layer.height = 0;   // frees its memory now, not whenever Safari gets to it
      const lowest = onPage.reduce((y, s) => Math.max(y, Math.min(s.b[3] - pageTop(index), PAGE_H)), 0);
      await this.#sendPage(`/api/notes/${id}/pages/${index}/image`, { method: 'PUT', headers: { ...modified, 'X-Bottom': String(Math.round(lowest)) }, body: png });
      await this.#sendPage(`/api/notes/${id}/pages/${index}/ink`, { method: 'PUT', headers: modified, body: ink });
      sent.sigs[index] = sig;
      save(SENT, this.sent);
    }
    for (const n of emptied) {
      await this.#sendPage(`/api/notes/${id}/pages/${n}`, { method: 'DELETE', headers: { 'X-Modified': String(at[n]) } });
      for (const known of [sent.sigs, inks, at]) delete known[n];
    }
    if (sent.pages !== pages.length) { sent.pages = pages.length; this.dirtyLibrary = true; }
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
/** Should there be no room, the worst that comes of it is sending something again. */
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (err) { console.warn('sync', err); }
}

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

const NO_INK = signature([], [], '');

async function gunzip(blob) {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] !== 0x1f || head[1] !== 0x8b) return blob.text();   // sent uncompressed
  return new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
}
