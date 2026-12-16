/**
 * Card localisation + perspective correction (no model download).
 *
 * Reliable card scanners find the card and straighten it before matching.
 * Matching a tilted, partly cropped rectangle against upright reference
 * scans is what made recognition unreliable here. This module finds the
 * four corners of the card-like region in a frame and warps it to an
 * upright, card-aspect canvas.
 *
 * Method (classical CV on a downscaled frame):
 *   1. edge magnitude (Sobel), thresholded relative to the strongest edges
 *   2. morphological closing + hole filling -> solid card silhouette
 *   3. largest region; its corners from row/column extents
 *   4. perspective warp (homography, inverse-mapped per output pixel)
 */

import { findCardRect } from "./rectfind";

export interface Point {
  x: number;
  y: number;
}

export interface Quad {
  /** Pixels in the source image, ordered TL, TR, BR, BL. */
  points: Point[];
  /** 0..1 confidence that this is a whole card. */
  score: number;
}

export interface LocateOptions {
  /** Minimum share of the image the card silhouette must cover. */
  minArea?: number;
  /** Maximum share; a region covering nearly everything is not a card in a scene. */
  maxArea?: number;
  /** Debug hook: called with the rejection stage (tests/diagnostics). */
  onReject?: (stage: string, info: Record<string, number>) => void;
}

const WORK = 192; // longest working side; keeps this at a few milliseconds

function toGray(data: Uint8ClampedArray): Float32Array {
  const gray = new Float32Array(data.length / 4);
  for (let i = 0, j = 0; i < data.length; i += 4, j++) {
    gray[j] = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
  }
  return gray;
}

function edges(gray: Float32Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  let max = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx =
        gray[i - w + 1] +
        2 * gray[i + 1] +
        gray[i + w + 1] -
        (gray[i - w - 1] + 2 * gray[i - 1] + gray[i + w - 1]);
      const gy =
        gray[i + w - 1] +
        2 * gray[i + w] +
        gray[i + w + 1] -
        (gray[i - w - 1] + 2 * gray[i - w] + gray[i - w + 1]);
      const m = gx * gx + gy * gy;
      if (m > max) max = m;
      out[i] = m > 255 * 255 ? 255 : Math.sqrt(m);
    }
  }
  const cut = Math.max(60, Math.sqrt(max) * 0.2);
  for (let i = 0; i < out.length; i++) out[i] = out[i] > cut ? 1 : 0;
  return out;
}

/** Flood the background from the border; everything not reached is inside. */
function fillHoles(bin: Uint8Array, w: number, h: number): Uint8Array {
  const outside = new Uint8Array(w * h);
  const stack: number[] = [];
  const push = (i: number) => {
    if (!bin[i] && !outside[i]) {
      outside[i] = 1;
      stack.push(i);
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + w - 1);
  }
  while (stack.length) {
    const i = stack.pop() as number;
    const x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < w * (h - 1)) push(i + w);
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = bin[i] || !outside[i] ? 1 : 0;
  return out;
}

/** Closes gaps along an outline by dilating with a disc of radius r. */
function dilate(bin: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const out = new Uint8Array(w * h);
  const r2 = r * r;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!bin[y * w + x]) continue;
      for (let dy = -r; dy <= r; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        const span = Math.floor(Math.sqrt(r2 - dy * dy));
        for (let dx = -span; dx <= span; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < w) out[yy * w + xx] = 1;
        }
      }
    }
  }
  return out;
}

/**
 * Largest connected region of the mask. Returns its area and, for each
 * row, the left/right extent (used to derive corners).
 */
