// Notes, folders and drawings, kept in the browser's IndexedDB on this device.
// Added to the Home Screen, the app keeps this storage for good (Safari only
// clears website storage for sites you haven't visited, not Home Screen apps).
//
// The library is one record, kv/library. A note's ink is a record per page,
// drawings/[note id, page], so that saving writes only the page that changed.
// Notes last saved by version 23 or older are still one record, drawings/<note id>,
// until they're next saved.

import { byPage, packStrokes, unpackStrokes } from './ink.js';

let dbPromise;
function openDB() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('inknotes', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('kv');
      req.result.createObjectStore('drawings');
    };
    req.onsuccess = () => { req.result.onclose = () => { dbPromise = null; }; resolve(req.result); };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

/**
 * Runs fn(object store, ...) on one or more stores in a transaction. Gives the
 * result of the request fn returns (or of each, for a list).
 */
async function run(storeNames, mode, fn) {
  storeNames = [storeNames].flat();
  let tx;
  try {
    tx = (await openDB()).transaction(storeNames, mode);
  } catch {
    // Safari can drop the connection while the app is in the background. Without a new one nothing would save.
    dbPromise = null;
    tx = (await openDB()).transaction(storeNames, mode);
  }
  return new Promise((resolve, reject) => {
    let req;
    // Part of a change must never be stored: a note's old pages gone, say, without the new ones.
    try { req = fn(...storeNames.map(name => tx.objectStore(name))); } catch (err) { tx.abort(); return reject(err); }
    // That's all of it: the app may be closing, and then it's stored only if it doesn't have to wait for this page.
    if (mode === 'readwrite') tx.commit?.();
    tx.oncomplete = () => resolve(Array.isArray(req) ? req.map(r => r.result) : req?.result);
    // (Not onerror as well: it comes first, when tx.error isn't set yet.)
    tx.onabort = () => reject(tx.error ?? new DOMException('Nothing was stored.', 'AbortError'));
  });
}

const get = (s, k) => run(s, 'readonly', st => st.get(k));
const put = (s, k, v) => run(s, 'readwrite', st => st.put(v, k));
/** The keys of all of a note's pages (in keys, a list comes after every number). */
const pagesOf = id => IDBKeyRange.bound([id], [id, []]);
const RETRY_MS = 5000;

/** Now, but always after an earlier time (the clock may have been ahead then): the sync server goes by which is later. */
const later = than => Math.max(Date.now(), (than ?? 0) + 1);

const uid = () => (crypto.randomUUID ? crypto.randomUUID()
  : Date.now().toString(36) + Math.random().toString(36).slice(2));

export function defaultTitle(date = new Date()) {
  const day = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return `Note ${day} at ${time}`;
}

export class Store {
  folders = [];   // {id, name, parentId, expanded}
  notes = [];     // {id, title, folderId, paper, created, modified}
  onLibraryChange = null;   // called when folders or notes change (for syncing)
  onDrawingChange = null;   // called with a note's id when its drawing is saved
  onDelete = null;          // called with 'notes' or 'folders' and the one being deleted
  onTrouble = null;         // called when storage fails, with the error and what failed, and with null once it works again
  #saveTimer = 0;
  #failing = new Set();     // what doesn't work: 'load', 'library', 'ink'
  #stored = null;           // {id, pages}: the ink storage has for the note being drawn on (see saveDrawing)
  #loaded = false;

  async load() {
    let lib;
    for (;;) {
      try { lib = await get('kv', 'library'); break; } catch (err) {
        this.#report('load', err);
        await new Promise(r => setTimeout(r, 1000));
      }
    }
    // (With what was made while it couldn't be read.)
    const early = this.folders.length || this.notes.length;
    this.folders = [...lib?.folders ?? [], ...this.folders];
    this.notes = [...lib?.notes ?? [], ...this.notes];
    this.#loaded = true;
    this.#report('load');
    if (early) this.saveLibrary();
    navigator.storage?.persist?.();
  }

