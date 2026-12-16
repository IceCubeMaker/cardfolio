/**
 * Card finder based on straight edges (pure, no DOM — unit-testable).
 *
 * The silhouette locator in locate.ts merges the card with the hand holding
 * it and with textured backgrounds (blankets, carpets), then gives up — and
 * the artwork matcher sees the wrong pixels. Card edges are the only long,
 * straight, mutually perpendicular edges in a typical scan frame, so this
 * finds them directly:
 *
 *   1. Sobel gradients; keep the strongest edge pixels.
 *   2. For each small tilt angle, a Hough-style vote for near-vertical lines
 *      (x = x0 + y·tan a) and the perpendicular near-horizontal lines
 *      (y = y0 − x·tan a).
 *   3. Combine the strongest left/right and top/bottom lines into rectangles
 *      of card aspect (63 × 88 mm), then verify each candidate by how much of
 *      its four *sides* (not whole lines) actually carry an edge. Fingers
 *      over one side only cost that side's coverage.
 *
 * Works on the same ~192 px grey image locate.ts already builds, a few ms.
 */

export interface RectPoint {
  x: number;
  y: number;
}

export interface CardRect {
  /** TL, TR, BR, BL in the input's pixel coordinates. */
  points: RectPoint[];
  /** 0..1 — mean edge coverage of the four sides (size-weighted). */
  score: number;
  /** Tilt in degrees. */
  angle: number;
}

const CARD_ASPECT = 63 / 88;
const ANGLES: number[] = [];
for (let d = -45; d <= 45; d += 2) ANGLES.push(d);

interface Grad {
  gx: Float32Array;
  gy: Float32Array;
  mag: Float32Array;
  thr: number;
}

function gradients(gray: ArrayLike<number>, w: number, h: number): Grad {
  const n = w * h;
  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  const mag = new Float32Array(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const a = gray[i - w - 1];
      const b = gray[i - w];
      const c = gray[i - w + 1];
      const d = gray[i - 1];
      const f = gray[i + 1];
      const g = gray[i + w - 1];
      const hh = gray[i + w];
      const k = gray[i + w + 1];
      const sx = c + 2 * f + k - (a + 2 * d + g);
      const sy = g + 2 * hh + k - (a + 2 * b + c);
      gx[i] = sx;
      gy[i] = sy;
      mag[i] = Math.hypot(sx, sy);
    }
  }
  // Threshold: the strongest ~18% of pixels, but never below a small floor
  // (a flat frame has no card edges at all).
  const sample: number[] = [];
  for (let i = 0; i < n; i += 3) sample.push(mag[i]);
  sample.sort((p, q) => p - q);
  const thr = Math.max(24, sample[Math.floor(sample.length * 0.82)] ?? 24);
  return { gx, gy, mag, thr };
}

/** Local maxima of a 1-D accumulator, strongest first. */
function peaks(acc: Float32Array, count: number, minGap: number): number[] {
  const sm = new Float32Array(acc.length);
  for (let i = 1; i < acc.length - 1; i++)
    sm[i] = acc[i - 1] + 2 * acc[i] + acc[i + 1];
  const cand: number[] = [];
  for (let i = 1; i < sm.length - 1; i++)
    if (sm[i] > 0 && sm[i] >= sm[i - 1] && sm[i] >= sm[i + 1]) cand.push(i);
  cand.sort((p, q) => sm[q] - sm[p]);
  const out: number[] = [];
  for (const i of cand) {
    if (out.every((j) => Math.abs(j - i) >= minGap)) out.push(i);
    if (out.length >= count) break;
  }
  return out;
}

/**
 * Fraction of a segment that carries an edge of the right orientation
 * (vertical sides need horizontal gradient and vice versa), searching
 * ±2 px across the side.
 */
function coverage(
  g: Grad,
  w: number,
  h: number,
  p: RectPoint,
  q: RectPoint,
  vertical: boolean,
): number {
  const len = Math.hypot(q.x - p.x, q.y - p.y);
  const steps = Math.max(8, Math.min(60, Math.round(len / 2)));
  let hit = 0;
  let total = 0;
  for (let s = 1; s < steps; s++) {
    const t = s / steps;
    const cx = p.x + (q.x - p.x) * t;
    const cy = p.y + (q.y - p.y) * t;
    total++;
    for (let o = -2; o <= 2; o++) {
      const x = Math.round(vertical ? cx + o : cx);
      const y = Math.round(vertical ? cy : cy + o);
      if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
      const i = y * w + x;
      if (g.mag[i] < g.thr * 0.6) continue;
      const ax = Math.abs(g.gx[i]);
      const ay = Math.abs(g.gy[i]);
      if (vertical ? ax > ay * 0.8 : ay > ax * 0.8) {
        hit++;
        break;
      }
    }
  }
  return total ? hit / total : 0;
}