function largestRegion(
  mask: Uint8Array,
  w: number,
  h: number,
): { area: number; rowMin: Int32Array; rowMax: Int32Array } | null {
  const seen = new Uint8Array(w * h);
  const rowMin = new Int32Array(h).fill(-1);
  const rowMax = new Int32Array(h).fill(-1);
  let best: { area: number; rowMin: Int32Array; rowMax: Int32Array } | null =
    null;
  const stack: number[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    const rMin = new Int32Array(h).fill(-1);
    const rMax = new Int32Array(h).fill(-1);
    let area = 0;
    while (stack.length) {
      const i = stack.pop() as number;
      const x = i % w;
      const y = (i - x) / w;
      area++;
      if (rMin[y] < 0 || x < rMin[y]) rMin[y] = x;
      if (x > rMax[y]) rMax[y] = x;
      if (x > 0 && mask[i - 1] && !seen[i - 1]) {
        seen[i - 1] = 1;
        stack.push(i - 1);
      }
      if (x < w - 1 && mask[i + 1] && !seen[i + 1]) {
        seen[i + 1] = 1;
        stack.push(i + 1);
      }
      if (y > 0 && mask[i - w] && !seen[i - w]) {
        seen[i - w] = 1;
        stack.push(i - w);
      }
      if (y < h - 1 && mask[i + w] && !seen[i + w]) {
        seen[i + w] = 1;
        stack.push(i + w);
      }
    }
    if (!best || area > best.area) best = { area, rowMin: rMin, rowMax: rMax };
  }
  void rowMin;
  void rowMax;
  return best;
}

function polygonArea(p: Point[]): number {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const q = p[(i + 1) % p.length];
    a += p[i].x * q.y - q.x * p[i].y;
  }
  return Math.abs(a) / 2;
}

function dist(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}


/**
 * Finds the card in a canvas. Returns null when no card-like region is
 * found, in which case callers fall back to the guide crop.
 */
