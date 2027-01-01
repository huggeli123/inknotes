// Notes, folders and drawings, kept in the browser's IndexedDB on this device.
// Added to the Home Screen, the app keeps this storage for good (Safari only
// clears website storage for sites you haven't visited, not Home Screen apps).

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

async function run(storeName, mode, fn) {
  let tx;
  try {
    tx = (await openDB()).transaction(storeName, mode);
  } catch {
    // Safari can drop the connection while the app is in the background. Without a new one nothing would save.
    dbPromise = null;
    tx = (await openDB()).transaction(storeName, mode);
  }
  return new Promise((resolve, reject) => {
    const req = fn(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

const get = (s, k) => run(s, 'readonly', st => st.get(k));
const put = (s, k, v) => run(s, 'readwrite', st => st.put(v, k));
const del = (s, k) => run(s, 'readwrite', st => st.delete(k));
const keys = s => run(s, 'readonly', st => st.getAllKeys());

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
  #saveTimer = 0;
  #loaded = false;

  async load() {
    const lib = await get('kv', 'library');
    if (lib) { this.folders = lib.folders ?? []; this.notes = lib.notes ?? []; }
    this.#loaded = true;
    navigator.storage?.persist?.();
  }

  /** Saves the folder and note list (soon, batching quick changes). */
  saveLibrary() {
    this.onLibraryChange?.();
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => this.flushLibrary(), 150);
  }
  async flushLibrary() {
    clearTimeout(this.#saveTimer);
    // Left during launch: the lists are still empty, and saving them would erase every note.
    if (!this.#loaded) return;
    await put('kv', 'library', { folders: this.folders, notes: this.notes });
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
    this.notes = this.notes.filter(n => n.id !== id);
    this.saveLibrary();
    await del('drawings', id);
  }

  /** Deletes a folder with everything inside it. */
  async deleteFolder(id) {
    for (const sub of this.subfolders(id)) await this.deleteFolder(sub.id);
    for (const note of this.notesIn(id)) await this.deleteNote(note.id);
    this.folders = this.folders.filter(f => f.id !== id);
    this.saveLibrary();
  }

  async loadDrawing(id) { return (await get('drawings', id)) ?? []; }
  async saveDrawing(id, strokes) {
    if (!this.note(id)) return;   // deleted meanwhile
    this.updateNote(id, { modified: Date.now() });
    const done = put('drawings', id, strokes);
    this.onDrawingChange?.(id);
    return done;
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
    for (const id of await keys('drawings')) drawings[id] = await get('drawings', id);
    return { app: 'InkNotes', version: 1, exported: Date.now(), folders: this.folders, notes: this.notes, drawings };
  }

  /** Adds a backup's folders and notes (replacing any with the same id). */
  async importBackup(data) {
    if (data?.app !== 'InkNotes') throw new Error('This is not an InkNotes backup.');
    const merge = (list, items) => {
      const byId = new Map(list.map(x => [x.id, x]));
      for (const item of items ?? []) byId.set(item.id, item);
      return [...byId.values()];
    };
    this.folders = merge(this.folders, data.folders);
    this.notes = merge(this.notes, data.notes);
    for (const [id, strokes] of Object.entries(data.drawings ?? {})) await put('drawings', id, strokes);
    await this.flushLibrary();
  }
}
