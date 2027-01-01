// Several devices sharing the real server (server/src/index.js, run locally by wrangler).
const { assert, test, after, device, seed, stored, makeInk, syncServer, sleep, until } = require('./helpers.js');
const fs = require('node:fs'), path = require('node:path');
const { ROOT } = require('./helpers.js');

let server = null;
const close = [];
after(() => { for (const end of close) end(); });

/** Each test gets a server of its own: one belongs to the first device that claims it. */
const serverTest = (name, fn) => test(name, async () => {
  server = await syncServer();
  close.push(server.close);
  const devices = [];
  const launch = async (notes, more) => {
    const t = await device({ origin: server.origin });
    devices.push(t);
    await seed(t, { notes, ...more, local: { 'inknotes.server': server.origin, ...more?.local } });
    await t.launch(notes.length ? undefined : '#newNote svg');
    return t;
  };
  try {
    await fn(launch);
    for (const t of devices) assert.deepEqual(t.errors, [], 'errors in the app');
  } finally {
    for (const t of devices) await t.close();
    server.close();
  }
});

const status = t => t.page.textContent('#syncStatus');
/** (Changes go up 1.5 s after they're saved, which is 0.4 s after the Pencil lifts.) */
const synced = async t => { await sleep(2300); await until(async () => (await status(t)).startsWith('Synced'), 'everything synced', 20000); };
const panel = async t => { await t.page.click('#libraryMore'); await t.page.click('#menu button:has-text("Connect to Claude")'); };
const done = t => t.page.click('[data-act=close]');
const connect = async t => {
  await panel(t);
  await t.page.click('[data-act=connect]');
  await t.page.waitForSelector('[data-act=pair]');
  await done(t);
  await synced(t);
};
/** Links device b, with a code shown on device a. */
const link = async (a, b) => {
  await panel(a);
  await a.page.click('[data-act=pair]');
  const code = await a.page.textContent('.code');
  await done(a);
  await panel(b);
  await b.page.fill('.codein', code);
  await b.page.click('[data-act=link]');
  await b.page.waitForSelector('[data-act=pair]');
  await done(b);
  await synced(b);
};
const choose = async (t, row, item) => { await t.page.click(`${row} .more`); await t.page.click(`#menu button:has-text("${item}")`); };
const open = async (t, id) => { await t.page.click(`[data-id="${id}"]`); await sleep(300); };

