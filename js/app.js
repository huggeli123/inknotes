import { Store } from './store.js';
import { Editor, renderPageImage } from './editor.js';
import { pagesToPdf } from './pdf.js';
import { Sync, HOME } from './sync.js';

// ---------- icons (Lucide-style outlines) ----------
const PATHS = {
  pen: '<path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/><path d="M2 2l7.6 7.6"/><circle cx="11" cy="11" r="2"/>',
  pencil: '<path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
  highlighter: '<path d="M9 11l-6 6v3h9l3-3"/><path d="M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
  eraser: '<path d="M7 21l-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="M5 11l9 9"/>',
  lasso: '<path d="M7 22a5 5 0 0 1-2-4"/><path d="M3.3 14A6.8 6.8 0 0 1 2 10c0-4.4 4.5-8 10-8s10 3.6 10 8-4.5 8-10 8a12 12 0 0 1-5-1"/><circle cx="5" cy="16" r="2"/>',
  undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-15-6.7L3 13"/>',
  redo: '<path d="M21 7v6h-6"/><path d="M3 17a9 9 0 0 1 15-6.7L21 13"/>',
  folderPlus: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><path d="M12 11v6"/><path d="M9 14h6"/>',
  compose: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
  sidebar: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/>',
  grid: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/>',
  share: '<path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="M16 6l-4-4-4 4"/><path d="M12 2v13"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.8 1.1z"/>',
  chevron: '<path d="M9 18l6-6-6-6"/>',
  more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
  note: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
  width: '<path d="M3 6h18"/><path d="M3 12h18" stroke-width="3"/><path d="M3 18h18" stroke-width="4.5"/>',
};
const icon = (name, cls = '') =>
  `<svg class="icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${PATHS[name]}</svg>`;

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const $ = sel => document.querySelector(sel);
/** For settings: nothing else may stop because there's no room for one. */
const remember = (key, value) => { try { localStorage.setItem(key, value); } catch (err) { console.warn(key, err); } };

// Shown at the bottom of the sidebar. Keep in step with VERSION in sw.js.
const APP_VERSION = 24;
$('#version').textContent = `Version ${APP_VERSION}`;
$('#version').addEventListener('click', async () => {
  if (!$('#version').classList.contains('ready')) return;
  restart();
});
async function restart() {
  try { await saveNow(); await store.flushLibrary(); } catch { return; }   // (the warning is showing)
  location.reload();
}

// ---------- tools ----------
const TOOLS = [
  { kind: 'pen', title: 'Pen' },
  { kind: 'pencil', title: 'Pencil' },
  { kind: 'highlighter', title: 'Highlighter' },
  { kind: 'eraser', title: 'Eraser' },
  { kind: 'lasso', title: 'Lasso' },
];
const INK = ['#000000', '#1f52d9', '#d92626', '#1a9940', '#ff9500', '#af52de'];
const HIGHLIGHT = ['#ffd60a', '#8cf273', '#ff8cbf', '#73d9ff', '#ff9500'];
const PAPERS = [['blank', 'Blank'], ['lined', 'Lined'], ['grid', 'Grid'], ['dotted', 'Dotted']];
const WIDTH = { pen: [1, 20], pencil: [2, 16], highlighter: [10, 60], eraser: [6, 60] };

const tools = Object.assign({
  kind: 'pen', penColor: '#000000', highlighterColor: '#ffd60a',
  penWidth: 3, pencilWidth: 4, highlighterWidth: 24, eraserMode: 'pixel', eraserWidth: 20,
}, JSON.parse(localStorage.getItem('inknotes.tools') || '{}'));
let previousKind = 'pen';

function saveTools() { remember('inknotes.tools', JSON.stringify(tools)); }

function editorTool() {
  const k = tools.kind;
  return {
    kind: k,
    color: k === 'highlighter' ? tools.highlighterColor : tools.penColor,
    width: k === 'pen' ? tools.penWidth : k === 'pencil' ? tools.pencilWidth : tools.highlighterWidth,
    eraserMode: tools.eraserMode,
    eraserWidth: tools.eraserWidth,
  };
}

function selectTool(kind) {
  if (kind !== tools.kind) previousKind = tools.kind;
  tools.kind = kind;
  saveTools();
  editor.setTool(editorTool());
  renderToolbar();
}

function setColor(color) {
  if (tools.kind === 'highlighter') tools.highlighterColor = color;
  else {
    tools.penColor = color;
    if (!['pen', 'pencil'].includes(tools.kind)) { tools.kind = previousKind === 'pencil' ? 'pencil' : 'pen'; }
  }
  saveTools();
  editor.setTool(editorTool());
  renderToolbar();
}

