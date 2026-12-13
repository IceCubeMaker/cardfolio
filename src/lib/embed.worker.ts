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

async function ensureSession(modelUrl: string): Promise<Session> {
  if (session) return session;
  if (!initPromise) {
    initPromise = (async () => {
      ort.env.wasm.wasmPaths = WASM_PATHS;
      if (typeof crossOriginIsolated !== "undefined") {
        ort.env.wasm.numThreads = crossOriginIsolated ? 4 : 1;
      }
      try {
        // WebGPU session creation can hang on some Android Chrome builds.
        session = await race(
          ort.InferenceSession.create(modelUrl, {
            executionProviders: ["webgpu"],
          }),
          3000,
          "webgpu session timeout",
        );
      } catch {
        session = await race(
          ort.InferenceSession.create(modelUrl, {
            executionProviders: ["wasm"],
          }),
          20000,
          "wasm session timeout",
        );
      }
      return session;
    })();
  }
  return initPromise;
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
    data?: ArrayBuffer;
  };
  try {
    if (msg.type === "init") {
      await ensureSession(msg.modelUrl ?? "");
      ctx.postMessage({ type: "ready" });
      return;
    }
    if (msg.type === "embed") {
      const s = await ensureSession(msg.modelUrl ?? "");
      const input = new Float32Array(msg.data ?? new ArrayBuffer(0));
      const tensor = new ort.Tensor("float32", input, [1, 3, 256, 256]);
      const outputs = await s.run({ pixel_values: tensor });
      const raw = outputs["image_embeds"].data as Float32Array;
      const vec = new Float32Array(512);
      let norm = 0;
      for (let i = 0; i < 512; i++) {
        vec[i] = raw[i] ?? 0;
        norm += vec[i] * vec[i];
      }
      norm = Math.sqrt(norm) || 1;
      for (let i = 0; i < 512; i++) vec[i] /= norm;
      ctx.postMessage({ type: "embed", id: msg.id, vec: vec.buffer }, [
        vec.buffer,
      ]);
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
