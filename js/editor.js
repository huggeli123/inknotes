// The drawing surface: pages of paper, ink strokes, Pencil drawing, erasing,
// lasso, and finger scrolling/zooming. Same page layout as the iPad app.
//
// Coordinates: strokes are stored in page units (a page is 820 × 1160).
// On screen, a page point (x, y) is at ((x - ox) * zoom, (y - oy) * zoom).

import { predictAhead } from './predict.js';
import { drawText, textHeight, layoutText, onMathReady } from './text.js';

export const PAGE_W = 820, PAGE_H = 1160, GAP = 28, SPACING = 32;
const DESK = '#dbdbdb';
const LINE = '#9ebfe6', MARGIN = '#ed8c8c', GRID = '#d1d1d1', DOT = '#9e9e9e';
const MAX_ZOOM = 5;          // × the zoom that fits the page to the width
const HOLD_MS = 500;         // Pencil held still this long opens the action ring
const HOLD_SLOP = 6;         // screen points the Pencil may move during that
// Palm rejection. A touch this wide (CSS px, where Safari reports a size) is a palm.
const PALM_SIZE = 150;      // fingers that land fast or flat can report 70+
const AFTER_PEN_MS = 400;    // a touch starting this soon after the Pencil lifts is the hand
const PAN_SLOP = 6;          // a finger must move this far before the page scrolls
const DOUBLE_TAP_MS = 350, DOUBLE_TAP_DIST = 40;
const PEN_TAP_MS = 200, PEN_DOUBLE_DIST = 14;   // Pencil double tap: short taps this close (screen px)
const RESTING_MS = 500;      // a touch still down and unmoved this long when another lands is the hand
const TILE = 512;            // tile size in device pixels

