// Typed text on the page (written by Claude through the sync server): fonts,
// sizes, colours, **bold** / *italic*, alignment, a highlight behind it, and
// LaTeX maths, $inline$ or $$on its own line$$, drawn with MathJax.
//
// A text: {id, page, x, y, w, text, size, font, color, bold, italic, align, bg}
// with x, y from the page's top-left corner and w the width it wraps to.
//
// MathJax (2.3 MB, in js/vendor) loads only once some text has maths in it.
// Until a formula is ready it shows as its TeX source; onMathReady callbacks
// then redraw.

export const FONTS = {
  sans: '-apple-system, BlinkMacSystemFont, system-ui, sans-serif',
  serif: '"New York", ui-serif, Georgia, "Times New Roman", serif',
  mono: 'ui-monospace, Menlo, Consolas, monospace',
  rounded: 'ui-rounded, "SF Pro Rounded", system-ui, sans-serif',
  hand: 'Noteworthy, "Bradley Hand", "Segoe Print", "Comic Sans MS", cursive',
};
const DEFAULT_COLOR = '#3a2fb0';
const PAD = 6;                       // around a highlighted text

const measurer = document.createElement('canvas').getContext('2d');
const fontOf = (t, run) => `${run.italic ? 'italic ' : ''}${run.bold ? '700 ' : ''}${t.size}px ${FONTS[t.font] ?? FONTS.sans}`;

// ----- maths -----

const math = new Map();              // key → {img, w, h, depth} once drawn, or a promise while it's made
const readyCallbacks = new Set();
let mathJax = null;

export function onMathReady(fn) { readyCallbacks.add(fn); }

function loadMathJax() {
  mathJax ??= new Promise((resolve, reject) => {
    window.MathJax = {
      startup: { typeset: false },
      svg: { fontCache: 'local' },   // each formula a self-contained picture
      loader: { load: [] },
    };
    const s = document.createElement('script');
    s.src = new URL('./vendor/mathjax-tex-svg-full.js', import.meta.url).href;
    s.onload = () => window.MathJax.startup.promise.then(resolve, reject);
    s.onerror = () => { mathJax = null; reject(new Error('MathJax did not load')); };
    document.head.appendChild(s);
  });
  return mathJax;
}

const mathKey = (tex, display, color) => `${display ? 'D' : 'I'}|${color}|${tex}`;

/** A formula drawn as an image (size in ex, which is about 0.45 × the font size). */
let mathQueue = Promise.resolve(), mathVersion = 0;

function makeMath(tex, display, color) {
  const key = mathKey(tex, display, color);
  if (math.has(key)) return math.get(key);
  const job = (async () => {
    await loadMathJax();
    // MathJax converts one formula at a time: queue behind the previous one.
    const turn = mathQueue.then(() => window.MathJax.tex2svgPromise(tex, { display }));
    mathQueue = turn.catch(() => {});
    const node = await turn;
    const svg = node.querySelector('svg');
    svg.setAttribute('color', color);
    const ex = v => parseFloat(v) || 0;
    const w = ex(svg.getAttribute('width')), h = ex(svg.getAttribute('height'));
    const depth = -ex((svg.getAttribute('style') || '').match(/vertical-align:\s*([-\d.]+)ex/)?.[1]);
    // A big pixel size so it stays sharp when zoomed in; drawn scaled down.
    svg.setAttribute('width', `${w * 40}px`); svg.setAttribute('height', `${h * 40}px`);
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(svg));
    await img.decode();
    const done = { img, w, h, depth };
    math.set(key, done);
    mathVersion++;
    for (const fn of readyCallbacks) fn();
    return done;
  })().catch(err => { console.warn('maths', tex, err); math.set(key, { failed: true }); mathVersion++; });
  math.set(key, job);
  return job;
}

/** Resolves once every formula in these texts is drawn (for page images sent to Claude). */
export async function ensureMath(texts) {
  const jobs = [];
  for (const t of texts) {
    for (const seg of segments(joinMath(t.text))) {
      if (seg.math) jobs.push(makeMath(seg.math, seg.display, t.color || DEFAULT_COLOR));
    }
  }
  await Promise.all(jobs.map(j => (j instanceof Promise ? j : null)));
}

// ----- layout -----

/** A formula written over several lines, put on one (to TeX it's the same), since text is laid out line by line. */
const joinMath = src => String(src).replace(/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)/g, m => m.replace(/\s*\n\s*/g, ' '));

/** Splits text into plain runs ({text, bold, italic}) and formulas ({math, display}). */
function segments(src) {
  const out = [];
  const re = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)/g;
  let last = 0, m;
  while ((m = re.exec(src))) {
    if (m.index > last) out.push(...runs(src.slice(last, m.index)));
    const display = m[1] != null || m[2] != null;
    out.push({ math: (m[1] ?? m[2] ?? m[3] ?? m[4]).trim(), display });
    last = re.lastIndex;
  }
  if (last < src.length) out.push(...runs(src.slice(last)));
  return out;
}

/** **bold** and *italic* (Markdown style) in plain text. */
function runs(s) {
  const out = [];
  // Only markers that have a partner count, so "x**2" stays as written.
  const pairs = new Set();
  for (const m of s.matchAll(/(?<![\w*])(?:\*\*(?=\S)[\s\S]*?\S\*\*|\*[^\s*](?:[^*]*?[^\s*])?\*)(?![\w*])/g)) {
    const len = m[0].startsWith('**') ? 2 : 1;
    pairs.add(m.index); pairs.add(m.index + m[0].length - len);
  }
  let bold = false, italic = false, buf = '';
  const flush = () => { if (buf) out.push({ text: buf, bold, italic }); buf = ''; };
  for (let i = 0; i < s.length; i++) {
    if (pairs.has(i) && s.startsWith('**', i)) { flush(); bold = !bold; i++; continue; }
    if (pairs.has(i) && s[i] === '*') { flush(); italic = !italic; continue; }
    buf += s[i];
  }
  flush();
  return out;
}

