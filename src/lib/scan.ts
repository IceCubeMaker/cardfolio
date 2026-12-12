import { createWorker } from "tesseract.js";
import type { OcrLine, OcrResult } from "./parse";

export { cleanNameLine, parseScan } from "./parse";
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

export async function recognize(
  canvas: HTMLCanvasElement,
  onProgress: ProgressFn,
): Promise<OcrResult> {
  const worker = await getWorker(onProgress);
  const { data } = (await worker.recognize(
    canvas,
    {},
    { text: true, blocks: true },
  )) as any;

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
