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
import { normalizeKey } from "./parse";

export interface EmbeddingIndex {
  ids: string[];
  names: string[];
  /** Reference image URL per row (index meta), or null when unknown. */
  imgs: (string | null)[];
  dim: number;
  /** Decoded float32 matrix, rows L2-normalised (converted once at load). */
  data: Float32Array;
  byId: Map<string, number>;
  /**
   * Fallback lookup by "NAME|NUMBER" for cards whose id differs between
   * the index source (TCGdex) and the app's API (pokemontcg.io), e.g.
   * sv04-008 vs sv4-8, swsh12.5-087 vs sv3pt5-87.
   */
  byNameNumber: Map<string, number>;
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
/** Embeds sent to the worker whose reply has not arrived yet. */
let embedsInFlight = 0;
/** When the current in-flight embed was handed to the worker. */
let embedStartedAt = 0;
/** Vectors that arrived after their caller stopped waiting. */
const lateEmbeds: { vec: Float32Array; at: number }[] = [];

/**
 * Takes an embedding that finished after its attempt had already moved on
 * (the normal case on a phone, where one frame costs seconds). Returns null
 * when there is nothing recent enough to be about the current frame.
 */
export function takeLateEmbed(maxAgeMs = 12000): Float32Array | null {
  while (lateEmbeds.length > 0) {
    const item = lateEmbeds.pop() as { vec: Float32Array; at: number };
    if (Date.now() - item.at <= maxAgeMs) return item.vec;
  }
  return null;
}
/** Duration of the most recent successful inference, in ms (0 = unknown). */
let lastEmbedMs = 0;
/** Execution provider the worker settled on, once known. */
let activeBackend: string | null = null;
let indexPromise: Promise<EmbeddingIndex> | null = null;
let cachedReady: ReadyEmbeddings | null = null;

function modelUrl(): string {
  return `${import.meta.env.BASE_URL}models/vision_model.onnx`;
}
/**
 * Bump whenever models/index.bin + index-meta.json are rebuilt: the server
 * marks /models/ immutable for a year, so phones only refetch on a new URL.
 * v2: +873 pokemontcg.io printings TCGdex lacked (Shiny Vault, galleries…).
 */
const INDEX_VERSION = 2;
function indexUrl(): string {
  return `${import.meta.env.BASE_URL}models/index.bin?v=${INDEX_VERSION}`;
}
function metaUrl(): string {
  return `${import.meta.env.BASE_URL}models/index-meta.json?v=${INDEX_VERSION}`;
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
  embedsInFlight = 0;
}

/**
 * True while a previous frame is still being embedded. Mobile WASM needs
 * several seconds per frame; queueing more just makes every one of them
 * slower (and starves the page), so callers skip the pass instead.
 */
export function embedBusy(): boolean {
  return embedsInFlight > 0;
}

/**
 * True when an embed has been in flight for so long that the worker is
 * wedged rather than slow — a WebGPU session on some Android drivers accepts
 * the model and then never completes a run.
 */
export function embedStuck(ms = 15000): boolean {
  return embedsInFlight > 0 && embedStartedAt > 0 && Date.now() - embedStartedAt > ms;
}

/** Execution provider to switch to after a wedged run (null = no better one). */
export function fallbackBackend(): "wasm" | "webgpu" | null {
  if (activeBackend === "webgpu") return "wasm";
  return null;
}

/**
 * Throws the worker away (dropping anything queued) and remembers a different
 * execution provider, then warms a fresh one in the background. The index
 * lives on the main thread, so only session creation is repeated.
 */
export function resetEmbedWorker(preferBackend?: "wasm" | "webgpu"): void {
  failPendingEmbeds();
  try {
    worker?.terminate();
  } catch {
    /* already gone */
  }
  worker = null;
  workerReadyFlag = false;
  workerInitPromise = null;
  initSettle = null;
  activeBackend = null;
  lastEmbedMs = 0;
  if (preferBackend === "wasm") markGpuFailed();
  if (preferBackend) {
    try {
      window.localStorage.setItem(EMBED_BACKEND_KEY, preferBackend);
    } catch {
      /* private mode */
    }
  }
  prewarmEmbeddings();
}

/**
 * How long this device takes to embed one frame (ms, 0 = not measured yet)
 * and which execution provider is running — both feed the diagnostics
 * readout and the caller's timeout budget.
 */
export function embedTiming(): { ms: number; backend: string | null } {
  return { ms: lastEmbedMs, backend: activeBackend };
}

/**
 * Inference runs in a dedicated worker: a main-thread WASM run blocks
 * touch/paint for seconds on phones and cannot be interrupted by JS
 * timeouts. The worker owns the ONNX session; the main thread only
 * sends pixels and receives vectors.
 */
const EMBED_BACKEND_KEY = "cardfolio-embed-backend";
/** When the GPU last failed its probe (ms epoch); retried after 3 days. */
const GPU_FAIL_KEY = "cardfolio-gpu-fail";
const GPU_RETRY_MS = 3 * 24 * 3600 * 1000;

let gpuProbeNote = "";
/** Outcome of the background WebGPU probe, for the diagnostics readout. */
export function gpuProbeStatus(): string {
  return gpuProbeNote;
}

function gpuProbeDue(): boolean {
  try {
    const at = Number(window.localStorage.getItem(GPU_FAIL_KEY) ?? 0);
    return !(at > 0 && Date.now() - at < GPU_RETRY_MS);
  } catch {
    return true;
  }
}

function markGpuFailed(): void {
  try {
    window.localStorage.setItem(GPU_FAIL_KEY, String(Date.now()));
  } catch {
    /* private mode */
  }
}

/** The execution provider that worked last time, if the page remembers one. */
function embedBackendHint(): string | undefined {
  try {
    const v = window.localStorage.getItem(EMBED_BACKEND_KEY);
    return v === "webgpu" || v === "wasm" ? v : undefined;
  } catch {
    return undefined;
  }
}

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
          backend?: string;
          ms?: number;
          ok?: boolean;
          reason?: string;
          gpuMs?: number;
          wasmMs?: number;
        };
        if (m.type === "gpu-probe") {
          if (m.ok) {
            activeBackend = "webgpu";
            if (m.gpuMs) lastEmbedMs = m.gpuMs;
            gpuProbeNote = `gpu on: ${m.gpuMs}ms vs wasm ${m.wasmMs}ms`;
            try {
              window.localStorage.setItem(EMBED_BACKEND_KEY, "webgpu");
              window.localStorage.removeItem(GPU_FAIL_KEY);
            } catch {
              /* private mode */
            }
          } else {
            gpuProbeNote = `gpu off: ${m.reason ?? "failed"}`;
            if (m.reason !== "no webgpu") markGpuFailed();
          }
          return;
        }
        if (m.type === "ready") {
          workerReadyFlag = true;
          if (m.backend === "webgpu" || m.backend === "wasm") {
            activeBackend = m.backend;
          }
          // Remember which execution provider won: WebGPU session creation
          // costs a 3 s hang on some Android builds before falling back.
          if (m.backend === "webgpu" || m.backend === "wasm") {
            try {
              window.localStorage.setItem(EMBED_BACKEND_KEY, m.backend);
            } catch {
              /* private mode: just probe again next time */
            }
          }
          initSettle?.resolve();
          initSettle = null;
        } else if (m.type === "error") {
          initSettle?.reject(new Error(m.message ?? "worker init failed"));
          initSettle = null;
        } else if (m.type === "embed") {
          if (embedsInFlight > 0) embedsInFlight -= 1;
          if (embedsInFlight === 0) embedStartedAt = 0;
          if (typeof m.ms === "number" && m.ms > 0) lastEmbedMs = m.ms;
          const resolve = pendingEmbeds.get(m.id ?? -1);
          if (resolve) {
            pendingEmbeds.delete(m.id as number);
            resolve(m.error ? null : new Float32Array(m.vec as ArrayBuffer));
          } else if (!m.error && m.vec) {
            // The caller gave up waiting (short budget on a slow device).
            // Keep the vector anyway: the next attempt reuses it instead of
            // paying for another 6-second inference.
            lateEmbeds.push({ vec: new Float32Array(m.vec), at: Date.now() });
            if (lateEmbeds.length > 3) lateEmbeds.shift();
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
          // Workers have no localStorage, so the page passes the last winner.
          backend: embedBackendHint(),
          probeGpu: embedBackendHint() !== "webgpu" && gpuProbeDue(),
        });
        setTimeout(() => {
          if (initSettle) {
            // Terminate the zombie so a late "ready" from it cannot
            // resurrect state for a worker we have abandoned.
            try {
              w.terminate();
            } catch {
              /* already dead */
            }
            if (worker === w) {
              worker = null;
              workerInitPromise = null;
              workerReadyFlag = false;
            }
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

export function normalizeNumberPart(value: string): string {
  return value
    .toUpperCase()
    .replace(/[0-9]+/g, (digits) => String(parseInt(digits, 10)));
}

function numberPartOfId(id: string): string {
  const dash = id.indexOf("-");
  return dash > 0 ? id.slice(dash + 1) : "";
}

function buildNameNumber(ids: string[], names: string[]): Map<string, number> {
  const map = new Map<string, number>();
  ids.forEach((id, i) => {
    const key = `${normalizeKey(names[i] ?? "")}|${normalizeNumberPart(numberPartOfId(id))}`;
    if (!map.has(key)) map.set(key, i);
  });
  return map;
}

function raceTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(label)), ms),
    ),
  ]);
}

