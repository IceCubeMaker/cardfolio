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
import { locateCard } from "./locate";

export {
  cleanCardName,
  cleanNameLine,
  extractNumber,
  parseScan,
} from "./parse";
export type { OcrLine, OcrResult, ScanGuess } from "./parse";

export type ProgressFn = (label: string, progress?: number) => void;

// Two workers: the name band and the number band are read at the same time
// instead of one after the other (Tesseract is single-threaded per worker).
const workerPromises: (Promise<any> | null)[] = [null, null];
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

async function getWorker(onProgress: ProgressFn, slot = 0): Promise<any> {
  if (slot === 0) progressSink = onProgress;
  let pending = workerPromises[slot];
  if (!pending) {
    pending = createWorker("eng", 1, {
      logger: (m: { status?: string; progress?: number }) => {
        if (slot === 0 && m?.status)
          progressSink?.(labelFor(m.status), m.progress);
      },
    }).catch((err) => {
      workerPromises[slot] = null;
      throw err;
    });
    workerPromises[slot] = pending;
  }
  return pending;
}

/** Warms up the OCR engine so the first real scan is not waiting on a 10 MB download. */
export function prewarmOcr(onProgress: ProgressFn): void {
  void getWorker(onProgress).catch(() => {
    /* surfaced on the actual scan attempt */
  });
  void getWorker(() => undefined, 1).catch(() => undefined);
}

/**
 * Terminates the OCR worker (e.g. after a hung recognize). The next
 * recognize call transparently creates a fresh worker.
 */
