/**
 * Pretrained visual identification (phase 2).
 *
 * A MobileCLIP-S0 vision encoder (ONNX, ~46 MB, loaded lazily from the
 * same origin) embeds the card crop; cosine similarity against a
 * precomputed float16 index of every card's printed image (~17 MB for
 * ~17k cards) gives per-candidate artwork scores — and, when OCR found
 * no name at all, a nearest-neighbour name guess. Everything is cached
 * by the HTTP/SW cache after the first load; if the model or index is
 * unavailable (e.g. GitHub Pages without the model files), callers fall
 * back to the perceptual-hash matcher in visual.ts.
 *
 * Index format (models/index.bin): uint32 count, uint32 dim (512),
 * then count x dim float16 little-endian, rows L2-normalised, aligned
 * with models/index-meta.json {ids, names}.
 */

import { ART_REGION } from "./visual";

export interface EmbeddingIndex {
  ids: string[];
  names: string[];
  dim: number;
  /** Decoded float32 matrix, rows L2-normalised (converted once at load). */
  data: Float32Array;
  byId: Map<string, number>;
}

export interface EmbeddingHit {
  id: string;
  name: string;
  /** Cosine similarity, -1..1. */
  score: number;
}

export interface ReadyEmbeddings {
  index: EmbeddingIndex;
}

const DIM = 512;

let worker: Worker | null = null;
let workerReadyFlag = false;
let workerInitPromise: Promise<void> | null = null;
let initSettle: {
  resolve: () => void;
  reject: (e: Error) => void;
} | null = null;
const pendingEmbeds = new Map<number, (v: Float32Array | null) => void>();
let embedSeq = 0;
let indexPromise: Promise<EmbeddingIndex> | null = null;
let cachedReady: ReadyEmbeddings | null = null;

function modelUrl(): string {
  return `${import.meta.env.BASE_URL}models/vision_model.onnx`;
}
function indexUrl(): string {
  return `${import.meta.env.BASE_URL}models/index.bin`;
}
function metaUrl(): string {
  return `${import.meta.env.BASE_URL}models/index-meta.json`;
}

export type EmbeddingLoadState = "idle" | "loading" | "ready" | "failed";

let loadState: EmbeddingLoadState = "idle";
let loadError = "";

/** Current model/index load state, for the on-screen diagnostics readout. */
export function embeddingLoadState(): {
  state: EmbeddingLoadState;
  error: string;
} {
  return { state: loadState, error: loadError };
}

function failPendingEmbeds(): void {
  for (const resolve of pendingEmbeds.values()) resolve(null);
  pendingEmbeds.clear();
}

/**
 * Inference runs in a dedicated worker: a main-thread WASM run blocks
 * touch/paint for seconds on phones and cannot be interrupted by JS
 * timeouts. The worker owns the ONNX session; the main thread only
 * sends pixels and receives vectors.
 */
function ensureWorker(): Promise<void> {
  if (workerReadyFlag) return Promise.resolve();
  if (!workerInitPromise) {
    workerInitPromise = (async () => {
      const w = new Worker(new URL("./embed.worker.ts", import.meta.url), {
        type: "module",
      });
      worker = w;
      w.addEventListener("message", (e: MessageEvent) => {
        const m = e.data as {
          type?: string;
          id?: number;
          vec?: ArrayBuffer;
          error?: string;
          message?: string;
        };
        if (m.type === "ready") {
          workerReadyFlag = true;
          initSettle?.resolve();
          initSettle = null;
        } else if (m.type === "error") {
          initSettle?.reject(new Error(m.message ?? "worker init failed"));
          initSettle = null;
        } else if (m.type === "embed") {
          const resolve = pendingEmbeds.get(m.id ?? -1);
          if (resolve) {
            pendingEmbeds.delete(m.id as number);
            resolve(m.error ? null : new Float32Array(m.vec as ArrayBuffer));
          }
        }
      });
      w.addEventListener("error", (e: ErrorEvent) => {
        workerReadyFlag = false;
        worker = null;
        workerInitPromise = null;
        failPendingEmbeds();
        initSettle?.reject(new Error(e.message || "embed worker error"));
        initSettle = null;
      });
      await new Promise<void>((resolve, reject) => {
        initSettle = { resolve, reject };
        w.postMessage({
          type: "init",
          // Absolute: workers resolve relative URLs against their own script.
          modelUrl: new URL(modelUrl(), window.location.href).href,
        });
        setTimeout(() => {
          if (initSettle) {
            initSettle.reject(new Error("worker init timeout"));
            initSettle = null;
          }
        }, 45000);
      });
    })().catch((err) => {
      workerInitPromise = null;
      workerReadyFlag = false;
      throw err;
    });
  }
  return workerInitPromise;
}

const F32_CACHE = "cardfolio-embed-v2";
const F32_KEY = "index-f32-v2";