export function locateCard(
  canvas: HTMLCanvasElement,
  opts: LocateOptions = {},
): Quad | null {
  const minArea = opts.minArea ?? 0.2;
  const maxArea = opts.maxArea ?? 0.96;
  try {
    const sw = canvas.width;
    const sh = canvas.height;
    if (sw < 16 || sh < 16) return null;
    const scale = WORK / Math.max(sw, sh);
    const w = Math.max(16, Math.round(sw * scale));
    const h = Math.max(16, Math.round(sh * scale));
    const small = document.createElement("canvas");
    small.width = w;
    small.height = h;
    const ctx = small.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, w, h);
    const gray = toGray(ctx.getImageData(0, 0, w, h).data);

    // Lift dim frames so their edges still register.
    let mean = 0;
    for (const v of gray) mean += v;
    mean /= gray.length;
    if (mean < 110) {
      const gain = Math.min(3.2, 120 / Math.max(30, mean));
      for (let i = 0; i < gray.length; i++) {
        gray[i] = Math.min(255, gray[i] * gain);
      }
    }

    // Straight-edge finder first: it survives the hand holding the card and
    // textured backgrounds, which merge into the silhouette below.
    const rect = findCardRect(gray, w, h, {
      onReject: (stage, info) => opts.onReject?.(`rectfind:${stage}`, info),
    });
    if (rect && rect.score >= 0.6) {
      const kx = sw / w;
      const ky = sh / h;
      return {
        points: rect.points.map((p) => ({
          x: Math.max(0, Math.min(sw, p.x * kx)),
          y: Math.max(0, Math.min(sh, p.y * ky)),
        })),
        score: rect.score,
      };
    }
    opts.onReject?.("rect", { score: rect?.score ?? 0 });

    const solid = fillHoles(dilate(edges(gray, w, h), w, h, 3), w, h);
    const region = largestRegion(solid, w, h);
    if (!region) {
      opts.onReject?.("no-region", {});
      return null;
    }

    const { area, rowMin, rowMax } = region;
    const share = area / (w * h);
    if (share < minArea || share > maxArea) {
      opts.onReject?.("share", { share });
      return null;
    }

    // A silhouette that runs along the frame edges is usually the hand /
    // arm holding the card, not the card itself — warping that produces
    // rotated garbage. Let the raw crop handle those frames.
    {
      let regionRows = 0;
      let sideTouchRows = 0;
      for (let y = 0; y < h; y++) {
        if (rowMin[y] < 0) continue;
        regionRows++;
        if (rowMin[y] === 0 || rowMax[y] === w - 1) sideTouchRows++;
      }
      const touchesTopBottom = rowMin[0] >= 0 || rowMin[h - 1] >= 0;
      if (touchesTopBottom || sideTouchRows > regionRows * 0.6) {
        opts.onReject?.("border", { sideTouchRows, regionRows });
        return null;
      }
    }

    // Corners by sum/difference extremes over the region's row extents:
    // TL minimises x+y, BR maximises x+y, TR maximises x-y, BL minimises x-y.
    // Row extents (not raw pixels) keep single-pixel spikes from winning.
    let tl = { x: 0, y: 0 };
    let tr = { x: 0, y: 0 };
    let br = { x: 0, y: 0 };
    let bl = { x: 0, y: 0 };
    let minSum = Infinity;
    let maxSum = -Infinity;
    let maxDiff = -Infinity;
    let minDiff = Infinity;
    let seenRow = false;
    for (let y = 0; y < h; y++) {
      if (rowMin[y] < 0) continue;
      seenRow = true;
      for (const p of [
        { x: rowMin[y], y },
        { x: rowMax[y], y },
      ]) {
        const s = p.x + p.y;
        const d = p.x - p.y;
        if (s < minSum) {
          minSum = s;
          tl = p;
        }
        if (s > maxSum) {
          maxSum = s;
          br = p;
        }
        if (d > maxDiff) {
          maxDiff = d;
          tr = p;
        }
        if (d < minDiff) {
          minDiff = d;
          bl = p;
        }
      }
    }
    if (!seenRow) {
      opts.onReject?.("no-rows", {});
      return null;
    }

    const sx = sw / w;
    const sy = sh / h;
    const P = (x: number, y: number): Point => ({ x: x * sx, y: y * sy });
    let points: Point[] = [
      P(tl.x, tl.y),
      P(tr.x, tr.y),
      P(br.x, br.y),
      P(bl.x, bl.y),
    ];

    // Landscape quad means the card is sideways: rotate the corner order
    // so the long side is vertical (points stay in perimeter order).
    if (dist(points[0], points[1]) > dist(points[0], points[3]) * 1.15) {
      points = [points[1], points[2], points[3], points[0]];
    }

    // The extreme-point polygon must closely match the solid region;
    // a leg/shirt silhouette produces a polygon far from rectangular
    // or far larger than the region itself.
    const fillRatio = polygonArea(points) / Math.max(1, area * sx * sy);
    if (fillRatio < 0.72 || fillRatio > 1.2) {
      opts.onReject?.("shape", { fillRatio });
      return null;
    }

    // NOTE: no axis-aligned-fill ("rectangularity") gate — a card rotated
    // 30deg legitimately fills only ~55% of its bounding box, which is
    // precisely the case the warp exists for. fillRatio + share above
    // already guard the silhouette shape.
    const longSide = Math.max(
      dist(points[0], points[1]),
      dist(points[0], points[3]),
    );
    const shortSide = Math.min(
      dist(points[0], points[1]),
      dist(points[0], points[3]),
    );
    const ratio = longSide / Math.max(1, shortSide);
    if (ratio < 1.02) {
      opts.onReject?.("shape", { ratio });
      return null;
    }

    const score = Math.max(0, Math.min(1, fillRatio));
    return { points, score };
  } catch {
    return null;
  }
}

/**
 * How far the quad deviates from its axis-aligned bounding rectangle
 * (0 = already upright, ~0.3 = strongly tilted). Used to skip the warp
 * when the card is already straight.
 */
export function quadSkew(quad: Quad): number {
  const p = quad.points;
  const x0 = Math.min(p[0].x, p[3].x);
  const x1 = Math.max(p[1].x, p[2].x);
  const y0 = Math.min(p[0].y, p[1].y);
  const y1 = Math.max(p[2].y, p[3].y);
  const rect = [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ];
  const span = Math.max(1, x1 - x0, y1 - y0);
  let maxDev = 0;
  for (let i = 0; i < 4; i++) {
    maxDev = Math.max(maxDev, dist(p[i], rect[i]) / span);
  }
  return maxDev;
}

