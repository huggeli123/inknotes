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

  // A, which has the latest change, deletes it: gone. B draws on it again: back, whole.
  await a.page.evaluate(() => line(700, 800));
  await synced(a);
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

/** Draws a line on a page (from 0) of the open note. */
const draw = (t, page, y = 600) => t.page.evaluate(async ([page, y]) => {
  const c = document.querySelector('#canvas'), wheel = deltaY => c.dispatchEvent(new WheelEvent('wheel', { deltaY, clientX: 700, clientY: 500, bubbles: true, cancelable: true }));
  wheel(-1e5); await sleep(150);
  wheel(page * 1188 * c.clientWidth / 820); await sleep(200);
  await line(700, y);
}, [page, y]);
/** Two devices with the same notes, both synced. */
const two = async (launch, notes) => {
  const a = await launch(notes), b = await launch(notes);
  await connect(a);
  await link(a, b);
  return [a, b, await onServer(a)];
};
const offline = async (t, off) => { await t.context.setOffline(off); if (!off) await t.page.evaluate(() => dispatchEvent(new Event('online'))); };
const inks = async (s, id, count) => Promise.all([...Array(count).keys()].map(async n => (await s.ink(id, n))?.length ?? null));
const paper = async (t, name) => { await t.page.click('#paperBtn'); await t.page.click(`#menu button:has-text("${name}")`); };

serverTest('ink drawn offline goes up, also when another device changed the note since', async launch => {
  const [a, b, s] = await two(launch, [{ id: 'x', ink: makeInk(1, 5) }]);
  await offline(a, true);
  await draw(a, 1);
  await sleep(600);
  await draw(b, 0);
  await synced(b);
  await offline(a, false);
  await until(async () => (await inks(s, 'x', 2)).join() === '6,1', 'both devices\' ink on the server', 15000);
  await synced(a);
  // A new device gets all of it.
  const c = await launch([]);
  await link(a, c);
  assert.deepEqual((await stored(c)).ink('x').length, 7);
});

serverTest('an old copy of a page never replaces newer ink on it', async launch => {
  const [a, b, s] = await two(launch, [{ id: 'x', ink: makeInk(3, 5) }]);
  await draw(a, 0);
  await synced(a);
  await draw(b, 1);                        // B is now the last to have changed the note, with an old first page
  await synced(b);
  await s.claude('add_text', { note_id: 'x', text: 'Well done', page: 1, y: 900 });
  await synced(a); await synced(b);
  assert.deepEqual(await inks(s, 'x', 3), [6, 6, 5], 'after Claude wrote on the page');
  await paper(b, 'Grid');
  await synced(b);
  assert.deepEqual(await inks(s, 'x', 3), [6, 6, 5], 'after B changed the paper');

  // Claude asks something on a page of its own, A answers, and B, which has never had ink there, connects later.
  await offline(b, true);
  await s.claude('add_text', { note_id: 'x', text: 'What is 2+2?', page: 4, y: 100 });
  await synced(a);
  await draw(a, 3);
  await synced(a);
  await draw(b, 2);
  await offline(b, false);
  await b.launch();
  await synced(b);
  assert.deepEqual(await inks(s, 'x', 4), [6, 6, 6, 1]);
  await s.claude('delete_text', { text_id: (await s.claude('view_note', { note_id: 'x', pages: [4] })).match(/id (\w+) at/)[1] });
  await synced(a); await synced(b);
  assert.deepEqual(await inks(s, 'x', 4), [6, 6, 6, 1], 'after the question is gone');
});