/** Decodes a float16 array to float32 (inlined bit math; 11M conversions at index load). */
export function decodeHalfArray(raw: Uint16Array): Float32Array {
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const h = raw[i];
    const sign = (h >> 15) & 1;
    const exp = (h >> 10) & 0x1f;
    const frac = h & 0x3ff;
    let value: number;
    if (exp === 0) value = (frac / 1024) * 2 ** -14;
    else if (exp === 31) value = frac === 0 ? Infinity : NaN;
    else value = (1 + frac / 1024) * 2 ** (exp - 15);
    out[i] = sign ? -value : value;
  }
  return out;
}

async function loadIndex(): Promise<EmbeddingIndex> {
  const metaResponse = await fetch(metaUrl());
  if (!metaResponse.ok) throw new Error("Embedding index unavailable");
  const meta = (await metaResponse.json()) as {
    ids: string[];
    names: string[];
  };

  // Fast path: previously decoded Float32 matrix from Cache Storage.
  try {
    const cache = await caches.open(F32_CACHE);
    const hit = await cache.match(F32_KEY);
    if (hit) {
      const buffer = await hit.arrayBuffer();
      const view = new DataView(buffer);
      const count = view.getUint32(0, true);
      const dim = view.getUint32(4, true);
      if (
        dim === DIM &&
        count === meta.ids.length &&
        buffer.byteLength === 8 + count * dim * 4
      ) {
        const data = new Float32Array(buffer, 8);
        const byId = new Map<string, number>();
        meta.ids.forEach((id, i) => byId.set(id, i));
        return { ids: meta.ids, names: meta.names, dim, data, byId };
      }
    }
  } catch {
    /* Cache Storage unavailable: decode from float16 below */
  }

  const binResponse = await fetch(indexUrl());
  if (!binResponse.ok) throw new Error("Embedding index unavailable");
  const buffer = await binResponse.arrayBuffer();
  const view = new DataView(buffer);
  const count = view.getUint32(0, true);
  const dim = view.getUint32(4, true);
  if (dim !== DIM || count !== meta.ids.length) {
    throw new Error("Embedding index malformed");
  }
  const raw = new Uint16Array(buffer, 8);
  const data = new Float32Array(raw.length);
  // Chunked decode: 11M conversions on the main thread would freeze the
  // scan page for seconds at startup. Yield between chunks.
  for (let base = 0; base < raw.length; base += 1_000_000) {
    const end = Math.min(raw.length, base + 1_000_000);
    for (let i = base; i < end; i++) {
      const h = raw[i];
      const sign = (h >> 15) & 1;
      const exp = (h >> 10) & 0x1f;
      const frac = h & 0x3ff;
      let value: number;
      if (exp === 0) value = (frac / 1024) * 2 ** -14;
      else if (exp === 31) value = frac === 0 ? Infinity : NaN;
      else value = (1 + frac / 1024) * 2 ** (exp - 15);
      data[i] = sign ? -value : value;
    }
    if (end < raw.length) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  const byId = new Map<string, number>();
  meta.ids.forEach((id, i) => byId.set(id, i));

  // Persist the decoded matrix so later visits skip the conversion.
  try {
    const packed = new ArrayBuffer(8 + data.byteLength);
    new DataView(packed).setUint32(0, count, true);
    new DataView(packed).setUint32(4, dim, true);
    new Float32Array(packed, 8).set(data);
    void caches
      .open(F32_CACHE)
      .then((cache) =>
        cache.put(
          F32_KEY,
          new Response(packed, {
            headers: { "Content-Type": "application/octet-stream" },
          }),
        ),
      )
      .catch(() => undefined);
  } catch {
    /* best-effort */
  }

  return { ids: meta.ids, names: meta.names, dim, data, byId };
}

const VISION_ENABLED_KEY = "cardfolio.vision.enabled";

/** Whether the on-device vision model may load at all (Settings toggle). */
export function visionEnabled(): boolean {
  try {
    return localStorage.getItem(VISION_ENABLED_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setVisionEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(VISION_ENABLED_KEY, enabled ? "1" : "0");
  } catch {
    /* private mode */
  }
  if (!enabled) cachedReady = null;
}

/** Starts loading model + index without blocking the caller. */
export function prewarmEmbeddings(): void {
  if (!visionEnabled()) return;
  if (loadState === "idle" || loadState === "failed") loadState = "loading";
  document.documentElement.dataset.coop = crossOriginIsolated ? "1" : "0";
  if (!indexPromise) {
    indexPromise = loadIndex().catch((err) => {
      indexPromise = null;
      throw err;
    });
  }
  void ensureWorker().catch(() => undefined);
  void indexPromise.catch(() => undefined);
  void Promise.all([ensureWorker(), indexPromise])
    .then(async ([, index]) => {
      loadState = "ready";
      loadError = "";
      cachedReady = { index };
      document.documentElement.dataset.coop = crossOriginIsolated ? "1" : "0";
      // Warmup inference now, during camera start, so the first real
      // embed doesn't pay session/JIT startup inside a scan attempt.
      try {
        const blank = document.createElement("canvas");
        blank.width = 8;
        blank.height = 8;
        await embedCanvas(blank);
      } catch {
        /* best-effort */
      }
    })
    .catch((err) => {
      cachedReady = null;
      loadState = "failed";
      loadError = String(err?.message ?? err).slice(0, 80);
    });
}

/** Non-blocking: returns the loaded session+index, or null if not ready yet. */
export function peekReadyEmbeddings(): ReadyEmbeddings | null {
  return visionEnabled() ? cachedReady : null;
}

/** Resolves when embeddings are ready, or null after the timeout. */
export async function readyEmbeddings(
  timeoutMs = 3000,
): Promise<ReadyEmbeddings | null> {
  prewarmEmbeddings();
  try {
    return await Promise.race([
      Promise.all([ensureWorker(), indexPromise!]).then(([, index]) => ({
        index,
      })),
      new Promise<null>((resolve) =>
        window.setTimeout(() => resolve(null), timeoutMs),
      ),
    ]);
  } catch {
    return null;
  }
}

function cosineWithRow(
  query: Float32Array,
  index: EmbeddingIndex,
  row: number,
): number {
  const base = row * index.dim;
  let dot = 0;
  for (let i = 0; i < index.dim; i++) {
    dot += query[i] * index.data[base + i];
  }
  return dot;
}

/** Embeds a card crop exactly as the index was built: squash to 256x256, /255. */
export async function embedCanvas(
  canvas: HTMLCanvasElement,
): Promise<Float32Array | null> {
  if (!workerReadyFlag || !worker) return null;
  try {
    const small = document.createElement("canvas");
    small.width = 256;
    small.height = 256;
    const ctx = small.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    // Embed the artwork window only: full-card embeddings are dominated by
    // the shared frame and fail to separate printings (bench: art 131/150
    // vs full 109/150 on hostile simulated photos).
    ctx.drawImage(
      canvas,
      canvas.width * ART_REGION.x,
      canvas.height * ART_REGION.y,
      canvas.width * ART_REGION.w,
      canvas.height * ART_REGION.h,
      0,
      0,
      256,
      256,
    );
    const { data } = ctx.getImageData(0, 0, 256, 256);
    const input = new Float32Array(3 * 256 * 256);
    for (let i = 0; i < 256 * 256; i++) {
      input[i] = data[i * 4] / 255;
      input[256 * 256 + i] = data[i * 4 + 1] / 255;
      input[2 * 256 * 256 + i] = data[i * 4 + 2] / 255;
    }
    const id = ++embedSeq;
    const buffer = input.buffer;
    return await new Promise<Float32Array | null>((resolve) => {
      pendingEmbeds.set(id, resolve);
      worker?.postMessage({ type: "embed", id, data: buffer }, [buffer]);
    });
  } catch {
    return null;
  }
}

/** Cosine similarity of the query against every indexed card, best first. */
export async function searchIndex(
  query: Float32Array,
  index: EmbeddingIndex,
  topK = 5,
): Promise<EmbeddingHit[]> {
  const scores = new Float32Array(index.ids.length);
  for (let row = 0; row < index.ids.length; row++) {
    scores[row] = cosineWithRow(query, index, row);
    // Yield every 4096 rows (~2M multiply-adds) to keep taps responsive.
    if (row > 0 && row % 4096 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  const order = Array.from({ length: scores.length }, (_, i) => i).sort(
    (a, b) => scores[b] - scores[a],
  );
  return order.slice(0, topK).map((row) => ({
    id: index.ids[row],
    name: index.names[row],
    score: scores[row],
  }));
}

/** Cosine similarity for specific candidate ids (skips ids not in the index). */
export function candidateCosines(
  query: Float32Array,
  ids: string[],
  index: EmbeddingIndex,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const id of ids) {
    const row = index.byId.get(id);
    if (row !== undefined) out.set(id, cosineWithRow(query, index, row));
  }
  return out;
}

/**
 * Maps cosine similarity onto the 0..1 "visual score" scale the scorer
 * expects. Measured on MobileCLIP-S0 full-card embeddings: same printing
 * photographed vs clean scan ≈ 0.85–0.95, same-art reprint ≈ 0.85,
 * alternate art of same Pokémon ≈ 0.6–0.8, unrelated cards ≈ 0.45–0.65
 * (card layouts correlate strongly, so the useful band starts higher).
 */
export function calibrateCosine(cos: number): number {
  return Math.max(0, Math.min(1, (cos - 0.35) / 0.55));
}
