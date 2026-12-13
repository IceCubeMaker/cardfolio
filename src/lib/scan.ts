import { createWorker } from "tesseract.js";
import {
  extractFeatures,
  extractNumber,
  mergeScanGuess,
  parseScan,
  type OcrLine,
  type OcrResult,
  type ScanGuess,
} from "./parse";
import type { Observation, SetLite } from "../types";

export {
  cleanCardName,
  cleanNameLine,
  extractNumber,
  parseScan,
} from "./parse";
export type { OcrLine, OcrResult, ScanGuess } from "./parse";

export type ProgressFn = (label: string, progress?: number) => void;

let workerPromise: Promise<any> | null = null;
let progressSink: ProgressFn | null = null;

const STATUS_LABELS: Record<string, string> = {
  "loading tesseract core": "Loading OCR engine",
  "initializing tesseract": "Loading OCR engine",
  "loading language traineddata": "Loading language data (first run only)",
  "initializing api": "Preparing OCR",
  "recognizing text": "Reading the card",
};

function labelFor(status: string): string {
  return STATUS_LABELS[status] ?? status.replace(/^\w/, (c) => c.toUpperCase());
}

async function getWorker(onProgress: ProgressFn): Promise<any> {
  progressSink = onProgress;
  if (!workerPromise) {
    workerPromise = createWorker("eng", 1, {
      logger: (m: { status?: string; progress?: number }) => {
        if (m?.status) progressSink?.(labelFor(m.status), m.progress);
      },
    }).catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

/** Warms up the OCR engine so the first real scan is not waiting on a 10 MB download. */
export function prewarmOcr(onProgress: ProgressFn): void {
  void getWorker(onProgress).catch(() => {
    /* surfaced on the actual scan attempt */
  });
}

/**
 * Terminates the OCR worker (e.g. after a hung recognize). The next
 * recognize call transparently creates a fresh worker.
 */
export async function resetOcrWorker(): Promise<void> {
  const pending = workerPromise;
  workerPromise = null;
  progressSink = null;
  if (!pending) return;
  try {
    const worker = await pending;
    await worker.terminate();
  } catch {
    /* already dead */
  }
}

/**
 * Readiness score of a frame for OCR (0..~1+), contrast-normalised so a dim
 * but sharp photo of a dark card is not mistaken for blur. A perfectly flat
 * frame (no card, lens covered) scores 0; readable card frames score
 * well above BLUR_FLOOR. Used to skip garbage frames and weight votes.
 */
export function frameSharpness(source: HTMLCanvasElement): number {
  try {
    const w = 160;
    const h = 120;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return 99;
    ctx.drawImage(source, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    const gray = new Float32Array(w * h);
    let mean = 0;
    for (let i = 0, j = 0; i < data.length; i += 4, j++) {
      gray[j] = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      mean += gray[j];
    }
    mean /= gray.length;
    // Contrast spread (robust 10-90 percentile range) normalises lighting.
    const sorted = Float32Array.from(gray).sort();
    const spread = Math.max(
      8,
      sorted[Math.floor(sorted.length * 0.9)] -
        sorted[Math.floor(sorted.length * 0.1)],
    );
    let gx = 0;
    let gy = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 1; x < w; x++) {
        gx += Math.abs(gray[y * w + x] - gray[y * w + x - 1]);
      }
    }
    for (let y = 1; y < h; y++) {
      for (let x = 0; x < w; x++) {
        gy += Math.abs(gray[y * w + x] - gray[(y - 1) * w + x]);
      }
    }
    const energy = (gx / (h * (w - 1)) + gy / ((h - 1) * w)) / 2;
    // Ratio of local detail to global contrast: ~0.9+ when sharp, < 0.45 blurry.
    return energy / spread;
  } catch {
    return 99;
  }
}

/** Below this the frame is unusable (lens covered, nothing in frame). */
export const BLUR_FLOOR = 0.05;

export async function recognize(
  canvas: HTMLCanvasElement,
  onProgress: ProgressFn,
  psm?: string,
): Promise<OcrResult> {
  const worker = await getWorker(onProgress);
  const options = psm ? { tessedit_pageseg_mode: psm } : {};
  const { data } = (await worker.recognize(canvas, options, {
    text: true,
    blocks: true,
  })) as any;

  const lines: OcrLine[] = [];
  for (const block of data?.blocks ?? []) {
    for (const para of block?.paragraphs ?? []) {
      for (const line of para?.lines ?? []) {
        const text = String(line?.text ?? "").trim();
        if (!text) continue;
        const y0 = Number(line?.bbox?.y0 ?? 0);
        const y1 = Number(line?.bbox?.y1 ?? 0);
        lines.push({
          text,
          top: y0,
          height: Math.max(0, y1 - y0),
          confidence: Number(line?.confidence ?? 0),
        });
      }
    }
  }

  return {
    text: String(data?.text ?? ""),
    lines,
    width: canvas.width,
    height: canvas.height,
  };
}

/** Crops a source region to a card-aspect canvas, upscaled for better OCR. */
export function cropToCanvas(
  source: HTMLVideoElement | HTMLImageElement | ImageBitmap,
  rect: { x: number; y: number; width: number; height: number },
  outWidth = 1100,
): HTMLCanvasElement {
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const scale = Math.min(2.5, Math.max(1, outWidth / width));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is not available in this browser.");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    source,
    rect.x,
    rect.y,
    width,
    height,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  return canvas;
}

/** Full-image capture, used for uploads. */
export function imageToCanvas(
  source: HTMLImageElement | ImageBitmap,
  maxWidth = 1400,
): HTMLCanvasElement {
  const scale = Math.min(1, maxWidth / source.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(source.width * scale);
  canvas.height = Math.round(source.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is not available in this browser.");
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * Grayscale + contrast stretch (2nd-98th percentile). Phone photos of cards
 * are unevenly lit; normalising helps Tesseract far more than raw pixels do.
 * Falls back to the source canvas on any failure.
 */
export async function preprocessCanvas(
  source: HTMLCanvasElement,
): Promise<HTMLCanvasElement> {
  try {
    const out = document.createElement("canvas");
    out.width = source.width;
    out.height = source.height;
    const ctx = out.getContext("2d", { willReadFrequently: true });
    if (!ctx) return source;
    ctx.drawImage(source, 0, 0);
    const image = ctx.getImageData(0, 0, out.width, out.height);
    const px = image.data;
    const hist = new Uint32Array(256);
    const lum = new Uint8Array(out.width * out.height);
    const total = lum.length;
    // Chunked with yields: a 1000px photo is ~1.4M pixels and a single
    // synchronous pass blocks touch input for hundreds of ms.
    for (let base = 0; base < total; base += 50000) {
      const end = Math.min(total, base + 50000);
      for (let j = base; j < end; j++) {
        const i = j * 4;
        const y = Math.round(px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114);
        lum[j] = y;
        hist[y]++;
      }
      if (end < total) await new Promise((r) => setTimeout(r, 0));
    }
    let lo = 0;
    let acc = 0;
    while (lo < 255 && acc < total * 0.02) {
      acc += hist[lo];
      lo++;
    }
    let hi = 255;
    acc = 0;
    while (hi > 0 && acc < total * 0.02) {
      acc += hist[hi];
      hi--;
    }
    const range = Math.max(1, hi - lo);
    for (let base = 0; base < total; base += 50000) {
      const end = Math.min(total, base + 50000);
      for (let j = base; j < end; j++) {
        const mapped = Math.max(0, Math.min(255, Math.round(((lum[j] - lo) * 255) / range)));
        const i = j * 4;
        px[i] = mapped;
        px[i + 1] = mapped;
        px[i + 2] = mapped;
      }
      if (end < total) await new Promise((r) => setTimeout(r, 0));
    }
    ctx.putImageData(image, 0, 0);
    return out;
  } catch {
    return source;
  }
}

/** Crops a horizontal band of a card canvas, optionally upscaled. */
export function cropBand(
  source: HTMLCanvasElement,
  y0Frac: number,
  y1Frac: number,
  upscale = 1,
): HTMLCanvasElement {
  const y0 = Math.max(0, Math.floor(source.height * y0Frac));
  const y1 = Math.min(source.height, Math.ceil(source.height * y1Frac));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(source.width * upscale));
  canvas.height = Math.max(1, Math.round((y1 - y0) * upscale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is not available in this browser.");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    source,
    0,
    y0,
    source.width,
    y1 - y0,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  return canvas;
}

/** Tiny luminance signature of a frame, for hold-still detection. */
export function frameSignature(source: HTMLCanvasElement): Float32Array {
  const w = 32;
  const h = 44;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const out = new Float32Array(w * h);
  if (!ctx) return out;
  ctx.drawImage(source, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  for (let i = 0, j = 0; i < data.length; i += 4, j++) {
    out[j] = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
  }
  return out;
}

/** Mean absolute luminance difference (0-255 scale); below ~7 counts as still. */
export function meanAbsDiff(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 255;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
  return sum / n;
}

/**
 * Full scan pipeline over a card crop:
 * 1. name strip (top band, single-block PSM) — where card names live
 * 2. number strip (bottom band) — collector number / promo code
 * 3. full-frame OCR only when the strips didn't produce both, for
 *    alternates and as a fallback.
 */
export async function scanCanvas(
  canvas: HTMLCanvasElement,
  onProgress: ProgressFn,
): Promise<ScanGuess> {
  onProgress("Reading the card name", 0.15);
  const nameStrip = await preprocessCanvas(cropBand(canvas, 0, 0.26, 1.4));
  const stripResult = await recognize(nameStrip, onProgress, "6");
  const stripGuess = parseScan({
    ...stripResult,
    // parseScan ranks lines in the top 42% of the given height; within the
    // strip that is exactly the name zone.
    text: stripResult.text,
  });
  const stripName = stripGuess.name || null;

  onProgress("Reading the card number", 0.45);
  const numberStrip = await preprocessCanvas(cropBand(canvas, 0.8, 1, 1.8));
  const numberResult = await recognize(numberStrip, onProgress, "6");
  const fromNumber = extractNumber(numberResult.text);

  if (stripName && fromNumber) {
    return {
      name: stripName,
      alternates: stripGuess.alternates,
      number: fromNumber.number,
      total: fromNumber.total,
      raw: `${stripResult.text}\n${numberResult.text}`,
    };
  }

  onProgress("Reading the full card", 0.6);
  const fullResult = await recognize(await preprocessCanvas(canvas), onProgress);
  const fullGuess = parseScan(fullResult);
  return mergeScanGuess(fullGuess, stripName, numberResult.text);
}

export interface ScanObservation {
  guess: ScanGuess;
  observation: Observation;
}

/**
 * One auto-scan observation: runs the name strip plus a full-frame pass
 * (and the number strip only if the number is still missing), then pulls
 * every identifying feature available — set logo, HP, artist, attacks…
 * for the incremental identifier to accumulate across frames.
 */
export async function observeCanvas(
  canvas: HTMLCanvasElement,
  onProgress: ProgressFn,
  sets: SetLite[],
): Promise<ScanObservation> {
  // Warped captures are 504px wide — name glyphs ~15px tall, too small for
  // Tesseract. Upscale small canvases so glyphs land in its comfort zone.
  let src = canvas;
  if (canvas.width < 700) {
    const scaled = document.createElement("canvas");
    const k = 1000 / canvas.width;
    scaled.width = Math.round(canvas.width * k);
    scaled.height = Math.round(canvas.height * k);
    const sctx = scaled.getContext("2d", { willReadFrequently: true });
    if (sctx) {
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = "high";
      sctx.drawImage(canvas, 0, 0, scaled.width, scaled.height);
      src = scaled;
    }
  }

  // Full frame first: it usually carries name, number and features in one
  // pass. Focused strips only run as rescue when something is missing —
  // that is what makes the common case fast.
  onProgress("Reading the card", 0.2);
  const fullResult = await recognize(await preprocessCanvas(src), onProgress);
  const fullGuess = parseScan(fullResult);

  let stripName: string | null = null;
  let stripObs: Observation | null = null;
  let stripConfidence: number | undefined;
  if (!fullGuess.name || (fullGuess.confidence ?? 100) < 70) {
    onProgress("Reading the card name", 0.5);
    // Top 40% rather than 26%: the capture region includes a margin above
    // the guide, so the printed name can sit lower within the crop.
    const nameStrip = await preprocessCanvas(cropBand(src, 0.04, 0.42, 1.4));
    const stripResult = await recognize(nameStrip, onProgress, "6");
    const stripGuess = parseScan(stripResult);
    stripName = stripGuess.name || null;
    stripConfidence = stripGuess.confidence;
    stripObs = extractFeatures(stripResult, sets, stripName ?? undefined);
  }

  let guess = mergeScanGuess(
    fullGuess,
    stripName,
    fullResult.text,
    stripConfidence,
  );
  let numberObs: Observation | null = null;

  if (!guess.number) {
    onProgress("Reading the card number", 0.7);
    const numberStrip = await preprocessCanvas(cropBand(src, 0.8, 1, 1.8));
    const numberResult = await recognize(numberStrip, onProgress, "6");
    guess = mergeScanGuess(
      fullGuess,
      stripName,
      numberResult.text,
      stripConfidence,
    );
    numberObs = extractFeatures(numberResult, sets, guess.name);
  }

  const observation = extractFeatures(fullResult, sets, guess.name);
  if (!observation.artist)
    observation.artist = stripObs?.artist ?? numberObs?.artist;
  if (!observation.hp && stripObs?.hp) observation.hp = stripObs.hp;
  if (!observation.numberPrefix)
    observation.numberPrefix = numberObs?.numberPrefix;
  if (guess.name) observation.name = guess.name;
  if (guess.number) observation.number = guess.number;
  if (guess.total) observation.total = guess.total;

  return { guess, observation };
}