/** Solves H mapping src -> dst (both 4 points) as 8 unknowns, h33 = 1. */
export function homography(src: Point[], dst: Point[]): number[] | null {
  const n = 8;
  const M: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    M.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    M.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-9) return null;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    [b[col], b[pivot]] = [b[pivot], b[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c < n; c++) M[r][c] -= f * M[col][c];
      b[r] -= f * b[col];
    }
  }
  return M.map((row, i) => b[i] / row[i]);
}

/** Inverts a 3x3 matrix given as a flat row-major array of 9. */
export function invert3(m: number[]): number[] | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-12) return null;
  const k = 1 / det;
  return [
    (e * i - f * h) * k,
    (c * h - b * i) * k,
    (b * f - c * e) * k,
    (f * g - d * i) * k,
    (a * i - c * g) * k,
    (c * d - a * f) * k,
    (d * h - e * g) * k,
    (b * g - a * h) * k,
    (a * e - b * d) * k,
  ];
}

/**
 * Warps the quadrilateral in `source` to an upright card canvas by
 * inverse-mapping every output pixel through the homography (bilinear).
 * Returns null on degenerate geometry.
 */
export async function warpQuad(
  source: CanvasImageSource & { width: number; height: number },
  quad: Quad,
  outWidth = 630,
  outHeight = 880,
): Promise<HTMLCanvasElement | null> {
  try {
    const sw = source.width;
    const sh = source.height;
    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = sw;
    srcCanvas.height = sh;
    const sctx = srcCanvas.getContext("2d", { willReadFrequently: true });
    if (!sctx) return null;
    sctx.drawImage(source, 0, 0);
    const srcData = sctx.getImageData(0, 0, sw, sh).data;

    const dst: Point[] = [
      { x: 0, y: 0 },
      { x: outWidth, y: 0 },
      { x: outWidth, y: outHeight },
      { x: 0, y: outHeight },
    ];
    const fwd = homography(dst, quad.points);
    if (!fwd) return null;

    const out = document.createElement("canvas");
    out.width = outWidth;
    out.height = outHeight;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    const image = ctx.createImageData(outWidth, outHeight);
    const px = image.data;
    // Inlined homography (no per-pixel allocation): the warp runs on every
    // captured frame, so this loop is hot.
    const [h0, h1, h2, h3, h4, h5, h6, h7] = fwd;
    for (let y = 0; y < outHeight; y++) {
      // Yield periodically so touch input stays responsive during warps.
      if (y > 0 && y % 88 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      for (let x = 0; x < outWidth; x++) {
        const wgt = h6 * x + h7 * y + 1;
        const sx = (h0 * x + h1 * y + h2) / wgt;
        const sy = (h3 * x + h4 * y + h5) / wgt;
        if (sx < 0 || sy < 0 || sx >= sw - 1 || sy >= sh - 1) continue;
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const fx = sx - x0;
        const fy = sy - y0;
        const i00 = (y0 * sw + x0) * 4;
        const i10 = i00 + 4;
        const i01 = i00 + sw * 4;
        const i11 = i01 + 4;
        const o = (y * outWidth + x) * 4;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        px[o] =
          srcData[i00] * w00 +
          srcData[i10] * w10 +
          srcData[i01] * w01 +
          srcData[i11] * w11;
        px[o + 1] =
          srcData[i00 + 1] * w00 +
          srcData[i10 + 1] * w10 +
          srcData[i01 + 1] * w01 +
          srcData[i11 + 1] * w11;
        px[o + 2] =
          srcData[i00 + 2] * w00 +
          srcData[i10 + 2] * w10 +
          srcData[i01 + 2] * w01 +
          srcData[i11 + 2] * w11;
        px[o + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
    return out;
  } catch {
    return null;
  }
}