/** The server's own view: its note list, and the ink of a note, by page. */
const onServer = async t => {
  const { key, mcp } = JSON.parse(await t.page.evaluate(() => localStorage.getItem('inknotes.sync')));
  const call = (where, init) => fetch(server.origin + where, { ...init, headers: { Authorization: `Bearer ${key}`, ...init?.headers } });
  const library = async () => (await call('/api/library')).json();
  return {
    call, library,
    note: async id => (await library()).notes.find(n => n.id === id),
    ink: async (id, n) => {
      const res = await call(`/api/notes/${id}/pages/${n}/ink`);
      return res.ok ? JSON.parse(require('node:zlib').gunzipSync(Buffer.from(await res.arrayBuffer()))) : null;
    },
    claude: async (name, args = {}) => {
      const res = await fetch(mcp, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      return (await res.json()).result.content.map(c => c.text).join('\n');
    },
  };
};

serverTest('two devices never delete or undo each other\'s notes', async launch => {
  const a = await launch([{ id: 'x', title: 'Maths', ink: makeInk(3, 20) }, { id: 'y', title: 'Art', ink: makeInk(1, 5) }]);
  await connect(a);
  const s = await onServer(a);
  const b = await launch([{ id: 'own', title: 'Only on B', ink: makeInk(1, 4) }]);

  let uploads = [];
  b.page.on('request', r => { if (r.method() === 'PUT') uploads.push(r.url().slice(server.origin.length)); });
  await link(a, b);
  assert.equal((await stored(b)).ink('x').length, 60, 'B has A\'s note');
  assert.ok(!uploads.some(u => u.includes('/notes/x/')), 'what B just downloaded went up again');
  assert.deepEqual((await s.library()).notes.map(n => n.id).sort(), ['own', 'x', 'y']);

  // A doesn't know of B's note. Nothing A does may remove it.
  await a.page.evaluate(() => line(700, 600));
  await synced(a);
  assert.ok(await s.note('own'), 'B\'s note after a change on A');
  assert.equal((await s.ink('x', 0)).length, 21);

  // B has an older copy of x now. Renaming it there mustn't bring that copy's ink back.
  const changed = (await s.note('x')).modified;
  await choose(b, '[data-id=x]', 'Move to Folder');   // (any change to the list, without new ink)
  await b.page.click('#menu button:has-text("Not in a Folder")');
  await b.page.evaluate(() => { window.prompt = () => 'Calculus'; });
  await choose(b, '[data-id=x]', 'Rename');
  await synced(b);
  assert.deepEqual([(await s.note('x')).title, (await s.note('x')).modified, (await s.note('x')).pages], ['Calculus', changed, 3]);
  assert.equal((await s.ink('x', 0)).length, 21, 'A\'s newer ink');

  // And A, which still calls it Maths, mustn't undo the name.
  await a.page.evaluate(() => line(700, 700));
  await synced(a);
  assert.equal((await s.note('x')).title, 'Calculus');

  // B draws on another page of its older copy: both devices' ink is there.
  await open(b, 'x');
  await b.page.evaluate(async () => {
    document.querySelector('#canvas').dispatchEvent(new WheelEvent('wheel', { deltaY: 1550, clientX: 700, clientY: 500, bubbles: true, cancelable: true }));
    await sleep(200);
    await line(700, 600);
  });
  await synced(b);
  assert.deepEqual([(await s.ink('x', 0)).length, (await s.ink('x', 1)).length], [22, 21]);

  // A deletes it: gone. B draws on it again: back, whole.
  await choose(a, '[data-id=x]', 'Delete Note');
  await synced(a);
  assert.equal(await s.note('x'), undefined);
  assert.equal(await s.ink('x', 0), null);
  await b.page.evaluate(() => line(700, 700));
  await synced(b);
  const back = await s.note('x');
  assert.deepEqual([back.title, back.pages], ['Calculus', 3]);
  assert.deepEqual([(await s.ink('x', 0)).length, (await s.ink('x', 1)).length, (await s.ink('x', 2)).length], [20, 22, 20], 'B\'s copy');

  // The same when B only renames a note A deleted.
  await choose(a, '[data-id=y]', 'Delete Note');
  await synced(a);
  assert.equal(await s.note('y'), undefined);
  await b.page.evaluate(() => { window.prompt = () => 'Drawing'; });
  await choose(b, '[data-id=y]', 'Rename');
  await synced(b);
  assert.deepEqual([(await s.note('y')).title, (await s.note('y')).pages, (await s.ink('y', 0)).length], ['Drawing', 1, 5]);
});

serverTest('a folder deleted on one device leaves the other\'s notes listed', async launch => {
  const folders = [{ id: 'f', name: 'School', parentId: null, expanded: true }, { id: 'g', name: 'Sums', parentId: 'f', expanded: true }];
  const a = await launch([{ id: 'x', title: 'Maths', folderId: 'f' }], { folders });
  await connect(a);
  const b = await launch([]);
  await link(a, b);
  await choose(b, '[data-id=g]', 'New Note Here');
  await synced(b);
  const s = await onServer(a);
  const made = (await s.library()).notes.find(n => n.folderId === 'g');
  assert.ok(made, 'B\'s note in the folder');

  await choose(a, '[data-id=f]', 'Delete Folder');
  await synced(a);
  const { folders: left, notes } = await s.library();
  assert.deepEqual([left, notes.map(n => [n.id, n.folderId])], [[], [[made.id, null]]]);
  // B still files it in that folder. Claude has to find it all the same.
  await b.page.evaluate(() => line(700, 600));
  await synced(b);
  await b.page.evaluate(() => { window.prompt = () => 'Algebra'; });
  await choose(b, '[data-id=g]', 'Rename');
  await synced(b);
  assert.match(await s.claude('list_notes'), new RegExp(made.id));
  assert.deepEqual((await s.library()).folders, [{ id: 'g', name: 'Algebra', parentId: 'f' }], 'the folder B renamed is back, whole');
});

serverTest('an old version of the app, or a device with old copies, can\'t do harm', async launch => {
  const a = await launch([{ id: 'x', title: 'Maths', ink: makeInk(3, 20), modified: 2e12 }, { id: 'y', title: 'Art', ink: makeInk(1, 5) }]);
  await connect(a);
  const s = await onServer(a);
  const put = (where, body, headers) => s.call(where, { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body), headers });

  // Version 23 sent its whole list each time, and the server deleted the rest.
  const old = { id: 'x', title: 'Old name', folderId: null, paper: 'blank', modified: 1e12, pages: 1 };
  assert.equal((await put('/api/library', { folders: [], notes: [old] })).status, 200);
  let { notes } = await s.library();
  assert.deepEqual(notes.map(n => [n.id, n.title, n.paper, n.pages]).sort(), [['x', 'Maths', 'lined', 3], ['y', 'Art', 'lined', 1]]);
  assert.equal((await s.ink('x', 2)).length, 20, 'its last page');
  assert.equal((await put('/api/library', { folders: [], notes: [{ ...old, modified: 2.1e12, pages: 3 }] })).status, 200);
  assert.equal((await s.note('x')).title, 'Old name', 'a newer change from it still counts');

  // Pages say how new their note is.
  assert.equal((await put('/api/notes/x/pages/0/ink', 'old', { 'X-Modified': '1000' })).status, 409);
  assert.equal((await s.ink('x', 0)).length, 20);
  // What's not there has to come whole.
  const { need } = await (await put('/api/changes', { notes: [{ id: 'q', modified: 5 }, { id: 'r', title: 'R', folderId: null, paper: 'lined', modified: 5, pages: 2 }], folders: [{ id: 'h', parentId: null }] })).json();
  assert.deepEqual(need, { notes: ['q', 'r'], folders: ['h'] });
  // Only the right key gets in.
  assert.equal((await fetch(`${server.origin}/api/changes`, { method: 'PUT', body: '{}' })).status, 401);
});

