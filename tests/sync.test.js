// What goes to the sync server and when, including when it fails. (A stand-in
// server; devices.test.js uses the real one.)
const { assert, appTest, seed, stored, makeInk, mockServer, CONNECTED, inkIn, sleep, until } = require('./helpers.js');

const status = t => t.page.textContent('#syncStatus');
const synced = t => until(async () => (await status(t))?.startsWith('Synced'), 'everything synced', 20000);
const body = entry => JSON.parse(entry.body);
const connect = async (t, act) => {
  await t.page.click('#libraryMore');
  await t.page.click('#menu button:has-text("Connect to Claude")');
  await t.page.fill('.codein', '123456');
  await t.page.click(`[data-act=${act}]`);
};

appTest('a relaunch with nothing changed sends nothing and reads only the open note', async t => {
  const server = await mockServer(t);
  await t.page.addInitScript(() => {
    window.reads = new Set();
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) { if (this.name === 'drawings') reads.add(key); return get.call(this, key); };
  });
  await seed(t, { notes: [0, 1, 2, 3, 4, 5].map(i => ({ id: `n${i}`, ink: makeInk(2, 20, i + 1) })), local: CONNECTED });
  await t.launch();
  await synced(t);
  assert.equal(server.sent('/image').length, 12);
  server.clear();
  await t.launch();
  await synced(t);
  await sleep(1800);
  assert.deepEqual(server.log, []);
  assert.deepEqual(await t.page.evaluate(() => [...reads]), ['n0']);
});

appTest('after a stroke, only its page and its note go up', async t => {
  const server = await mockServer(t);
  await seed(t, { notes: [{ id: 'a', ink: makeInk(3, 20) }, { id: 'b', ink: makeInk(1, 5) }], local: CONNECTED });
  await t.launch();
  await synced(t);
  server.clear();
  await t.page.evaluate(() => line(700, 600));
  await until(() => server.sent('/changes').length && server.sent('/ink').length, 'the change sent');
  assert.deepEqual(server.log.map(e => e.path).sort(), ['/api/changes', '/api/notes/a/pages/0/image', '/api/notes/a/pages/0/ink']);
  const { folders, notes, gone } = body(server.sent('/changes')[0]);
  assert.deepEqual([folders, notes.map(n => Object.keys(n)), notes[0].id, gone], [[], [['id', 'modified']], 'a', { notes: {}, folders: [] }]);
  assert.equal(inkIn(server.sent('/ink')[0]).length, 21);
  await t.launch();
  await sleep(2500);
  assert.equal(server.sent('/image').length, 1, 'sent again after a relaunch');
});

appTest('page images are made in the background, and the same as on the page', async t => {
  const text = { id: 't', page: 0, x: 90, y: 700, w: 400, size: 30, text: 'Question $x^2$', color: '#ff0000' };
  const server = await mockServer(t, { hello: () => ({ type: 'all', texts: [{ ...text, note: 'a' }], created: [] }) });
  const local = { ...CONNECTED, 'inknotes.texts': { a: [text] } };
  await t.page.addInitScript(() => {
    window.encoded = 0;
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...a) { encoded++; return toBlob.apply(this, a); };
  });
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 200) }], local });
  await t.launch();
  await until(() => server.sent('/ink').length, 'the page sent');
  assert.equal(await t.page.evaluate(() => encoded), 0, 'pictures encoded on the page itself');
  const most = await t.page.evaluate(async png => {
    const { renderPageImage } = await import('./js/editor.js');
    const { unpackStrokes } = await import('./js/ink.js');
    const { ensureMath } = await import('./js/text.js');
    const texts = JSON.parse(localStorage.getItem('inknotes.texts')).a;
    await ensureMath(texts);
    const ink = await new Promise(r => { const q = indexedDB.open('inknotes'); q.onsuccess = () => { q.result.transaction('drawings').objectStore('drawings').get('a').onsuccess = e => r(e.target.result); }; });
    const want = renderPageImage(unpackStrokes(ink), texts, 'lined', 0, 1.25);
    const img = new Image();
    img.src = `data:image/png;base64,${png}`;
    await img.decode();
    const got = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
    got.getContext('2d').drawImage(img, 0, 0);
    if (got.width !== want.width || got.height !== want.height) return 'another size';
    const [a, b] = [got, want].map(c => c.getContext('2d').getImageData(0, 0, c.width, c.height).data);
    let most = 0;
    for (let i = 0; i < a.length; i++) most = Math.max(most, Math.abs(a[i] - b[i]));
    return most;
  }, server.sent('/image')[0].body.toString('base64'));
  assert.ok(most <= 48, `a pixel is off by ${most} of 255`);
});