// ---------- state ----------
const store = new Store();
const fingerDraws = new URLSearchParams(location.search).has('finger');
let currentId = null;
let selectedFolder = null;      // where new notes and folders go
let saveTimer = 0;
let unsaved = false;            // the open note has ink that isn't in storage yet
let saving = null;              // the save under way

const editor = new Editor($('#canvas'), {
  fingerDraws,
  onChange: () => { scheduleSave(); updateUndo(); },
  onRing: (x, y) => openRing(x, y),
  onSelection: rect => showSelectionMenu(rect),
});

// ---------- syncing with Claude (see js/sync.js and server/) ----------
const sync = new Sync({
  store,
  strokesOf: id => (id === currentId ? editor.strokes : null),
  onTexts: id => { if (id === currentId) editor.setTexts(sync.textsFor(id)); },
  onCreated: note => { if (store.addNote({ id: note.id, title: note.title, folderId: note.folder })) renderTree(); },
  onStatus: text => { $('#syncStatus').textContent = text; },
});
store.onLibraryChange = () => sync.libraryChanged();
if (location.host !== new URL(HOME).host && !location.host.startsWith('localhost') && !location.host.startsWith('127.')) {
  const banner = document.createElement('div');
  banner.id = 'moveBanner';
  banner.textContent = 'InkNotes has moved to a new address, with your notes stored online. Tap to move.';
  banner.onclick = () => showClaudePanel();
  $('#tree').before(banner);
}
store.onDrawingChange = id => sync.noteChanged(id);
store.onDelete = (kind, item) => sync.deleted(kind, item);
store.onTrouble = (err, what) => {
  if (err) console.warn(what, err);
  $('#warning').hidden = !err;
  if (what === 'load') $('#warning').textContent = "Your notes can't be opened yet. Keep InkNotes open: it will keep trying.";
  else $('#warning').textContent = `Your last changes aren't saved${err?.name === 'QuotaExceededError' ? ': this device is out of space' : ''}. `
    + 'Keep InkNotes open: it will keep trying.';
};

function showClaudePanel() {
  const panel = $('#claudePanel');
  const moved = location.host !== new URL(HOME).host;
  const render = (error = '', code = null) => {
    const url = sync.connectorUrl;
    const moveNote = moved ? `<p class="note">InkNotes now lives at <b>${esc(new URL(HOME).host)}</b>. To move: ${url ? '' : 'tap <b>Connect</b>, then '}tap <b>Show a code</b> below,
      open <a href="${HOME}" target="_blank">${esc(new URL(HOME).host)}</a> in Safari, tap Share → Add to Home Screen, open it,
      and enter the code under Connect to Claude. Your notes come across. Then delete this old icon.</p>` : '';
    panel.querySelector('.body').innerHTML = url ? `
      ${moveNote}
      <p>Your notes are stored on your InkNotes server, and Claude can read them and write questions into them.</p>
      <p><b>Connector address</b> (keep it private: anyone with it can read your notes)</p>
      <div class="copyrow"><input readonly value="${esc(url)}"><button data-act="copy">Copy</button></div>
      <p><b>Claude app or claude.ai:</b> Settings → Connectors → Add custom connector. Name it InkNotes, paste the address, and tap Add.</p>
      <p><b>Claude Code:</b> run <code>claude mcp add --transport http inknotes ${esc(url)}</code></p>
      <p>Then ask Claude things like “Write 5 differentiation questions in my Calculus note” and later “Check my answers”.</p>
      <p><b>Another device or a new install</b></p>
      ${code ? `<p class="code">${esc(code)}</p><p>Enter this under Connect to Claude on the other device, within 10 minutes.</p>`
        : '<button class="secondary" data-act="pair">Show a code</button>'}
      <p class="error">${esc(error)}</p>` : `
      ${moveNote}
      <p>Store your notes on your InkNotes server, so Claude (in the Claude app or Claude Code) can read your handwriting and write questions into your notes.</p>
      <button class="primary" data-act="connect">Connect</button>
      <p><b>Already set up on another device?</b> Show a code there (Connect to Claude → Show a code) and enter it here. Its notes are downloaded to this device.</p>
      <div class="copyrow"><input inputmode="numeric" maxlength="6" placeholder="6-digit code" class="codein"><button data-act="link">Link</button></div>
      <p class="error">${esc(error)}</p>`;
  };
  panel.onclick = async e => {
    const btn = e.target.closest('[data-act]');
    const act = btn?.dataset.act;
    if (act === 'close' || e.target === panel) panel.hidden = true;
    if (act === 'copy') {
      const input = panel.querySelector('input');
      input.select();
      await navigator.clipboard?.writeText(input.value).catch(() => document.execCommand('copy'));
      btn.textContent = 'Copied';
    }
    if (act === 'pair') {
      try { render('', (await sync.pairCode()).code); } catch (err) { render(err.message); }
    }
    if (act === 'connect' || act === 'link') {
      const code = panel.querySelector('.codein')?.value.trim();
      btn.disabled = true; btn.textContent = act === 'link' ? 'Downloading notes…' : 'Connecting…';
      try {
        if (act === 'link') { await sync.link(code); renderTree(); } else await sync.connect();
        render();
      } catch (err) {
        render(act === 'connect' && /belongs/.test(err.message)
          ? 'Your notes server is already set up from another device. Enter a code from it below.' : err.message);
      }
    }
  };
  render();
  panel.hidden = false;
}

