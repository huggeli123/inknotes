/**
 * Guesses where the Pencil is heading, to draw the line ahead of the newest
 * sample and hide some of the delay before the screen shows it.
 *
 * Handwriting turns sharply and keeps stopping (the tops of n and m, the
 * point of a v), and a wrong guess shows as a flicking tail. So the guess:
 *  - follows the curve (fits speed and acceleration, not just a straight line),
 *  - stops early when the Pencil is slowing down to a stop or a turn,
 *  - shrinks to nothing when the Pencil is slow (turns happen at low speed),
 *  - never reaches more than a few points ahead.
 *
 * hist: recent samples [{x, y, t}] (oldest first), t in ms.
 * ms: how far ahead in time. scale: screen points per unit of x and y.
 * Returns the points to add after the newest sample: [[x, y], ...].
 */
export function predictAhead(hist, ms, scale = 1) {
  const last = hist[hist.length - 1];
  if (!last || ms <= 0) return [];
  // Samples from the last 30 ms, relative to the newest one.
  const pts = [];
  for (let i = hist.length - 2; i >= 0; i--) {
    const q = hist[i], tau = q.t - last.t;
    if (tau < -30) break;
    if (tau < 0) pts.push([tau, (q.x - last.x) * scale, (q.y - last.y) * scale]);
  }
  if (pts.length < 3) return [];

  // Least squares, through the newest sample: d(τ) = v τ + ½ a τ², newer samples weigh more.
  let s22 = 0, s23 = 0, s33 = 0, bx2 = 0, bx3 = 0, by2 = 0, by3 = 0;
  for (const [tau, dx, dy] of pts) {
    const w = Math.exp(tau / 12), f2 = tau, f3 = 0.5 * tau * tau;
    s22 += w * f2 * f2; s23 += w * f2 * f3; s33 += w * f3 * f3;
    bx2 += w * f2 * dx; bx3 += w * f3 * dx; by2 += w * f2 * dy; by3 += w * f3 * dy;
  }
  const det = s22 * s33 - s23 * s23;
  if (!(Math.abs(det) > 1e-9)) return [];
  const vx = (bx2 * s33 - bx3 * s23) / det, vy = (by2 * s33 - by3 * s23) / det;
  const ax = (s22 * bx3 - s23 * bx2) / det, ay = (s22 * by3 - s23 * by2) / det;

  const speed = Math.hypot(vx, vy);               // screen points per ms
  // Slow means about to stop or turn: no guess. Full guess from 0.35 pt/ms up.
  const sure = Math.min(1, Math.max(0, (speed - 0.1) / 0.25));
  if (sure <= 0) return [];
  let T = ms * sure * sure;
  // Slowing down along the way it's going: stop the guess where it would stop.
  const along = (ax * vx + ay * vy) / speed;
  if (along < 0) T = Math.min(T, 0.4 * speed / -along);

  const out = [];
  let px = 0, py = 0, run = 0;
  const MAX = 14;                                  // screen points ahead, at most
  for (const f of [0.34, 0.67, 1]) {
    const t = T * f;
    const x = vx * t + 0.5 * ax * t * t, y = vy * t + 0.5 * ay * t * t;
    run += Math.hypot(x - px, y - py);
    if (run > MAX) break;
    out.push([last.x + x / scale, last.y + y / scale]);
    px = x; py = y;
  }
  return out;
}
