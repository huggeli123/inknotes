// Claude's text, and exporting.
const { assert, appTest, seed, makeInk, until } = require('./helpers.js');

appTest('a formula over several lines is typeset', async t => {
  await seed(t, { notes: [] });
  await t.launch(null);
  const lines = await t.page.evaluate(async () => {
    const { ensureMath, layoutText } = await import('./js/text.js');
    const text = { text: 'Solve:\n$$\nx^2 + 1\n= 5\n$$\ndone', w: 600, size: 20 };
    await ensureMath([text]);
    return layoutText(text).lines.map(l => l.items.map(i => (i.kind === 'math' ? '[formula]' : i.text)).join(''));
  });
  assert.deepEqual(lines, ['Solve:', '[formula]', 'done']);
});

appTest('a highlight behind text has rounded corners', async t => {
  await seed(t, { notes: [] });
  await t.launch(null);
  const corner = await t.page.evaluate(async () => {
    const { drawText } = await import('./js/text.js');
    const ctx = Object.assign(document.createElement('canvas'), { width: 200, height: 200 }).getContext('2d');
    drawText(ctx, { text: 'hi', w: 100, size: 20, bg: '#ff0000' }, 20, 20);
    return ctx.getImageData(14, 20, 1, 1).data[3];
  });
  assert.ok(corner < 100);
});

appTest('a formula wider than its text is drawn whole', async t => {
  const text = '$$a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q+r+s$$';
  await seed(t, { notes: [{ id: 'a' }], local: { 'inknotes.texts': { a: [{ id: 't', page: 0, x: 380, y: 100, w: 60, size: 20, text }] } } });
  // The formula's left end is on other tiles than its text. Each has to draw it.
  await t.page.addInitScript(() => {
    window.drawn = new Set();
    const drawImage = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (...a) { if (a[0] instanceof HTMLImageElement) drawn.add(this.canvas); return drawImage.apply(this, a); };
  });
  await t.launch();
  const covered = await until(() => t.page.evaluate(() => {
    const c = document.querySelector('#canvas').getBoundingClientRect();
    const xs = [...drawn].filter(t => t.isConnected).map(t => t.getBoundingClientRect()).filter(r => r.top < c.bottom);
    return xs.length && [Math.min(...xs.map(r => r.left)) - c.left, Math.max(...xs.map(r => r.right)) - c.left, c.width / 820];
  }), 'the formula drawn');
  const width = await t.page.evaluate(async text => {
    const { ensureMath, layoutText } = await import('./js/text.js');
    const t = { text, w: 60, size: 20 };
    await ensureMath([t]);
    return Math.max(...layoutText(t).lines.map(l => l.width));
  }, text);
  const [left, right, zoom] = covered, middle = 410;
  assert.ok(left <= (middle - width / 2) * zoom && right >= (middle + width / 2) * zoom, `${width} wide, tiles from ${left / zoom} to ${right / zoom}`);
});

appTest('exporting a PDF holds one page in memory at a time', async t => {
  await t.page.addInitScript(() => {
    const made = [];
    const create = document.createElement;
    document.createElement = function (name, ...a) { const e = create.call(this, name, ...a); if (name === 'canvas') made.push(e); return e; };
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    window.most = 0;
    HTMLCanvasElement.prototype.toBlob = function (...a) { most = Math.max(most, made.filter(c => c.width === 1640).length); return toBlob.apply(this, a); };
    navigator.canShare = () => false;
    URL.createObjectURL = blob => { blob.text().then(s => { window.pdf = s; }); return 'blob:x'; };
  });
  await seed(t, { notes: [{ id: 'a', ink: makeInk(5, 20) }] });
  await t.launch();
  await t.page.click('#exportBtn');
  await t.page.click('#menu button:has-text("PDF")');
  const pages = await until(() => t.page.evaluate(() => window.pdf?.match(/\/Type \/Page /g).length), 'the PDF');
  assert.equal(pages, 5);
  assert.equal(await t.page.evaluate(() => most), 1);
  t.errors.length = 0;   // (the made-up blob address)
});