export async function resetOcrWorker(): Promise<void> {
  const pending = [...workerPromises];
  workerPromises[0] = null;
  workerPromises[1] = null;
  progressSink = null;
  await Promise.all(
    pending.map(async (p) => {
      if (!p) return;
      try {
        await (await p).terminate();
      } catch {
        /* already dead */
      }
    }),
  );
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
  slot = 0,
): Promise<OcrResult> {
  const worker = await getWorker(onProgress, slot);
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
    // synchronous pass blocks touch input for hundreds of ms. Strips (a few
    // hundred k pixels) go through in one go — yielding on those costs more
    // than the work itself, since each setTimeout(0) is ~4ms of frame budget.
    const CHUNK = 600000;
    for (let base = 0; base < total; base += CHUNK) {
      const end = Math.min(total, base + CHUNK);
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
    for (let base = 0; base < total; base += CHUNK) {
      const end = Math.min(total, base + CHUNK);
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
  sets: SetLite[] = [],
  opts: { cardFull?: boolean } = {},
): Promise<ScanGuess> {
  // One implementation for every scan path: card-localised bands, PSM 7 on
  // the printed name row, a full-frame read only when the rows give nothing.
  // The old fixed fractions here (top 26% / bottom 20% of the raw crop)
  // assumed the card filled the canvas exactly, which is why a manual scan
  // could read "Bsn pr mare -" from a card that sat slightly inside it.
  return (await observeCanvas(canvas, onProgress, sets, opts)).guess;
}

export interface ScanObservation {
  guess: ScanGuess;
  observation: Observation;
}

/**
 * One auto-scan observation. The two strips that actually carry the
 * identifying text — the printed name band and the collector-number band —
 * are read first: they are a fraction of the pixels of a full-frame pass, and
 * Tesseract reads them far more reliably than the busy card body. The full
 * frame only runs when those two left something missing.
 */
export async function observeCanvas(
  canvas: HTMLCanvasElement,
  onProgress: ProgressFn,
  sets: SetLite[],
  opts: { cardFull?: boolean } = {},
): Promise<ScanObservation> {
  // Warped captures are 504px wide — name glyphs ~15px tall, too small for
  // Tesseract. Upscale small canvases so glyphs land in its comfort zone.
  const src = ensureOcrWidth(canvas);

  // Where the card actually is. Fixed fractions of the crop only line up
  // when the card fills it exactly; with a margin, a card held low, or a
  // capture the warper left alone, they cut through artwork — which is how
  // "Snubbull" came out as "Bsn pr mare -". Bands are measured from the
  // detected card box instead, with the old fractions as the fallback.
  // Only a *warped* capture is the card edge to edge: a guide crop has the
  // same aspect ratio, so guessing from the shape used to read the name band
  // off the blanket ("Rls", "PIs") whenever detection missed a small card.
  const box = opts.cardFull
    ? { x: 0, y: 0, w: src.width, h: src.height }
    : cardBox(src);

  // The number band goes to the second worker right away and is read while
  // the first worker reads the name: the two passes used to run back to
  // back and made up most of an attempt's OCR time.
  const bottomCanvasPromise = preprocessCanvas(
    box
      ? cropCardBand(src, box, 0, 0.92, 1, 1, 200)
      : cropBand(src, 0.72, 1, 1.3),
  );
  const bottomFirst = bottomCanvasPromise.then((c) =>
    recognize(c, () => undefined, "6", 1),
  );
  void bottomFirst.catch(() => undefined);

  onProgress("Reading the card name", 0.2);
  let nameResult: OcrResult;
  if (box) {
    // The printed name row: one line, wide strip, glyph-friendly upscale.
    // The row sits between ~3% and ~10% of the card height on every era
    // (measured on Base Set, Sword & Shield and Scarlet & Violet scans);
    // a taller band spans the stage badge line and makes PSM 7 return
    // nothing at all.
    nameResult = await recognize(
      await preprocessCanvas(cropCardBand(src, box, 0.02, 0.03, 0.98, 0.1)),
      onProgress,
      "7",
    );
    const tight = parseScan(nameResult);
    // A name the reader is not sure about is worth a second, coarser look:
    // PSM 7 occasionally turns a striped background into a "word".
    if (!tight.name || (tight.confidence ?? 0) < 70) {
      // Wider band: names that sit lower, or a box the detector only
      // roughly bounded.
      nameResult = joinOcr(
        nameResult,
        await recognize(
          await preprocessCanvas(cropCardBand(src, box, 0, 0.02, 1, 0.3)),
          onProgress,
          "6",
        ),
      );
    }
  } else {
    nameResult = await recognize(
      await preprocessCanvas(cropBand(src, 0.04, 0.42, 1)),
      onProgress,
      "6",
    );
  }
  const nameGuess = parseScan(nameResult);

  onProgress("Reading the card number", 0.5);
  // The collector number sits in the last text row, but its side depends on
  // the era: modern cards print it bottom-LEFT (under the illustrator
  // credit), Base Set prints it bottom-RIGHT. The full-width strip reads
  // whichever side it is on; corners are only cropped out as a rescue.
  const bottomCanvas = await bottomCanvasPromise;
  let bottomResult = await bottomFirst;
  // A second, sparser pass costs another second on a phone, so it is only
  // spent where the number still changes the outcome: a name the reader was
  // not sure about. When the name is clean, the number is corroboration only.
  const weakName = !nameGuess.name || (nameGuess.confidence ?? 0) < 75;
  if (box && weakName && !extractNumber(bottomResult.text)?.number) {
    // PSM 6's layout analysis drops the tiny number row when it shares a
    // line with the copyright and the flavour text. Sparse mode picks up
    // single words wherever they are.
    bottomResult = joinOcr(
      bottomResult,
      await recognize(bottomCanvas, onProgress, "11"),
    );
  }

  if (box && weakName && !extractNumber(bottomResult.text)?.number) {
    // Still nothing: the number shares its line with the copyright, which
    // layout analysis keeps splitting away. A tight corner crop isolates the
    // digits — modern cards print them bottom-left, Base-era ones bottom-right.
    // Only for a weak name: this is the third OCR pass on the same strip.
    const corners = [
      [0.1, 0.945, 0.25, 0.982],
      [0.68, 0.945, 0.96, 1],
    ] as const;
    for (const [x0, y0, x1, y1] of corners) {
      const corner = await recognize(
        await preprocessCanvas(
          cropCardBand(src, box, x0, y0, x1, y1, 300),
        ),
        onProgress,
        "7",
      );
      bottomResult = joinOcr(bottomResult, corner);
      if (extractNumber(corner.text)?.number) break;
    }
  }

  const bottomText = bottomResult.text;
  let guess = mergeScanGuess(
    nameGuess,
    null,
    bottomText,
    nameGuess.confidence,
  );
  let fullResult: OcrResult | null = null;

  if (!guess.name) {
    // The bands only cover the name and number rows. Reading the whole card
    // is expensive (a megapixel canvas on a phone), so it only happens when
    // the rows gave nothing at all — never just because the collector number
    // was stubborn, which most printings manage.
    onProgress("Reading the card", 0.75);
    fullResult = await recognize(await preprocessCanvas(src), onProgress);
    const fullGuess = parseScan(fullResult);
    const mergedNumberText = `${bottomText}\n${fullResult.text}`;
    guess = mergeScanGuess(
      fullGuess,
      guess.name || null,
      mergedNumberText,
      nameGuess.confidence,
    );
  }

  let observation = mergeObservations(
    extractFeatures(nameResult, sets, guess.name),
    extractFeatures(bottomResult, sets, guess.name),
  );
  if (fullResult) {
    observation = mergeObservations(
      observation,
      extractFeatures(fullResult, sets, guess.name),
    );
  }
  if (guess.name) observation.name = guess.name;
  if (guess.number) observation.number = guess.number;
  if (guess.total) observation.total = guess.total;

  return { guess, observation };
}

/** Upscales a small capture so Tesseract sees glyphs at a usable size. */
function ensureOcrWidth(canvas: HTMLCanvasElement): HTMLCanvasElement {
  if (canvas.width >= 700) return canvas;
  const scaled = document.createElement("canvas");
  const k = 1000 / canvas.width;
  scaled.width = Math.round(canvas.width * k);
  scaled.height = Math.round(canvas.height * k);
  const sctx = scaled.getContext("2d", { willReadFrequently: true });
  if (!sctx) return canvas;
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = "high";
  sctx.drawImage(canvas, 0, 0, scaled.width, scaled.height);
  return scaled;
}

/** Axis-aligned bounds of a detected card, in source pixels. */
interface CardBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Bounding box of the card in a capture (corner detector on a downscale).
 * Returns null when nothing card-like is found, so callers can fall back to
 * fixed fractions.
 */
function cardBox(source: HTMLCanvasElement): CardBox | null {
  try {
    const quad = locateCard(source, { minArea: 0.08 });
    if (!quad || quad.score < 0.5) return null;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of quad.points) {
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 60 || h < 80) return null;
    const aspect = w / h;
    // A card is 63:88 (0.72); accept a generous band for perspective.
    if (aspect < 0.45 || aspect > 1.1) return null;
    return { x: x0, y: y0, w, h };
  } catch {
    return null;
  }
}

/**
 * Crops a fraction of the detected card and upscales it so the text lands in
 * Tesseract's comfort zone (~30-40px tall glyphs). Strips are a few tens of
 * thousands of pixels, so even a 4x blow-up is cheap.
 */
function cropCardBand(
  source: HTMLCanvasElement,
  box: CardBox,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  targetHeight = 130,
): HTMLCanvasElement {
  const sx = Math.max(0, Math.round(box.x + box.w * x0));
  const sy = Math.max(0, Math.round(box.y + box.h * y0));
  const sw = Math.max(8, Math.round(box.w * (x1 - x0)));
  const sh = Math.max(8, Math.round(box.h * (y1 - y0)));
  const scale = Math.min(4, Math.max(1, Math.round(targetHeight / sh)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(sw * scale);
  canvas.height = Math.round(sh * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is not available in this browser.");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    source,
    sx,
    sy,
    Math.min(sw, source.width - sx),
    Math.min(sh, source.height - sy),
    0,
    0,
    canvas.width,
    canvas.height,
  );
  return canvas;
}

/** Concatenates two OCR passes over the same card region. */
function joinOcr(a: OcrResult, b: OcrResult): OcrResult {
  return {
    text: `${a.text}\n${b.text}`,
    lines: [...a.lines, ...b.lines],
    width: a.width,
    height: a.height,
  };
}

/** Fills gaps in `base` from `extra`; arrays are unioned, not replaced. */
function mergeObservations(
  base: Observation,
  extra: Observation,
): Observation {
  const out: Observation = { ...base };
  const record = out as Record<string, unknown>;
  for (const [key, value] of Object.entries(extra)) {
    if (value == null) continue;
    const current = record[key];
    if (Array.isArray(current) && Array.isArray(value)) {
      const seen = new Set(current.map((v) => JSON.stringify(v)));
      for (const item of value) {
        const id = JSON.stringify(item);
        if (!seen.has(id)) {
          seen.add(id);
          current.push(item);
        }
      }
    } else if (current == null) {
      record[key] = value;
    }
  }
  return out;
}
