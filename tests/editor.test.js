// Drawing, erasing, selecting, scrolling: that they work, and that they redraw no more than they have to.
const { assert, appTest, seed, stored, makeInk, sleep, until } = require('./helpers.js');

const tool = (t, kind) => t.page.click(`[data-tool=${kind}]`);
/** Runs fn in the page and returns how many tiles, or parts of them, were drawn until all was quiet. */
const drawsDuring = async (t, fn, arg) => {
  await t.page.evaluate(() => { draws.length = 0; });
  await t.page.evaluate(fn, arg);
  await sleep(400);
  return t.page.evaluate(() => draws.length);
};
const PAGE = { x: 300, y: 130, width: 1066, height: 894 };   // with the sidebar open
/** Runs fn(pixels [r, g, b, a, ...] of each screenshot, their width) in the page. */
const pixels = (t, shots, fn) => t.page.evaluate(`(async shots => {
  let width;
  const load = async png => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + png;
    await img.decode();
    width = img.width;
    const ctx = Object.assign(document.createElement('canvas'), { width, height: img.height }).getContext('2d');
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, width, img.height).data;
  };
  const data = [];
  for (const s of shots) data.push(await load(s));
  return (${fn})(...data, width);
})(${JSON.stringify(shots.map(s => s.toString('base64')))})`);

/**
 * What's on the page now must be what drawing all of it afresh gives. (Chromium
 * rounds the edges of a few pixels differently from one time to the next.)
 */
const assertSameAsFresh = async (t, what) => {
  const shot = () => t.page.screenshot({ clip: PAGE });
  const now = await shot();
  await t.page.click('#paperBtn');
  await t.page.click('#menu button:has-text("Lined")');   // it's lined already: only redraws
  await sleep(300);
  const off = await pixels(t, [now, await shot()], (a, b) => {
    let n = 0;
    for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 48) n++;
    return n;
  });
  assert.ok(off < 10, `${what}: ${off} pixels differ`);   // (a missing stroke is hundreds)
};
/** The edges of the black ink in a part of the screen: [left, top, right, bottom]. */
const inkBox = async (t, clip) => pixels(t, [await t.page.screenshot({ clip, scale: 'css' })], (d, width) => {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < d.length; i += 4) {
    if (d[i] > 60 || d[i + 1] > 60 || d[i + 2] > 60) continue;
    const x = (i / 4) % width, y = Math.floor(i / 4 / width);
    box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
  }
  return box;
});
/** Circles a part of the page with the lasso. */
const lasso = (t, x0, y0, x1, y1) => t.page.evaluate(b => pencil([[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]]), [x0, y0, x1, y1]);

// ----- redrawing -----

appTest('undo and redo redraw only the tiles the change touches', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(3, 500) }] });
  await t.launch();
  await sleep(500);
  const tiles = await t.page.evaluate(() => document.querySelectorAll('.tiles canvas').length);
  await t.page.evaluate(() => line(900, 600));
  for (const button of ['undo', 'redo', 'undo']) {
    const n = await drawsDuring(t, b => document.querySelector(`#${b}`).click(), button);
    assert.ok(n > 0 && n <= 4, `${button}: ${n} of ${tiles} tiles`);
  }
  await assertSameAsFresh(t, 'after undo');
});

appTest('a selection is dragged without drawing anything, and lands right', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 300) }] });
  await t.launch();
  await sleep(500);
  const tiles = await t.page.evaluate(() => document.querySelectorAll('.tiles canvas').length);
  await t.page.evaluate(async () => { await line(1100, 400); await sleep(300); });
  await tool(t, 'lasso');
  await lasso(t, 1080, 370, 1190, 430);
  await t.page.waitForSelector('#selMenu:not([hidden])');
  const strokes = await t.page.evaluate(async () => {
    draws.length = 0;
    pointer('down', 5, 1130, 400);
    await frame();
    let n = 0;
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    CanvasRenderingContext2D.prototype.stroke = function (...a) { n++; return stroke.apply(this, a); };
    for (let i = 1; i <= 20; i++) { pointer('move', 5, 1130 + i * 5, 400 + i * 20); await frame(); }
    await frame();
    CanvasRenderingContext2D.prototype.stroke = stroke;
    return n;
  });
  assert.equal(strokes, 0, 'lines drawn while dragging');
  const area = { x: 1150, y: 740, width: 200, height: 120 };
  const during = await inkBox(t, area);
  await t.page.evaluate(async () => { pointer('up', 5, 1230, 800); await sleep(300); });
  const n = await t.page.evaluate(() => draws.length);
  assert.ok(n < tiles, `${n} draws for ${tiles} tiles`);
  await t.page.click('[data-sel=done]');
  const after = await inkBox(t, area);
  assert.ok(after.every((v, i) => Math.abs(v - during[i]) <= 1), `shown at ${during}, landed at ${after}`);
  await assertSameAsFresh(t, 'after the drag');
  await t.page.click('#undo');
  await assertSameAsFresh(t, 'after undoing it');
});

