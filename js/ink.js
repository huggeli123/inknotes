// Ink and paper: where pages lie, what a stroke is, and how both are drawn.
// Nothing here needs the page's DOM, so page-worker.js can use it too.

export const PAGE_W = 820, PAGE_H = 1160, GAP = 28, SPACING = 32;
const LINE = '#9ebfe6', MARGIN = '#ed8c8c', GRID = '#d1d1d1', DOT = '#9e9e9e';
export const HIGHLIGHT_ALPHA = 0.35;

// ---------- pages ----------

export const pageTop = i => GAP + i * (PAGE_H + GAP);
export const contentHeight = n => GAP + Math.max(n, 1) * (PAGE_H + GAP);

/** The page a stroke is stored under: the one it starts on. The gap above a page counts as part of it. */
export const pageOf = s => Math.max(0, Math.floor(s.p[1] / (PAGE_H + GAP)));

/** Strokes grouped by pageOf: page → its strokes, in drawing order. */
export function byPage(strokes) {
  const pages = new Map();
  for (const s of strokes) {
    const n = pageOf(s), list = pages.get(n);
    if (list) list.push(s); else pages.set(n, [s]);
  }
  return pages;
}

export function pagesWithInk(strokes) {
  let maxY = -Infinity;
  for (const s of strokes) maxY = Math.max(maxY, s.b[3]);
  if (maxY === -Infinity) return 1;
  return Math.max(1, Math.floor((maxY - GAP) / (PAGE_H + GAP)) + 1);
}

// ---------- strokes ----------
// {t: 'pen'|'pencil'|'highlighter', c: '#rrggbb', w: width, p: [x, y, pressure, ...], b: [minX, minY, maxX, maxY]}

const widthFactor = {
  pen: p => 0.35 + 0.95 * p,
  pencil: p => 0.55 + 0.6 * p,
  highlighter: () => 1,
};

function bounds(p, w) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    if (p[i] < x0) x0 = p[i];
    if (p[i] > x1) x1 = p[i];
    if (p[i + 1] < y0) y0 = p[i + 1];
    if (p[i + 1] > y1) y1 = p[i + 1];
  }
  const pad = w; // widest a stroke gets is ~1.3 × w, so half of that, rounded up
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
}

/**
 * A finished stroke. Its numbers are rounded here, once, to what storage keeps:
 * saving then needs no work per point, and a page looks the same to sync.js
 * before and after it's loaded again (or it would be uploaded a second time).
 * The copy matters for loaded strokes too: arrays straight from storage are
 * three times slower to save again than ones made here.
 */
export function makeStroke(t, c, w, points) {
  const p = points.map(v => Math.round(v * 100) / 100);
  return { t, c, w, p, b: bounds(p, w) };
}

/**
 * Points on the smooth curve (Catmull-Rom) through the samples, between the
 * sample at flat index i and the next one, at most `step` apart (the end
 * point included, the start left out). Neighbours shape the curve.
 */
export function curveBetween(p, i, step) {
  const n = p.length, i0 = Math.max(0, i - 3), i3 = Math.min(n - 3, i + 6);
  const x0 = p[i0], y0 = p[i0 + 1], x1 = p[i], y1 = p[i + 1], x2 = p[i + 3], y2 = p[i + 4], x3 = p[i3], y3 = p[i3 + 1];
  const m = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / step));
  const out = [];
  for (let k = 1; k <= m; k++) {
    const t = k / m, t2 = t * t, t3 = t2 * t;
    out.push(
      0.5 * (2 * x1 + (x2 - x0) * t + (2 * x0 - 5 * x1 + 4 * x2 - x3) * t2 + (3 * x1 - x0 - 3 * x2 + x3) * t3),
      0.5 * (2 * y1 + (y2 - y0) * t + (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 + (3 * y1 - y0 - 3 * y2 + y3) * t3),
      p[i + 2] + (p[i + 5] - p[i + 2]) * t);
  }
  return out;
}

/** The samples as a smooth curve, with a point at least every `step`. */
function densify(p, step = 1) {
  const out = [p[0], p[1], p[2]];
  for (let i = 0; i + 3 < p.length; i += 3) out.push(...curveBetween(p, i, step));
  return out;
}

/** The stroke the Pencil just drew, from its samples. */
export const finishStroke = ({ t, c, w, p }) => makeStroke(t, c, w, thin(densify(p), t, w));

/**
 * Leaves out the points a stroke looks the same without, about half of them:
 * less to save, to send and to draw. Page units; the limits are about a tenth
 * of a pixel with the page fitted to the screen.
 */