async function loadIndex(): Promise<EmbeddingIndex> {
  const metaResponse = await raceTimeout(fetch(metaUrl()), 20000, "index meta timeout");
  if (!metaResponse.ok) throw new Error("Embedding index unavailable");
  const meta = (await metaResponse.json()) as {
    ids: string[];
    names: string[];
    imgs?: (string | null)[];
  };
  const imgs: (string | null)[] = meta.ids.map(
    (_, i) => meta.imgs?.[i] ?? null,
  );
  const byNameNumber = buildNameNumber(meta.ids, meta.names);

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
        return {
          ids: meta.ids,
          names: meta.names,
          imgs,
          dim,
          data,
          byId,
          byNameNumber,
        };
      }
    }
  } catch {
    /* Cache Storage unavailable: decode from float16 below */
  }

  const binResponse = await raceTimeout(fetch(indexUrl()), 20000, "index timeout");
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

  return {
    ids: meta.ids,
    names: meta.names,
    imgs,
    dim,
    data,
    byId,
    byNameNumber,
  };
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
      // embed doesn't pay session/JIT startup inside a scan attempt. It is
      // also the cheapest possible health check: a WebGPU session that
      // accepts the model but never finishes a run would otherwise keep the
      // worker busy for the rest of the session, and every scan attempt
      // after that reported "embed busy" and never embedded anything.
      try {
        const blank = document.createElement("canvas");
        blank.width = 8;
        blank.height = 8;
        const warmed = await Promise.race([
          embedCanvas(blank).then((v) => v !== null),
          new Promise<boolean>((resolve) =>
            window.setTimeout(() => resolve(false), 9000),
          ),
        ]);
        if (!warmed) {
          const next = fallbackBackend();
          if (next) {
            console.warn(`[embed] warmup stalled on ${activeBackend}; retrying on ${next}`);
            resetEmbedWorker(next);
            return;
          }
          failPendingEmbeds();
        }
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
    // Landscape canvases (rotated rescue variants, sideways uploads):
    // center-crop to card portrait aspect first so the artwork window
    // lands on the art instead of mostly background.
    const cropW =
      canvas.width > canvas.height
        ? Math.min(canvas.width, canvas.height * (63 / 88))
        : canvas.width;
    const cropH = canvas.width > canvas.height ? canvas.height : canvas.height;
    const offX = (canvas.width - cropW) / 2;
    ctx.drawImage(
      canvas,
      offX + cropW * ART_REGION.x,
      cropH * ART_REGION.y,
      cropW * ART_REGION.w,
      cropH * ART_REGION.h,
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
    embedsInFlight += 1;
    embedStartedAt = Date.now();
    return await new Promise<Float32Array | null>((resolve) => {
      pendingEmbeds.set(id, resolve);
      worker?.postMessage({ type: "embed", id, data: buffer }, [buffer]);
    });
  } catch {
    if (embedsInFlight > 0) embedsInFlight -= 1;
    return null;
  }
}