appTest('a selection partly off screen shows all of itself as it is dragged in', async t => {
  const p = Array.from({ length: 61 }, (_, i) => [400, 300 + i * 5, 0.5]).flat();   // a line down the page
  await seed(t, { notes: [{ id: 'a', ink: [{ t: 'pen', c: '#000000', w: 4, p }] }], local: { 'inknotes.tools': { kind: 'lasso' } } });
  await t.launch();
  await sleep(300);
  const ink = () => inkBox(t, PAGE);
  const [x, y0, , y1] = await ink();
  await lasso(t, 300 + x - 40, 130 + y0 - 40, 300 + x + 40, 130 + y1 + 40);
  await t.page.waitForSelector('#selMenu:not([hidden])');
  await t.page.evaluate(async dy => {   // scrolled so that its top is above the screen
    document.querySelector('#canvas').dispatchEvent(new WheelEvent('wheel', { deltaY: dy, clientX: 700, clientY: 500, bubbles: true, cancelable: true }));
    await sleep(300);
  }, y0 + 200);
  const from = 130 + y1 - y0 - 200 - 60;
  await t.page.evaluate(async ([x, y]) => {
    pointer('down', 6, x, y);
    for (let i = 1; i <= 10; i++) { pointer('move', 6, x, y + i * 30); await frame(); }
    await frame();
  }, [300 + x, from]);
  const [, top, , bottom] = await ink();
  await t.page.evaluate(([x, y]) => pointer('up', 6, x, y), [300 + x, from + 300]);
  assert.ok(Math.abs((bottom - top) - (y1 - y0)) <= 2, `${y1 - y0} px tall, ${bottom - top} shown`);
});

appTest('duplicating and deleting a selection redraw it right', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 300) }] });
  await t.launch();
  await tool(t, 'lasso');
  await lasso(t, 400, 250, 700, 600);
  await t.page.click('[data-sel=duplicate]');
  await t.page.click('[data-sel=done]');
  await assertSameAsFresh(t, 'after duplicating');
  await lasso(t, 400, 250, 700, 600);
  await t.page.click('[data-sel=delete]');
  await sleep(700);
  await assertSameAsFresh(t, 'after deleting');
  assert.ok((await stored(t)).ink('a').length < 300);
});

appTest('the highlighter looks the same while drawing as after, also where it crosses itself', async t => {
  await seed(t, { notes: [{ id: 'a' }], local: { 'inknotes.tools': { kind: 'highlighter', highlighterColor: '#ff0000' } } });
  await t.launch();
  await t.page.evaluate(async () => {
    const points = Array.from({ length: 60 }, (_, i) => [700 + 60 * Math.cos(i / 5), 600 + 60 * Math.sin(i / 5)]);   // almost two times round
    pointer('down', 3, ...points[0]);
    for (const p of points.slice(1)) { pointer('move', 3, ...p); await frame(); }
    await frame();
  });
  const area = { x: 600, y: 500, width: 200, height: 200 };
  const look = async () => pixels(t, [await t.page.screenshot({ clip: area, scale: 'css' })], d => {
    let darkest = 255, size = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 240 && d[i + 1] < 190) { size++; darkest = Math.min(darkest, d[i + 1]); }
    return { darkest, size };
  });
  const during = await look();
  await t.page.evaluate(async () => { pointer('up', 3, 700, 600); await sleep(200); });
  const after = await look();
  assert.ok(Math.abs(during.darkest - after.darkest) <= 2, `darkest green value ${during.darkest}, then ${after.darkest}`);
  assert.ok(Math.abs(during.size - after.size) < after.size * 0.03, `${during.size} red pixels, then ${after.size}`);
  assert.equal(await t.page.evaluate(() => document.querySelector('#canvas > canvas').style.opacity), '');
});

