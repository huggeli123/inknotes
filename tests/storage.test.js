// Notes stay whole on the device, whatever is tapped or fails meanwhile.
const { assert, appTest, seed, stored, note, makeInk, sleep, until } = require('./helpers.js');

const inkCount = async (t, id) => (await stored(t)).ink(id).length;
const click = (t, selector) => t.page.evaluate(s => document.querySelector(s).click(), selector);
const hide = t => t.page.evaluate(() => {
  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
});
const restore = (t, backup) => t.page.setInputFiles('#restoreInput',
  { name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ app: 'InkNotes', version: 1, folders: [], ...backup })) });
/** Lists the keys written to and deleted from the drawings, from now on. */
const watchWrites = t => t.page.evaluate(() => {
  window.writes = [];
  for (const op of ['put', 'delete']) {
    const original = IDBObjectStore.prototype[op];
    IDBObjectStore.prototype[op] = function (...args) {
      if (this.name === 'drawings') { const key = args.at(-1); writes.push(`${op} ${key instanceof IDBKeyRange ? 'all pages' : key}`); }
      return original.apply(this, args);
    };
  }
});

appTest('tapping a second note while the first loads keeps the ink of both', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 10) }, { id: 'b', ink: makeInk(12, 500) }, { id: 'c', ink: makeInk(1, 3) }] });
  await t.launch();
  await t.page.evaluate(() => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      if (key === 'b') setTimeout(() => document.querySelector('[data-id=c]').click());
      return get.call(this, key);
    };
    document.querySelector('[data-id=b]').click();
  });
  await sleep(1500);
  await t.page.evaluate(() => line(700, 600));
  await until(async () => await inkCount(t, 'c') === 4, 'the stroke in note c');
  assert.equal(await inkCount(t, 'b'), 6000);
});

appTest('a stroke still being drawn when another note opens stays out of that note', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 7) }, { id: 'b', ink: makeInk(1, 300) }] });
  await t.launch();
  await t.page.evaluate(async () => {
    pointer('down', 9, 700, 500); pointer('move', 9, 740, 510);
    await frame();
    document.querySelector('[data-id=b]').click();
    await sleep(400);
    pointer('move', 9, 800, 520); pointer('up', 9, 800, 520);
    await sleep(100);
    document.querySelector('#undo').click();
    await sleep(800);
  });
  assert.equal(await inkCount(t, 'b'), 300);
});

appTest('only looking at a note does not change its date', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 10) }, { id: 'b', ink: makeInk(1, 10) }] });
  await t.launch();
  const before = (await note(t, 'a')).modified;
  await click(t, '[data-id=b]');
  await sleep(800);
  assert.equal((await note(t, 'a')).modified, before);
});

appTest('tapping the open note keeps ink drawn just before', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 10) }] });
  await t.launch();
  await t.page.evaluate(() => line(700, 600));
  await click(t, '[data-id=a]');
  await sleep(800);
  assert.equal(await inkCount(t, 'a'), 11);
});

appTest('leaving during launch keeps every note', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }, { id: 'b' }] });
  await t.page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => dispatchEvent(new Event('pagehide'))));
  await t.launch();
  await sleep(400);
  assert.equal((await stored(t)).library.notes.length, 2);
});

appTest('ink still saves after Safari drops the storage connection', async t => {
  await t.page.addInitScript(() => {
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) { window.db = this; return transaction.apply(this, args); };
  });
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }] });
  await t.launch();
  await t.page.evaluate(async () => { db.close(); await line(700, 600); });
  await until(async () => await inkCount(t, 'a') === 6, 'the new stroke in storage');
});