function scheduleSave(ms = 400) {
  unsaved = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveNow().catch(() => {}), ms);   // (store.onTrouble says so if it fails)
}
/** Saves the open note if it changed (only looking at a note must not mark it as changed). */
function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (currentId && unsaved) {
    const id = currentId;
    unsaved = false;
    const save = saving = store.saveDrawing(id, editor.strokes).finally(() => {
      if (saving === save) saving = null;
    }).then(renderTree, err => {
      if (id === currentId) scheduleSave(5000);   // try again
      throw err;
    });
  }
  return saving ?? Promise.resolve();
}

// ---------- sidebar ----------
function folderRow(f, depth) {
  const open = f.expanded !== false;
  const hasKids = store.subfolders(f.id).length || store.notesIn(f.id).length;
  let html = `<div class="row folder ${selectedFolder === f.id && !currentIn(f.id) ? 'selected' : ''}" draggable="true"
      data-kind="folder" data-id="${f.id}" style="--depth:${depth}">
      <span class="chev ${open ? 'open' : ''} ${hasKids ? '' : 'hidden'}" data-act="toggle">${icon('chevron')}</span>
      ${icon('folder', 'accent')}<span class="name">${esc(f.name)}</span>
      <span class="count">${store.countIn(f.id)}</span>
      <button class="more" data-act="more" aria-label="More">${icon('more')}</button></div>`;
  if (open) {
    for (const sub of store.subfolders(f.id)) html += folderRow(sub, depth + 1);
    for (const n of store.notesIn(f.id)) html += noteRow(n, depth + 1);
  }
  return html;
}
const currentIn = folderId => currentId && (store.note(currentId)?.folderId ?? null) === folderId;

// Made once: toLocaleString makes a new one for every date, which took most of the time of drawing the list.
const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function noteRow(n, depth) {
  const date = dateFormat.format(n.modified).replace(',', ' at');
  return `<div class="row note ${n.id === currentId ? 'selected' : ''}" draggable="true"
      data-kind="note" data-id="${n.id}" style="--depth:${depth}">
      <div class="text"><span class="name">${esc(n.title)}</span><span class="date">${date}</span></div>
      <button class="more" data-act="more" aria-label="More">${icon('more')}</button></div>`;
}

let treeHtml = null;
function renderTree() {
  let html = '';
  for (const f of store.subfolders(null)) html += folderRow(f, 0);
  html += `<div class="row root ${selectedFolder === null && !currentIn(null) ? 'selected' : ''}" data-kind="root" style="--depth:0">
      ${icon('inbox')}<span class="name">Not in a Folder</span></div>`;
  for (const n of store.notesIn(null)) html += noteRow(n, 0);
  if (!store.notes.length && !store.folders.length) {
    html += '<p class="hint">Tap the pencil-and-square button to make your first note.</p>';
  }
  // Runs after every save, mostly with nothing new to show.
  if (html !== treeHtml) $('#tree').innerHTML = treeHtml = html;
}

$('#tree').addEventListener('click', e => {
  const row = e.target.closest('.row');
  if (!row) return;
  const { kind, id } = row.dataset;
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'more') return showRowMenu(row, kind, id);
  if (kind === 'folder') {
    const f = store.folder(id);
    if (act === 'toggle' || selectedFolder === id) f.expanded = f.expanded === false;
    else f.expanded = true;
    selectedFolder = id;
    store.saveLibrary();
    renderTree();
  } else if (kind === 'root') {
    selectedFolder = null;
    renderTree();
  } else if (kind === 'note') {
    openNote(id);
    if (isNarrow()) setSidebar(false);
  }
});