for (const [how, breakIt] of Object.entries({
  'does not start': () => { window.Worker = class { constructor() { throw new Error('no workers'); } }; },
  'cannot draw': () => { const W = Worker; window.Worker = class extends W { postMessage({ id }) { setTimeout(() => this.onmessage({ data: { id, error: 'no canvas here' } })); } }; },
})) {
  appTest(`pages still go up when the background worker ${how}`, async t => {
    const server = await mockServer(t);
    await t.page.addInitScript(breakIt);
    await seed(t, { notes: [{ id: 'a', ink: makeInk(2, 20) }], local: CONNECTED });
    await t.launch();
    await synced(t);
    assert.deepEqual(server.sent('/ink').map(e => inkIn(e).length), [20, 20]);
    assert.deepEqual(server.sent('/image').map(e => String(e.body.subarray(1, 4))), ['PNG', 'PNG']);
  });
}

appTest('ink drawn during an upload goes up too', async t => {
  let slow = false;
  const server = await mockServer(t, { answer: async e => { if (slow && e.path.endsWith('/image')) await sleep(3000); } });
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }], local: CONNECTED });
  await t.launch();
  await synced(t);
  slow = true;
  server.clear();
  await t.page.evaluate(() => line(700, 600));
  await until(() => server.sent('/image').length, 'the upload started');
  await t.page.evaluate(() => line(700, 700));
  await until(() => server.sent('/ink').some(e => inkIn(e).length === 7), 'both strokes on the server', 15000);
});

appTest('a deletion is told by name, even if the app closes before it is sent', async t => {
  let offline = false;
  const server = await mockServer(t, { answer: async e => (offline && e.path === '/api/changes' ? { status: 503, body: {} } : null) });
  await seed(t, { folders: [{ id: 'f', name: 'F', parentId: null }], notes: [{ id: 'a' }, { id: 'b' }, { id: 'c', folderId: 'f' }], local: CONNECTED });
  await t.launch();
  await synced(t);
  offline = true;
  await t.page.click('[data-id=b] .more');
  await t.page.click('#menu button:has-text("Delete Note")');
  await t.page.click('[data-id=f] .more');
  await t.page.click('#menu button:has-text("Delete Folder")');
  await sleep(400);
  offline = false;
  server.clear();
  await t.launch();
  await until(() => server.sent('/changes').length, 'the change sent');
  const { notes, folders } = body(server.sent('/changes')[0]).gone;
  assert.deepEqual([Object.keys(notes).sort(), folders], [['b', 'c'], ['f']]);
  for (const modified of Object.values(notes)) assert.ok(modified > 1e12, 'with when it last changed');
  server.clear();
  await t.launch();
  await sleep(2000);
  assert.deepEqual(server.log, [], 'told once');
});

appTest('a launch without the note list deletes nothing on the server', async t => {
  const server = await mockServer(t);
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }, { id: 'b' }], local: CONNECTED });
  await t.launch();
  await synced(t);
  server.clear();
  await t.page.goto(`${t.origin}/manifest.webmanifest`);
  await t.page.evaluate(() => new Promise(r => { const q = indexedDB.deleteDatabase('inknotes'); q.onsuccess = r; }));
  await t.launch(null);
  await sleep(2500);
  assert.deepEqual(server.log, []);
});