serverTest('Claude\'s notes and text reach the app, and the app\'s pages reach Claude', async launch => {
  const a = await launch([{ id: 'x', title: 'Maths', ink: makeInk(1, 20) }]);
  await connect(a);
  const s = await onServer(a);
  const id = (await s.claude('create_note', { title: 'From Claude' })).match(/id ([\w-]+)/)[1];
  await a.page.waitForSelector(`[data-id="${id}"]:has-text("From Claude")`);
  await s.claude('add_text', { note_id: id, text: 'What is $2+2$?' });
  await open(a, id);
  await a.page.evaluate(() => line(700, 600));
  await synced(a);
  assert.equal((await s.ink(id, 0)).length, 1);
  assert.match(await s.claude('list_notes'), /"From Claude".*\n?.*"Maths"|"Maths".*\n?.*"From Claude"/);
  const size = (await s.claude('add_text', { note_id: id, text: 'big', size: 48 })).match(/text (\w+)/)[1];
  await s.claude('edit_text', { text_id: size, size: null });
  const texts = await until(() => a.page.evaluate(id => { const t = JSON.parse(localStorage.getItem('inknotes.texts'))?.[id]; return t?.length === 2 && t; }, id), 'both texts');
  assert.equal(texts.find(t => t.id === size).size, 20, 'the size after resetting it');
});

serverTest('the server serves the app\'s own files, byte for byte', async () => {
  for (const [url, file] of [['/', 'index.html'], ['/index.html'], ['/js/vendor/mathjax-tex-svg-full.js'], ['/icons/icon-192.png'], ['/sw.js?v=1', 'sw.js'], ['/js/page-worker.js']]) {
    const res = await fetch(server.origin + url);
    assert.equal(res.status, 200, url);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(fs.readFileSync(path.join(ROOT, file ?? url))), url);
    const again = await fetch(server.origin + url, { headers: { 'If-None-Match': res.headers.get('etag') } });
    assert.equal(again.status, 304, `${url}, unchanged`);
  }
  for (const url of ['/tests/helpers.js', '/server/src/index.js', '/nothing']) assert.equal((await fetch(server.origin + url)).status, 404, url);
});