export const pageTop = i => GAP + i * (PAGE_H + GAP);
export const contentHeight = n => GAP + Math.max(n, 1) * (PAGE_H + GAP);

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
function curveBetween(p, i, step) {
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

/** The samples as a smooth curve, with points close enough for the eraser to cut anywhere. */
function densify(p, step = 1) {
  const out = [p[0], p[1], p[2]];
  for (let i = 0; i + 3 < p.length; i += 3) out.push(...curveBetween(p, i, step));
  return out;
}

function pencilColor(c) {
  // Pencil: a slightly lighter, graphite-like version of the colour.
  const n = parseInt(c.slice(1), 16);
  const mix = v => Math.round(v + (255 - v) * 0.22);
  return `rgb(${mix(n >> 16)},${mix((n >> 8) & 255)},${mix(n & 255)})`;
}

function styleFor(ctx, s) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = ctx.fillStyle = s.t === 'pencil' ? pencilColor(s.c) : s.c;
  ctx.globalAlpha = s.t === 'highlighter' ? 0.35 : 1;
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
  } else if (s.t === 'highlighter') {
    ctx.lineWidth = s.w;
    ctx.beginPath();
    ctx.moveTo(p[0], p[1]);
    for (let i = 3; i < p.length; i += 3) ctx.lineTo(p[i], p[i + 1]);
    ctx.stroke();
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
function strokePaths(s) {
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
function drawSegment(ctx, s, i, step = 0.5) {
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

// ---------- typed text (see text.js) ----------

/** Where a text sits, in page units from the top of the first page. */
const textBox = t => {
  const side = 8 + layoutText(t).over;
  return { x: t.x - side, y: pageTop(t.page) + t.y, w: t.w + 2 * side, h: textHeight(t) };
};
const placeText = (ctx, t) => drawText(ctx, t, t.x, pageTop(t.page) + t.y);

/** The number of pages holding ink or text. */
export function pagesUsed(strokes, texts = []) {
  return Math.max(pagesWithInk(strokes), ...texts.map(t => t.page + 1));
}

/** One page with its ink and text, as a canvas `scale` × the page size. */
export function renderPageImage(strokes, texts, paper, index, scale = 2) {
  const c = document.createElement('canvas');
  c.width = Math.round(PAGE_W * scale); c.height = Math.round(PAGE_H * scale);
  const ctx = c.getContext('2d');
  ctx.scale(scale, scale);
  drawPage(ctx, paper);
  const top = pageTop(index);
  ctx.translate(0, -top);
  const r = { x: 0, y: top, w: PAGE_W, h: PAGE_H };
  ctx.save();
  ctx.beginPath(); ctx.rect(0, top, PAGE_W, PAGE_H); ctx.clip();
  for (const t of texts) if (t.page === index) placeText(ctx, t);
  for (const s of strokes) if (overlaps(s.b, r)) drawStroke(ctx, s);
  ctx.restore();
  return c;
}

const overlaps = (b, r) => !(b[2] < r.x || b[0] > r.x + r.w || b[3] < r.y || b[1] > r.y + r.h);

function distToSegment(px, py, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
}

function insidePolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function union(a, b) {
  if (!a) return { ...b };
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}
const rectOf = b => ({ x: b[0], y: b[1], w: b[2] - b[0], h: b[3] - b[1] });

// ---------- editor ----------

export class Editor {
  tool = { kind: 'pen', color: '#000000', width: 3, eraserMode: 'pixel', eraserWidth: 20 };
  strokes = [];
  texts = [];        // typed text from Claude (see drawText)
  paper = 'lined';
  pageCount = 2;
  zoom = 1; ox = 0; oy = 0;
  viewW = 0; viewH = 0; dpr = 1;
  undoStack = []; redoStack = [];
  sel = null;        // {set: Set of strokes, box: [x0, y0, x1, y1]}
  predictMs = 25;    // how far ahead (in time) the predicted line reaches; 0 = off

  constructor(root, { onChange, onRing, onSelection, fingerDraws = false }) {
    this.root = root;
    this.onChange = onChange;
    this.onRing = onRing;
    this.onSelection = onSelection;
    this.fingerDraws = fingerDraws;
    // Paper and finished ink live on tiles (see "tiles" below), which the
    // screen's compositor slides around when scrolling without redrawing them.
    this.layer = root.appendChild(document.createElement('div'));
    this.layer.className = 'tiles';
    this.tiles = new Map();     // "i,j" → {c: canvas, i, j, ok: drawn and current}
    this.spare = [];            // tile canvases not in use
    this.tz = 0;                // the zoom the tiles are drawn at
    this.ghosts = [];           // older sets of tiles, shown until the new ones are drawn (see #rebase)
    const canvas = () => root.appendChild(document.createElement('canvas'));
    this.live = canvas();   // the stroke being drawn, eraser circle, lasso, selection
    this.pred = canvas();   // the predicted bit ahead of the Pencil, redrawn every move
    this.touches = new Map();
    this.palms = new Set();     // touches taken for the hand: ignored until they lift
    this.seq = null;            // the current run of finger touches (from first down to last up)
    this.lastTap = null;        // for double tap
    this.penUpAt = -Infinity;
    this.pen = null;

    root.addEventListener('pointerdown', e => this.#down(e));
    root.addEventListener('pointermove', e => this.#move(e));
    root.addEventListener('pointerup', e => this.#up(e));
    root.addEventListener('pointercancel', e => this.#up(e, true));
    root.addEventListener('wheel', e => this.#wheel(e), { passive: false });
    root.addEventListener('contextmenu', e => e.preventDefault());
    new ResizeObserver(() => this.resize()).observe(root);
    // A formula finished drawing: show it.
    onMathReady(() => { if (this.texts.length) this.requestRender(); });
  }

  // ----- note & view -----

  setNote(strokes, paper, texts = []) {
    // A stroke or scroll still going belongs to the note before: it must not land in this one.
    clearTimeout(this.holdTimer); this.holdTimer = 0;
    this.pen = null; this.cur = null; this.penTap = null; this.moving = false;
    for (const id of this.touches.keys()) this.palms.add(id);
    this.touches.clear(); this.gesture = null; this.tap = null; this.seq = null;
    this.#stopMomentum();
    this.strokes = strokes;
    this.texts = texts;
    this.paper = paper;
    this.undoStack = []; this.redoStack = [];
    this.sel = null; this.onSelection?.(null);
    this.pageCount = pagesUsed(strokes, texts) + 1;
    this.#prepare(strokes);
    this.zoom = this.#fit(); this.ox = 0; this.oy = 0;
    this.#clamp();
    this.#clearLive();
    this.render();
  }

  /**
   * Builds the strokes' paths a few at a time in the background, so they
   * aren't built mid-scroll, the first time each one comes into view.
   */
  #prepare(strokes) {
    clearTimeout(this.prepTimer);
    let i = 0;
    const chunk = () => {
      const end = performance.now() + 4;
      while (i < strokes.length && performance.now() < end) {
        const s = strokes[i++];
        if (s.p.length > 3) s.paths ??= strokePaths(s);
      }
      if (i < strokes.length) this.prepTimer = setTimeout(chunk, 20);
    };
    this.prepTimer = setTimeout(chunk, 50);
  }

  /** Claude's text for this note changed. */
  setTexts(texts) {
    this.texts = texts;
    this.pageCount = Math.max(this.pageCount, pagesUsed(this.strokes, texts) + 1);
    this.#clamp();
    this.render();
  }

  setPaper(paper) { this.paper = paper; this.render(); }

  setTool(changes) {
    Object.assign(this.tool, changes);
    if ('kind' in changes && changes.kind !== 'lasso') this.clearSelection();
  }

  resize() {
    const r = this.root.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    if (!r.width || !r.height) return;
    this.rect = r;
    if (r.width === this.viewW && r.height === this.viewH && dpr === this.dpr) return;
    const redraw = !this.viewW || dpr !== this.dpr;   // the first time, or a new pixel density
    const ratio = this.viewW ? this.zoom / this.#fit() : 1;
    this.viewW = r.width; this.viewH = r.height;
    this.dpr = dpr;
    for (const c of [this.live, this.pred]) {
      c.width = Math.round(r.width * this.dpr);
      c.height = Math.round(r.height * this.dpr);
    }
    this.zoom = ratio * this.#fit();
    this.#clamp();
    if (redraw) return this.render();
    // The sidebar sliding changes the size on every frame: stretch the tiles
    // along with it, as a pinch does, and redraw them sharp once it stops.
    this.#scrollRender();
    this.#sharpenSoon();
  }

  #fit() { return (this.viewW || 1) / PAGE_W; }

  #clamp() {
    const fit = this.#fit();
    this.zoom = Math.min(Math.max(this.zoom, fit), fit * MAX_ZOOM);
    const w = this.viewW / this.zoom, h = this.viewH / this.zoom;
    this.ox = Math.min(Math.max(this.ox, 0), Math.max(0, PAGE_W - w));
    // Infinite pages: keep a page in reserve below what's on screen.
    while (this.oy + h > contentHeight(this.pageCount) - (PAGE_H + GAP) / 2) this.pageCount++;
    this.oy = Math.min(Math.max(this.oy, 0), Math.max(0, contentHeight(this.pageCount) - h));
  }

  #transform(ctx) {
    const s = this.dpr * this.zoom;
    ctx.setTransform(s, 0, 0, s, -this.ox * s, -this.oy * s);
  }

  #visible() { return { x: this.ox, y: this.oy, w: this.viewW / this.zoom, h: this.viewH / this.zoom }; }

  /** Page point under a pointer event. */
  #point(e) {
    const r = this.rect;
    return {
      x: (e.clientX - r.left) / this.zoom + this.ox,
      y: (e.clientY - r.top) / this.zoom + this.oy,
      p: e.pointerType === 'pen' ? (e.pressure || 0.5) : 0.5,
    };
  }

  /** The page point at the middle of the screen (for "export this page"). */
  currentPage() {
    const mid = this.oy + this.viewH / this.zoom / 2;
    return Math.max(0, Math.floor((mid - GAP / 2) / (PAGE_H + GAP)));
  }

  /** `scrolled`: only the view moved or zoomed; the content is unchanged. */
  requestRender(scrolled = false) {
    this.rafFull ||= !scrolled;
    if (this.raf) return;
    this.raf = requestAnimationFrame(now => {
      this.raf = 0;
      const full = this.rafFull; this.rafFull = false;
      full ? this.render() : this.#scrollRender(now);
    });
  }

  // ----- tiles -----
  // The page is drawn in TILE × TILE device-pixel squares, laid out in a layer
  // that's moved (and, mid-pinch, scaled) with a CSS transform. Scrolling then
  // costs no drawing at all apart from tiles coming into view, a few per frame.

  /** Everything redrawn now: after the content changed, or a zoom settled. */
  render() {
    if (!this.viewW) return;
    this.#dropGhosts();
    if (this.tz !== this.zoom) this.tz = this.zoom;
    for (const t of this.tiles.values()) t.ok = false;
    this.#placeLayer();
    this.#fillTiles(Infinity);
    if (!this.pen) this.#drawSelection();
  }

  /**
   * The view moved or zoomed: slide the tiles, draw the ones coming into view.
   * frame: the animation frame's time. Scrolling and finishing tiles can both
   * ask in one frame; they share its time for drawing ahead.
   */
  #scrollRender(frame) {
    if (!this.viewW) return;
    const k = this.zoom / this.tz;
    if (!this.tz) return this.render();
    // Mid-pinch the tiles are stretched; far enough out it's time to redraw them.
    if (k < 0.5 || k > 3) this.#rebase();
    this.#placeLayer();
    this.#fillTiles(frame !== undefined && frame === this.filledFrame ? -1 : 6);
    this.filledFrame = frame;
    if (this.sel && !this.pen) this.#drawSelection();
  }

  /** After a zoom: redraw the tiles sharp, a few per frame, over the stretched old ones. */
  #sharpen() { if (this.tz !== this.zoom) { this.#rebase(); this.requestRender(true); } }

  /** The same, once the zoom has stopped changing. */
  #sharpenSoon() {
    clearTimeout(this.sharpenTimer);
    this.sharpenTimer = setTimeout(() => this.#sharpen(), 150);
  }

  /**
   * Starts drawing tiles at the current zoom. The old tiles stay behind them,
   * stretched, until the new ones are all drawn, so nothing has to be drawn all
   * at once (which held up the pinch) and nothing goes blank meanwhile. A fast
   * pinch can get here again before they are: then both older sets stay.
   */
  #rebase() {
    if (this.ghosts.length > 1) this.#dropGhost(this.ghosts.shift());
    this.ghosts.push({ el: this.layer, tz: this.tz, tiles: this.tiles });
    const layer = document.createElement('div');
    this.layer.after(layer);
    this.layer = layer;
    this.layer.className = 'tiles';
    this.tiles = new Map();
    this.tz = this.zoom;
    this.tilesPages = this.pageCount;
  }

  #dropGhosts() { while (this.ghosts.length) this.#dropGhost(this.ghosts.pop()); }

  #dropGhost(g) {
    for (const t of g.tiles.values()) {
      t.c.remove();
      if (this.spare.length < 12) this.spare.push(t.c); else t.c.width = t.c.height = 0;
    }
    g.el.remove();
  }

  #placeLayer() {
    const d = this.dpr, k = this.zoom / this.tz;
    if (k === 1) {
      // Whole device pixels, so the tiles stay sharp. The view moves by at
      // most half a pixel to line up, which can't be seen.
      const s = this.zoom * d;
      this.ox = Math.round(this.ox * s) / s;
      this.oy = Math.round(this.oy * s) / s;
    }
    const tx = -this.ox * this.zoom, ty = -this.oy * this.zoom;
    this.layer.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${k})`;
    for (const g of this.ghosts) g.el.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${this.zoom / g.tz})`;
    if (this.tilesPages !== this.pageCount) {
      // New pages appeared: tiles drawn as blank desk there need redrawing.
      const from = pageTop(Math.min(this.tilesPages ?? 0, this.pageCount));
      const s = this.tz * d;
      for (const t of this.tiles.values()) if ((t.j + 1) * TILE / s > from) t.ok = false;
      this.tilesPages = this.pageCount;
    }
  }

  /** Draws missing tiles on screen (and one ring around it), for up to `budget` ms. */
  #fillTiles(budget) {
    const s = this.tz * this.dpr, v = this.#visible();
    const i0 = Math.max(0, Math.floor(v.x * s / TILE) - 1), i1 = Math.min(Math.floor((v.x + v.w) * s / TILE) + 1, Math.ceil(PAGE_W * s / TILE) - 1);
    const j0 = Math.max(0, Math.floor(v.y * s / TILE) - 1), j1 = Math.floor((v.y + v.h) * s / TILE) + 1;
    // Tiles away from the view go back to the spare pile (a few kept; each holds 1 MB).
    for (const [key, t] of this.tiles) {
      if (t.i < i0 - 1 || t.i > i1 + 1 || t.j < j0 - 1 || t.j > j1 + 1) {
        t.c.remove(); this.tiles.delete(key);
        if (this.spare.length < 12) this.spare.push(t.c); else t.c.width = t.c.height = 0;
      }
    }
    const vi0 = Math.floor(v.x * s / TILE), vi1 = Math.floor((v.x + v.w) * s / TILE);
    const vj0 = Math.floor(v.y * s / TILE), vj1 = Math.floor((v.y + v.h) * s / TILE);
    const end = performance.now() + budget, todo = [];
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const t = this.tiles.get(`${i},${j}`);
        // Tiles on screen are always drawn (unless old ones stand in for them);
        // the ring around them as time allows.
        if (!t || !t.ok) todo.push({ i, j, first: !this.ghosts.length && i >= vi0 && i <= vi1 && j >= vj0 && j <= vj1, on: i >= vi0 && i <= vi1 && j >= vj0 && j <= vj1 });
      }
    }
    todo.sort((a, b) => b.on - a.on);
    let done = 0;
    for (const { i, j, first } of todo) {
      if (!first && performance.now() > end) break;
      this.#drawTile(i, j);
      done++;
    }
    if (done < todo.length) this.requestRender(true); // finish next frame
    else this.#dropGhosts();
  }

  #drawTile(i, j) {
    const key = `${i},${j}`;
    let t = this.tiles.get(key);
    if (!t) {
      const c = this.spare.pop() ?? document.createElement('canvas');
      c.width = c.height = TILE;
      const size = TILE / this.dpr;
      c.style.cssText = `left:${i * size}px;top:${j * size}px;width:${size}px;height:${size}px`;
      this.layer.appendChild(c);
      this.tiles.set(key, t = { c, i, j, ok: false });
    }
    const s = this.tz * this.dpr;
    const ctx = t.c.getContext('2d');
    ctx.setTransform(s, 0, 0, s, -i * TILE, -j * TILE);
    this.#drawScene(ctx, { x: i * TILE / s, y: j * TILE / s, w: TILE / s, h: TILE / s });
    t.ok = true;
  }

  /** Calls draw(ctx) on each drawn tile that overlaps page rect r, set up for page units. */
  #eachTile(r, draw) {
    const s = this.tz * this.dpr;
    for (const t of this.tiles.values()) {
      if (!t.ok) continue;
      const x = t.i * TILE / s, y = t.j * TILE / s, w = TILE / s;
      if (x > r.x + r.w || x + w < r.x || y > r.y + r.h || y + w < r.y) continue;
      const ctx = t.c.getContext('2d');
      ctx.save();
      ctx.setTransform(s, 0, 0, s, -t.i * TILE, -t.j * TILE);
      draw(ctx);
      ctx.restore();
    }
  }

  /** Redraws only part of the page (used while erasing). */
  #renderRect(r) {
    // Snapped to whole device pixels: a clip edge through the middle of a
    // pixel blends the redraw with the old one there and leaves a faint seam.
    const s = this.tz * this.dpr, pad = 2 / this.zoom;
    const x0 = Math.floor((r.x - pad) * s) / s, y0 = Math.floor((r.y - pad) * s) / s;
    const x1 = Math.ceil((r.x + r.w + pad) * s) / s, y1 = Math.ceil((r.y + r.h + pad) * s) / s;
    const area = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    this.#eachTile(area, ctx => {
      ctx.beginPath(); ctx.rect(area.x, area.y, area.w, area.h); ctx.clip();
      this.#drawScene(ctx, area);
    });
  }

  #drawScene(ctx, r) {
    ctx.fillStyle = DESK;
    ctx.fillRect(r.x, r.y, r.w, r.h);
    for (let i = 0; i < this.pageCount; i++) {
      const top = pageTop(i);
      if (top > r.y + r.h || top + PAGE_H < r.y) continue;
      ctx.save();
      ctx.translate(0, top);
      ctx.beginPath(); ctx.rect(0, 0, PAGE_W, PAGE_H); ctx.clip();
      drawPage(ctx, this.paper);
      ctx.restore();
    }
    for (const t of this.texts) {
      const b = textBox(t);
      if (overlaps([b.x, b.y, b.x + b.w, b.y + b.h], r)) placeText(ctx, t);
    }
    const hidden = this.moving ? this.sel?.set : null;
    for (const s of this.strokes) {
      if (hidden?.has(s) || !overlaps(s.b, r)) continue;
      drawStroke(ctx, s);
    }
  }

  /** For drawing on the overlay canvases; they're cleared only once drawn on. */
  #liveCtx(c = this.live) {
    this.liveDirty = true;
    return c.getContext('2d');
  }

  // Clearing blank overlays every frame made Safari recomposite them too.
  #clearLive() {
    if (!this.liveDirty) return;
    this.liveDirty = false;
    this.predBox = null; this.eraserAt = null;
    for (const c of [this.live, this.pred]) {
      const ctx = c.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
    }
  }

  // ----- history -----

  #commit(before) {
    this.undoStack.push(before);
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
    this.pageCount = Math.max(this.pageCount, pagesUsed(this.strokes, this.texts) + 1);
    this.onChange?.();
  }

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }

  undo() {
    if (!this.undoStack.length) return;
    this.redoStack.push(this.strokes);
    this.strokes = this.undoStack.pop();
    this.clearSelection();
    this.render();
    this.onChange?.();
  }

  redo() {
    if (!this.redoStack.length) return;
    this.undoStack.push(this.strokes);
    this.strokes = this.redoStack.pop();
    this.clearSelection();
    this.render();
    this.onChange?.();
  }

  // ----- pointer input -----

  #down(e) {
    this.rect = this.root.getBoundingClientRect();
    if (e.pointerType === 'touch' && !this.fingerDraws) return this.#touchDown(e);
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (this.pen) return;
    // The Pencil wins over any finger gesture (palm rejection). Fingers still
    // down now are the hand: whatever they did just before is undone.
    if (this.seq && this.touches.size && performance.now() - this.seq.t < 1500) this.#restoreView(this.seq);
    for (const id of this.touches.keys()) this.palms.add(id);
    this.touches.clear(); this.gesture = null; this.tap = null; this.seq = null;
    this.#stopMomentum();
    this.#sharpen();   // it may have cut a pinch short
    this.root.setPointerCapture(e.pointerId);
    const pt = this.#point(e);
    this.pen = { id: e.pointerId, sx: e.clientX, sy: e.clientY, t0: performance.now(), undoLen: this.undoStack.length,
      redo: this.redoStack, before: this.strokes, last: pt, cancelled: false, queue: [],
      hist: [{ pt, t: e.timeStamp, cx: e.clientX, cy: e.clientY }] };
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => this.#hold(), HOLD_MS);

    const kind = this.tool.kind;
    if (kind === 'eraser') {
      this.pen.mode = 'erase';
      const dirty = this.#erase(pt, pt);
      if (dirty) this.#renderRect(dirty);
      this.#drawEraser(e.clientX, e.clientY);
    } else if (kind === 'lasso') {
      if (this.sel && this.#inSelection(pt)) {
        this.pen.mode = 'move';
        this.pen.start = pt;
        this.moving = true;
        this.onSelection?.(null);
        this.render();
        this.#drawMovingSelection(0, 0);
      } else {
        this.clearSelection();
        this.pen.mode = 'lasso';
        this.pen.path = [pt];
      }
    } else {
      this.pen.mode = 'ink';
      this.cur = { t: kind, c: this.tool.color, w: this.tool.width, p: [pt.x, pt.y, pt.p] };
      this.#clearLive();
      const ctx = this.#liveCtx();
      this.#transform(ctx);
      drawStroke(ctx, this.cur);
    }
  }

  #move(e) {
    if (this.pen && e.pointerId === this.pen.id) return this.#penMove(e);
    if (this.touches.has(e.pointerId)) return this.#touchMove(e);
  }

  #isPalm(e) {
    return Math.max(e.width || 0, e.height || 0) >= PALM_SIZE;
  }

  /** Back to where the view was (a palm moved it). */
  #restoreView(v) {
    this.#stopMomentum();
    if (this.ox === v.ox && this.oy === v.oy && this.zoom === v.zoom) return;
    const zoomed = this.zoom !== v.zoom;
    this.ox = v.ox; this.oy = v.oy; this.zoom = v.zoom;
    this.#clamp();
    if (zoomed) this.render(); else this.requestRender(true);
  }

  #up(e, cancelled = false) {
    if (this.pen && e.pointerId === this.pen.id) return this.#penUp(cancelled);
    if (this.touches.has(e.pointerId)) return this.#touchUp(e, cancelled);
    this.palms.delete(e.pointerId);
  }

  #penMove(e) {
    const pen = this.pen;
    if (this.holdTimer && Math.hypot(e.clientX - pen.sx, e.clientY - pen.sy) > HOLD_SLOP) {
      clearTimeout(this.holdTimer);
      this.holdTimer = 0;
    }
    if (pen.cancelled) return;
    // Every Pencil sample since the last event, not just the newest. The
    // Pencil sends up to 240 a second; they're drawn together once per screen
    // refresh (#penFrame), which keeps the work per frame small.
    const events = e.getCoalescedEvents?.();
    const list = events?.length ? events : [e];
    // If the samples all carry the same time, space them out evenly since the last one.
    const prev = pen.queue.at(-1)?.t ?? pen.hist.at(-1)?.t ?? e.timeStamp - 8;
    const same = list.length > 1 && list[0].timeStamp === list[list.length - 1].timeStamp;
    list.forEach((ev, i) => {
      const t = same ? prev + (e.timeStamp - prev) * (i + 1) / list.length : ev.timeStamp || e.timeStamp;
      pen.queue.push({ pt: this.#point(ev), t, cx: ev.clientX, cy: ev.clientY });
    });
    pen.event = e;
    this.penRaf ||= requestAnimationFrame(() => { this.penRaf = 0; this.#penFrame(); });
  }

  /** Draws the Pencil samples that came in since the last frame. */
  #penFrame() {
    const pen = this.pen;
    if (!pen || pen.cancelled || !pen.queue.length) return;
    const list = pen.queue;
    pen.queue = [];
    for (const q of list) {
      pen.hist.push(q);
      if (pen.hist.length > 16) pen.hist.shift();
    }
    const last = list[list.length - 1];

    if (pen.mode === 'ink') {
      const s = this.cur;
      const ctx = this.#liveCtx();
      this.#transform(ctx);
      styleFor(ctx, s);
      const minStep = 0.4 / this.zoom, step = 0.5 / this.zoom;
      for (const { pt } of list) {
        const n = s.p.length;
        if (Math.hypot(pt.x - s.p[n - 3], pt.y - s.p[n - 2]) < minStep) continue;
        // Pressure jitters from sample to sample: smoothed, so the width doesn't wobble.
        s.p.push(pt.x, pt.y, s.p[n - 1] + (pt.p - s.p[n - 1]) * 0.35);
        // A piece of curve is known once the point after it is: the newest
        // piece is drawn each frame with the prediction (#drawPrediction).
        if (s.t !== 'highlighter' && s.p.length >= 9) drawSegment(ctx, s, s.p.length - 6, step);
      }
      ctx.globalAlpha = 1;
      if (s.t === 'highlighter') {
        // Redrawn whole so overlapping pieces don't darken.
        this.#clearLive();
        this.liveDirty = true;
        this.#transform(ctx);
        drawStroke(ctx, s);
      }
      this.#drawPrediction(pen);
    } else if (pen.mode === 'erase') {
      let dirty = null;
      for (const { pt } of list) {
        const d = this.#erase(pen.last, pt);
        if (d) dirty = union(dirty, d);
        pen.last = pt;
      }
      if (dirty) this.#renderRect(dirty);
      this.#drawEraser(last.cx, last.cy);
    } else if (pen.mode === 'lasso') {
      for (const { pt } of list) pen.path.push(pt);
      this.#drawLasso();
    } else if (pen.mode === 'move') {
      pen.dx = last.pt.x - pen.start.x; pen.dy = last.pt.y - pen.start.y;
      this.#drawMovingSelection(pen.dx, pen.dy);
    }
  }

  /**
   * Draws a short guess at where the Pencil is going, so the line keeps up
   * with the tip (as PencilKit does). See predict.js for how it's guessed.
   */
  #drawPrediction(pen) {
    const ctx = this.#liveCtx(this.pred);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (this.predBox) {
      const [x0, y0, x1, y1] = this.predBox;
      ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
      this.predBox = null;
    }
    const s = this.cur;
    const n = s.p.length;
    if (s.t === 'highlighter' || n < 6) return;
    // The newest piece of curve (it may still bend when the next point comes), then the guess.
    const p = [s.p[n - 6], s.p[n - 5], s.p[n - 4], ...curveBetween(s.p, n - 6, 0.5 / this.zoom)];
    if (this.predictMs) {
      const ahead = predictAhead(pen.hist.map(q => ({ x: q.pt.x, y: q.pt.y, t: q.t })), this.predictMs, this.zoom);
      for (const [x, y] of ahead) p.push(x, y, s.p[n - 1]);
    }
    this.#transform(ctx);
    drawStroke(ctx, { ...s, p });
    // Remember the area drawn on, to clear just that next time.
    const k = this.zoom * this.dpr, pad = s.w * 1.5 * k + 2;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += 3) {
      const x = (p[i] - this.ox) * k, y = (p[i + 1] - this.oy) * k;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    this.predBox = [Math.floor(x0 - pad), Math.floor(y0 - pad), Math.ceil(x1 + pad), Math.ceil(y1 + pad)];
  }

  #penUp(cancelled) {
    clearTimeout(this.holdTimer); this.holdTimer = 0;
    // Samples not drawn yet go in before the stroke is finished.
    if (this.penRaf) { cancelAnimationFrame(this.penRaf); this.penRaf = 0; if (!cancelled) this.#penFrame(); }
    const pen = this.pen;
    this.pen = null;
    this.penUpAt = performance.now();
    if (!pen.cancelled && !cancelled && this.#penDoubleTap(pen)) return;
    if (pen.cancelled || cancelled) {
      // After #hold there's nothing left to take back: only the selection's box to show again.
      if (this.#takeBack(pen)) this.render(); else this.#drawSelection();
      return;
    }
    if (pen.mode === 'ink') {
      const s = makeStroke(this.cur.t, this.cur.c, this.cur.w, densify(this.cur.p));
      this.cur = null;
      this.strokes = [...this.strokes, s];
      this.#eachTile({ x: s.b[0], y: s.b[1], w: s.b[2] - s.b[0], h: s.b[3] - s.b[1] }, ctx => drawStroke(ctx, s));
      this.#clearLive();
      this.#commit(pen.before);
    } else if (pen.mode === 'erase') {
      this.#clearLive();
      if (this.strokes !== pen.before) this.#commit(pen.before);
    } else if (pen.mode === 'lasso') {
      this.#finishLasso(pen.path);
    } else if (pen.mode === 'move') {
      this.moving = false;
      const dx = pen.dx || 0, dy = pen.dy || 0;
      if (Math.hypot(dx, dy) * this.zoom > 0.5) {
        const moved = new Set();
        this.strokes = this.strokes.map(s => {
          if (!this.sel.set.has(s)) return s;
          const p = s.p.slice();
          for (let i = 0; i < p.length; i += 3) { p[i] += dx; p[i + 1] += dy; }
          const copy = makeStroke(s.t, s.c, s.w, p);
          moved.add(copy);
          return copy;
        });
        this.sel = { set: moved, box: [this.sel.box[0] + dx, this.sel.box[1] + dy, this.sel.box[2] + dx, this.sel.box[3] + dy] };
        this.#commit(pen.before);
      }
      this.#clearLive();
      this.render();
    }
  }

  /**
   * Two quick taps of the Pencil tip in one spot open the action ring, and
   * whatever the taps did (two dots) is taken back. True if it was the second tap.
   */
  #penDoubleTap(pen) {
    const now = performance.now(), last = pen.hist[pen.hist.length - 1];
    const still = Math.hypot(last.cx - pen.sx, last.cy - pen.sy) <= HOLD_SLOP;
    if (!still || now - pen.t0 > PEN_TAP_MS || pen.mode === 'move') { this.penTap = null; return false; }
    const first = this.penTap;
    if (!first || now - first.t > DOUBLE_TAP_MS || Math.hypot(pen.sx - first.x, pen.sy - first.y) > PEN_DOUBLE_DIST) {
      this.penTap = { t: now, x: pen.sx, y: pen.sy, before: pen.before, undoLen: pen.undoLen, redo: pen.redo };
      return false;
    }
    this.penTap = null;
    const changed = this.strokes !== first.before;
    this.strokes = first.before;
    this.undoStack.length = Math.min(this.undoStack.length, first.undoLen);
    this.redoStack = first.redo;
    this.cur = null;
    this.#clearLive();
    if (pen.mode === 'lasso') this.clearSelection();
    this.render();
    if (changed) this.onChange?.();
    this.onRing?.(pen.sx, pen.sy);
    return true;
  }

  /** Pencil held still: undo whatever this touch did and open the action ring. */
  #hold() {
    this.holdTimer = 0;
    const pen = this.pen;
    if (!pen || pen.cancelled) return;
    pen.cancelled = true;
    if (this.#takeBack(pen)) this.render();
    this.onRing?.(pen.sx, pen.sy);
  }

  /** Undoes what the Pencil's touch did so far. True if the page has to be redrawn (ink is only on the overlay until it lifts). */
  #takeBack(pen) {
    const redraw = this.moving || this.strokes !== pen.before;
    this.moving = false;
    this.strokes = pen.before;
    this.cur = null;
    this.#clearLive();
    return redraw;
  }

  // ----- eraser -----

  #erase(a, b) {
    const pixel = this.tool.eraserMode === 'pixel';
    const r = (pixel ? this.tool.eraserWidth / 2 : 6) / this.zoom;
    const minX = Math.min(a.x, b.x) - r, maxX = Math.max(a.x, b.x) + r;
    const minY = Math.min(a.y, b.y) - r, maxY = Math.max(a.y, b.y) + r;
    let out = null, dirty = null;
    const strokes = this.strokes;
    for (let i = 0; i < strokes.length; i++) {
      const s = strokes[i];
      if (s.b[2] < minX || s.b[0] > maxX || s.b[3] < minY || s.b[1] > maxY) { out?.push(s); continue; }
      const reach = r + s.w * (s.t === 'highlighter' ? 0.5 : 0.45);
      const pieces = pixel ? this.#cut(s, a, b, reach) : (this.#hits(s, a, b, reach) ? [] : null);
      if (!pieces) { out?.push(s); continue; }
      out ??= strokes.slice(0, i);
      out.push(...pieces);
      // A cut only changes the page near the eraser (plus the new round
      // ends); deleting a whole stroke changes everywhere it was.
      const m = reach + s.w * 1.3 + 3;
      dirty = union(dirty, pixel ? { x: minX - m, y: minY - m, w: maxX - minX + 2 * m, h: maxY - minY + 2 * m } : rectOf(s.b));
    }
    if (out) this.strokes = out;
    return dirty;
  }

  #hits(s, a, b, reach) {
    const p = s.p;
    for (let i = 0; i < p.length; i += 3) if (distToSegment(p[i], p[i + 1], a, b) < reach) return true;
    return false;
  }

  /**
   * The parts of a stroke left after erasing along a → b; null if untouched.
   * Cut exactly where the line meets the edge of the eraser, not at the
   * nearest stored point, so the cut follows the eraser at any zoom.
   */
  #cut(s, a, b, reach) {
    const p = s.p;
    const inside = (x, y) => distToSegment(x, y, a, b) < reach;
    if (p.length === 3) return inside(p[0], p[1]) ? [] : null;
    const d = [];
    let near = Infinity;   // (Math.min(...d) fails on very long strokes: too many arguments)
    for (let i = 0; i < p.length; i += 3) {
      const q = distToSegment(p[i], p[i + 1], a, b);
      d.push(q);
      if (q < near) near = q;
    }
    if (near > reach + 10) return null;
    const at = (i, f) => [p[i] + (p[i + 3] - p[i]) * f, p[i + 1] + (p[i + 4] - p[i + 1]) * f, p[i + 2] + (p[i + 5] - p[i + 2]) * f];
    const runs = [];
    let wasIn = d[0] < reach, hit = wasIn, run = wasIn ? [] : [p[0], p[1], p[2]];
    for (let i = 0; i + 3 < p.length; i += 3) {
      const len = Math.hypot(p[i + 3] - p[i], p[i + 4] - p[i + 1]);
      // Far from the eraser all along: nothing to cut on this piece.
      if (!wasIn && Math.min(d[i / 3], d[i / 3 + 1]) > reach + len) { run.push(p[i + 3], p[i + 4], p[i + 5]); continue; }
      const n = Math.max(1, Math.ceil(len / (reach * 0.4)));
      let f0 = 0;
      for (let k = 1; k <= n; k++) {
        const f1 = k / n, q = at(i, f1), isIn = inside(q[0], q[1]);
        if (isIn !== wasIn) {
          let lo = f0, hi = f1;            // lo is on the wasIn side
          for (let j = 0; j < 16; j++) {
            const m = (lo + hi) / 2, r = at(i, m);
            if (inside(r[0], r[1]) === wasIn) lo = m; else hi = m;
          }
          const edge = at(i, wasIn ? hi : lo);   // on the outside
          if (wasIn) run = [...edge];
          else { run.push(...edge); runs.push(run); run = []; hit = true; }
          wasIn = isIn;
        }
        f0 = f1;
      }
      if (!wasIn) run.push(p[i + 3], p[i + 4], p[i + 5]);
    }
    if (!hit) return null;
    if (run.length) runs.push(run);
    return runs.filter(q => q.length >= 6).map(q => makeStroke(s.t, s.c, s.w, q));
  }

  #drawEraser(clientX, clientY) {
    const ctx = this.#liveCtx();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const r = this.tool.eraserMode === 'pixel' ? this.tool.eraserWidth / 2 : 6;
    const x = clientX - this.rect.left, y = clientY - this.rect.top;
    // Clears only where the circle was.
    if (this.eraserAt) ctx.clearRect(this.eraserAt.x - r - 3, this.eraserAt.y - r - 3, 2 * r + 6, 2 * r + 6);
    this.eraserAt = { x, y };
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(0,0,0,0.4)';
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.fill();
    ctx.stroke();
  }

  // ----- lasso -----

  #drawLasso() {
    const path = this.pen.path;
    this.#clearLive();
    const ctx = this.#liveCtx();
    this.#transform(ctx);
    ctx.beginPath();
    ctx.moveTo(path[0].x, path[0].y);
    for (const q of path) ctx.lineTo(q.x, q.y);
    ctx.lineWidth = 1.5 / this.zoom;
    ctx.setLineDash([6 / this.zoom, 5 / this.zoom]);
    ctx.strokeStyle = '#5b4fd6';
    ctx.stroke();
    ctx.setLineDash([]);
  }

  #finishLasso(path) {
    this.#clearLive();
    if (path.length < 3) return;
    const set = new Set();
    let box = null;
    for (const s of this.strokes) {
      const p = s.p, n = p.length / 3;
      const step = Math.max(1, Math.floor(n / 24));
      let inside = 0, total = 0;
      for (let k = 0; k < n; k += step) {
        total++;
        if (insidePolygon(p[k * 3], p[k * 3 + 1], path)) inside++;
      }
      if (inside / total >= 0.5) {
        set.add(s);
        box = box ? [Math.min(box[0], s.b[0]), Math.min(box[1], s.b[1]), Math.max(box[2], s.b[2]), Math.max(box[3], s.b[3])] : [...s.b];
      }
    }
    this.sel = set.size ? { set, box } : null;
    this.#drawSelection();
  }

  #inSelection(pt) {
    const b = this.sel.box, m = 12 / this.zoom;
    return pt.x > b[0] - m && pt.x < b[2] + m && pt.y > b[1] - m && pt.y < b[3] + m;
  }

  #selectionScreenRect() {
    const b = this.sel.box;
    return {
      left: this.rect.left + (b[0] - this.ox) * this.zoom,
      top: this.rect.top + (b[1] - this.oy) * this.zoom,
      right: this.rect.left + (b[2] - this.ox) * this.zoom,
      bottom: this.rect.top + (b[3] - this.oy) * this.zoom,
    };
  }

  #drawSelection() {
    this.rect ??= this.root.getBoundingClientRect();
    this.#clearLive();
    if (!this.sel) { if (this.selShown) { this.selShown = false; this.onSelection?.(null); } return; }
    this.selShown = true;
    const ctx = this.#liveCtx();
    this.#transform(ctx);
    this.#strokeBox(ctx, this.sel.box, 0, 0);
    this.onSelection?.(this.#selectionScreenRect());
  }

  #strokeBox(ctx, b, dx, dy) {
    ctx.lineWidth = 1.5 / this.zoom;
    ctx.setLineDash([6 / this.zoom, 5 / this.zoom]);
    ctx.strokeStyle = '#5b4fd6';
    ctx.strokeRect(b[0] + dx, b[1] + dy, b[2] - b[0], b[3] - b[1]);
    ctx.setLineDash([]);
  }

  #drawMovingSelection(dx, dy) {
    this.#clearLive();
    const ctx = this.#liveCtx();
    this.#transform(ctx);
    ctx.save();
    ctx.translate(dx, dy);
    for (const s of this.strokes) if (this.sel.set.has(s)) drawStroke(ctx, s);
    ctx.restore();
    this.#strokeBox(ctx, this.sel.box, dx, dy);
  }

  clearSelection() {
    if (!this.sel) return;
    this.sel = null;
    this.#drawSelection();
  }

  deleteSelection() {
    if (!this.sel) return;
    const before = this.strokes;
    this.strokes = this.strokes.filter(s => !this.sel.set.has(s));
    this.sel = null;
    this.#commit(before);
    this.render();
  }

  duplicateSelection() {
    if (!this.sel) return;
    const before = this.strokes;
    const d = 20;
    const copies = [...this.strokes.filter(s => this.sel.set.has(s))].map(s => {
      const p = s.p.slice();
      for (let i = 0; i < p.length; i += 3) { p[i] += d; p[i + 1] += d; }
      return makeStroke(s.t, s.c, s.w, p);
    });
    this.strokes = [...this.strokes, ...copies];
    const b = this.sel.box;
    this.sel = { set: new Set(copies), box: [b[0] + d, b[1] + d, b[2] + d, b[3] + d] };
    this.#commit(before);
    this.render();
  }

  // ----- fingers: scroll, zoom, two-finger tap -----

  #touchDown(e) {
    const now = performance.now();
    // The hand: while the Pencil draws, just after it lifts, or a wide contact.
    if (this.pen || now - this.penUpAt < AFTER_PEN_MS || this.#isPalm(e)) {
      this.palms.add(e.pointerId);
      return;
    }
    this.root.setPointerCapture(e.pointerId);
    this.#stopMomentum();
    // A touch that has been resting without moving when another one lands is
    // the hand (fingers of a gesture land together): leave it out from now on.
    for (const [id, t] of this.touches) {
      if (now - t.at > RESTING_MS && Math.hypot(t.x - t.sx, t.y - t.sy) <= PAN_SLOP) {
        this.touches.delete(id);
        this.palms.add(id);
      }
    }
    if (!this.touches.size) this.seq = { t: now, ox: this.ox, oy: this.oy, zoom: this.zoom, most: 0, moved: false };
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, at: now });
    if (this.touches.size > 2) {
      const list = [...this.touches];
      if (now - list[0][1].at < 150) {
        // Three or more contacts at once: a hand, not a gesture. Put the page back and stop.
        for (const [id] of list) this.palms.add(id);
        this.touches.clear();
        this.tap = null; this.gesture = null;
        this.#restoreView(this.seq);
        this.seq = null;
        return;
      }
      // Otherwise the newest two make the gesture; the older ones are the hand.
      for (const [id] of list.slice(0, -2)) { this.touches.delete(id); this.palms.add(id); }
    }
    this.seq.most = Math.max(this.seq.most, this.touches.size);
    if (this.touches.size === 1) {
      this.#startPan();
    } else {
      this.tap = { t: now, moved: false, mid: this.#mid(), ox: this.ox, oy: this.oy, zoom: this.zoom };
      this.#startPinch();
    }
  }

  #mid() {
    const [a, b] = [...this.touches.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  #startPan() {
    const t = [...this.touches.values()][0];
    const now = performance.now();
    this.gesture = {
      type: 'pan', x0: t.x, y0: t.y, ox0: this.ox, oy0: this.oy,
      hist: [{ t: now, x: t.x, y: t.y }],
      live: this.seq?.moved ?? false,   // false until the finger has moved PAN_SLOP
    };
    this.#panLoop();
  }

  /**
   * Scrolling runs once per screen refresh rather than once per finger sample.
   * Samples can come at 60 Hz, or bunched up, while the screen runs at 120 Hz:
   * drawing straight from them moves the page in uneven steps (stutter).
   * Instead each frame shows where the finger was a moment ago, worked out
   * between the two samples around that time, so the page moves evenly.
   */
  #panLoop() {
    cancelAnimationFrame(this.panRaf);
    const step = now => {
      const g = this.gesture;
      if (g?.type !== 'pan') { this.panRaf = 0; return; }
      if (!g.live) { this.panRaf = requestAnimationFrame(step); return; }
      // Where the finger is now, not where it was at its last sample: carried on
      // at its recent speed for up to a frame, so the page keeps up with the
      // finger and still moves evenly when samples come less often than frames.
      const h = g.hist, last = h[h.length - 1];
      let x = last.x, y = last.y;
      const since = performance.now() - last.t;
      if (since > 0 && since < 40 && h.length > 1) {
        const ref = [...h].reverse().find(q => last.t - q.t >= 14) ?? h[0];
        const dt = last.t - ref.t;
        if (dt > 0) {
          const ahead = Math.min(since, 16);
          x += (last.x - ref.x) / dt * ahead;
          y += (last.y - ref.y) / dt * ahead;
        }
      }
      this.ox = g.ox0 - (x - g.x0) / this.zoom;
      this.oy = g.oy0 - (y - g.y0) / this.zoom;
      this.#clamp();
      this.#scrollRender(now);
      this.panRaf = requestAnimationFrame(step);
    };
    this.panRaf = requestAnimationFrame(step);
  }

  #startPinch() {
    const [a, b] = [...this.touches.values()];
    this.gesture = {
      type: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, m0: this.#mid(),
      z0: this.zoom, ox0: this.ox, oy0: this.oy,
    };
  }

  #touchMove(e) {
    const t = this.touches.get(e.pointerId);
    if (this.touches.size === 1 && !this.seq.moved && this.#isPalm(e)) {
      // It spread out: a palm after all. Undo what it did.
      this.touches.delete(e.pointerId);
      this.palms.add(e.pointerId);
      this.gesture = null; this.tap = null;
      this.#restoreView(this.seq);
      if (this.touches.size === 1) this.#startPan();
      return;
    }
    t.x = e.clientX; t.y = e.clientY;
    if (!this.seq.moved && Math.hypot(t.x - t.sx, t.y - t.sy) > PAN_SLOP) {
      this.seq.moved = true;
      const g = this.gesture;
      // Start scrolling from here, so the slop doesn't make the page jump.
      if (g?.type === 'pan') { g.live = true; g.x0 = t.x; g.y0 = t.y; g.hist = [{ t: performance.now(), x: t.x, y: t.y }]; }
    }
    if (this.tap && Math.hypot(t.x - t.sx, t.y - t.sy) > 10) this.tap.moved = true;
    const g = this.gesture;
    if (!g) return;
    if (g.type === 'pan') {
      if (!g.live) return;
      const now = performance.now();
      g.hist.push({ t: now, x: t.x, y: t.y });
      if (g.hist.length > 8) g.hist.shift();
      return; // drawn by #panLoop
    } else if (this.touches.size === 2) {
      const [a, b] = [...this.touches.values()];
      const m = this.#mid();
      const fit = this.#fit();
      const z = Math.min(Math.max(g.z0 * Math.hypot(a.x - b.x, a.y - b.y) / g.d0, fit), fit * MAX_ZOOM);
      const r = this.rect;
      const px = g.ox0 + (g.m0.x - r.left) / g.z0, py = g.oy0 + (g.m0.y - r.top) / g.z0;
      this.zoom = z;
      this.ox = px - (m.x - r.left) / z;
      this.oy = py - (m.y - r.top) / z;
    }
    this.#clamp();
    this.requestRender(true);
  }

  #touchUp(e, cancelled = false) {
    const tap = this.tap, seq = this.seq;
    if (tap && this.touches.size === 2) tap.mid = this.#mid();
    this.touches.delete(e.pointerId);
    if (this.gesture?.type === 'pinch' && this.touches.size < 2) this.#sharpen();
    if (this.touches.size === 1) {
      this.#startPan();          // keep scrolling with the remaining finger
      return;
    }
    if (this.touches.size > 0) return;
    const g = this.gesture;
    this.gesture = null;
    this.tap = null;
    this.seq = null;
    // iOS cancels touches it decides were a palm: undo what they did, no fling.
    if (cancelled) { if (seq?.most === 1) this.#restoreView(seq); return; }
    const now = performance.now();
    if (tap && !tap.moved && now - tap.t < 350) {
      this.#restoreView(tap);   // a tap, not a tiny pinch
      this.onRing?.(tap.mid.x, tap.mid.y);
      return;
    }
    // One finger, quick, not moved: a tap. Two of them close together open the ring.
    if (seq && seq.most === 1 && !seq.moved && now - seq.t < 300) {
      const lt = this.lastTap;
      if (lt && now - lt.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - lt.x, e.clientY - lt.y) < DOUBLE_TAP_DIST) {
        this.lastTap = null;
        this.onRing?.(e.clientX, e.clientY);
      } else {
        this.lastTap = { t: now, x: e.clientX, y: e.clientY };
      }
      return;
    }
    if (g?.type === 'pan' && g.live && seq?.most > 1) {
      // The last finger of a pinch lifting: stay where the page is, no fling.
      return;
    }
    if (g?.type === 'pan' && g.live) {
      const last = g.hist[g.hist.length - 1];
      const first = g.hist.find(h => last.t - h.t < 100) ?? g.hist[0];
      const dt = last.t - first.t;
      if (dt >= 30 && performance.now() - last.t < 60) {
        // Coasts on from where the page is drawn, which trails the finger a little.
        this.#momentum((last.x - first.x) / dt, (last.y - first.y) / dt);
      } else {
        // Let go without a flick: catch up with where the finger ended.
        this.ox = g.ox0 - (last.x - g.x0) / this.zoom;
        this.oy = g.oy0 - (last.y - g.y0) / this.zoom;
        this.#clamp();
        this.requestRender(true);
      }
    }
  }

  #momentum(vx, vy) {
    let prev = performance.now();
    const step = now => {
      const dt = Math.min(now - prev, 32);
      prev = now;
      this.ox -= vx * dt / this.zoom;
      this.oy -= vy * dt / this.zoom;
      const decay = Math.pow(0.995, dt);
      vx *= decay; vy *= decay;
      this.#clamp();
      this.#scrollRender(now);
      if (Math.hypot(vx, vy) > 0.02) this.momentumRaf = requestAnimationFrame(step);
      else this.momentumRaf = 0;
    };
    this.momentumRaf = requestAnimationFrame(step);
  }

  #stopMomentum() {
    if (this.momentumRaf) cancelAnimationFrame(this.momentumRaf);
    this.momentumRaf = 0;
  }

  /** Trackpad / mouse wheel (useful on a Mac): scroll, or zoom with pinch or Ctrl. */
  #wheel(e) {
    e.preventDefault();
    this.rect = this.root.getBoundingClientRect();
    if (e.ctrlKey) {
      const r = this.rect;
      const px = this.ox + (e.clientX - r.left) / this.zoom, py = this.oy + (e.clientY - r.top) / this.zoom;
      const fit = this.#fit();
      this.zoom = Math.min(Math.max(this.zoom * Math.exp(-e.deltaY / 100), fit), fit * MAX_ZOOM);
      this.ox = px - (e.clientX - r.left) / this.zoom;
      this.oy = py - (e.clientY - r.top) / this.zoom;
    } else {
      this.ox += e.deltaX / this.zoom;
      this.oy += e.deltaY / this.zoom;
    }
    this.#clamp();
    this.requestRender(true);
    if (e.ctrlKey) this.#sharpenSoon();
  }

  // ----- export -----

  /** One page with its ink, as a canvas `scale` × the page size. */
  renderPage(index, scale = 2) { return renderPageImage(this.strokes, this.texts, this.paper, index, scale); }

  inkPages() { return pagesUsed(this.strokes, this.texts); }
}

// ----- saving -----

/** Compact form for storage: no bounds or paths (makeStroke has rounded the numbers). */
export const packStrokes = strokes => strokes.map(({ t, c, w, p }) => ({ t, c, w, p }));
export const unpackStrokes = data => (data ?? []).map(s => makeStroke(s.t, s.c, s.w, s.p));
