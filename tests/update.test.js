// The service worker: working offline, and moving to a new version.
const { assert, test, device, serveApp, seed, stored, makeInk, sleep, until, ROOT } = require('./helpers.js');
const fs = require('node:fs'), path = require('node:path');

const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const VERSION = +read('sw.js').match(/inknotes-(\d+)/)[1];
const label = t => t.page.textContent('#version').catch(() => '');   // (it may be restarting)
const installed = (t, version) => until(() => t.page.evaluate(async v => {
  const reg = await navigator.serviceWorker.getRegistration();
  return reg?.active && !reg.installing && !reg.waiting && (await caches.keys()).includes(`inknotes-${v}`);
}, version).catch(() => false), `version ${version} installed`);

test('the app and its service worker agree on the version, and every script is kept for offline', () => {
  assert.equal(+read('js/app.js').match(/APP_VERSION = (\d+)/)[1], VERSION);
  const files = read('sw.js').match(/const FILES = \[([^\]]+)/)[1];
  for (const name of fs.readdirSync(path.join(ROOT, 'js')).filter(n => n.endsWith('.js'))) assert.ok(files.includes(`'js/${name}'`), name);
});

test('a new version is downloaded once and restarts the app once', async () => {
  let version = VERSION;
  const app = await serveApp({ change: (name, text) =>
    (/^\/(sw|js\/app)\.js$/.test(name) ? text.replace(`inknotes-${VERSION}`, `inknotes-${version}`).replace(`APP_VERSION = ${VERSION}`, `APP_VERSION = ${version}`) : text) });
  const t = await device({ origin: app.origin });
  try {
    await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }] });
    await t.launch();
    await installed(t, version);
    await t.launch();
    for (let release = 1; release <= 2; release++) {
      version++;
      app.requests.length = 0;
      let starts = 0;
      const count = () => starts++;
      t.page.on('load', count);
      await t.page.goto(`${t.origin}/`);
      await until(async () => await label(t) === `Version ${version}`, 'the new version running');
      await installed(t, version);
      await sleep(2500);
      t.page.off('load', count);
      assert.equal(await label(t), `Version ${version}`);
      assert.equal(app.requests.filter(r => r === '/style.css').length, 1, 'downloads');
      assert.equal(starts, 2, 'this launch, and one restart');
    }
    assert.equal((await stored(t)).ink('a').length, 5);
    assert.deepEqual(t.errors, []);
  } finally { await t.close(); app.close(); }
});

test('with no connection the app starts, background worker included', async () => {
  const app = await serveApp();
  const t = await device({ origin: app.origin });
  try {
    await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 5) }] });
    await t.launch();
    await installed(t, VERSION);
    app.close();
    await t.context.setOffline(true);
    await t.launch();
    const made = await t.page.evaluate(async () => {
      const { pageFiles } = await import('./js/page-files.js');
      let onPage = 0;
      HTMLCanvasElement.prototype.toBlob = (done, type) => { onPage++; done(new Blob([], { type })); };
      const { png } = await pageFiles({ strokes: [], own: [], paper: 'lined', index: 0, scale: 1, texts: null });
      return [png.type, onPage];
    });
    assert.deepEqual(made, ['image/png', 0]);
  } finally { await t.close(); app.close(); }
});