appTest('a note the server turns out not to have goes up again, whole', async t => {
  let forgot = false;
  const server = await mockServer(t, { answer: async e => {
    if (!forgot || e.path !== '/api/changes') return null;
    forgot = false;
    return { body: { need: { notes: ['a'], folders: [] } } };
  } });
  await seed(t, { notes: [{ id: 'a', title: 'Maths', ink: makeInk(3, 10) }], local: CONNECTED });
  await t.launch();
  await synced(t);
  server.clear();
  forgot = true;
  await t.page.evaluate(() => line(700, 600));
  await until(() => server.sent('/changes').length === 2, 'the note sent again');
  assert.deepEqual([...new Set(server.sent('/ink').map(e => e.path))].sort(), [0, 1, 2].map(n => `/api/notes/a/pages/${n}/ink`));
  const [again] = body(server.sent('/changes')[1]).notes;
  assert.deepEqual([again.title, again.pages, again.paper], ['Maths', 3, 'lined']);
});

appTest('a note deleted and then restored goes up again', async t => {
  const server = await mockServer(t);
  await seed(t, { notes: [{ id: 'b' }, { id: 'a', ink: makeInk(2, 20) }], local: CONNECTED });
  await t.launch();
  await synced(t);
  const { library, ink } = await stored(t);
  const backup = { app: 'InkNotes', version: 1, folders: [], notes: library.notes.filter(n => n.id === 'a'), drawings: { a: ink('a') } };
  await t.page.click('[data-id=a] .more');
  await t.page.click('#menu button:has-text("Delete Note")');
  await until(() => server.sent('/changes').some(e => 'a' in body(e).gone.notes), 'the deletion sent');
  server.clear();
  await t.page.setInputFiles('#restoreInput', { name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
  await until(() => server.sent('/changes').length && server.sent('/ink').length === 2, 'the note and its two pages');
});

appTest('changing the paper sends new page images', async t => {
  const server = await mockServer(t);
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }], local: CONNECTED });
  await t.launch();
  await synced(t);
  server.clear();
  await t.page.click('#paperBtn');
  await t.page.click('#menu button:has-text("Grid")');
  await until(() => server.sent('/image').length, 'a new image');
});

appTest('a page the server refuses does not hold up the rest', async t => {
  const server = await mockServer(t, { answer: async e => {
    if (e.path === '/api/notes/a/pages/0/image') return { status: 413, body: {} };                // too big
    if (e.path === '/api/notes/b/pages/0/image') return { status: 409, body: {} };                // newer there
    if (e.path.startsWith('/api/notes/c/')) return { status: 500, body: {} };
  } });
  await seed(t, { notes: ['a', 'b', 'c', 'd'].map((id, i) => ({ id, ink: makeInk(1, 5, i + 1) })), local: CONNECTED });
  await t.launch();
  await until(() => server.sent('/changes').length, 'the note list sent');
  const paths = server.sent('/ink').map(e => e.path);
  for (const id of ['a', 'b', 'd']) assert.ok(paths.includes(`/api/notes/${id}/pages/0/ink`), `note ${id}`);
  t.errors.length = 0;
});

appTest('opening a folder sends nothing', async t => {
  const server = await mockServer(t);
  await seed(t, { folders: [{ id: 'f', name: 'F', parentId: null, expanded: true }], notes: [{ id: 'a', ink: makeInk(1, 5) }], local: CONNECTED });
  await t.launch();
  await synced(t);
  server.clear();
  await t.page.click('[data-id=f]');
  await sleep(1500);
  assert.deepEqual(server.log, []);
});