appTest('a new page mid-scroll redraws only the tiles it touches', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(3, 200) }], local: { 'inknotes.sidebar': '0' } });
  await t.launch();
  const wheel = `dy => document.querySelector('#canvas').dispatchEvent(new WheelEvent('wheel', { deltaY: dy, clientX: 400, clientY: 400, bubbles: true, cancelable: true }))`;
  await t.page.evaluate(`window.wheel = ${wheel}`);
  await t.page.evaluate(async () => {   // to just before the fifth page appears
    const c = document.querySelector('#canvas'), zoom = c.clientWidth / 820;
    wheel((28 + 4 * 1188 - 594 - c.clientHeight / zoom) * zoom - 3);
    await sleep(1000);
  });
  assert.ok(await drawsDuring(t, () => wheel(6)) <= 8);
});

appTest('moving the sidebar stretches the page and redraws it once', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(3, 200) }] });
  await t.launch();
  await sleep(500);
  const n = await drawsDuring(t, async () => { document.querySelector('#toggleSidebar').click(); await sleep(800); });
  assert.ok(n < 60, `${n} tile draws`);
});

appTest('launch draws the page once, and no tiles beside it', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(3, 200) }] });
  await t.launch();
  await sleep(800);
  const { n, tiles, beside } = await t.page.evaluate(() => ({
    n: draws.length, tiles: document.querySelectorAll('.tiles canvas').length, beside: draws.filter(([x]) => x >= 820).length }));
  assert.ok(n <= tiles * 2, `${n} draws for ${tiles} tiles`);
  assert.equal(beside, 0);
});

appTest('holding the Pencil still opens the ring without redrawing the page', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 100) }] });
  await t.launch();
  await sleep(500);
  const n = await drawsDuring(t, async () => { pointer('down', 9, 800, 700); await sleep(700); pointer('up', 9, 800, 700); });
  assert.equal(n, 0);
  assert.ok(await t.page.isVisible('#ring'));
});

// ----- zooming -----

const scales = t => t.page.evaluate(() => [...document.querySelectorAll('.tiles')].map(e => +e.style.transform.match(/scale\((.+)\)/)[1]));

appTest('the page turns sharp when the Pencil lands during a pinch', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 100) }] });
  await t.launch();
  await t.page.evaluate(async () => {
    pointer('down', 1, 700, 500, 'touch'); pointer('down', 2, 900, 500, 'touch');
    for (let i = 1; i < 20; i++) { pointer('move', 2, 900 + i * 8, 500, 'touch'); await frame(); }
    await sleep(1600);   // (so that the pinch isn't taken for the hand, and undone)
    pointer('down', 9, 800, 700); await sleep(50); pointer('up', 9, 800, 700);
    pointer('up', 1, 700, 500, 'touch'); pointer('up', 2, 1052, 500, 'touch');
  });
  await until(async () => String(await scales(t)) === '1', 'one set of tiles, not stretched');
});

appTest('a two-finger tap opens the ring and leaves the zoom alone', async t => {
  await seed(t, { notes: [{ id: 'a', ink: makeInk(1, 100) }] });
  await t.launch();
  const width = () => t.page.evaluate(() => draws.at(-1)[2]);
  const before = await width();
  await t.page.evaluate(async () => {
    pointer('down', 1, 700, 500, 'touch'); pointer('down', 2, 800, 500, 'touch'); await frame();
    pointer('move', 2, 804, 500, 'touch'); await frame(); await frame();
    pointer('up', 1, 700, 500, 'touch'); pointer('up', 2, 804, 500, 'touch');
    await sleep(600);
  });
  assert.ok(await t.page.isVisible('#ring'));
  assert.ok(Math.abs(await width() / before - 1) < 1e-6);
});

