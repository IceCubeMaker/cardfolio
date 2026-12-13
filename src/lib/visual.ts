/**
 * Visual artwork matching.
 *
 * OCR narrows the pool to a handful of printings; the artwork window then
 * decides between alternate arts of the same card. We compare the photo's
 * art region against each candidate's printed card image using a perceptual
 * hash (structure), a colour histogram (palette) and a small grayscale
 * thumbnail (layout) — all computed on-device from canvases, no model
 * download. The card-image host sends CORS headers, so candidate art can
 * be fetched and drawn without tainting the canvas.
 *
 * This is the lightweight stand-in for a pretrained-embedding index
 * (e.g. MobileCLIP nearest-neighbour over precomputed card embeddings):
 * same interface — photo features in, per-candidate similarity out — so an
 * embedding scorer can slot in later without touching the pipeline.
 */

import { proxiedImageUrl } from "./format";

export interface VisualFeatures {
  /** 64-bit difference hash of the art region (0/1 per bit). */
  bits: Uint8Array;
  /** 64-bin RGB colour histogram (4 bins/channel), L2-normalised. */
  hist: Float32Array;
  /** Zero-mean, unit-normalised 12x16 grayscale thumbnail of the art region. */
  thumb: Float32Array;
}

/** Artwork window as fractions of the full card (both photo crops and printed cards). */
export const ART_REGION = { x: 0.08, y: 0.16, w: 0.84, h: 0.3 };

type SizedSource = CanvasImageSource & { width: number; height: number };

function drawRegion(
  source: SizedSource,
  region: { x: number; y: number; w: number; h: number },
  outW: number,
  outH: number,
): HTMLCanvasElement | null {
  try {
    const sx = Math.max(0, Math.floor(source.width * region.x));
    const sy = Math.max(0, Math.floor(source.height * region.y));
    const sw = Math.max(1, Math.floor(source.width * region.w));
    const sh = Math.max(1, Math.floor(source.height * region.h));
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, outW, outH);
    return canvas;
  } catch {
    return null;
  }
}

function luminance(data: Uint8ClampedArray, i: number): number {
  return data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
}

export function featuresFromSource(source: SizedSource): VisualFeatures | null {
  const small = drawRegion(source, ART_REGION, 32, 32);
  if (!small) return null;
  const ctx = small.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const { data } = ctx.getImageData(0, 0, 32, 32);

  // Colour histogram.
  const hist = new Float32Array(64);
  for (let i = 0; i < data.length; i += 4) {
    const r = Math.min(3, data[i] >> 6);
    const g = Math.min(3, data[i + 1] >> 6);
    const b = Math.min(3, data[i + 2] >> 6);
    hist[(r << 4) | (g << 2) | b] += 1;
  }
  let histNorm = 0;
  for (const v of hist) histNorm += v * v;
  histNorm = Math.sqrt(histNorm) || 1;
  for (let i = 0; i < hist.length; i++) hist[i] /= histNorm;

  // Difference hash on a 9x8 grayscale reduction of the same pixels:
  // reuse the 32x32 draw by sampling rows/cols (cheap and deterministic).
  const gray = new Float32Array(32 * 32);
  for (let i = 0, j = 0; i < data.length; i += 4, j++)
    gray[j] = luminance(data, i);
  const bits = new Uint8Array(64);
  const rowAt = (r: number, c: number) =>
    gray[Math.min(31, r * 4 + 1) * 32 + Math.min(31, c * 3 + 1)];
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      bits[r * 8 + c] = rowAt(r, c) > rowAt(r, c + 1) ? 1 : 0;
    }
  }

  // Thumbnail: 12x16 grayscale, zero-mean + unit-normalised.
  const thumbCanvas = drawRegion(source, ART_REGION, 12, 16);
  const thumb = new Float32Array(12 * 16);
  if (thumbCanvas) {
    const tctx = thumbCanvas.getContext("2d", { willReadFrequently: true });
    if (tctx) {
      const tdata = tctx.getImageData(0, 0, 12, 16).data;
      let mean = 0;
      for (let i = 0, j = 0; i < tdata.length; i += 4, j++) {
        thumb[j] = luminance(tdata, i);
        mean += thumb[j];
      }
      mean /= thumb.length;
      let norm = 0;
      for (let j = 0; j < thumb.length; j++) {
        thumb[j] -= mean;
        norm += thumb[j] * thumb[j];
      }
      norm = Math.sqrt(norm) || 1;
      for (let j = 0; j < thumb.length; j++) thumb[j] /= norm;
    }
  }

  return { bits, hist, thumb };
}

export function featuresFromCanvas(
  canvas: HTMLCanvasElement,
): VisualFeatures | null {
  return featuresFromSource(canvas);
}

export function hashSimilarity(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let diff = 0;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) diff++;
  return 1 - diff / n;
}

export function histSimilarity(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  return Math.max(0, Math.min(1, dot));
}

export function thumbSimilarity(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  return (Math.max(-1, Math.min(1, dot)) + 1) / 2;
}