/**
 * Fraction of a thin strip just inside one side that is smooth. Every card
 * has a plain border there; the artwork window, text box and other inner
 * rectangles have busy picture or text right inside their edge instead.
 */
function smoothInside(
  g: Grad,
  w: number,
  h: number,
  p: RectPoint,
  q: RectPoint,
  inward: RectPoint,
): number {
  let smooth = 0;
  let total = 0;
  for (let s = 2; s < 18; s++) {
    const t = s / 20;
    const x = Math.round(p.x + (q.x - p.x) * t + inward.x);
    const y = Math.round(p.y + (q.y - p.y) * t + inward.y);
    if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
    total++;
    if (g.mag[y * w + x] < g.thr * 0.7) smooth++;
  }
  return total ? smooth / total : 0;
}

/**
 * How consistently one side is a *step* (inside differs from outside with
 * the same sign all along it). A card edge is; texture and noise produce
 * edges of random polarity that only look like lines to the vote above.
 */
function stepConsistency(
  gray: ArrayLike<number>,
  w: number,
  h: number,
  p: RectPoint,
  q: RectPoint,
  inward: RectPoint,
): number {
  const n = Math.hypot(inward.x, inward.y) || 1;
  const ix = (inward.x / n) * 2.5;
  const iy = (inward.y / n) * 2.5;
  let pos = 0;
  let neg = 0;
  let total = 0;
  for (let s = 1; s < 24; s++) {
    const t = s / 24;
    const x = p.x + (q.x - p.x) * t;
    const y = p.y + (q.y - p.y) * t;
    const ax = Math.round(x + ix);
    const ay = Math.round(y + iy);
    const bx = Math.round(x - ix);
    const by = Math.round(y - iy);
    if (bx < 0 || by < 0 || bx >= w || by >= h) continue;
    if (ax < 0 || ay < 0 || ax >= w || ay >= h) continue;
    total++;
    const diff = gray[ay * w + ax] - gray[by * w + bx];
    if (diff > 12) pos++;
    else if (diff < -12) neg++;
  }
  return total ? Math.max(pos, neg) / total : 0;
}

export interface RectfindDebug {
  onReject?: (stage: string, info: Record<string, number>) => void;
}

