// The drawing surface: pages of paper, ink strokes, Pencil drawing, erasing,
// lasso, and finger scrolling/zooming. Same page layout as the iPad app.
//
// Coordinates: strokes are stored in page units (a page is 820 × 1160).
// On screen, a page point (x, y) is at ((x - ox) * zoom, (y - oy) * zoom).

export const PAGE_W = 820, PAGE_H = 1160, GAP = 28, SPACING = 32;
const DESK = '#dbdbdb';
const LINE = '#9ebfe6', MARGIN = '#ed8c8c', GRID = '#d1d1d1', DOT = '#9e9e9e';
const MAX_ZOOM = 5;          // × the zoom that fits the page to the width
const HOLD_MS = 500;         // Pencil held still this long opens the action ring
const HOLD_SLOP = 6;         // screen points the Pencil may move during that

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

export function makeStroke(t, c, w, p) { return { t, c, w, p, b: bounds(p, w) }; }

/** Adds points so none are more than `step` apart (so the eraser can cut anywhere). */
function densify(p, step = 1.5) {
  const out = [p[0], p[1], p[2]];
  for (let i = 3; i < p.length; i += 3) {
    const x0 = out[out.length - 3], y0 = out[out.length - 2], p0 = out[out.length - 1];
    const dx = p[i] - x0, dy = p[i + 1] - y0, d = Math.hypot(dx, dy);
    const n = Math.floor(d / step);
    for (let k = 1; k <= n; k++) {
      const f = k / (n + 1);
      out.push(x0 + dx * f, y0 + dy * f, p0 + (p[i + 2] - p0) * f);
    }
    out.push(p[i], p[i + 1], p[i + 2]);
  }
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
  const q = s.w / 16;
  let prev = null;
  for (let i = 3; i < p.length; i += 3) {
    const w = Math.max(q, Math.round(s.w * widthFactor[s.t]((p[i - 1] + p[i + 2]) / 2) / q) * q);
    let path = byWidth.get(w);
    if (!path) byWidth.set(w, path = new Path2D());
    // Carry on the same line while the width stays the same.
    if (w !== prev) path.moveTo(p[i - 3], p[i - 2]);
    path.lineTo(p[i], p[i + 1]);
    prev = w;
  }
  return [...byWidth];
}