/** Combined 0..1 artwork similarity (1 = same art, ~0.3 = unrelated). */
export function visualSimilarity(a: VisualFeatures, b: VisualFeatures): number {
  const value =
    0.4 * hashSimilarity(a.bits, b.bits) +
    0.35 * histSimilarity(a.hist, b.hist) +
    0.25 * thumbSimilarity(a.thumb, b.thumb);
  return Math.max(0, Math.min(1, value));
}

/** Per-image download ceiling for candidate artwork featurising. */
const IMAGE_BUDGET_MS = 4000;

export async function loadImageBitmap(
  url: string,
): Promise<ImageBitmap | null> {
  // Same-origin proxy first (franz2 can always reach the CDN), direct as fallback.
  const proxied = proxiedImageUrl(url);
  for (const candidate of proxied !== url ? [proxied, url] : [url]) {
    // Hard budget per URL: a stalled image download used to hang the whole
    // scan attempt (the attempt's promise never settled, so neither did the
    // tick loop).
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), IMAGE_BUDGET_MS);
    try {
      const response = await fetch(candidate, { signal: ctrl.signal });
      if (!response.ok) continue;
      const blob = await response.blob();
      return await createImageBitmap(blob);
    } catch {
      /* try next */
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/**
 * Fetches and featurises candidate card images, reusing cached features by
 * card id. Failures are skipped silently (that candidate just gets no bonus).
 */
export async function candidateFeatures(
  cards: { id: string; imageSmall: string }[],
  cache: Map<string, VisualFeatures>,
): Promise<Map<string, VisualFeatures>> {
  const missing = cards.filter((c) => !cache.has(c.id));
  const CHUNK = 6;
  for (let i = 0; i < missing.length; i += CHUNK) {
    const chunk = missing.slice(i, i + CHUNK);
    await Promise.all(
      chunk.map(async (card) => {
        const bitmap = await loadImageBitmap(card.imageSmall);
        if (!bitmap) return;
        const features = featuresFromSource(bitmap);
        if (features) cache.set(card.id, features);
        bitmap.close?.();
      }),
    );
  }
  const out = new Map<string, VisualFeatures>();
  for (const card of cards) {
    const features = cache.get(card.id);
    if (features) out.set(card.id, features);
  }
  return out;
}

/** Per-candidate artwork similarity of the photo against each candidate. */
export function scoreAgainst(
  photo: VisualFeatures,
  candidates: Map<string, VisualFeatures>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, features] of candidates) {
    out.set(id, visualSimilarity(photo, features));
  }
  return out;
}

const FRAME_PROTOTYPES: { type: string; rgb: [number, number, number] }[] = [
  { type: "Fire", rgb: [235, 110, 55] },
  { type: "Water", rgb: [70, 130, 215] },
  { type: "Lightning", rgb: [238, 197, 58] },
  { type: "Psychic", rgb: [168, 88, 182] },
  { type: "Fairy", rgb: [238, 148, 190] },
  { type: "Fighting", rgb: [178, 108, 58] },
  { type: "Grass", rgb: [78, 168, 82] },
  { type: "Darkness", rgb: [62, 58, 74] },
  { type: "Metal", rgb: [165, 165, 172] },
  { type: "Colorless", rgb: [214, 192, 150] },
  { type: "Dragon", rgb: [205, 168, 84] },
];

/** Nearest energy-type prototype for an RGB colour, with confidence 0..1. */
export function classifyFrameColor(
  r: number,
  g: number,
  b: number,
): { type: string; confidence: number } {
  let best: { type: string; dist: number } | null = null;
  for (const proto of FRAME_PROTOTYPES) {
    const dr = (r - proto.rgb[0]) / 255;
    const dg = (g - proto.rgb[1]) / 255;
    const db = (b - proto.rgb[2]) / 255;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db);
    if (!best || dist < best.dist) best = { type: proto.type, dist };
  }
  const confidence = Math.max(0, Math.min(1, 1 - (best?.dist ?? 1.7) / 1.2));
  return { type: best?.type ?? "Colorless", confidence };
}

/**
 * Energy type guessed from the card frame's border colour (median of the
 * perimeter pixels of the guide crop). Soft signal only — old-era cards
 * have yellow borders regardless of type.
 */
export function frameTypeGuess(canvas: HTMLCanvasElement): string | null {
  try {
    const small = document.createElement("canvas");
    small.width = 64;
    small.height = 64;
    const ctx = small.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, 64, 64);
    const { data } = ctx.getImageData(0, 0, 64, 64);
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        if (x >= 2 && x < 62 && y >= 2 && y < 62) continue;
        const i = (y * 64 + x) * 4;
        rs.push(data[i]);
        gs.push(data[i + 1]);
        bs.push(data[i + 2]);
      }
    }
    const median = (arr: number[]) => {
      arr.sort((a, b) => a - b);
      return arr[Math.floor(arr.length / 2)] ?? 0;
    };
    const { type, confidence } = classifyFrameColor(
      median(rs),
      median(gs),
      median(bs),
    );
    return confidence >= 0.45 ? type : null;
  } catch {
    return null;
  }
}