/**
 * Lays a text out in lines: [{items: [{x, w, kind, ...}], width, ascent, descent}].
 * Kept until the text, or a formula in it, changes: beside the texts rather
 * than on them, because sync.js stores them and compares them with the server's.
 */
const layouts = new WeakMap();

export function layoutText(t) {
  const color = t.color || DEFAULT_COLOR;
  const sig = `${t.text}|${t.w}|${t.size}|${t.font}|${t.bold}|${t.italic}|${color}|${mathVersion}`;
  const kept = layouts.get(t);
  if (kept?.sig === sig) return kept;

  const size = t.size, exPx = size * 0.45;
  const lines = [];
  let line = null;
  const newLine = () => { line = { items: [], width: 0, ascent: size * 0.95, descent: size * 0.4 }; lines.push(line); };
  const place = (item, gapBefore = 0) => {
    if (line.items.length && line.width + gapBefore + item.w > t.w) newLine();
    else if (line.items.length) line.width += gapBefore;
    item.x = line.width;
    line.items.push(item);
    line.width += item.w;
    line.ascent = Math.max(line.ascent, item.ascent ?? 0);
    line.descent = Math.max(line.descent, item.descent ?? 0);
  };

  for (const para of joinMath(t.text).split('\n')) {
    newLine();
    for (const seg of segments(para)) {
      if (seg.math) {
        const m = math.get(mathKey(seg.math, seg.display, color));
        if (!m || m instanceof Promise || m.failed) {
          if (!m) makeMath(seg.math, seg.display, color);
          // Not drawn yet (or broken): the TeX as text meanwhile.
          const run = { bold: false, italic: false };
          measurer.font = fontOf(t, run);
          const text = seg.display ? seg.math : `$${seg.math}$`;
          if (seg.display && line.items.length) newLine();
          place({ kind: 'text', text, run, w: measurer.measureText(text).width, ascent: size * 0.95, descent: size * 0.4, pending: true });
          if (seg.display) newLine();
          continue;
        }
        const w = m.w * exPx, h = m.h * exPx, depth = m.depth * exPx;
        const item = { kind: 'math', img: m.img, w, h, ascent: h - depth, descent: depth };
        if (seg.display) {
          if (line.items.length) newLine();
          place(item);
          line.center = true;
          line.ascent += size * 0.3; line.descent += size * 0.3;
          newLine();
        } else {
          place(item, 0);
        }
        continue;
      }
      const run = { bold: t.bold || seg.bold, italic: t.italic || seg.italic };
      measurer.font = fontOf(t, run);
      for (const word of seg.text.split(/(?<=\s)/)) {
        let rest = word;
        while (rest) {
          const w = measurer.measureText(rest.trimEnd()).width;
          if (w <= t.w || rest.length === 1) {
            place({ kind: 'text', text: rest, run, w: measurer.measureText(rest).width, trail: measurer.measureText(rest).width - w });
            break;
          }
          // A word wider than the whole line: split it.
          let k = rest.length - 1;
          while (k > 1 && measurer.measureText(rest.slice(0, k)).width > t.w) k--;
          place({ kind: 'text', text: rest.slice(0, k), run, w: measurer.measureText(rest.slice(0, k)).width });
          rest = rest.slice(k);
        }
      }
    }
  }
  // Drop empty lines left after display maths, and trailing spaces from widths.
  const shown = lines.filter((l, i) => l.items.length || !(lines[i - 1]?.center));
  for (const l of shown) {
    const lastItem = l.items[l.items.length - 1];
    if (lastItem?.trail) l.width -= lastItem.trail;
  }
  const lineGap = size * 0.25;
  let y = 0;
  for (const l of shown) { l.y = y; y += l.ascent + l.descent + lineGap; }
  const over = Math.max(0, ...shown.map(l => l.width - t.w));   // how far a wide formula sticks out
  const layout = { sig, lines: shown, h: Math.max(size, y - lineGap), over };
  layouts.set(t, layout);
  return layout;
}

/** The text's height, in page units. */
export const textHeight = t => layoutText(t).h + (t.bg ? 2 * PAD : 0);

/** Draws a text with its top-left at (left, top), in page units. */
export function drawText(ctx, t, left, top) {
  const { lines, h } = layoutText(t);
  const color = t.color || DEFAULT_COLOR;
  if (t.bg) {
    ctx.fillStyle = t.bg;
    ctx.beginPath();
    const box = [left - PAD, top, t.w + 2 * PAD, h + 2 * PAD];
    if (ctx.roundRect) ctx.roundRect(...box, 8); else ctx.rect(...box);
    ctx.fill();
    top += PAD;
  }
  ctx.textBaseline = 'alphabetic';
  for (const line of lines) {
    const align = line.center ? 'center' : t.align;
    const dx = align === 'center' ? (t.w - line.width) / 2 : align === 'right' ? t.w - line.width : 0;
    const base = top + line.y + line.ascent;
    for (const it of line.items) {
      if (it.kind === 'math') {
        ctx.drawImage(it.img, left + dx + it.x, base - it.ascent, it.w, it.h);
      } else {
        ctx.font = fontOf(t, it.run);
        ctx.fillStyle = it.pending ? '#8a8a8e' : color;
        ctx.fillText(it.text, left + dx + it.x, base);
      }
    }
  }
}
