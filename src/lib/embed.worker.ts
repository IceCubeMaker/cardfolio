/**
 * Embedding worker: owns the ONNX session off the main thread.
 * A WASM inference on the main thread blocks touch/paint for seconds
 * on phones; in a worker it never does. Messages:
 *   in:  { type: "init", modelUrl }
 *        { type: "embed", id: number, modelUrl, data: ArrayBuffer (CHW f32) }
 *   out: { type: "ready" } | { type: "error", message }
 *        { type: "embed", id, vec?: ArrayBuffer, error?: string }
 */
import * as ort from "onnxruntime-web";

const WASM_PATHS = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";

type Session = Awaited<ReturnType<typeof ort.InferenceSession.create>>;
let session: Session | null = null;
let initPromise: Promise<Session> | null = null;

function race<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(label)), ms),
    ),
  ]);
}

async function ensureSession(
  modelUrl: string,
  hint?: string,
): Promise<Session> {
  if (session) return session;
  if (!initPromise) {
    initPromise = (async () => {
      ort.env.wasm.wasmPaths = WASM_PATHS;
      if (typeof crossOriginIsolated !== "undefined") {
        ort.env.wasm.numThreads = crossOriginIsolated ? 4 : 1;
      }
      // WASM always works, so it comes up first and scanning can start; the
      // GPU is tried afterwards in the background (see tryGpuUpgrade). Only a
      // device that has already proven WebGPU starts on it directly. The old
      // order gave WebGPU 3 s to compile its shaders — a phone needs longer —
      // and the resulting WASM fallback was then remembered for good.
      const order =
        hint === "webgpu"
          ? (["webgpu", "wasm"] as const)
          : (["wasm"] as const);
      let lastErr: unknown = null;
      for (const ep of order) {
        try {
          session = await race(
            ort.InferenceSession.create(modelUrl, { executionProviders: [ep] }),
            ep === "webgpu" ? 20000 : 30000,
            `${ep} session timeout`,
          );
          backend = ep;
          return session;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr ?? new Error("no execution provider");
    })();
  }
  return initPromise;
}

/** Execution provider actually in use, reported to the page on ready. */
let backend: "webgpu" | "wasm" | null = null;

// One inference at a time: ORT sessions do not take overlapping runs, and the
// GPU probe below shares the WASM session with live scans.
let runChain: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const next = runChain.then(fn, fn);
  runChain = next.catch(() => undefined);
  return next;
}

function embedOf(raw: Float32Array): Float32Array {
  const vec = new Float32Array(512);
  let norm = 0;
  for (let i = 0; i < 512; i++) {
    vec[i] = raw[i] ?? 0;
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < 512; i++) vec[i] /= norm;
  return vec;
}

async function runOn(s: Session, input: Float32Array): Promise<Float32Array> {
  const tensor = new ort.Tensor("float32", input, [1, 3, 256, 256]);
  const outputs = await s.run({ pixel_values: tensor });
  return embedOf(outputs["image_embeds"].data as Float32Array);
}

let gpuProbeStarted = false;

/**
 * Builds a WebGPU session next to the running WASM one and switches over
 * only if it gives the same embedding (cosine >= 0.98 on a test image) and
 * is clearly faster. The first GPU run compiles shaders, so it is timed on
 * the second run. Any failure leaves WASM in charge.
 */
async function tryGpuUpgrade(modelUrl: string): Promise<void> {
  if (gpuProbeStarted || backend !== "wasm" || !session) return;
  if (!(self as unknown as { navigator?: { gpu?: unknown } }).navigator?.gpu) {
    ctx.postMessage({ type: "gpu-probe", ok: false, reason: "no webgpu" });
    return;
  }
  gpuProbeStarted = true;
  const wasmSession = session;
  let gpu: Session | null = null;
  try {
    gpu = await race(
      ort.InferenceSession.create(modelUrl, { executionProviders: ["webgpu"] }),
      60000,
      "webgpu create timeout",
    );
    // Deterministic, image-like test input (smooth gradients + texture).
    const probe = new Float32Array(3 * 256 * 256);
    for (let c = 0; c < 3; c++)
      for (let y = 0; y < 256; y++)
        for (let x = 0; x < 256; x++)
          probe[c * 65536 + y * 256 + x] =
            Math.sin((x + c * 40) / 23) * 0.8 + Math.cos((y * (c + 1)) / 31) * 0.6;
    await race(runOn(gpu, probe.slice()), 60000, "webgpu warmup timeout");
    const g0 = Date.now();
    const gVec = await race(runOn(gpu, probe.slice()), 10000, "webgpu run timeout");
    const gpuMs = Date.now() - g0;
    const w0 = Date.now();
    const wVec = await locked(() => runOn(wasmSession, probe.slice()));
    const wasmMs = Date.now() - w0;
    let cos = 0;
    for (let i = 0; i < 512; i++) cos += gVec[i] * wVec[i];
    if (cos >= 0.98 && gpuMs < wasmMs * 0.7) {
      await locked(async () => {
        session = gpu;
        backend = "webgpu";
      });
      ctx.postMessage({ type: "gpu-probe", ok: true, gpuMs, wasmMs, cos });
      return;
    }
    ctx.postMessage({
      type: "gpu-probe",
      ok: false,
      reason: cos < 0.98 ? `mismatch ${cos.toFixed(3)}` : `slower ${gpuMs}ms vs ${wasmMs}ms`,
      gpuMs,
      wasmMs,
    });
  } catch (err) {
    ctx.postMessage({
      type: "gpu-probe",
      ok: false,
      reason: String((err as Error)?.message ?? err).slice(0, 80),
    });
  }
  try {
    await gpu?.release();
  } catch {
    /* gone */
  }
}

const ctx = self as unknown as {
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
  onmessage: ((e: MessageEvent) => void) | null;
};

ctx.onmessage = async (e: MessageEvent) => {
  const msg = e.data as {
    type?: string;
    id?: number;
    modelUrl?: string;
    backend?: string;
    data?: ArrayBuffer;
  };
  try {
    if (msg.type === "init") {
      await ensureSession(msg.modelUrl ?? "", msg.backend);
      ctx.postMessage({ type: "ready", backend });
      if ((msg as { probeGpu?: boolean }).probeGpu) {
        void tryGpuUpgrade(msg.modelUrl ?? "");
      }
      return;
    }
    if (msg.type === "embed") {
      await ensureSession(msg.modelUrl ?? "", msg.backend);
      const input = new Float32Array(msg.data ?? new ArrayBuffer(0));
      let started = 0;
      // `session` is read inside the lock so a GPU switch applies at once.
      const vec = await locked(() => {
        started = Date.now();
        return runOn(session as Session, input);
      });
      // Inference time is reported back so the page can size its timeout
      // from what this device actually costs (mobile WASM is 50-100x slower
      // than a laptop, and a fixed 4 s budget is why every embed "timed out").
      ctx.postMessage(
        { type: "embed", id: msg.id, vec: vec.buffer, ms: Date.now() - started },
        [vec.buffer],
      );
    }
  } catch (err) {
    if (msg.type === "embed") {
      ctx.postMessage({
        type: "embed",
        id: msg.id,
        error: String((err as Error)?.message ?? err),
      });
    } else {
      ctx.postMessage({ type: "error", message: String(err) });
    }
  }
};