const THIN = 0.05, THIN_GAP = 12;
export function thin(p, type, w) {
  const n = p.length / 3;
  if (n < 3) return p;
  const width = i => w * widthFactor[type](p[i * 3 + 2]) / 2;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  // Ramer-Douglas-Peucker: between two kept points, keep the one furthest from
  // the line between them (in place and width together), until none is far.
  const todo = [[0, n - 1]];
  while (todo.length) {
    const [a, b] = todo.pop();
    const ax = p[a * 3], ay = p[a * 3 + 1], aw = width(a);
    const dx = p[b * 3] - ax, dy = p[b * 3 + 1] - ay, dw = width(b) - aw, len2 = dx * dx + dy * dy + dw * dw;
    let most = THIN, at = -1;
    for (let i = a + 1; i < b; i++) {
      const x = p[i * 3] - ax, y = p[i * 3 + 1] - ay, v = width(i) - aw;
      const f = len2 ? Math.max(0, Math.min(1, (x * dx + y * dy + v * dw) / len2)) : 0;
      const off = Math.hypot(x - f * dx, y - f * dy, v - f * dw);
      if (off > most) { most = off; at = i; }
    }
    if (at > 0) { keep[at] = 1; todo.push([a, at], [at, b]); }
  }
  // strokePaths rounds corners between the middles of the lines around a point,
  // and draws each point's piece in one width. So points have to stay close
  // together at a corner, and where the width changes.
  let kept = [];
  for (let i = 0; i < n; i++) if (keep[i]) kept.push(i);
  for (let more = true; more;) {
    more = false;
    const next = [kept[0]];
    for (let k = 1; k < kept.length; k++) {
      const a = kept[k - 1], b = kept[k];
      const far = Math.hypot(p[b * 3] - p[a * 3], p[b * 3 + 1] - p[a * 3 + 1]);
      const split = b - a > 1 && (far > THIN_GAP || Math.abs(width(b) - width(a)) > w / 32
        || (k > 1 && cornerOff(p, kept[k - 2], a, b) > THIN && b - a >= a - kept[k - 2])
        || (k + 1 < kept.length && cornerOff(p, a, b, kept[k + 1]) > THIN && b - a >= kept[k + 1] - b));
      if (split) { next.push((a + b) >> 1); more = true; }
      next.push(b);
    }
    kept = next;
  }
  const out = [];
  for (const i of kept) out.push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
  return out;
}

/** How far the curve strokePaths draws passes from point b, a corner between a and c. */
function cornerOff(p, a, b, c) {
  const ux = p[a * 3] - p[b * 3], uy = p[a * 3 + 1] - p[b * 3 + 1], vx = p[c * 3] - p[b * 3], vy = p[c * 3 + 1] - p[b * 3 + 1];
  const long = Math.hypot(ux - vx, uy - vy);
  return long ? Math.abs(ux * vy - uy * vx) / long / 4 : 0;
}

function pencilColor(c) {
  // Pencil: a slightly lighter, graphite-like version of the colour.
  const n = parseInt(c.slice(1), 16);
  const mix = v => Math.round(v + (255 - v) * 0.22);
  return `rgb(${mix(n >> 16)},${mix((n >> 8) & 255)},${mix(n & 255)})`;
}

export function styleFor(ctx, s) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = ctx.fillStyle = s.t === 'pencil' ? pencilColor(s.c) : s.c;
  ctx.globalAlpha = s.t === 'highlighter' ? HIGHLIGHT_ALPHA : 1;
}

export function drawStroke(ctx, s) {
  const p = s.p;
  styleFor(ctx, s);
  if (p.length === 3) {
    ctx.beginPath();
    ctx.arc(p[0], p[1], s.w * widthFactor[s.t](p[2]) / 2, 0, Math.PI * 2);
    ctx.fill();
  } else if (s.b) {
    // Finished strokes never change, so their paths are built once and kept.
    for (const [w, path] of (s.paths ??= strokePaths(s))) { ctx.lineWidth = w; ctx.stroke(path); }
  } else {
    for (let i = 3; i < p.length; i += 3) drawSegment(ctx, s, i);
  }
  ctx.globalAlpha = 1;
}

/**
 * A stroke as a few paths, one per line width, instead of one path per point:
 * thousands of separate stroke() calls per page were what made scrolling slow.
 * Widths are rounded to 1/16 of the pen width, too fine to see.
 */