appTest('saving writes only the page that changed', async t => {
  const ink = makeInk(6, 40);
  await seed(t, { notes: [{ id: 'a', ink }] });
  await t.launch();
  // The first save moves the note from one record to one per page.
  await t.page.evaluate(() => line(700, 600));
  await until(async () => (await stored(t)).records.length === 6, 'a record per page');
  assert.deepEqual((await stored(t)).records.map(([key]) => key), [0, 1, 2, 3, 4, 5].map(n => ['a', n]));
  assert.equal(await inkCount(t, 'a'), 241);

  for (const launched of ['the same launch', 'the next launch']) {
    await watchWrites(t);
    await t.page.evaluate(() => line(700, 700));
    await sleep(700);
    assert.deepEqual(await t.page.evaluate(() => writes), ['put a,0'], launched);
    await t.launch();
  }
  const after = (await stored(t)).ink('a');
  for (const s of ink) assert.ok(after.some(q => JSON.stringify(q) === JSON.stringify(s)), 'an old stroke changed');
  assert.equal(after.length, 243);
});

appTest('undo reaches storage, also right after a save, and a page left empty is deleted', async t => {
  await seed(t, { notes: [{ id: 'a' }] });
  await t.launch();
  await t.page.evaluate(() => line(700, 400));
  await until(async () => await inkCount(t, 'a') === 1, 'the first stroke');
  await t.page.evaluate(() => line(700, 500));
  await until(async () => await inkCount(t, 'a') === 2, 'the second stroke');
  await click(t, '#undo');
  await until(async () => await inkCount(t, 'a') === 1, 'the second stroke gone');
  await click(t, '#undo');
  await until(async () => (await stored(t)).records.length === 0, 'the page gone');
  await click(t, '#redo');
  await until(async () => await inkCount(t, 'a') === 1, 'the first stroke back');
});

appTest('ink an older version saved in another tab is added, not lost', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }] });
  await t.launch();
  await t.page.evaluate(() => line(700, 600));
  await until(async () => (await stored(t)).records.length === 1 && await inkCount(t, 'a') === 6, 'the note stored by page');
  await t.page.goto(`${t.origin}/manifest.webmanifest`);
  await t.page.evaluate(ink => new Promise(done => {
    const open = indexedDB.open('inknotes');
    open.onsuccess = () => {
      const tx = open.result.transaction('drawings', 'readwrite');
      tx.objectStore('drawings').put(ink, 'a');
      tx.oncomplete = () => { open.result.close(); done(); };
    };
  }), [...makeInk(1, 5), ...makeInk(1, 1, 9)]);
  await t.launch();
  await t.page.evaluate(() => line(700, 700));
  await until(async () => (await stored(t)).records.every(([key]) => Array.isArray(key)), 'the note stored by page again');
  assert.equal(await inkCount(t, 'a'), 8);   // 5 + 1 drawn + 1 from the other tab + 1 drawn
});

appTest('a failed save says so, keeps trying, and loses nothing', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(3, 20) }, { id: 'b' }] });
  await t.launch();
  await t.page.evaluate(async () => {
    window.put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function () { throw new DOMException('full', 'QuotaExceededError'); };
    await line(700, 600);
  });
  await t.page.waitForSelector('#warning:not([hidden])');
  assert.match(await t.page.textContent('#warning'), /aren't saved: this device is out of space/);
  assert.equal(await inkCount(t, 'a'), 60, 'the stored note must stay whole while saving fails');
  await click(t, '[data-id=b]');
  await sleep(300);
  assert.equal(await t.page.inputValue('#title'), 'a', 'the note has to stay open, or its new ink is gone');
  t.errors.length = 0;
  await t.page.evaluate(() => { IDBObjectStore.prototype.put = put; });
  await t.page.waitForSelector('#warning', { state: 'hidden', timeout: 12000 });
  assert.equal(await inkCount(t, 'a'), 61);
});