// Drag and drop (press and hold a row, then drag it onto a folder).
$('#tree').addEventListener('dragstart', e => {
  const row = e.target.closest('.row[draggable]');
  if (!row) return;
  e.dataTransfer.setData('text/plain', `${row.dataset.kind}:${row.dataset.id}`);
  e.dataTransfer.effectAllowed = 'move';
});
function dropTarget(e) {
  const row = e.target.closest('.row');
  if (!row) return undefined;
  if (row.dataset.kind === 'folder') return row.dataset.id;
  if (row.dataset.kind === 'root') return null;
  return store.note(row.dataset.id)?.folderId ?? null;
}
$('#tree').addEventListener('dragover', e => {
  if (dropTarget(e) === undefined) return;
  e.preventDefault();
  document.querySelectorAll('.row.drop').forEach(r => r.classList.remove('drop'));
  e.target.closest('.row').classList.add('drop');
});
$('#tree').addEventListener('dragleave', e => e.target.closest('.row')?.classList.remove('drop'));
$('#tree').addEventListener('drop', e => {
  e.preventDefault();
  const target = dropTarget(e);
  document.querySelectorAll('.row.drop').forEach(r => r.classList.remove('drop'));
  const [kind, id] = (e.dataTransfer.getData('text/plain') || '').split(':');
  if (target === undefined || !id) return;
  if (kind === 'note') store.moveNote(id, target);
  if (kind === 'folder' && id !== target && !store.moveFolder(id, target)) {
    alert("A folder can't go inside itself.");
  }
  if (target) store.folder(target).expanded = true;
  renderTree();
});