appTest('the selection menu stays by the selection when the sidebar moves', async t => {
  await seed(t, { notes: [{ id: 'a' }] });
  await t.launch();
  await t.page.evaluate(async () => { await line(900, 600); await sleep(300); });
  await tool(t, 'lasso');
  await lasso(t, 860, 560, 1010, 660);
  const offset = () => t.page.evaluate(() => {
    const menu = document.querySelector('#selMenu').getBoundingClientRect(), page = document.querySelector('#canvas').getBoundingClientRect();
    return (menu.left + menu.width / 2 - page.left) / page.width;
  });
  const before = await offset();
  await t.page.click('#toggleSidebar');
  await sleep(900);
  assert.ok(Math.abs(await offset() - before) < 0.01);
});

// ----- the Pencil -----

const inkCount = async t => (await stored(t)).ink('a').length;

appTest('two taps in one spot open the ring, leave no dots, and keep redo', async t => {
  await seed(t, { notes: [{ id: 'a' }] });
  await t.launch();
  await t.page.evaluate(async () => { await line(600, 500); await sleep(700); });
  await t.page.click('#undo');
  await t.page.evaluate(async () => { await tap(700, 600, 2); await sleep(80); await tap(703, 604, 3); });
  assert.ok(await t.page.isVisible('#ring'));
  assert.equal(await t.page.isDisabled('[data-ring=redo]'), false);
  await sleep(600);
  assert.equal(await inkCount(t), 0);
});

appTest('the dots of ü and of a colon stay', async t => {
  await seed(t, { notes: [{ id: 'a' }] });
  await t.launch();
  await t.page.evaluate(async () => {
    await line(600, 500); await sleep(150);
    await tap(610, 480, 2); await sleep(90); await tap(615, 480, 3);      // small writing: 5 px apart, straight after the u
    await sleep(900);
    await tap(700, 500, 4); await sleep(90); await tap(700, 509, 5);      // a colon, after a pause
  });
  assert.equal(await t.page.isVisible('#ring'), false);
  await until(async () => await inkCount(t) === 5, 'the line and four dots');
});

appTest('a finished stroke has far fewer points, and looks the same', async t => {
  await seed(t, { notes: [] });
  await t.launch(null);
  const results = await t.page.evaluate(async () => {
    const ink = await import('./js/ink.js');
    let s = 42;
    const random = () => (s = (s * 16807) % 2147483647) / 2147483647;
    // As the Pencil sends them, 240 a second: loops, sharp corners, and a long straight line pressed harder and harder.
    const shapes = {
      loops: (i, k) => [i * 0.2 + 4 * Math.cos(i * (0.08 + k * 0.004)), 8 * Math.sin(i * (0.08 + k * 0.004))],
      corners: i => [i * 0.3, Math.abs(((i * 0.9) % 40) - 20)],
      straight: i => [i * 2.5, i * 0.4],
    };
    return Object.entries(shapes).flatMap(([name, shape]) => ['pen', 'pencil', 'highlighter'].map(t => {
      const raw = Array.from({ length: 12 }, (_, k) => {
        let pressure = 0.3;
        return { t, c: '#000000', w: t === 'highlighter' ? 24 : 3, p: Array.from({ length: 160 }, (_, i) => {
          pressure = name === 'straight' ? 0.2 + i / 220 : Math.min(0.9, Math.max(0.15, pressure + (random() - 0.5) * 0.03));
          const [x, y] = shape(i, k);
          return [90 + x, 110 + k * 80 + y, pressure];
        }).flat() };
      });
      const dense = raw.map(({ t, c, w, p }) => {
        const all = p.slice(0, 3);
        for (let i = 0; i + 3 < p.length; i += 3) all.push(...ink.curveBetween(p, i, 1));
        return ink.makeStroke(t, c, w, all);
      });
      const thinned = raw.map(ink.finishStroke);
      const draw = strokes => {
        const ctx = Object.assign(document.createElement('canvas'), { width: 820 * 2.6, height: 1160 * 2.6 }).getContext('2d');
        ink.paintPage(ctx, { strokes, paper: 'blank', index: 0, scale: 2.6 });
        return ctx.getImageData(0, 0, 820 * 2.6, 1160 * 2.6).data;
      };
      const [a, b] = [draw(dense), draw(thinned)];
      let inked = 0, off = 0;
      for (let i = 0; i < a.length; i += 4) { if (a[i] < 250) inked++; if (Math.abs(a[i] - b[i]) > 64) off++; }
      const count = strokes => strokes.reduce((n, s) => n + s.p.length / 3, 0);
      return { name: `${name}, ${t}`, off: off / inked, points: count(thinned) / count(dense) };
    }));
  });
  for (const r of results) {
    assert.ok(r.off < 0.02, `${r.name}: ${(r.off * 100).toFixed(2)}% of its pixels differ by over a quarter`);
    assert.ok(r.points < 0.6, `${r.name}: ${Math.round(r.points * 100)}% of its points left`);
  }
});