appTest('each note opens where it was last scrolled to', async t => {
  const scroll = y => t.page.evaluate(async y => {
    document.querySelector('#canvas').dispatchEvent(new WheelEvent('wheel', { deltaY: y, clientX: 700, clientY: 500, bubbles: true, cancelable: true }));
    await sleep(100);
  }, y);
  const top = () => t.page.evaluate(() => {
    const [, y, scale] = document.querySelector('.tiles').style.transform.match(/, (-?[\d.]+)px, 0p?x?\) scale\((.+)\)/);
    return Math.round(-y / scale) + 0;   // (not -0)
  });
  await seed(t, { notes: [{ id: 'a', ink: makeInk(6, 20) }, { id: 'b', ink: makeInk(1, 5) }] });
  await t.launch();
  await scroll(2500);
  const at = await top();
  assert.ok(at > 2000);
  await click(t, '[data-id=b]');
  await sleep(300);
  assert.equal(await top(), 0, 'a note not opened before');
  await click(t, '[data-id=a]');
  await sleep(300);
  assert.ok(Math.abs(await top() - at) <= 1, 'after switching back');
  await t.launch();
  await sleep(300);
  assert.ok(Math.abs(await top() - at) <= 1, 'after a relaunch');
});

appTest('a backup holds every note, and restoring the open one sticks', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(3, 10) }, { id: 'b', ink: makeInk(2, 10) }] });
  await t.page.addInitScript(() => { navigator.canShare = () => false; URL.createObjectURL = blob => { blob.text().then(s => { window.saved = s; }); return 'blob:x'; }; });
  await t.launch();
  await t.page.evaluate(() => line(700, 600));
  await sleep(700);   // note a is now stored by page, b still as one record
  await click(t, '#libraryMore');
  await t.page.click('#menu button:has-text("Back Up")');
  const backup = JSON.parse(await until(() => t.page.evaluate(() => window.saved), 'the backup'));
  assert.equal(backup.drawings.a.length, 31);
  assert.equal(backup.drawings.b.length, 20);

  await t.page.evaluate(async () => { for (let i = 0; i < 3; i++) await line(700, 700 + i * 30); });
  await sleep(700);
  await restore(t, backup);
  await sleep(700);
  await t.page.evaluate(() => line(700, 800));
  await sleep(700);
  assert.equal(await inkCount(t, 'a'), 32, 'the backup, and the stroke drawn after');
  t.errors.length = 0;   // (the made-up blob address)
});

appTest('a restored note whose folder is gone is still listed', async t => {
  await seed(t, { notes: [] });
  await t.launch('#newNote svg');
  await restore(t, { notes: [{ id: 'z', title: 'Lost', folderId: 'gone', paper: 'lined', created: 1, modified: 2 }], drawings: { z: makeInk(1, 2) } });
  await t.page.waitForSelector('.row.note:has-text("Lost")');
});

appTest('a new note shows after deleting the folder above the selected one', async t => {
  const folders = [{ id: 'f', name: 'F', parentId: null, expanded: true }, { id: 'g', name: 'G', parentId: 'f', expanded: true }];
  await seed(t, { folders, notes: [] });
  await t.launch('#newNote svg');
  await t.page.click('[data-id=g]');
  await t.page.click('[data-id=f] .more');
  await t.page.click('#menu button:has-text("Delete Folder")');
  await sleep(300);
  await t.page.click('#newNote');
  await t.page.waitForSelector('.row.note');
});

/** From here on writing ink fails as it does in Safari when there's no space: through the request, not by put() throwing. */
const failInk = () => {
  const { put, add } = IDBObjectStore.prototype;
  window.inkWorks = () => { IDBObjectStore.prototype.put = put; };
  IDBObjectStore.prototype.put = function (v, k) {
    if (this.name !== 'drawings') return put.call(this, v, k);
    put.call(this, v, 'twice');
    return add.call(this, v, 'twice');
  };
};
const warning = t => t.page.evaluate(() => { const w = document.querySelector('#warning'); return w.hidden ? '' : w.textContent; });

appTest('a write that fails later, by itself, is noticed as well', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }, { id: 'b' }] });
  await t.launch();
  await t.page.evaluate(failInk);
  await t.page.evaluate(() => line(700, 600));
  await until(async () => /aren't saved/.test(await warning(t)), 'the warning');
  await t.page.evaluate(() => inkWorks());
  await until(async () => await warning(t) === '', 'the warning gone', 10000);
  assert.equal((await stored(t)).ink('a').length, 6);
});