/** The piece of a pen or pencil stroke ending at point index i (a multiple of 3). */
function drawSegment(ctx, s, i) {
  const p = s.p;
  ctx.lineWidth = s.w * widthFactor[s.t]((p[i - 1] + p[i + 2]) / 2);
  ctx.beginPath();
  ctx.moveTo(p[i - 3], p[i - 2]);
  ctx.lineTo(p[i], p[i + 1]);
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
  paper = 'lined';
  pageCount = 2;
  zoom = 1; ox = 0; oy = 0;
  viewW = 0; viewH = 0; dpr = 1;
  undoStack = []; redoStack = [];
  sel = null;        // {set: Set of strokes, box: [x0, y0, x1, y1]}

  constructor(root, { onChange, onRing, onSelection, fingerDraws = false }) {
    this.root = root;
    this.onChange = onChange;
    this.onRing = onRing;
    this.onSelection = onSelection;
    this.fingerDraws = fingerDraws;
    const canvas = () => root.appendChild(document.createElement('canvas'));
    this.base = canvas();   // paper + finished ink
    this.live = canvas();   // the stroke being drawn, eraser circle, lasso, selection
    this.pred = canvas();   // the predicted bit ahead of the Pencil, redrawn every move
    this.touches = new Map();
    this.pen = null;

    root.addEventListener('pointerdown', e => this.#down(e));
    root.addEventListener('pointermove', e => this.#move(e));
    root.addEventListener('pointerup', e => this.#up(e));
    root.addEventListener('pointercancel', e => this.#up(e, true));
    root.addEventListener('wheel', e => this.#wheel(e), { passive: false });
    root.addEventListener('contextmenu', e => e.preventDefault());
    new ResizeObserver(() => this.resize()).observe(root);
  }

  // ----- note & view -----

  setNote(strokes, paper) {
    this.strokes = strokes;
    this.paper = paper;
    this.undoStack = []; this.redoStack = [];
    this.sel = null; this.onSelection?.(null);
    this.pageCount = pagesWithInk(strokes) + 1;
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

  setPaper(paper) { this.paper = paper; this.render(); }

  setTool(changes) {
    Object.assign(this.tool, changes);
    if ('kind' in changes && changes.kind !== 'lasso') this.clearSelection();
  }

  resize() {
    const r = this.root.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const ratio = this.viewW ? this.zoom / this.#fit() : 1;
    this.viewW = r.width; this.viewH = r.height;
    this.dpr = window.devicePixelRatio || 1;
    for (const c of [this.base, this.live, this.pred]) {
      c.width = Math.round(r.width * this.dpr);
      c.height = Math.round(r.height * this.dpr);
    }
    this.zoom = ratio * this.#fit();
    this.#clamp();
    this.render();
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

  /** `scrolled`: only ox/oy changed since the last frame (a pan, not a zoom). */
  requestRender(scrolled = false) {
    this.rafFull ||= !scrolled;
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      const full = this.rafFull; this.rafFull = false;
      full ? this.render() : this.#scrollRender();
    });
  }

  render() {
    if (!this.viewW) return;
    const ctx = this.base.getContext('2d');
    this.#transform(ctx);
    this.#drawScene(ctx, this.#visible());
    this.shown = { ox: this.ox, oy: this.oy, zoom: this.zoom, w: this.base.width, h: this.base.height };
    if (!this.pen) this.#drawSelection();
  }

  /**
   * Scrolling: slides what's already drawn and draws only the strip that came
   * into view, instead of the whole screen every frame.
   */
  #scrollRender() {
    const last = this.shown, c = this.base;
    if (!last || last.zoom !== this.zoom || last.w !== c.width || last.h !== c.height) return this.render();
    const s = this.dpr * this.zoom;
    // Whole device pixels, so the slid image stays sharp. Moving the view by
    // the fraction of a pixel this rounds away is invisible.
    const dx = Math.round((last.ox - this.ox) * s), dy = Math.round((last.oy - this.oy) * s);
    this.ox = last.ox - dx / s; this.oy = last.oy - dy / s;
    if (Math.abs(dx) >= c.width / 2 || Math.abs(dy) >= c.height / 2) return this.render();
    if (dx || dy) {
      const ctx = c.getContext('2d');
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'copy';
      ctx.drawImage(c, dx, dy);
      ctx.restore();
      const v = this.#visible();
      if (dx > 0) this.#renderRect({ x: v.x, y: v.y, w: dx / s, h: v.h });
      if (dx < 0) this.#renderRect({ x: v.x + v.w + dx / s, y: v.y, w: -dx / s, h: v.h });
      if (dy > 0) this.#renderRect({ x: v.x, y: v.y, w: v.w, h: dy / s });
      if (dy < 0) this.#renderRect({ x: v.x, y: v.y + v.h + dy / s, w: v.w, h: -dy / s });
    }
    this.shown = { ...last, ox: this.ox, oy: this.oy };
    if (!this.pen) this.#drawSelection();
  }

  /** Redraws only part of the page (used while erasing). */
  #renderRect(r) {
    const ctx = this.base.getContext('2d');
    ctx.save();
    this.#transform(ctx);
    // Snapped to whole device pixels: a clip edge through the middle of a
    // pixel blends the redraw with the old one there and leaves a faint seam.
    const s = this.dpr * this.zoom, pad = 2 / this.zoom;
    const x0 = Math.floor((r.x - pad - this.ox) * s) / s + this.ox;
    const y0 = Math.floor((r.y - pad - this.oy) * s) / s + this.oy;
    const x1 = Math.ceil((r.x + r.w + pad - this.ox) * s) / s + this.ox;
    const y1 = Math.ceil((r.y + r.h + pad - this.oy) * s) / s + this.oy;
    const area = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    ctx.beginPath(); ctx.rect(area.x, area.y, area.w, area.h); ctx.clip();
    this.#drawScene(ctx, area);
    ctx.restore();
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
    this.pageCount = Math.max(this.pageCount, pagesWithInk(this.strokes) + 1);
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
    // The Pencil wins over any finger gesture (palm rejection).
    this.touches.clear(); this.gesture = null; this.tap = null;
    this.#stopMomentum();
    this.root.setPointerCapture(e.pointerId);
    const pt = this.#point(e);
    this.pen = { id: e.pointerId, sx: e.clientX, sy: e.clientY, before: this.strokes, last: pt, cancelled: false };
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => this.#hold(), HOLD_MS);

    const kind = this.tool.kind;
    if (kind === 'eraser') {
      this.pen.mode = 'erase';
      this.#erase(pt, pt);
      this.#drawEraser(e);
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

  #up(e, cancelled = false) {
    if (this.pen && e.pointerId === this.pen.id) return this.#penUp(cancelled);
    if (this.touches.has(e.pointerId)) return this.#touchUp(e);
  }

  #penMove(e) {
    const pen = this.pen;
    if (this.holdTimer && Math.hypot(e.clientX - pen.sx, e.clientY - pen.sy) > HOLD_SLOP) {
      clearTimeout(this.holdTimer);
      this.holdTimer = 0;
    }
    if (pen.cancelled) return;
    // Every Pencil sample since the last event, not just the newest.
    const events = e.getCoalescedEvents?.();
    const list = events?.length ? events : [e];

    if (pen.mode === 'ink') {
      const s = this.cur;
      const ctx = this.#liveCtx();
      this.#transform(ctx);
      styleFor(ctx, s);
      const minStep = 0.4 / this.zoom;
      for (const ev of list) {
        const pt = this.#point(ev);
        const n = s.p.length;
        if (Math.hypot(pt.x - s.p[n - 3], pt.y - s.p[n - 2]) < minStep) continue;
        s.p.push(pt.x, pt.y, pt.p);
        if (s.t !== 'highlighter') drawSegment(ctx, s, s.p.length - 3);
      }
      ctx.globalAlpha = 1;
      if (s.t === 'highlighter') {
        // Redrawn whole so overlapping pieces don't darken.
        this.#clearLive();
        this.liveDirty = true;
        this.#transform(ctx);
        drawStroke(ctx, s);
      }
      this.#drawPrediction(e);
    } else if (pen.mode === 'erase') {
      for (const ev of list) {
        const pt = this.#point(ev);
        this.#erase(pen.last, pt);
        pen.last = pt;
      }
      this.#drawEraser(e);
    } else if (pen.mode === 'lasso') {
      for (const ev of list) pen.path.push(this.#point(ev));
      this.#drawLasso();
    } else if (pen.mode === 'move') {
      const pt = this.#point(e);
      pen.dx = pt.x - pen.start.x; pen.dy = pt.y - pen.start.y;
      this.#drawMovingSelection(pen.dx, pen.dy);
    }
  }

  /** Draws where the Pencil is predicted to go, so the line keeps up with the tip. */
  #drawPrediction(e) {
    const ctx = this.#liveCtx(this.pred);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.pred.width, this.pred.height);
    const predicted = e.getPredictedEvents?.();
    const s = this.cur;
    if (!predicted?.length || s.t === 'highlighter') return;
    const n = s.p.length;
    const p = [s.p[n - 3], s.p[n - 2], s.p[n - 1]];
    for (const ev of predicted) { const pt = this.#point(ev); p.push(pt.x, pt.y, pt.p); }
    this.#transform(ctx);
    drawStroke(ctx, { ...s, p });
  }

  #penUp(cancelled) {
    clearTimeout(this.holdTimer); this.holdTimer = 0;
    const pen = this.pen;
    this.pen = null;
    if (pen.cancelled || cancelled) {
      this.moving = false;
      if (this.strokes !== pen.before) { this.strokes = pen.before; }
      this.#clearLive();
      this.render();
      return;
    }
    if (pen.mode === 'ink') {
      const s = makeStroke(this.cur.t, this.cur.c, this.cur.w, densify(this.cur.p));
      this.cur = null;
      this.strokes = [...this.strokes, s];
      const ctx = this.base.getContext('2d');
      this.#transform(ctx);
      drawStroke(ctx, s);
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

  /** Pencil held still: undo whatever this touch did and open the action ring. */
  #hold() {
    this.holdTimer = 0;
    const pen = this.pen;
    if (!pen || pen.cancelled) return;
    pen.cancelled = true;
    this.moving = false;
    if (this.strokes !== pen.before) this.strokes = pen.before;
    this.cur = null;
    this.#clearLive();
    this.render();
    this.onRing?.(pen.sx, pen.sy);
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
      const reach = r + s.w * (s.t === 'highlighter' ? 0.5 : 0.3);
      const pieces = pixel ? this.#cut(s, a, b, reach) : (this.#hits(s, a, b, reach) ? [] : null);
      if (!pieces) { out?.push(s); continue; }
      out ??= strokes.slice(0, i);
      out.push(...pieces);
      dirty = union(dirty, rectOf(s.b));
    }
    if (out) {
      this.strokes = out;
      this.#renderRect(dirty);
    }
  }

  #hits(s, a, b, reach) {
    const p = s.p;
    for (let i = 0; i < p.length; i += 3) if (distToSegment(p[i], p[i + 1], a, b) < reach) return true;
    return false;
  }

  /** The parts of a stroke left after erasing along a → b; null if untouched. */
  #cut(s, a, b, reach) {
    const p = s.p;
    const runs = [];
    let run = [], hit = false;
    for (let i = 0; i < p.length; i += 3) {
      if (distToSegment(p[i], p[i + 1], a, b) < reach) {
        hit = true;
        if (run.length) { runs.push(run); run = []; }
      } else {
        run.push(p[i], p[i + 1], p[i + 2]);
      }
    }
    if (!hit) return null;
    if (run.length) runs.push(run);
    return runs.filter(q => q.length >= 6).map(q => makeStroke(s.t, s.c, s.w, q));
  }

  #drawEraser(e) {
    const ctx = this.#liveCtx();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.viewW, this.viewH);
    const r = this.tool.eraserMode === 'pixel' ? this.tool.eraserWidth / 2 : 6;
    ctx.beginPath();
    ctx.arc(e.clientX - this.rect.left, e.clientY - this.rect.top, r, 0, Math.PI * 2);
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
    if (this.pen) return; // palm resting while the Pencil draws
    this.root.setPointerCapture(e.pointerId);
    this.#stopMomentum();
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
    if (this.touches.size === 1) {
      this.#startPan();
    } else if (this.touches.size === 2) {
      this.tap = { t: performance.now(), moved: false, mid: this.#mid() };
      this.#startPinch();
    } else {
      this.tap = null;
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
      gap: 8,   // how far behind the finger to draw; see #touchMove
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
      const h = g.hist, at = now - g.gap;
      let x = h[h.length - 1].x, y = h[h.length - 1].y;
      for (let i = h.length - 1; i > 0; i--) {
        if (h[i - 1].t <= at && at < h[i].t) {
          const f = (at - h[i - 1].t) / (h[i].t - h[i - 1].t);
          x = h[i - 1].x + (h[i].x - h[i - 1].x) * f;
          y = h[i - 1].y + (h[i].y - h[i - 1].y) * f;
          break;
        }
        if (h[i - 1].t > at && i === 1) { x = h[0].x; y = h[0].y; }
      }
      this.ox = g.ox0 - (x - g.x0) / this.zoom;
      this.oy = g.oy0 - (y - g.y0) / this.zoom;
      this.#clamp();
      this.#scrollRender();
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
    t.x = e.clientX; t.y = e.clientY;
    if (this.tap && Math.hypot(t.x - t.sx, t.y - t.sy) > 10) this.tap.moved = true;
    const g = this.gesture;
    if (!g) return;
    if (g.type === 'pan') {
      const now = performance.now(), last = g.hist[g.hist.length - 1];
      g.hist.push({ t: now, x: t.x, y: t.y });
      // Trail by the longest recent gap between samples (at most 2 frames at 60 Hz),
      // so there's nearly always a sample on either side of the moment shown.
      let gap = 4;
      for (let i = 1; i < g.hist.length; i++) gap = Math.max(gap, g.hist[i].t - g.hist[i - 1].t);
      g.gap = Math.min(gap, 34);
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
    this.requestRender();
  }

  #touchUp(e) {
    const tap = this.tap;
    if (tap && this.touches.size === 2) tap.mid = this.#mid();
    this.touches.delete(e.pointerId);
    if (this.touches.size === 1) {
      this.#startPan();          // keep scrolling with the remaining finger
      return;
    }
    if (this.touches.size > 0) return;
    const g = this.gesture;
    this.gesture = null;
    this.tap = null;
    if (tap && !tap.moved && performance.now() - tap.t < 350) {
      this.onRing?.(tap.mid.x, tap.mid.y);
      return;
    }
    if (g?.type === 'pan') {
      const last = g.hist[g.hist.length - 1];
      const first = g.hist.find(h => last.t - h.t < 100) ?? g.hist[0];
      const dt = last.t - first.t;
      if (dt > 0 && performance.now() - last.t < 60) {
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
      this.#scrollRender();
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
    this.requestRender(!e.ctrlKey);
  }

  // ----- export -----

  /** One page with its ink, as a canvas `scale` × the page size. */
  renderPage(index, scale = 2) {
    const c = document.createElement('canvas');
    c.width = PAGE_W * scale; c.height = PAGE_H * scale;
    const ctx = c.getContext('2d');
    ctx.scale(scale, scale);
    drawPage(ctx, this.paper);
    const top = pageTop(index);
    ctx.translate(0, -top);
    const r = { x: 0, y: top, w: PAGE_W, h: PAGE_H };
    ctx.save();
    ctx.beginPath(); ctx.rect(0, top, PAGE_W, PAGE_H); ctx.clip();
    for (const s of this.strokes) if (overlaps(s.b, r)) drawStroke(ctx, s);
    ctx.restore();
    return c;
  }

  inkPages() { return pagesWithInk(this.strokes); }
}

// ----- saving -----

/** Compact form for storage: rounded numbers, no bounds. */
export const packStrokes = strokes => strokes.map(s => ({
  t: s.t, c: s.c, w: s.w, p: s.p.map(v => Math.round(v * 100) / 100),
}));
export const unpackStrokes = data => (data ?? []).map(s => makeStroke(s.t, s.c, s.w, s.p));