export function strokePaths(s) {
  const p = s.p, byWidth = new Map();
  if (s.t === 'highlighter') {
    const path = new Path2D();
    path.moveTo(p[0], p[1]);
    for (let i = 3; i < p.length; i += 3) path.lineTo(p[i], p[i + 1]);
    return [[s.w, path]];
  }
  const q = s.w / 16, last = p.length - 3;
  let prev = null;
  // Each point's piece runs from the middle of the line before it to the middle
  // of the line after, curving through the point: no corners, however far you zoom.
  for (let i = 0; i <= last; i += 3) {
    const w = Math.max(q, Math.round(s.w * widthFactor[s.t](p[i + 2]) / q) * q);
    let path = byWidth.get(w);
    if (!path) byWidth.set(w, path = new Path2D());
    const sx = i ? (p[i - 3] + p[i]) / 2 : p[i], sy = i ? (p[i - 2] + p[i + 1]) / 2 : p[i + 1];
    // Carry on the same line while the width stays the same.
    if (w !== prev) path.moveTo(sx, sy);
    if (i === 0) path.lineTo((p[0] + p[3]) / 2, (p[1] + p[4]) / 2);
    else if (i === last) path.lineTo(p[i], p[i + 1]);
    else path.quadraticCurveTo(p[i], p[i + 1], (p[i] + p[i + 3]) / 2, (p[i + 1] + p[i + 4]) / 2);
    prev = w;
  }
  return [...byWidth];
}

/**
 * The piece of a pen or pencil stroke ending at point index i (a multiple of 3),
 * along the same curve the finished stroke will have.
 */
export function drawSegment(ctx, s, i, step = 0.5) {
  const p = s.p;
  ctx.lineWidth = s.w * widthFactor[s.t]((p[i - 1] + p[i + 2]) / 2);
  ctx.beginPath();
  ctx.moveTo(p[i - 3], p[i - 2]);
  const c = curveBetween(p, i - 3, step);
  for (let k = 0; k < c.length; k += 3) ctx.lineTo(c[k], c[k + 1]);
  ctx.stroke();
}

// ---------- paper ----------

export function drawPage(ctx, style) {
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);
  const s = SPACING;
  if (style === 'lined') {
    ctx.strokeStyle = LINE; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let y = s * 3; y < PAGE_H - s; y += s) { ctx.moveTo(0, y); ctx.lineTo(PAGE_W, y); }
    ctx.stroke();
    ctx.strokeStyle = MARGIN;
    ctx.beginPath(); ctx.moveTo(s * 2.5, 0); ctx.lineTo(s * 2.5, PAGE_H); ctx.stroke();
  } else if (style === 'grid') {
    ctx.strokeStyle = GRID; ctx.lineWidth = 0.75;
    ctx.beginPath();
    for (let x = s; x < PAGE_W; x += s) { ctx.moveTo(x, 0); ctx.lineTo(x, PAGE_H); }
    for (let y = s; y < PAGE_H; y += s) { ctx.moveTo(0, y); ctx.lineTo(PAGE_W, y); }
    ctx.stroke();
  } else if (style === 'dotted') {
    ctx.fillStyle = DOT;
    ctx.beginPath();
    for (let y = s; y < PAGE_H; y += s) {
      for (let x = s; x < PAGE_W; x += s) { ctx.moveTo(x + 1.6, y); ctx.arc(x, y, 1.6, 0, Math.PI * 2); }
    }
    ctx.fill();
  }
}

/** Whether bounds b and rectangle r overlap. */
export const overlaps = (b, r) => !(b[2] < r.x || b[0] > r.x + r.w || b[3] < r.y || b[1] > r.y + r.h);

/**
 * Draws page `index`, `scale` × its size, on a canvas made that big: paper,
 * then text (drawTexts draws it, in page units), then ink.
 */
export function paintPage(ctx, { strokes, paper, index, scale }, drawTexts) {
  ctx.scale(scale, scale);
  drawPage(ctx, paper);
  const top = pageTop(index);
  ctx.translate(0, -top);
  const r = { x: 0, y: top, w: PAGE_W, h: PAGE_H };
  ctx.save();
  ctx.beginPath(); ctx.rect(0, top, PAGE_W, PAGE_H); ctx.clip();
  drawTexts?.(ctx);
  for (const s of strokes) if (overlaps(s.b, r)) drawStroke(ctx, s);
  ctx.restore();
}

// ----- saving -----

/** Compact form for storage: no bounds or paths (makeStroke has rounded the numbers). */
export const packStrokes = strokes => strokes.map(({ t, c, w, p }) => ({ t, c, w, p }));
export const unpackStrokes = data => (data ?? []).map(s => makeStroke(s.t, s.c, s.w, s.p));