function folderChoices(excludeId) {
  const out = [{ id: null, label: 'Not in a Folder', depth: 0 }];
  const walk = (parentId, depth) => {
    for (const f of store.subfolders(parentId)) {
      if (f.id === excludeId) continue;
      out.push({ id: f.id, label: f.name, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

function showRowMenu(row, kind, id) {
  const anchor = row.querySelector('.more');
  if (kind === 'note') {
    const note = store.note(id);
    showMenu(anchor, [
      { label: 'Rename', action: () => renameNote(id) },
      { label: 'Move to Folder…', action: () => showMoveMenu(anchor, 'note', id) },
      { label: 'Delete Note', danger: true, action: async () => {
        if (!confirm(`Delete "${note.title}"? This can't be undone.`)) return;
        await store.deleteNote(id);
        if (id === currentId) closeNote();
        renderTree();
      } },
    ]);
  } else {
    const f = store.folder(id);
    showMenu(anchor, [
      { label: 'New Note Here', action: () => newNote(id) },
      { label: 'New Folder Here', action: () => newFolder(id) },
      { label: 'Rename', action: () => {
        const name = prompt('Folder name', f.name)?.trim();
        if (name) { store.renameFolder(id, name); renderTree(); }
      } },
      { label: 'Move to Folder…', action: () => showMoveMenu(anchor, 'folder', id) },
      { label: 'Delete Folder', danger: true, action: async () => {
        const count = store.countIn(id);
        if (!confirm(`Delete "${f.name}"${count ? ` and the ${count} note${count === 1 ? '' : 's'} in it` : ''}? This can't be undone.`)) return;
        const current = currentId && store.note(currentId);
        const hadCurrent = current && isInside(current.folderId ?? null, id);
        await store.deleteFolder(id);
        if (hadCurrent) closeNote();
        if (!store.folder(selectedFolder)) selectedFolder = null;   // it was this one, or one inside it
        renderTree();
      } },
    ]);
  }
}

function isInside(folderId, ancestorId) {
  for (let f = folderId; f != null; f = store.folder(f)?.parentId ?? null) if (f === ancestorId) return true;
  return false;
}

function showMoveMenu(anchor, kind, id) {
  const choices = folderChoices(kind === 'folder' ? id : undefined)
    .filter(c => kind !== 'folder' || store.canMoveFolder(id, c.id));
  showMenu(anchor, choices.map(c => ({
    label: c.label, indent: c.depth,
    action: () => {
      if (kind === 'note') store.moveNote(id, c.id); else store.moveFolder(id, c.id);
      if (c.id) store.folder(c.id).expanded = true;
      renderTree();
    },
  })));
}

function renameNote(id) {
  const note = store.note(id);
  const title = prompt('Note title', note.title)?.trim();
  if (!title) return;
  store.updateNote(id, { title });
  if (id === currentId) $('#title').value = title;
  renderTree();
}

async function newNote(folderId = selectedFolder) {
  await saveNow();
  const paper = localStorage.getItem('inknotes.paper') || 'lined';
  const note = store.createNote(folderId, paper);
  sync.noteChanged(note.id);
  if (folderId) store.folder(folderId).expanded = true;
  selectedFolder = folderId;
  await openNote(note.id);
  if (isNarrow()) setSidebar(false);
}

function newFolder(parentId = selectedFolder) {
  const name = prompt('New folder name', 'New Folder')?.trim();
  if (!name) return;
  const folder = store.createFolder(name, parentId);
  if (parentId) store.folder(parentId).expanded = true;
  selectedFolder = folder.id;
  renderTree();
}

$('#newNote').addEventListener('click', () => newNote());
$('#newFolder').addEventListener('click', () => newFolder());
$('#libraryMore').addEventListener('click', e => showMenu(e.currentTarget, [
  { label: 'Back Up All Notes…', action: backup },
  { label: 'Restore from Backup…', action: () => $('#restoreInput').click() },
  { label: 'Ink Prediction…', action: () => showMenu($('#libraryMore'), PREDICTION.map(([label, ms]) => ({
    label, checked: editor.predictMs === ms,
    action: () => { editor.predictMs = ms; remember('inknotes.predictMs', ms); },
  }))) },
  { label: 'Connect to Claude…', action: showClaudePanel },
  { label: 'Check for Update', action: checkForUpdate },
]));

// How far ahead of the Pencil the ink is guessed. Longer keeps up better with
// the tip but overshoots more on sharp turns.
const PREDICTION = [['Off', 0], ['Short', 15], ['Medium (default)', 25], ['Long', 35], ['Longer', 50], ['Longest', 70]];
{
  const saved = localStorage.getItem('inknotes.predictMs');
  if (saved !== null) editor.predictMs = +saved;
}

/**
 * Compares the running version with the newest on the server, and if there's a
 * newer one, waits for it to download (it may already have, in the background)
 * and restarts into it.
 */
async function checkForUpdate() {
  let latest;
  try {
    const text = await (await fetch(`sw.js?check=${Date.now()}`, { cache: 'no-store' })).text();
    latest = +text.match(/inknotes-(\d+)/)[1];
  } catch {
    return alert("Couldn't reach the server to check. Are you online?");
  }
  if (!(latest > APP_VERSION)) return alert(`InkNotes is up to date (Version ${APP_VERSION}).`);
  $('#version').textContent = `Downloading Version ${latest}…`;
  await restartIntoUpdate(latest);
}

async function restartIntoUpdate(latest) {
  await saveNow(); await store.flushLibrary();
  const label = $('#version');
  if (navigator.serviceWorker) {
    try {
      // Registering the new version's address makes Safari fetch and install
      // it now, whatever it has cached (a plain update check can be ignored).
      const reg = await navigator.serviceWorker.register(`sw.js?v=${latest}`, { updateViaCache: 'none' });
      const until = Date.now() + 20000;
      while (Date.now() < until) {
        const ready = (await caches.keys()).includes(`inknotes-${latest}`)
          && reg.active?.scriptURL.endsWith(`v=${latest}`) && !reg.installing && !reg.waiting;
        if (ready) return location.reload();
        label.textContent = `Downloading Version ${latest}… ${Math.ceil((until - Date.now()) / 1000)}`;
        await new Promise(r => setTimeout(r, 500));
      }
    } catch (err) {
      console.warn('update', err);
    }
    // Still not in: start afresh from the server (notes are kept; they're not in these caches).
    label.textContent = 'Reloading from the server…';
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    for (const k of await caches.keys()) await caches.delete(k);
  }
  location.replace(`./?fresh=${Date.now()}`);
}

// ---------- notes ----------
// How far down each note was scrolled when last open: {note id: page units}.
const places = JSON.parse(localStorage.getItem('inknotes.places') || '{}');
function savePlace() {
  if (!currentId) return;
  places[currentId] = Math.round(editor.oy);
  for (const id of Object.keys(places)) if (!store.note(id)) delete places[id];
  remember('inknotes.places', JSON.stringify(places));
}

let opening = 0;
async function openNote(id, reload = false) {
  const turn = ++opening;
  await saveNow();
  if (id === currentId && !reload) {       // open already: keep its undo history and place
    selectedFolder = store.note(id)?.folderId ?? null;
    return renderTree();
  }
  let strokes, note;
  do {
    await saveNow();                         // (and what was drawn on the last note while this one loaded)
    strokes = await store.openDrawing(id);
    note = store.note(id);
    if (!note || turn !== opening) return;   // deleted, or another note tapped, meanwhile
  } while (unsaved || saving);
  // Everything switches together from here on, with no waiting in between:
  // saving and syncing take the ink on screen to be currentId's.
  savePlace();
  currentId = id;
  selectedFolder = note.folderId ?? null;
  remember('inknotes.current', id);
  document.body.classList.add('has-note');
  $('#title').value = note.title;
  editor.setNote(strokes, note.paper || 'lined', sync.textsFor(id), places[id]);
  updateUndo();
  renderTree();
}

function closeNote() {
  currentId = null;
  unsaved = false;
  localStorage.removeItem('inknotes.current');
  document.body.classList.remove('has-note');
}

$('#title').addEventListener('change', () => {
  const title = $('#title').value.trim();
  if (!currentId || !title) return;
  store.updateNote(currentId, { title });
  renderTree();
});
$('#title').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });

function updateUndo() {
  $('#undo').disabled = !editor.canUndo;
  $('#redo').disabled = !editor.canRedo;
}
$('#undo').addEventListener('click', () => editor.undo());
$('#redo').addEventListener('click', () => editor.redo());

$('#paperBtn').addEventListener('click', e => showMenu(e.currentTarget, PAPERS.map(([value, label]) => ({
  label, checked: editor.paper === value,
  action: () => {
    editor.setPaper(value);
    remember('inknotes.paper', value);
    if (currentId) { store.updateNote(currentId, { paper: value }); sync.noteChanged(currentId); }
  },
}))));

$('#exportBtn').addEventListener('click', e => showMenu(e.currentTarget, [
  { label: 'Export as PDF', action: exportPdf },
  { label: 'Export This Page as PNG', action: exportPng },
]));

const safeName = s => s.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'Note';

async function exportPdf() {
  const { strokes, texts, paper } = editor;   // as they are now, whatever is opened meanwhile
  const name = `${safeName($('#title').value)}.pdf`;
  shareFile(await pagesToPdf(editor.inkPages(), i => renderPageImage(strokes, texts, paper, i, 2)), name);
}

async function exportPng() {
  const page = editor.currentPage();
  const blob = await new Promise(r => editor.renderPage(page, 2).toBlob(r, 'image/png'));
  shareFile(blob, `${safeName($('#title').value)} - page ${page + 1}.png`);
}

async function shareFile(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (err) { if (err.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function backup() {
  await saveNow();
  const data = await store.exportBackup();
  const day = new Date().toISOString().slice(0, 10);
  shareFile(new Blob([JSON.stringify(data)], { type: 'application/json' }), `InkNotes backup ${day}.json`);
}

$('#restoreInput').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    await saveNow();
    await store.importBackup(data);
    for (const id of Object.keys(data.drawings ?? {})) sync.noteChanged(id);
    sync.libraryChanged();
    // The open note was replaced too: show that, or the next save would put the old ink back.
    if (data.notes?.some(n => n.id === currentId)) await openNote(currentId, true);
    renderTree();
    alert('Backup restored.');
  } catch (err) {
    alert(`Couldn't restore: ${err.message}`);
  }
});

// ---------- tool bar ----------
function renderToolbar() {
  const k = tools.kind;
  let html = '<div class="tools">' + TOOLS.map(t =>
    `<button class="tool ${t.kind === k ? 'active' : ''}" data-tool="${t.kind}" aria-label="${t.title}">${icon(t.kind)}</button>`
  ).join('') + '</div><div class="divider"></div>';

  if (k === 'pen' || k === 'pencil' || k === 'highlighter') {
    const colors = k === 'highlighter' ? HIGHLIGHT : INK;
    const current = k === 'highlighter' ? tools.highlighterColor : tools.penColor;
    html += '<div class="colors">' + colors.map(c =>
      `<button class="swatch ${c === current ? 'active' : ''}" data-color="${c}" style="--c:${c}" aria-label="Colour ${c}"></button>`
    ).join('') + `<label class="swatch custom ${colors.includes(current) ? '' : 'active'}" style="--c:${current}" aria-label="Custom colour">
        <input type="color" id="customColor" value="${current}"></label></div>`;
    const key = k === 'pen' ? 'penWidth' : k === 'pencil' ? 'pencilWidth' : 'highlighterWidth';
    html += widthSlider(key, WIDTH[k]);
  } else if (k === 'eraser') {
    html += `<div class="segmented">
        <button data-eraser="stroke" class="${tools.eraserMode === 'stroke' ? 'active' : ''}">Whole Stroke</button>
        <button data-eraser="pixel" class="${tools.eraserMode === 'pixel' ? 'active' : ''}">Pixel</button></div>`;
    if (tools.eraserMode === 'pixel') html += widthSlider('eraserWidth', WIDTH.eraser);
  } else {
    html += '<span class="hint">Circle strokes to move, copy or delete them</span>';
  }
  $('#toolbar').innerHTML = html;
}

function widthSlider(key, [min, max]) {
  return `<div class="width">${icon('width', 'muted')}
      <input type="range" min="${min}" max="${max}" step="0.5" value="${tools[key]}" data-width="${key}">
      <span class="value">${Math.round(tools[key])}</span></div>`;
}

$('#toolbar').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.tool) selectTool(b.dataset.tool);
  if (b.dataset.color) setColor(b.dataset.color);
  if (b.dataset.eraser) { tools.eraserMode = b.dataset.eraser; saveTools(); editor.setTool(editorTool()); renderToolbar(); }
});
$('#toolbar').addEventListener('input', e => {
  if (e.target.dataset.width) {
    tools[e.target.dataset.width] = +e.target.value;
    e.target.nextElementSibling.textContent = Math.round(+e.target.value);
    saveTools();
    editor.setTool(editorTool());
  } else if (e.target.id === 'customColor') {
    e.target.parentElement.style.setProperty('--c', e.target.value);
  }
});
$('#toolbar').addEventListener('change', e => { if (e.target.id === 'customColor') setColor(e.target.value); });