export function findCardRect(
  gray: ArrayLike<number>,
  w: number,
  h: number,
  debug?: RectfindDebug,
): CardRect | null {
  const fails = {
    aspect: 0,
    share: 0,
    center: 0,
    outside: 0,
    coverage: 0,
    step: 0,
    score: 0,
  };
  let bestScoreSeen = 0;
  if (w < 24 || h < 24) return null;
  const g = gradients(gray, w, h);

  // Edge pixels split by orientation once; every angle reuses the lists.
  const vx: number[] = [];
  const vy: number[] = [];
  const vm: number[] = [];
  const hx: number[] = [];
  const hy: number[] = [];
  const hm: number[] = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const m = g.mag[i];
      if (m < g.thr) continue;
      const ax = Math.abs(g.gx[i]);
      const ay = Math.abs(g.gy[i]);
      if (ax > ay * 1.2) {
        vx.push(x);
        vy.push(y);
        vm.push(m);
      } else if (ay > ax * 1.2) {
        hx.push(x);
        hy.push(y);
        hm.push(m);
      }
    }
  }
  if (vx.length < 20 || hx.length < 20) return null;

  const pad = Math.ceil(Math.max(w, h) * 0.4);
  let best: CardRect | null = null;
  let bestRank = -Infinity;
  const cx0 = w / 2;
  const cy0 = h / 2;

  for (const deg of ANGLES) {
    const t = Math.tan((deg * Math.PI) / 180);
    const cos = Math.cos((deg * Math.PI) / 180);
    const V = new Float32Array(w + 2 * pad);
    const H = new Float32Array(h + 2 * pad);
    for (let k = 0; k < vx.length; k++) {
      const x0 = Math.round(vx[k] - vy[k] * t) + pad;
      if (x0 >= 0 && x0 < V.length) V[x0] += vm[k];
    }
    for (let k = 0; k < hx.length; k++) {
      const y0 = Math.round(hy[k] + hx[k] * t) + pad;
      if (y0 >= 0 && y0 < H.length) H[y0] += hm[k];
    }
    const vp = peaks(V, 7, 3).map((i) => i - pad);
    const hp = peaks(H, 7, 3).map((i) => i - pad);

    const corner = (x0: number, y0: number): RectPoint => {
      // x = x0 + y·t and y = y0 − x·t
      const x = (x0 + y0 * t) / (1 + t * t);
      return { x, y: y0 - x * t };
    };

    for (let a = 0; a < vp.length; a++) {
      for (let b = 0; b < vp.length; b++) {
        const L = vp[a];
        const R = vp[b];
        if (R - L < w * 0.25) continue;
        const width = (R - L) * cos;
        for (let c = 0; c < hp.length; c++) {
          for (let d = 0; d < hp.length; d++) {
            const T = hp[c];
            const B = hp[d];
            if (B - T < h * 0.25) continue;
            const height = (B - T) * cos;
            const aspect = width / height;
            if (aspect < CARD_ASPECT * 0.85 || aspect > CARD_ASPECT * 1.15) {
              fails.aspect++;
              continue;
            }
            const share = (width * height) / (w * h);
            if (share < 0.1 || share > 1.05) {
              fails.share++;
              continue;
            }
            const tl = corner(L, T);
            const tr = corner(R, T);
            const br = corner(R, B);
            const bl = corner(L, B);
            const mx = (tl.x + br.x) / 2;
            const my = (tl.y + br.y) / 2;
            if (
              Math.abs(mx - cx0) > w * 0.25 ||
              Math.abs(my - cy0) > h * 0.25
            ) {
              fails.center++;
              continue;
            }
            // Mostly inside the frame (a corner may poke out a little).
            const out = [tl, tr, br, bl].filter(
              (p) =>
                p.x < -w * 0.08 ||
                p.y < -h * 0.08 ||
                p.x > w * 1.08 ||
                p.y > h * 1.08,
            ).length;
            if (out > 0) {
              fails.outside++;
              continue;
            }
            const sides = [
              coverage(g, w, h, tl, bl, true),
              coverage(g, w, h, tr, br, true),
              coverage(g, w, h, tl, tr, false),
              coverage(g, w, h, bl, br, false),
            ];
            const sorted = [...sides].sort((p, q) => p - q);
            // One side may be hidden by fingers; the other three must hold.
            if (sorted[1] < 0.35) {
              fails.coverage++;
              continue;
            }
            // Unit vectors pointing into the card across each side.
            const inset = Math.max(2, Math.round(0.035 * width));
            const ux = {
              x: cos * inset,
              y: -Math.sin((deg * Math.PI) / 180) * inset,
            };
            const uy = {
              x: Math.sin((deg * Math.PI) / 180) * inset,
              y: cos * inset,
            };
            const neg = (v: RectPoint) => ({ x: -v.x, y: -v.y });
            const smooth =
              (smoothInside(g, w, h, tl, bl, ux) +
                smoothInside(g, w, h, tr, br, neg(ux)) +
                smoothInside(g, w, h, tl, tr, uy) +
                smoothInside(g, w, h, bl, br, neg(uy))) /
              4;
            const steps = [
              stepConsistency(gray, w, h, tl, bl, ux),
              stepConsistency(gray, w, h, tr, br, neg(ux)),
              stepConsistency(gray, w, h, tl, tr, uy),
              stepConsistency(gray, w, h, bl, br, neg(uy)),
            ].sort((p, q) => q - p);
            const stepScore = (steps[0] + steps[1] + steps[2]) / 3;
            if (stepScore < 0.55) {
              fails.step++;
              continue;
            }
            const edgeScore =
              0.25 * (sorted[0] + sorted[1] + sorted[2] + sorted[3]);
            const score = 0.45 * edgeScore + 0.25 * smooth + 0.3 * stepScore;
            // Inner rectangles (artwork window, text box, inner border) can
            // be just as well-edged as the card itself; the card is the
            // largest well-supported one.
            bestScoreSeen = Math.max(bestScoreSeen, score);
            if (score < 0.55) {
              fails.score++;
              continue;
            }
            const rank = score * (0.4 + Math.min(1, share));
            if (rank > bestRank) {
              bestRank = rank;
              best = { points: [tl, tr, br, bl], score, angle: deg };
            }
          }
        }
      }
    }
  }
  if (!best) debug?.onReject?.("all-gates", { ...fails, bestScoreSeen });
  return best;
}