appTest('a backup is restored whole or not at all', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5), modified: 5 }] });
  await t.launch();
  await t.page.evaluate(failInk);
  const said = [];
  t.page.on('dialog', d => said.push(d.message()));
  const backup = { app: 'InkNotes', version: 1, folders: [], drawings: { z: makeInk(2, 3), a: makeInk(1, 1) },
    notes: ['z', 'a'].map(id => ({ id, title: 'Z', folderId: null, paper: 'lined', created: 1, modified: 2 })) };
  const restore = () => t.page.setInputFiles('#restoreInput', { name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
  await restore();
  await until(() => said.length, 'an answer');
  assert.match(said[0], /Couldn't restore: \S/);
  let now = await stored(t);
  assert.deepEqual([now.library.notes.map(n => n.id), now.ink('a').length, now.ink('z').length], [['a'], 5, 0]);
  await t.page.evaluate(() => inkWorks());
  await restore();
  await until(() => said.length === 2, 'an answer');
  now = await stored(t);
  assert.deepEqual([said[1], now.library.notes.map(n => n.id), now.ink('a').length, now.ink('z').length], ['Backup restored.', ['a', 'z'], 1, 6]);
});

appTest('when the notes can\'t be read at launch, it says so and tries again, keeping what is drawn meanwhile', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }] });
  await t.page.addInitScript(() => {
    if (location.pathname !== '/') return;
    const get = IDBObjectStore.prototype.get;
    window.broken = true;
    IDBObjectStore.prototype.get = function (k) { if (broken && k === 'library') throw new DOMException('Connection to Indexed Database server lost', 'UnknownError'); return get.call(this, k); };
  });
  await t.launch(null);
  await until(async () => /can't be opened/.test(await warning(t)), 'the warning');
  await t.page.evaluate(async () => { document.querySelector('#newNote').click(); await sleep(500); await line(700, 600); await sleep(800); broken = false; });
  await until(async () => await warning(t) === '', 'the warning gone');
  await sleep(500);
  const { library, ink } = await stored(t);
  assert.equal(library.notes.length, 2);
  const made = library.notes.find(n => n.id !== 'a').id;
  assert.deepEqual([ink('a').length, ink(made).length], [5, 1]);
  assert.ok(await t.page.isVisible('[data-id=a]'));
});

appTest('leaving the app saves even if the settings have no room', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }] });
  await t.launch();
  await t.page.evaluate(async () => {
    Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
    await line(700, 600);
    dispatchEvent(new Event('pagehide'));
    await sleep(100);                       // (less than the 0.4 s after which it's saved anyway)
  });
  assert.equal((await stored(t)).ink('a').length, 6);
});

appTest('ink drawn while another note loads is saved before that note opens', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }, { id: 'b', ink: makeInk(1, 3) }] });
  await t.launch();
  await t.page.evaluate(async () => {
    const { getAll, put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.getAll = function (q) {
      IDBObjectStore.prototype.getAll = getAll;
      pointer('down', 3, 700, 600); pointer('move', 3, 760, 620); pointer('up', 3, 760, 620);
      IDBObjectStore.prototype.put = () => { throw new DOMException('x', 'UnknownError'); };
      return getAll.call(this, q);
    };
    document.querySelector('[data-id=b] .name').click();
    await sleep(600);
    IDBObjectStore.prototype.put = put;     // works again from here on
  });
  assert.equal(await t.page.inputValue('#title'), 'a', 'the note stays open until its ink is stored');
  await until(async () => (await stored(t)).ink('a').length === 6, 'the stroke stored', 10000);
  t.errors.length = 0;
});

appTest('a stroke drawn just before the app is left is stored', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(3, 200) }] });
  await t.launch();
  for (let i = 1; i <= 5; i++) {
    await t.page.evaluate(y => line(700, y), 400 + i * 40);
    await t.launch();
    assert.equal((await stored(t)).ink('a').length, 600 + i);
  }
});