// ---------- action ring ----------
const RING = [
  { id: 'pen', label: 'Pen' }, { id: 'pencil', label: 'Pencil' }, { id: 'highlighter', label: 'Highlighter' },
  { id: 'eraser', label: 'Eraser' }, { id: 'lasso', label: 'Lasso' }, { id: 'undo', label: 'Undo' }, { id: 'redo', label: 'Redo' },
];

function openRing(x, y) {
  closeMenus();
  const ring = $('#ring');
  const R = 84, size = 230;
  const cx = Math.min(Math.max(x, size / 2 + 8), innerWidth - size / 2 - 8);
  const cy = Math.min(Math.max(y, size / 2 + 8), innerHeight - size / 2 - 8);
  const items = RING.map((it, i) => {
    const a = (-90 + i * 360 / RING.length) * Math.PI / 180;
    const active = it.id === tools.kind;
    const disabled = (it.id === 'undo' && !editor.canUndo) || (it.id === 'redo' && !editor.canRedo);
    return `<button class="ring-item ${active ? 'active' : ''}" data-ring="${it.id}" ${disabled ? 'disabled' : ''}
        style="left:${size / 2 + R * Math.cos(a)}px;top:${size / 2 + R * Math.sin(a)}px" aria-label="${it.label}">${icon(it.id)}</button>`;
  }).join('');
  const colors = tools.kind === 'highlighter' ? HIGHLIGHT : INK;
  const current = tools.kind === 'highlighter' ? tools.highlighterColor : tools.penColor;
  const dots = colors.map((c, i) => {
    const a = (-90 + i * 360 / colors.length) * Math.PI / 180;
    return `<button class="ring-color ${c === current ? 'active' : ''}" data-ring-color="${c}"
        style="--c:${c};left:${size / 2 + 34 * Math.cos(a)}px;top:${size / 2 + 34 * Math.sin(a)}px" aria-label="Colour"></button>`;
  }).join('');
  ring.innerHTML = `<div class="ring-disc" style="left:${cx - size / 2}px;top:${cy - size / 2}px;width:${size}px;height:${size}px">${items}${dots}</div>`;
  ring.hidden = false;
  requestAnimationFrame(() => ring.classList.add('open'));
}