// ----- the eraser -----

appTest('the whole-stroke eraser hits a stroke between its points', async t => {
  const local = { 'inknotes.tools': { kind: 'eraser', eraserMode: 'stroke' } };
  await seed(t, { notes: [{ id: 'a', ink: [{ t: 'pen', c: '#000000', w: 1, p: [300, 400, 0.5, 340, 400, 0.5] }] }], local });
  await t.launch();
  await t.page.evaluate(async () => {   // straight through the middle, one sample each side
    const r = document.querySelector('#canvas').getBoundingClientRect(), zoom = r.width / 820;
    const x = r.left + 320 * zoom, y = r.top + 400 * zoom;
    await pencil([[x, y - 60], [x, y + 60]]);
  });
  await until(async () => await inkCount(t) === 0, 'the stroke erased');
});

appTest('a very long stroke can be erased', async t => {
  const p = Array.from({ length: 130000 }, (_, i) => [100 + (i % 600), 200 + Math.floor(i / 600), 0.5]).flat();
  await seed(t, { notes: [{ id: 'a', ink: [{ t: 'pen', c: '#000000', w: 3, p }] }], local: { 'inknotes.tools': { kind: 'eraser' } } });
  await t.launch();
  await t.page.evaluate(() => pencil([[700, 500], [720, 500]]));
  await until(async () => await inkCount(t) > 1, 'the stroke cut');
});

appTest('holding the eraser still gives the stroke back, in storage too', async t => {
  const pen = y => ({ t: 'pen', c: '#000000', w: 3, p: [300, y, 0.5, 340, y, 0.5] });
  await seed(t, { notes: [{ id: 'a', ink: [pen(300), pen(400), pen(600)] }], local: { 'inknotes.tools': { kind: 'eraser', eraserMode: 'stroke' } } });
  await t.launch();
  await t.page.evaluate(async () => {
    const r = document.querySelector('#canvas').getBoundingClientRect(), z = r.width / 820, x = r.left + 320 * z;
    await pencil([[x, r.top + 280 * z], [x, r.top + 320 * z]]);      // erases the first: it's saved 0.4 s from now
    await sleep(100);
    pointer('down', 7, x, r.top + 400 * z); await sleep(700); pointer('up', 7, x, r.top + 400 * z);
  });
  assert.ok(await t.page.isVisible('#ring'));
  await sleep(1000);
  assert.deepEqual((await stored(t)).ink('a').map(s => s.p[1]), [400, 600]);
});

for (const [what, act] of Object.entries({
  undo: () => document.querySelector('#undo').click(),
  'changing tool': () => document.querySelector('[data-tool=pen]').click(),
})) {
  appTest(`${what} while a selection is being dragged puts it back`, async t => {
    await seed(t, { notes: [{ id: 'a' }] });
    await t.launch();
    await t.page.evaluate(async () => { await line(900, 400); await line(900, 600); await sleep(300); });
    await t.page.click('[data-tool=lasso]');
    await t.page.evaluate(async act => {
      await pencil([[860, 360], [1010, 360], [1010, 440], [860, 440], [860, 360]]);
      pointer('down', 5, 930, 400); pointer('move', 5, 950, 450); await frame(); await frame();
      (0, eval)(`(${act})`)();
      pointer('move', 5, 960, 460); await frame(); await frame(); pointer('up', 5, 960, 460); await sleep(700);
    }, String(act));
    await assertSameAsFresh(t, `after ${what}`);
    assert.equal((await stored(t)).ink('a').length, what === 'undo' ? 1 : 2);
  });
}