/** Cosine similarity of the query against every indexed card, best first. */
export async function searchIndex(
  query: Float32Array,
  index: EmbeddingIndex,
  topK = 5,
): Promise<EmbeddingHit[]> {
  // Single pass with a bounded top-K list: no 22k-element score array and no
  // full sort (which was most of the main-thread time and garbage per frame).
  const rows: number[] = [];
  const best: number[] = [];
  // Yield rarely, and only while there is still work left: each
  // setTimeout(0) costs a frame of touch latency (~4 ms on phones).
  const CHUNK = 8192;
  for (let row = 0; row < index.ids.length; row++) {
    if (row > 0 && row % CHUNK === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const score = cosineWithRow(query, index, row);
    if (rows.length === topK && score <= best[topK - 1]) continue;
    let at = rows.length;
    while (at > 0 && best[at - 1] < score) at--;
    rows.splice(at, 0, row);
    best.splice(at, 0, score);
    if (rows.length > topK) {
      rows.pop();
      best.pop();
    }
  }
  return rows.map((row, i) => ({
    id: index.ids[row],
    name: index.names[row],
    score: best[i],
  }));
}

/** Cosine similarity for specific candidate ids (skips ids not in the index). */
export function candidateCosines(
  query: Float32Array,
  cards: { id: string; name: string; number: string }[],
  index: EmbeddingIndex,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const card of cards) {
    let row = index.byId.get(card.id);
    if (row === undefined) {
      const key = `${normalizeKey(card.name)}|${normalizeNumberPart(card.number)}`;
      row = index.byNameNumber.get(key);
    }
    if (row !== undefined) out.set(card.id, cosineWithRow(query, index, row));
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