function closeRing() {
  const ring = $('#ring');
  ring.classList.remove('open');
  ring.hidden = true;
}

// Act on pointerup so a Pencil tap responds straight away.
$('#ring').addEventListener('pointerup', e => {
  const item = e.target.closest('[data-ring]');
  const color = e.target.closest('[data-ring-color]');
  if (item && !item.disabled) {
    const id = item.dataset.ring;
    if (id === 'undo') editor.undo();
    else if (id === 'redo') editor.redo();
    else selectTool(id);
    closeRing();
  } else if (color) {
    setColor(color.dataset.ringColor);
    closeRing();
  } else if (!e.target.closest('.ring-disc')) {
    closeRing();
  }
});

// ---------- lasso selection menu ----------
function showSelectionMenu(rect) {
  const menu = $('#selMenu');
  if (!rect) { menu.hidden = true; return; }
  menu.hidden = false;
  const w = menu.offsetWidth, h = menu.offsetHeight;
  const area = $('#canvas').getBoundingClientRect();
  let top = rect.top - h - 10;
  if (top < area.top + 4) top = rect.bottom + 10;
  const left = Math.min(Math.max((rect.left + rect.right) / 2 - w / 2, area.left + 4), area.right - w - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${Math.min(top, area.bottom - h - 4)}px`;
}
$('#selMenu').addEventListener('click', e => {
  const act = e.target.closest('button')?.dataset.sel;
  if (act === 'delete') editor.deleteSelection();
  if (act === 'duplicate') editor.duplicateSelection();
  if (act === 'done') editor.clearSelection();
});

// ---------- popover menus ----------
function showMenu(anchor, items) {
  closeMenus();
  const menu = $('#menu');
  menu.innerHTML = items.map((it, i) =>
    `<button data-i="${i}" class="${it.danger ? 'danger' : ''}" style="padding-left:${14 + (it.indent || 0) * 16}px">
      <span class="check">${it.checked ? '✓' : ''}</span>${esc(it.label)}</button>`).join('');
  menu.hidden = false;
  $('#menuShade').hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - w, innerWidth - w - 8))}px`;
  menu.style.top = `${r.bottom + h + 6 < innerHeight ? r.bottom + 6 : Math.max(8, r.top - h - 6)}px`;
  menu.onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    closeMenus();
    items[+b.dataset.i].action();
  };
}
function closeMenus() { $('#menu').hidden = true; $('#menuShade').hidden = true; }
$('#menuShade').addEventListener('pointerdown', e => { e.preventDefault(); closeMenus(); });