  /** Saves the folder and note list (soon, batching quick changes). */
  saveLibrary() {
    this.onLibraryChange?.();
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => this.flushLibrary().catch(() => {}), 150);
  }
  async flushLibrary() {
    clearTimeout(this.#saveTimer);
    // Left during launch: the lists are still empty, and saving them would erase every note.
    if (!this.#loaded) return;
    try {
      await put('kv', 'library', { folders: this.folders, notes: this.notes });
      this.#report('library');
    } catch (err) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = setTimeout(() => this.flushLibrary().catch(() => {}), RETRY_MS);
      this.#report('library', err);
      throw err;
    }
  }

  /** Something failed (err), or worked. */
  #report(what, err = null) {
    if (err) this.#failing.add(what); else if (!this.#failing.delete(what)) return;
    if (err || !this.#failing.size) this.onTrouble?.(err, what);
  }

  folder(id) { return this.folders.find(f => f.id === id); }
  note(id) { return this.notes.find(n => n.id === id); }
  subfolders(parentId) {
    return this.folders.filter(f => (f.parentId ?? null) === parentId)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  notesIn(folderId) {
    return this.notes.filter(n => (n.folderId ?? null) === folderId)
      .sort((a, b) => b.modified - a.modified);
  }
  /** Notes in a folder and all its subfolders. */
  countIn(folderId) {
    return this.notesIn(folderId).length
      + this.subfolders(folderId).reduce((sum, f) => sum + this.countIn(f.id), 0);
  }

  createNote(folderId, paper = 'lined') {
    const now = Date.now();
    const note = { id: uid(), title: defaultTitle(), folderId: folderId ?? null, paper, created: now, modified: now };
    this.notes.push(note);
    this.saveLibrary();
    return note;
  }

  createFolder(name, parentId) {
    const folder = { id: uid(), name, parentId: parentId ?? null, expanded: true };
    this.folders.push(folder);
    this.saveLibrary();
    return folder;
  }

  updateNote(id, changes) {
    const note = this.note(id);
    if (!note) return;
    Object.assign(note, changes);
    this.saveLibrary();
  }

  renameFolder(id, name) { const f = this.folder(id); if (f) { f.name = name; this.saveLibrary(); } }

  moveNote(id, folderId) { this.updateNote(id, { folderId: folderId ?? null }); }

  /** A folder can't move into itself or one of its own subfolders. */
  canMoveFolder(id, targetId) {
    for (let t = targetId; t != null; t = this.folder(t)?.parentId ?? null) {
      if (t === id) return false;
    }
    return true;
  }
  moveFolder(id, targetId) {
    if (!this.canMoveFolder(id, targetId)) return false;
    this.folder(id).parentId = targetId ?? null;
    this.saveLibrary();
    return true;
  }

  async deleteNote(id) {
    const note = this.note(id);
    if (!note) return;
    this.notes = this.notes.filter(n => n !== note);
    this.onDelete?.('notes', note);
    this.saveLibrary();
    if (this.#stored?.id === id) this.#stored = null;
    await run('drawings', 'readwrite', st => { st.delete(id); st.delete(pagesOf(id)); });
    this.#report('ink');   // if it was this note's that didn't save, there's nothing left to save
  }

  /** Deletes a folder with everything inside it. */
  async deleteFolder(id) {
    for (const sub of this.subfolders(id)) await this.deleteFolder(sub.id);
    for (const note of this.notesIn(id)) await this.deleteNote(note.id);
    const folder = this.folder(id);
    this.folders = this.folders.filter(f => f !== folder);
    if (folder) this.onDelete?.('folders', folder);
    this.saveLibrary();
  }

  /** A note's ink. Returns its strokes as stored, and whether they were stored page by page. */
  async #read(id) {
    const [whole, pages] = await run('drawings', 'readonly', st => [st.get(id), st.getAll(pagesOf(id))]);
    const strokes = pages.flat();
    if (!whole) return { strokes, paged: true };
    // Both: version 23 or older, still open in another tab, saved this note
    // after this one did. Neither has all the ink for sure, so keep it all.
    const seen = new Set(strokes.length ? whole.map(s => JSON.stringify(s)) : []);
    return { strokes: [...whole, ...strokes.filter(s => !seen.has(JSON.stringify(s)))], paged: false };
  }

  /** A note's ink, to look at. */
  async loadDrawing(id) { return unpackStrokes((await this.#read(id)).strokes); }

  /** A note's ink, to draw on: saving it again writes only the pages that changed. */
  async openDrawing(id) {
    const { strokes, paged } = await this.#read(id);
    const ink = unpackStrokes(strokes);
    if (paged) this.#stored = { id, pages: byPage(ink) };
    return ink;
  }

  async saveDrawing(id, strokes) {
    const note = this.note(id);
    if (!note) return;   // deleted meanwhile
    this.updateNote(id, { modified: later(note.modified) });
    const done = this.#write(id, strokes);
    this.onDrawingChange?.(id);
    try {
      await done;
      this.#report('ink');
    } catch (err) {
      this.#stored = null;        // no telling what's there: write it all next time
      this.#report('ink', err);
      throw err;
    }
  }

  /** Strokes never change once made, so a page whose strokes are all the same ones is stored already. */
  #write(id, strokes) {
    const pages = byPage(strokes), old = this.#stored?.id === id ? this.#stored.pages : null;
    this.#stored = { id, pages };
    const same = (a, b) => a?.length === b.length && b.every((s, i) => s === a[i]);
    return run('drawings', 'readwrite', st => {
      if (!old) { st.delete(id); st.delete(pagesOf(id)); }
      else for (const n of old.keys()) if (!pages.has(n)) st.delete([id, n]);
      for (const [n, list] of pages) if (!same(old?.get(n), list)) st.put(packStrokes(list), [id, n]);
    });
  }

  /** Adds a note made elsewhere (by Claude, through the sync server), keeping its id. */
  addNote({ id, title, folderId }) {
    if (this.note(id)) return null;
    const now = Date.now();
    const folder = folderId && this.folder(folderId) ? folderId : null;
    const note = { id, title: title || defaultTitle(), folderId: folder, paper: 'lined', created: now, modified: now };
    this.notes.push(note);
    this.saveLibrary();
    return note;
  }

  async exportBackup() {
    const drawings = {};
    for (const { id } of this.notes) drawings[id] = (await this.#read(id)).strokes;
    return { app: 'InkNotes', version: 1, exported: Date.now(), folders: this.folders, notes: this.notes, drawings };
  }

  /** Adds a backup's folders and notes (replacing any with the same id): all of it, or nothing if it fails. */
  async importBackup(data) {
    if (data?.app !== 'InkNotes') throw new Error('This is not an InkNotes backup.');
    if (!this.#loaded) throw new Error('Your notes are still opening. Try again in a moment.');
    const merge = (list, items) => {
      const byId = new Map(list.map(x => [x.id, x]));
      for (const item of items ?? []) {
        // Going back to an older version of a note is a change made now: the sync server ignores older ones.
        const now = byId.get(item.id);
        byId.set(item.id, { ...item, ...(now?.modified > item.modified ? { modified: later(now.modified) } : null) });
      }
      return [...byId.values()];
    };
    const merged = () => {
      const folders = merge(this.folders, data.folders), notes = merge(this.notes, data.notes);
      // In a folder that isn't here, a note or folder would never be listed.
      const known = new Set(folders.map(f => f.id));
      for (const n of notes) if (!known.has(n.folderId)) n.folderId = null;
      for (const f of folders) if (!known.has(f.parentId)) f.parentId = null;
      return { folders, notes };
    };
    this.#stored = null;
    await run(['drawings', 'kv'], 'readwrite', (ink, kv) => {
      for (const [id, strokes] of Object.entries(data.drawings ?? {})) {
        ink.delete(id); ink.delete(pagesOf(id));
        for (const [n, list] of byPage(strokes)) ink.put(packStrokes(list), [id, n]);
      }
      return kv.put(merged(), 'library');
    });
    this.#stored = null;
    Object.assign(this, merged());   // (again: the lists may have changed while that was being stored)
    await this.flushLibrary().catch(() => {});   // what matters is stored, and it tries again by itself
  }
}
