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

export type EmbeddingSession = {
  run: (
    feeds: Record<string, unknown>,
  ) => Promise<Record<string, { data: ArrayLike<number> }>>;
};

export interface ReadyEmbeddings {
  session: EmbeddingSession;
  index: EmbeddingIndex;
}

const DIM = 512;
const WASM_PATHS = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";

let sessionPromise: Promise<EmbeddingSession> | null = null;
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

async function loadSession(): Promise<EmbeddingSession> {
  const ort = await import("onnxruntime-web");
  ort.env.wasm.wasmPaths = WASM_PATHS;
  if (typeof crossOriginIsolated !== "undefined") {
    ort.env.wasm.numThreads = crossOriginIsolated ? 4 : 1;
  }
  const url = modelUrl();
  try {
    const session = await ort.InferenceSession.create(url, {
      executionProviders: ["webgpu"],
    });
    return session as unknown as EmbeddingSession;
  } catch {
    const session = await ort.InferenceSession.create(url, {
      executionProviders: ["wasm"],
    });
    return session as unknown as EmbeddingSession;
  }
}

async function loadIndex(): Promise<EmbeddingIndex> {
  const [binResponse, metaResponse] = await Promise.all([
    fetch(indexUrl()),
    fetch(metaUrl()),
  ]);
  if (!binResponse.ok || !metaResponse.ok) {
    throw new Error("Embedding index unavailable");
  }
  const [buffer, meta] = await Promise.all([
    binResponse.arrayBuffer(),
    metaResponse.json() as Promise<{ ids: string[]; names: string[] }>,
  ]);
  const view = new DataView(buffer);
  const count = view.getUint32(0, true);
  const dim = view.getUint32(4, true);
  if (dim !== DIM || count !== meta.ids.length) {
    throw new Error("Embedding index malformed");
  }
  const raw = new Uint16Array(buffer, 8);
  const data = new Float32Array(count * dim);
  for (let i = 0; i < raw.length; i++) data[i] = halfToFloat(raw[i]);
  const byId = new Map<string, number>();
  meta.ids.forEach((id, i) => byId.set(id, i));
  return { ids: meta.ids, names: meta.names, dim, data, byId };
}

/** Starts loading model + index without blocking the caller. */
export function prewarmEmbeddings(): void {
  document.documentElement.dataset.coop = crossOriginIsolated ? "1" : "0";
  if (!sessionPromise) {
    sessionPromise = loadSession().catch((err) => {
      sessionPromise = null;
      throw err;
    });
  }
  if (!indexPromise) {
    indexPromise = loadIndex().catch((err) => {
      indexPromise = null;
      throw err;
    });
  }
  void sessionPromise.catch(() => undefined);
  void indexPromise.catch(() => undefined);
  void Promise.all([sessionPromise, indexPromise])
    .then(async ([session, index]) => {
      cachedReady = { session, index };
      document.documentElement.dataset.coop = crossOriginIsolated ? "1" : "0";
      // Warmup inference now, during camera start, so the first real
      // embed doesn't pay session/JIT startup inside a scan attempt.
      try {
        const blank = document.createElement("canvas");
        blank.width = 8;
        blank.height = 8;
        await embedCanvas(blank, session);
      } catch {
        /* best-effort */
      }
    })
    .catch(() => {
      cachedReady = null;
    });
}

/** Non-blocking: returns the loaded session+index, or null if not ready yet. */
export function peekReadyEmbeddings(): ReadyEmbeddings | null {
  return cachedReady;
}

/** Resolves when embeddings are ready, or null after the timeout. */
export async function readyEmbeddings(
  timeoutMs = 3000,
): Promise<ReadyEmbeddings | null> {
  prewarmEmbeddings();
  try {
    return await Promise.race([
      Promise.all([sessionPromise!, indexPromise!]).then(
        ([session, index]) => ({
          session,
          index,
        }),
      ),
      new Promise<null>((resolve) =>
        window.setTimeout(() => resolve(null), timeoutMs),
      ),
    ]);
  } catch {
    return null;
  }
}

function halfToFloat(h: number): number {
  const sign = (h >> 15) & 1;
  const exp = (h >> 10) & 0x1f;
  const frac = h & 0x3ff;
  let value: number;
  if (exp === 0) value = (frac / 1024) * 2 ** -14;
  else if (exp === 31) value = frac === 0 ? Infinity : NaN;
  else value = (1 + frac / 1024) * 2 ** (exp - 15);
  return sign ? -value : value;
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
  session: EmbeddingSession,
): Promise<Float32Array | null> {
  try {
    const ort = await import("onnxruntime-web");
    const small = document.createElement("canvas");
    small.width = 256;
    small.height = 256;
    const ctx = small.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, 256, 256);
    const { data } = ctx.getImageData(0, 0, 256, 256);
    const input = new Float32Array(3 * 256 * 256);
    for (let i = 0; i < 256 * 256; i++) {
      input[i] = data[i * 4] / 255;
      input[256 * 256 + i] = data[i * 4 + 1] / 255;
      input[2 * 256 * 256 + i] = data[i * 4 + 2] / 255;
    }
    const tensor = new ort.Tensor("float32", input, [1, 3, 256, 256]);
    const outputs = await session.run({ pixel_values: tensor });
    const raw = outputs["image_embeds"]?.data;
    if (!raw || raw.length < DIM) return null;
    const vector = new Float32Array(DIM);
    let norm = 0;
    for (let i = 0; i < DIM; i++) {
      vector[i] = raw[i];
      norm += raw[i] * raw[i];
    }
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < DIM; i++) vector[i] /= norm;
    return vector;
  } catch {
    return null;
  }
}

/** Cosine similarity of the query against every indexed card, best first. */
export function searchIndex(
  query: Float32Array,
  index: EmbeddingIndex,
  topK = 5,
): EmbeddingHit[] {
  const scores = new Float32Array(index.ids.length);
  for (let row = 0; row < index.ids.length; row++) {
    scores[row] = cosineWithRow(query, index, row);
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