serverTest('emptying a page leaves another device\'s pages, and no old copy brings it back', async launch => {
  const [a, b, s] = await two(launch, [{ id: 'x', ink: makeInk(3, 5) }]);
  await draw(a, 3);
  await synced(a);
  assert.deepEqual([(await s.note('x')).pages, await inks(s, 'x', 4)], [4, [5, 5, 5, 1]]);
  await b.page.click('[data-tool=lasso]');
  await b.page.evaluate(async () => {
    const c = document.querySelector('#canvas'), r = c.getBoundingClientRect();
    c.dispatchEvent(new WheelEvent('wheel', { deltaY: 2 * 1188 * r.width / 820, clientX: 700, clientY: 500, bubbles: true, cancelable: true }));
    await sleep(300);
    await pencil([[r.left + 5, r.top + 5], [r.right - 5, r.top + 5], [r.right - 5, r.bottom - 5], [r.left + 5, r.bottom - 5], [r.left + 5, r.top + 5]]);
    await sleep(200);
    document.querySelector('[data-sel=delete]').click();
  });
  await synced(b);
  assert.deepEqual([(await s.note('x')).pages, await inks(s, 'x', 4)], [4, [5, 5, null, 1]], 'page 3 emptied on B');
  await paper(a, 'Grid');                  // A sends every page again, with the old page 3
  await synced(a);
  assert.deepEqual(await inks(s, 'x', 4), [5, 5, null, 1]);
  await draw(a, 2);                        // but what A draws there now is newer
  await synced(a);
  assert.deepEqual(await inks(s, 'x', 4), [5, 5, 6, 1]);
});

serverTest('a deletion doesn\'t take what another device drew since', async launch => {
  const [a, b, s] = await two(launch, [{ id: 'y', ink: makeInk(1, 3) }, { id: 'x', ink: makeInk(1, 5) }]);
  await open(b, 'x');
  await offline(a, true);
  for (const id of ['x', 'y']) await choose(a, `[data-id=${id}]`, 'Delete Note');
  await draw(b, 0);
  await synced(b);
  await offline(a, false);
  await until(async () => !await s.note('y'), 'the other note deleted', 15000);
  assert.deepEqual(await inks(s, 'x', 1), [6]);
});

serverTest('a device whose clock was ahead once still syncs', async launch => {
  const a = await launch([{ id: 'x', ink: makeInk(1, 5), modified: Date.now() + 864e5 }]);
  await connect(a);
  await draw(a, 0);
  await synced(a);
  assert.deepEqual(await inks(await onServer(a), 'x', 1), [6]);
});

serverTest('a note the server lost comes back with its ink, even when the answer asking for it is lost', async launch => {
  const a = await launch([{ id: 'x', ink: makeInk(2, 5) }]);
  await connect(a);
  const s = await onServer(a);
  await s.call('/api/changes', { method: 'PUT', body: JSON.stringify({ gone: { notes: { x: Date.now() } } }) });
  assert.deepEqual(await inks(s, 'x', 2), [null, null]);
  await a.page.evaluate(() => localStorage.removeItem('inknotes.sync.list'));   // as on the first launch of version 24
  let asked = 0;
  await a.context.route('**/api/changes', async r => { if (!asked++) { await r.fetch(); await r.abort(); } else await r.continue(); });
  await a.launch();
  await until(async () => (await inks(s, 'x', 2)).join() === '5,5', 'its ink', 20000);
});

serverTest('linking again after it failed halfway brings all the ink, and loses none on the server', async launch => {
  const a = await launch([{ id: 'p', ink: makeInk(2, 5) }, { id: 'q', ink: makeInk(3, 5) }, { id: 'r', ink: makeInk(2, 5) }]);
  await connect(a);
  const s = await onServer(a), b = await launch([]);
  await b.page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (v, k) { if (k[0] === 'q' && !window.works) throw new DOMException('full', 'QuotaExceededError'); return put.call(this, v, k); };
  });
  await panel(a);
  for (const works of [false, true]) {
    await a.page.click('[data-act=close]');
    await panel(a);
    await a.page.click('[data-act=pair]');
    const code = await a.page.textContent('.code');
    await b.page.evaluate(w => { works = w; }, works);
    await panel(b);
    await b.page.fill('.codein', code);
    await b.page.click('[data-act=link]');
    if (works) await b.page.waitForSelector('[data-act=pair]');
    else await until(async () => await b.page.textContent('#claudePanel .error'), 'the failure');
    await done(b);
  }
  await synced(b);
  const { ink } = await stored(b);
  assert.deepEqual(['p', 'q', 'r'].map(id => ink(id).length), [10, 15, 10]);
  assert.deepEqual([await inks(s, 'p', 2), await inks(s, 'q', 3), await inks(s, 'r', 2)], [[5, 5], [5, 5, 5], [5, 5]]);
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