appTest('reconnecting with the same texts changes nothing', async t => {
  const texts = [0, 1, 2].map(i => ({ id: `t${i}`, note: 'a', page: 0, x: 90, y: 100 + i * 120, w: 600, size: 20, text: `Question ${i}`, h: 30 }));
  const hello = () => ({ type: 'all', texts, created: [] });
  const server = await mockServer(t, { hello });
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 50) }], local: CONNECTED });
  await t.launch();
  await until(() => server.sent('/heights').length, 'the texts taken in');
  await sleep(1800);
  server.clear();
  await t.page.evaluate(() => { draws.length = 0; });
  server.sockets.at(-1).send(JSON.stringify(hello()));
  await sleep(2000);
  assert.deepEqual(server.log, []);
  assert.equal(await t.page.evaluate(() => draws.length), 0);
});

appTest('text heights that failed to send are sent again', async t => {
  let fail = true;
  const server = await mockServer(t, {
    hello: () => ({ type: 'all', texts: [{ id: 't', note: 'a', page: 0, x: 90, y: 100, w: 600, size: 20, text: 'Hi' }], created: [] }),
    answer: async e => { if (fail && e.path === '/api/texts/heights') { fail = false; return { status: 500, body: {} }; } },
  });
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }], local: CONNECTED });
  await t.launch();
  await until(() => server.sent('/heights').length === 2, 'the heights sent a second time', 15000);
});

appTest('linking stops when a page fails to download, and sends nothing', async t => {
  const server = await mockServer(t, { answer: async e => {
    if (e.path === '/api/link') return { body: CONNECTED['inknotes.sync'] };
    if (e.path === '/api/library') return { body: { folders: [], notes: [{ id: 'z', title: 'Z', folderId: null, paper: 'lined', modified: 5, pages: 2 }] } };
    if (e.path.endsWith('/0/ink')) return { body: makeInk(1, 9) };
    if (e.path.endsWith('/1/ink')) return { status: 500, body: {} };
  } });
  await seed(t, { notes: [], local: { 'inknotes.server': CONNECTED['inknotes.server'] } });
  await t.launch('#newNote svg');
  await connect(t, 'link');
  await until(async () => /Couldn't download "Z"/.test(await t.page.textContent('#claudePanel')), 'the error shown');
  await t.page.click('[data-act=close]');
  await t.page.click('#newNote');
  await sleep(2500);
  assert.deepEqual(server.log.filter(e => e.method === 'PUT'), []);
});

appTest('a stroke from the gap above a page is backed up with the page before once its own is emptied', async t => {
  const pen = (x, y0, y1) => ({ t: 'pen', c: '#000000', w: 3, p: [x, y0, 0.5, x, (y0 + y1) / 2, 0.5, x, y1, 0.5] });
  const server = await mockServer(t);
  await seed(t, { notes: [{ id: 'a', ink: [pen(300, 500, 600), pen(400, 1190, 1100), pen(300, 1400, 1450)] }],
    local: { ...CONNECTED, 'inknotes.tools': { kind: 'eraser', eraserMode: 'stroke' } } });
  await t.launch();
  await synced(t);
  const backup = () => Object.fromEntries(server.sent('/ink').map(e => [e.path.split('/')[5], inkIn(e).map(s => s.p[1])]));
  assert.deepEqual(backup(), { 0: [500], 1: [1190, 1400] });
  server.clear();
  await t.page.evaluate(async () => {
    const c = document.querySelector('#canvas'), r = c.getBoundingClientRect(), z = r.width / 820;
    c.dispatchEvent(new WheelEvent('wheel', { deltaY: 1100 * z, clientX: 700, clientY: 500, bubbles: true, cancelable: true }));
    await sleep(300);
    await pencil([[r.left + 290 * z, r.top + 325 * z], [r.left + 310 * z, r.top + 325 * z]]);
  });
  await until(() => server.log.some(e => e.method === 'DELETE'), 'page 2 deleted');
  assert.deepEqual(backup(), { 0: [500, 1190] });
  assert.deepEqual(server.log.filter(e => e.method === 'DELETE').map(e => e.path), ['/api/notes/a/pages/1']);
});