// ---------- sidebar visibility ----------
const isNarrow = () => innerWidth < 900;
function setSidebar(open) {
  document.body.classList.toggle('sidebar-hidden', !open);
  remember('inknotes.sidebar', open ? '1' : '0');
  setTimeout(() => editor.resize(), 260);
}
$('#toggleSidebar').addEventListener('click', () => setSidebar(document.body.classList.contains('sidebar-hidden')));
$('#scrim').addEventListener('click', () => setSidebar(false));

// ---------- start ----------
// Stop Safari zooming the whole page with a pinch or double tap.
document.addEventListener('gesturestart', e => e.preventDefault());
document.addEventListener('dblclick', e => e.preventDefault());
const saveAll = () => { savePlace(); saveNow().catch(() => {}); store.flushLibrary().catch(() => {}); };
document.addEventListener('visibilitychange', () => { if (document.hidden) saveAll(); });
window.addEventListener('pagehide', saveAll);

for (const [id, name] of [['newFolder', 'folderPlus'], ['newNote', 'compose'], ['libraryMore', 'more'], ['toggleSidebar', 'sidebar'],
  ['undo', 'undo'], ['redo', 'redo'], ['paperBtn', 'grid'], ['exportBtn', 'share']]) {
  $(`#${id}`).innerHTML = icon(name);
}

(async () => {
  await store.load();
  sync.resume();
  editor.setTool(editorTool());
  renderToolbar();
  const last = localStorage.getItem('inknotes.current');
  // Open on a wide screen, or whenever there's no note to show yet.
  const startOpen = !(last && store.note(last)) || (localStorage.getItem('inknotes.sidebar') !== '0' && !isNarrow());
  document.body.classList.toggle('sidebar-hidden', !startOpen);
  if (last && store.note(last)) await openNote(last).catch(err => console.warn('opening', err));
  if (!currentId) renderTree();
  editor.resize();
})();

if ('serviceWorker' in navigator && window.isSecureContext && location.hostname !== 'localhost') {
  const workers = navigator.serviceWorker;
  // One that's there already stays, whatever version its address names: a new version arrives
  // through its update check. Registering this version's address as well would install it all
  // a second time, and restart the app twice.
  // updateViaCache 'none': always ask the server for sw.js, never a browser-cached copy.
  workers.getRegistration().then(reg => reg ?? workers.register(`sw.js?v=${APP_VERSION}`, { updateViaCache: 'none' })).then(reg => {
    // Look for a new version now, and whenever the app comes back to the front.
    const check = () => reg.update().catch(() => {});   // (offline)
    check();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  });
  // A new version took over. Switch to it right away if the app only just
  // opened and nothing is unsaved; otherwise the next time it comes back.
  const hadController = !!workers.controller;
  let updateReady = false;
  workers.addEventListener('controllerchange', () => {
    if (!hadController) return;
    if (performance.now() < 8000 && !unsaved && !document.hidden) return restart();
    // Downloaded while in use: say so, and switch when tapped or the app is reopened.
    updateReady = true;
    $('#version').textContent = `Version ${APP_VERSION} · Update ready, tap to restart`;
    $('#version').classList.add('ready');
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && updateReady && !unsaved) restart(); });
}
