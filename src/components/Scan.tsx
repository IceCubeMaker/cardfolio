import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CardInfo,
  CardDetail,
  Currency,
  Observation,
  SetLite,
} from "../types";
import {
  fetchCardsByIds,
  getSetNames,
  lastApiError,
  searchCardsByName,
  searchCardsDetailed,
  prefetchPool,
  searchByNumberTotal,
} from "../lib/api";
import { rankCandidates, type MatchCandidate } from "../lib/match";
import {
  addObservation,
  canonicalizeName,
  emptyEvidence,
  isDecided,
  isReprintTie,
  artworkPicksPrinting,
  presentationTop,
  confidenceReport,
  type ConfidenceReport,
  progressHint,
  scoreCandidates,
  summarizeEvidence,
  topVote,
  type Evidence,
  type ScoredCandidate,
  nameSimilarity,
} from "../lib/identify";
import {
  calibrateCosine,
  candidateCosines,
  normalizeNumberPart,
  gpuProbeStatus,
  type EmbeddingHit,
  type EmbeddingIndex,
  embedCanvas,
  embedBusy,
  embedStuck,
  fallbackBackend,
  resetEmbedWorker,
  embedTiming,
  takeLateEmbed,
  embeddingLoadState,
  peekReadyEmbeddings,
  prewarmEmbeddings,
  searchIndex,
  visionEnabled,
} from "../lib/embed";
import {
  candidateFeatures,
  featuresFromCanvas,
  frameTypeGuess,
  scoreAgainst,
  type VisualFeatures,
} from "../lib/visual";
import { locateCard, quadSkew, warpQuad } from "../lib/locate";
import { normalizeKey } from "../lib/parse";
import {
  cropToCanvas,
  BLUR_FLOOR,
  frameSharpness,
  meanAbsDiff,
  frameSignature,
  imageToCanvas,
  observeCanvas,
  prewarmOcr,
  resetOcrWorker,
  scanCanvas,
  type ScanGuess,
} from "../lib/scan";
import { CandidateRow } from "./CandidateRow";
import { Icon, Spinner } from "./ui";

type Phase = "starting" | "live" | "reading" | "results" | "error";

const CARD_ASPECT = 63 / 88;

/** getUserMedia can hang (driver, another app); never leave the UI waiting forever. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function describeCameraError(err: unknown): string {
  const name = (err as { name?: string })?.name;
  if (name === "timeout")
    return "The camera did not respond. Close other apps using it, or upload a photo.";
  if (name === "NotAllowedError")
    return "Camera permission was blocked. Allow it in your browser, or upload a photo.";
  if (name === "NotFoundError")
    return "No camera found on this device. Upload a photo instead.";
  if (name === "NotReadableError")
    return "The camera is busy in another app. Close it and try again.";
  if (name === "SecurityError")
    return "Camera needs a secure (https) page. Upload a photo instead.";
  return "The camera could not start. Upload a photo instead.";
}

function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong. Try again or search manually.";
}

/**
 * Thumbnail URL for a captured frame. The preview is displayed at a few
 * hundred CSS pixels, so encoding the full 1000 px capture as JPEG costs tens
 * of milliseconds of main-thread time for nothing.
 */
function previewUrl(canvas: HTMLCanvasElement): string {
  const maxWidth = 640;
  try {
    if (canvas.width <= maxWidth) return canvas.toDataURL("image/jpeg", 0.82);
    const small = document.createElement("canvas");
    small.width = maxWidth;
    small.height = Math.max(
      1,
      Math.round((canvas.height * maxWidth) / canvas.width),
    );
    const ctx = small.getContext("2d");
    if (!ctx) return canvas.toDataURL("image/jpeg", 0.82);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, 0, 0, small.width, small.height);
    return small.toDataURL("image/jpeg", 0.82);
  } catch {
    return canvas.toDataURL("image/jpeg", 0.82);
  }
}

/**
 * Finds the card in a capture and warps it upright; falls back to the
 * untouched crop when no card-like quadrilateral is confident. `warped` says
 * the output *is* the card edge to edge — OCR needs to know, because a guide
 * crop has exactly the same aspect ratio and the text bands would otherwise be
 * measured against the blanket instead of the card.
 */
async function straighten(
  canvas: HTMLCanvasElement,
): Promise<{ canvas: HTMLCanvasElement; warped: boolean }> {
  try {
    const quad = locateCard(canvas, {
      minArea: 0.05,
      onReject: (stage, info) =>
        console.log("[scan] locate reject", stage, JSON.stringify(info)),
    });
    if (!quad || quad.score < 0.55) return { canvas, warped: false };
    // Warp when the card is tilted *or* sits inside the frame with margin:
    // every fixed band and the artwork window assume the card fills the
    // canvas, so an unwarped offset capture feeds the wrong pixels to both.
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
    const share =
      ((x1 - x0) * (y1 - y0)) / Math.max(1, canvas.width * canvas.height);
    // Side-length aspect (not bounding-box): a sideways card's bbox is
    // landscape even though the card itself is portrait-shaped.
    const topLen = Math.hypot(
      quad.points[1].x - quad.points[0].x,
      quad.points[1].y - quad.points[0].y,
    );
    const sideLen = Math.hypot(
      quad.points[3].x - quad.points[0].x,
      quad.points[3].y - quad.points[0].y,
    );
    const aspect = topLen / Math.max(1, sideLen);
    const cardLike = aspect > 0.5 && aspect < 1.05;
    if (cardLike && (quadSkew(quad) >= 0.03 || share < 0.82)) {
      const warped = await warpQuad(canvas, quad, 504, 704);
      if (warped) return { canvas: warped, warped: true };
    }
  } catch {
    /* fall through to the raw crop */
  }
  return { canvas, warped: false };
}

/**
 * Debug capture (opt-in from Diagnostics): sends the raw guide crop, the
 * located/warped card and the attempt's diagnostic line to the server, which
 * keeps the most recent few hundred for offline tuning. Fire-and-forget.
 */
async function postDebugFrame(
  raw: HTMLCanvasElement,
  located: HTMLCanvasElement,
  warped: boolean,
  diag: string,
): Promise<void> {
  try {
    await fetch(`${import.meta.env.BASE_URL}debug/frame`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        at: new Date().toISOString(),
        warped,
        diag,
        raw: raw.toDataURL("image/jpeg", 0.85),
        located: warped ? located.toDataURL("image/jpeg", 0.85) : null,
      }),
    });
  } catch {
    /* debugging aid only */
  }
}

/**
 * Resolves an embedding-index hit (TCGdex id space) to a real app card
 * (pokemontcg id space): direct fetch first, then name+number search.
 */
async function resolveHitCard(hit: {
  id: string;
  name?: string;
}): Promise<CardInfo | null> {
  const byId = await fetchCardsByIds([hit.id]).catch(() => [] as CardInfo[]);
  console.log("[scan] resolve", hit.id, "byId:", byId.length);
  if (byId[0]) return byId[0];
  const dash = hit.id.indexOf("-");
  const number = dash > 0 ? hit.id.slice(dash + 1) : "";
  if (!hit.name) return null;
  const found = await searchCardsByName(hit.name, {
    number: number ? normalizeNumberPart(number) : undefined,
    pageSize: 50,
  }).catch(() => [] as CardInfo[]);
  console.log("[scan] resolve search:", found.length, "for", hit.name, number);
  if (found.length === 0) return null;
  const norm = (v: string) =>
    v.toUpperCase().replace(/[0-9]+/g, (d) => String(parseInt(d, 10)));
  return found.find((c) => norm(c.number) === norm(number)) ?? found[0];
}

// Every card name the artwork index knows, grouped by length for a quick
// fuzzy check. Built once per loaded index.
let knownNamesIndex: EmbeddingIndex | null = null;
let knownByKey = new Map<string, string>();
let knownByLength = new Map<number, string[]>();

function levenshteinRatio(a: string, b: string): number {
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  if (!m || !n) return 0;
  let prev = new Array<number>(n + 1);
  let cur = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    [prev, cur] = [cur, prev];
  }
  return 1 - prev[n] / Math.max(m, n);
}

/**
 * Snaps an OCR'd name to a real card name, locally and in a few ms. Returns
 * null for junk ("Bea anil"), which used to cost a 5 s walk through ten
 * widening database queries that could never succeed. Names the artwork
 * just suggested win close calls.
 */
function snapToKnownName(
  raw: string,
  index: EmbeddingIndex,
  preferred: string[],
): string | null {
  if (knownNamesIndex !== index) {
    knownNamesIndex = index;
    knownByKey = new Map();
    knownByLength = new Map();
    for (const name of index.names) {
      const key = normalizeKey(name ?? "");
      if (!key || knownByKey.has(key)) continue;
      knownByKey.set(key, name);
      const bucket = knownByLength.get(key.length);
      if (bucket) bucket.push(key);
      else knownByLength.set(key.length, [key]);
    }
  }
  const key = normalizeKey(raw);
  if (key.length < 3) return null;
  const exact = knownByKey.get(key);
  if (exact) return exact;
  const preferredKeys = new Set(preferred.map((n) => normalizeKey(n)));
  let best: { key: string; score: number } | null = null;
  const slack = key.length >= 8 ? 3 : 2;
  for (let len = key.length - slack; len <= key.length + slack; len++) {
    for (const candidate of knownByLength.get(len) ?? []) {
      const score =
        levenshteinRatio(key, candidate) +
        (preferredKeys.has(candidate) ? 0.1 : 0);
      if (!best || score > best.score) best = { key: candidate, score };
    }
  }
  return best && best.score >= 0.75 ? (knownByKey.get(best.key) ?? null) : null;
}

/** Rotates a canvas by an arbitrary in-plane angle (degrees, CW positive). */
function rotateCanvasByAngle(
  src: HTMLCanvasElement,
  deg: number,
): HTMLCanvasElement {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const out = document.createElement("canvas");
  out.width = Math.ceil(src.width * cos + src.height * sin);
  out.height = Math.ceil(src.width * sin + src.height * cos);
  const ctx = out.getContext("2d");
  if (!ctx) return src;
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate(rad);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return out;
}

/** Rotates a canvas by +90deg (CW) or -90deg (CCW). */
/** Rotates a canvas by 180deg (upside-down warp rescue). */
function rotate180Canvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const out = document.createElement("canvas");
  out.width = src.width;
  out.height = src.height;
  const ctx = out.getContext("2d");
  if (!ctx) return src;
  ctx.translate(src.width, src.height);
  ctx.scale(-1, -1);
  ctx.drawImage(src, 0, 0);
  return out;
}

function rotate90Canvas(
  src: HTMLCanvasElement,
  dir: 90 | -90,
): HTMLCanvasElement {
  const out = document.createElement("canvas");
  out.width = src.height;
  out.height = src.width;
  const ctx = out.getContext("2d");
  if (!ctx) return src;
  if (dir === 90) {
    ctx.translate(src.height, 0);
    ctx.rotate(Math.PI / 2);
  } else {
    ctx.translate(0, src.width);
    ctx.rotate(-Math.PI / 2);
  }
  ctx.drawImage(src, 0, 0);
  return out;
}

function dedupe(cards: CardInfo[]): CardInfo[] {
  const seen = new Set<string>();
  return cards.filter((card) =>
    seen.has(card.id) ? false : (seen.add(card.id), true),
  );
}

export function Scan({
  currency,
  scanned,
  onAdd,
  onRefresh,
  onReview,
  onManualSearch,
}: {
  currency: Currency;
  /** Cards already captured into the scanned list (quantities included). */
  scanned: number;
  onAdd: (
    card: CardInfo,
    meta?: { confidence?: number; readNumber?: string },
  ) => void;
  /** Fresher card data for a row that was captured before its lookup landed. */
  onRefresh?: (card: CardInfo, fromId?: string) => void;
  onReview: () => void;
  onManualSearch: (prefill: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  // Live outline of the card the locator sees, drawn over the video.
  const outlineRef = useRef<SVGPolygonElement>(null);
  /** Maps guide-crop canvas pixels back to CSS pixels over the video. */
  const cropMapRef = useRef<{
    x: number;
    y: number;
    k: number;
    scale: number;
    left: number;
    top: number;
  } | null>(null);
  const outlineMissRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);

  const [phase, setPhase] = useState<Phase>("starting");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  const [guess, setGuess] = useState<ScanGuess | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [candidates, setCandidates] = useState<MatchCandidate[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [progress, setProgress] = useState<{ label: string; pct: number }>({
    label: "Starting camera",
    pct: 0,
  });
  const [added, setAdded] = useState<Record<string, boolean>>({});
  const [autoScan, setAutoScan] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [liveGuess, setLiveGuess] = useState<{
    name: string;
    number?: string;
    matched: boolean;
    info?: string;
  } | null>(null);
  const [torchOn, setTorchOn] = useState(false);
  const [confidence, setConfidence] = useState<ConfidenceReport | null>({
    pct: 0,
    alive: 0,
    presentable: false,
  });
  const [stageNote, setStageNote] = useState("");
  // Brief "added to the list" confirmation over the video while auto-scanning.
  const [flash, setFlash] = useState<{ text: string; at: number } | null>(null);
  const [diag, setDiag] = useState<{
    model: string;
    last: string;
    tick: number;
  }>({
    model: "—",
    last: "—",
    tick: 0,
  });
  const diagRef = useRef(diag);
  diagRef.current = diag;
  // Opt-in: upload each attempt's frames to franz2 for offline tuning.
  const [debugFrames, setDebugFrames] = useState(
    () => localStorage.getItem("cardfolio.debugFrames") === "1",
  );
  const debugFramesRef = useRef(debugFrames);
  debugFramesRef.current = debugFrames;
  const tickCountRef = useRef(0);

  // Rolling history of attempt outcomes. `diag.last` is overwritten by the
  // next attempt's "attempt running…" heartbeat within a second or two, so
  // keep the real stage lines around to be read (or photographed).
  const [diagLog, setDiagLog] = useState<string[]>([]);
  useEffect(() => {
    const line = diag.last;
    if (line === "—" || line === "attempt running…") return;
    setDiagLog((prev) =>
      prev[prev.length - 1] === line ? prev : [...prev.slice(-5), line],
    );
  }, [diag.last]);

  // "Added <card>" confirmation fades on its own; scanning never stops for it.
  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(null), 2200);
    return () => window.clearTimeout(timer);
  }, [flash]);

  // Attempt-ownership token while a scan runs (0 = idle). A number rather
  // than a flag so an abandoned, stuck attempt cannot clear the flag of the
  // attempt that replaced it.
  const busyRef = useRef<number>(0);
  const tokenRef = useRef(0);
  const lastSigRef = useRef<Float32Array | null>(null);
  const lastAttemptRef = useRef(0);
  const lastAttemptSigRef = useRef<Float32Array | null>(null);
  const lastKeyRef = useRef("");
  // Latest props for the capture loop: autoObserve is created once (empty
  // dependency list) and reads these through refs.
  const autoScanRef = useRef(autoScan);
  autoScanRef.current = autoScan;
  const onAddRef = useRef(onAdd);
  onAddRef.current = onAdd;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  // The card captured most recently: it has to leave the guide before the
  // same card can be captured again, otherwise holding one card in frame
  // would add a copy on every attempt.
  const heldCardRef = useRef<{ id: string; lastSeen: number } | null>(null);
  // When the orientation sweeps last ran. They cost an embed per angle, so
  // they are rate-limited instead of run on every attempt.
  const sweepAtRef = useRef(0);
  // Names the artwork currently points at (best first): prefetched, and the
  // preferred spelling when an OCR'd name is snapped to a real one.
  const artNamesRef = useRef<string[]>([]);
  // Names this card's text reader produced (snapped to real names). Only these
  // count as a confirmed name — a name borrowed from the artwork does not.
  const ocrNamesRef = useRef(new Set<string>());
  // Last number/total pair looked up, so a frame does not repeat it.
  const numTotalTriedRef = useRef("");
  // Nearest neighbour of the artwork, tracked across frames. Its *name* is
  // good enough to fetch a candidate pool (and then be scored against the
  // number, set and artwork); it is never good enough to claim a card alone.
  const artSeedRef = useRef<{
    id: string;
    name: string;
    score: number;
    seen: number;
  } | null>(null);
  // Confidence of the identification currently shown in the results panel,
  // carried onto the scanned-list entry when it is added.
  const lockConfidenceRef = useRef<number | undefined>(undefined);
  // Lookup results per OCR'd name+number. Empty results are cached too —
  // but only briefly: the card database fails intermittently, and caching a
  // transient failure used to freeze the scan at "pool 0" for that name for
  // the rest of the session.
  const lookupCacheRef = useRef(
    new Map<string, { items: MatchCandidate[]; at: number }>(),
  );
  const evidenceRef = useRef<Evidence>(emptyEvidence());
  const poolRef = useRef<CardDetail[] | null>(null);
  const poolNameRef = useRef("");
  const poolTriedAtRef = useRef(0);
  const poolFailureRef = useRef("");
  const setsRef = useRef<SetLite[]>([]);
  const visualCacheRef = useRef(new Map<string, VisualFeatures>());
  const rawCropRef = useRef<HTMLCanvasElement | null>(null);
  const lastEmbedRef = useRef<{
    sig: Float32Array;
    vec: Float32Array;
    hits: EmbeddingHit[];
  } | null>(null);
  // Last frame's full OCR result. Tesseract is the slowest stage of an
  // attempt (~1 s on a phone) and is deterministic for a given image, so a
  // frame that barely moved reuses the reading instead of paying for it again.
  const lastOcrRef = useRef<{
    sig: Float32Array;
    result: Awaited<ReturnType<typeof observeCanvas>>;
  } | null>(null);
  const bestCosRef = useRef(new Map<string, { score: number; at: number }>());
  const attemptSeqRef = useRef(0);
  const modelChipShownRef = useRef(false);
  const embedBudgetRef = useRef(6000);
  const parallelOkRef = useRef(true);
  const attemptStartedRef = useRef(0);
  const attemptKindRef = useRef<"auto" | "manual">("auto");
  const attemptsRef = useRef(0);
  const ocrStrikesRef = useRef(0);
  const noteOcrTimeout = useCallback(() => {
    // Terminating the Tesseract worker mid-job makes its internal send()
    // throw on a null worker and leaves dangling promises. Only recycle
    // after repeated timeouts suggest the worker is actually wedged.
    ocrStrikesRef.current += 1;
    if (ocrStrikesRef.current >= 3) {
      ocrStrikesRef.current = 0;
      void resetOcrWorker();
    }
  }, []);
  const noteOcrSuccess = useCallback(() => {
    ocrStrikesRef.current = 0;
  }, []);
  const failStreakRef = useRef(0);
  const emptyFramesRef = useRef(0);

  useEffect(() => {
    let cancelled = false;

    async function start() {
      prewarmEmbeddings();
      if (!navigator.mediaDevices?.getUserMedia) {
        setError(
          "This browser cannot access a camera. Upload a photo instead.",
        );
        setPhase("error");
        return;
      }
      try {
        const opening = navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1920 },
            height: { ideal: 1440 },
          },
          audio: false,
        });
        let stream: MediaStream;
        try {
          stream = await withTimeout(opening, 12000);
        } catch (err) {
          // If the request resolves after we gave up, do not leak the camera.
          void opening
            .then((late) => late.getTracks().forEach((track) => track.stop()))
            .catch(() => undefined);
          throw err;
        }
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play().catch(() => undefined);
        }
        setPhase("live");
        // Fetch the OCR engine while the user lines up the first card.
        prewarmOcr(() => undefined);
        prewarmEmbeddings();
        // Set names let the identifier recognise set logos in OCR text.
        void getSetNames().then((sets) => {
          setsRef.current = sets;
        });
      } catch (err) {
        if (cancelled) return;
        setError(describeCameraError(err));
        setPhase("error");
      }
    }

    void start();
    const onWindowError = (e: ErrorEvent) => {
      setDiag((prev) => ({
        ...prev,
        last: `error: ${String(e.message).slice(0, 60)}`,
      }));
    };
    window.addEventListener("error", onWindowError);
    return () => {
      window.removeEventListener("error", onWindowError);
      cancelled = true;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    };
  }, []);

  const lookup = useCallback(
    async (
      name: string,
      number?: string,
      alternates: string[] = [],
    ): Promise<MatchCandidate[]> => {
      const attempted = new Set<string>();
      const names = [name, ...alternates]
        .map((n) => n.trim())
        .filter((n) => {
          const key = n.toLowerCase();
          if (!n || attempted.has(key)) return false;
          attempted.add(key);
          return true;
        });

      let pool: CardInfo[] = [];
      for (const candidateName of names.slice(0, 3)) {
        const cards = await searchCardsByName(candidateName, {
          number,
          pageSize: 250,
        });
        pool = pool.concat(cards);
        if (pool.length >= 8) break;
      }
      return rankCandidates(dedupe(pool), { name: names[0] ?? name, number });
    },
    [],
  );

  const grabGuideCanvas = useCallback((): HTMLCanvasElement | null => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return null;

    const view = video.getBoundingClientRect();
    if (view.width === 0 || view.height === 0) return null;

    // The capture area: the old dashed guide's box, computed rather than
    // measured from an element — centered in the viewport, card aspect,
    // min(42%, 280px) wide (min(56%, 240px) at ≤720px, matching styles.css).
    const narrow = window.matchMedia("(max-width: 720px)").matches;
    const gw = Math.min(
      view.width * (narrow ? 0.56 : 0.42),
      narrow ? 240 : 280,
    );
    const gh = (gw * 88) / 63;
    const frame = {
      left: view.left + (view.width - gw) / 2,
      top: view.top + (view.height - gh) / 2,
      width: gw,
      height: gh,
    };

    // The video is drawn with object-fit: cover, so map guide coordinates into video pixels.
    const scale = Math.max(
      view.width / video.videoWidth,
      view.height / video.videoHeight,
    );
    const drawnW = video.videoWidth * scale;
    const drawnH = video.videoHeight * scale;
    const offsetX = (view.width - drawnW) / 2;
    const offsetY = (view.height - drawnH) / 2;

    const rect = {
      x: (frame.left - view.left - offsetX) / scale,
      y: (frame.top - view.top - offsetY) / scale,
      width: frame.width / scale,
      height: frame.height / scale,
    };

    // Capture a wider region than the guide area: people naturally hold
    // cards a little low, so the name bar often sits above it. The
    // extra margin keeps the whole card in frame; OCR + embeddings are
    // robust to a bit of background, and the sharpness metric is unaffected.
    const marginX = rect.width * 0.12;
    const marginTop = rect.height * 0.22;
    const marginBottom = rect.height * 0.06;
    const wide = {
      x: Math.max(0, rect.x - marginX),
      y: Math.max(0, rect.y - marginTop),
      width: Math.min(video.videoWidth, rect.width + marginX * 2),
      height: Math.min(
        video.videoHeight,
        rect.height + marginTop + marginBottom,
      ),
    };

    try {
      const cropped = cropToCanvas(video, wide, 1000);
      rawCropRef.current = cropped;
      cropMapRef.current = {
        x: wide.x,
        y: wide.y,
        k: cropped.width / Math.max(1, Math.round(wide.width)),
        scale,
        left: video.offsetLeft + offsetX,
        top: video.offsetTop + offsetY,
      };
      return cropped;
    } catch {
      return null;
    }
  }, []);

  /**
   * Accept a card the scanner is sure about: it goes straight into the
   * scanned list and the loop keeps watching for the next one. Nothing
   * reaches the collection until the list is reviewed and added.
   * Also clears the per-card evidence, so the number read for this card
   * cannot narrow the next card's search.
   */
  const acceptScanned = useCallback(
    (card: CardInfo, confidence?: number, readNumber?: string) => {
      onAddRef.current(card, { confidence, readNumber });
      heldCardRef.current = { id: card.id, lastSeen: Date.now() };
      setFlash({ text: `Added ${card.name}`, at: Date.now() });
      setStageNote(`${card.name} — added to the list`);
      evidenceRef.current = emptyEvidence();
      bestCosRef.current.clear();
      attemptSeqRef.current = 0;
      sweepAtRef.current = 0;
      artSeedRef.current = null;
      artNamesRef.current = [];
      ocrNamesRef.current.clear();
      numTotalTriedRef.current = "";
      poolRef.current = null;
      poolNameRef.current = "";
      poolTriedAtRef.current = 0;
      poolFailureRef.current = "";
      lastEmbedRef.current = null;
      lastOcrRef.current = null;
      setLiveGuess(null);
      setConfidence(null);
      try {
        navigator.vibrate?.(30);
      } catch {
        /* unsupported */
      }
    },
    [],
  );

  /**
   * Runs the multi-region OCR + lookup pipeline on one crop.
   * Manual (upload): always lands on the results panel.
   * Auto (live loop): only locks in when a candidate matches confidently;
   * otherwise it just updates the live "detected" chip and keeps watching.
   */
  /**
   * One auto-scan attempt: fold this frame's features into the accumulated
   * evidence, eliminate candidates, and only lock in when isDecided().
   * Otherwise the live chip narrates what has been seen and what is left.
   */
  const autoObserve = useCallback(
    async (
      canvas: HTMLCanvasElement,
      token: number,
      quality = 1,
      cardFull = false,
    ) => {
      // Sequential on purpose: running OCR and the embedding model at the
      // same time exhausts memory on some phones and hangs the OCR worker
      // (attempts then never complete). Embed first (fast exit when it
      // presents), OCR only when needed.

      // Start OCR immediately: it runs in its own worker, in parallel
      // with the embedding pass below (also a worker, off the main
      // thread). Wall-clock per attempt is whichever finishes first.
      setDiag((prev) => ({ ...prev, last: "attempt running…" }));
      // The capture loop just measured this exact frame (when the straightener
      // left it alone), so reuse that signature instead of downscaling and
      // reading the same pixels a second time.
      const frameSig =
        canvas === rawCropRef.current && lastSigRef.current
          ? lastSigRef.current
          : frameSignature(canvas);
      // Tesseract is deterministic for a given image, so a frame that barely
      // moved reuses the previous reading instead of paying ~1 s again. 3/255
      // mean luminance is well inside "the same picture" (7 counts as still).
      const cachedOcr = lastOcrRef.current;
      const reuseOcr =
        cachedOcr !== null && meanAbsDiff(cachedOcr.sig, frameSig) < 3;
      const ocrPromise = reuseOcr
        ? Promise.resolve(cachedOcr!.result)
        : observeCanvas(canvas, () => undefined, setsRef.current, {
            cardFull,
          });
      void ocrPromise.catch(() => undefined);

      // Embedding pass: track each candidate's BEST cosine across
      // recent frames — semi-OK pictures add up instead of waiting for
      // one perfect shot. Present the top-3 as soon as the accumulated
      // best is confident and agrees with the current frame.
      let photoVec: Float32Array | null = null;
      let embedDiag = "embed —";
      const readyNow = peekReadyEmbeddings();
      const hasVision = readyNow !== null;
      if (readyNow) {
        try {
          const sigNow = frameSig;
          const cachedEmbed = lastEmbedRef.current;
          let hits: EmbeddingHit[];
          let embedCost = "";
          if (cachedEmbed && meanAbsDiff(cachedEmbed.sig, sigNow) < 2.5) {
            // Frame barely changed: reuse the last embedding + search
            // instead of paying both again on the main thread.
            photoVec = cachedEmbed.vec;
            hits = cachedEmbed.hits;
          } else {
            // Embeds cost seconds on a phone (single-threaded WASM), so the
            // budget must come from what this device measurably takes, and
            // never queue one embed behind another: that queue is what made
            // every attempt report "embed timeout" forever.
            const hint = embedTiming();
            if (embedBusy()) {
              if (embedStuck(15000)) {
                // The worker accepted the model but has not finished a run:
                // a wedged WebGPU session. Restart it on the other backend.
                const next = fallbackBackend();
                resetEmbedWorker(next ?? undefined);
                embedDiag = `embed stuck — restart${next ? ` on ${next}` : ""}`;
              } else {
                photoVec = takeLateEmbed();
                embedCost = "reused";
                if (!photoVec) embedDiag = "embed busy";
              }
            } else {
              const budget = Math.max(
                embedBudgetRef.current,
                hint.ms > 0 ? hint.ms * 1.8 + 1500 : 0,
              );
              const embedStart = performance.now();
              photoVec = await withTimeout(embedCanvas(canvas), budget).catch(
                () => null,
              );
              const waited = performance.now() - embedStart;
              if (!photoVec) {
                // Slow device, not a dead worker: the inference is still
                // running and its vector is kept for the next attempt.
                embedBudgetRef.current = Math.min(
                  12000,
                  Math.max(embedBudgetRef.current * 1.6, waited * 1.4),
                );
                embedDiag = `embed timeout ${(waited / 1000).toFixed(1)}s`;
              } else {
                const real = embedTiming().ms || waited;
                embedBudgetRef.current = Math.min(
                  12000,
                  Math.max(3000, real * 1.8 + 800),
                );
                embedCost = `${(real / 1000).toFixed(1)}s`;
              }
            }
            if (!photoVec || tokenRef.current !== token) {
              if (tokenRef.current !== token) return;
              hits = [];
            } else {
              hits = await withTimeout(
                searchIndex(photoVec, readyNow.index, 10),
                6000,
              ).catch(() => [] as EmbeddingHit[]);
              lastEmbedRef.current = { sig: sigNow, vec: photoVec, hits };
            }
            if (photoVec) embedDiag = `embed ${embedCost}`.trim();
          }
          if (photoVec && tokenRef.current === token) {
            const seq = (attemptSeqRef.current += 1);
            embedDiag = `embed ${embedCost}${
              hits[0] ? ` ${hits[0].id} ${hits[0].score.toFixed(2)}` : ""
            }`.trim();
            for (const hit of hits) {
              const prev = bestCosRef.current.get(hit.id);
              if (!prev || hit.score > prev.score) {
                bestCosRef.current.set(hit.id, { score: hit.score, at: seq });
              } else {
                prev.at = seq;
              }
            }
            for (const [id, v] of bestCosRef.current) {
              if (v.at < seq - 2) bestCosRef.current.delete(id);
            }
            // Consecutive sightings of the same neighbour: a look-alike takes
            // turns with the runner-up, the real card keeps coming back first.
            // A recycled vector describes an earlier frame, so it does not
            // count as a fresh sighting.
            {
              const top = hits[0];
              const prev = artSeedRef.current;
              if (top && top.score >= 0.55) {
                const same = prev && prev.id === top.id;
                artSeedRef.current = {
                  id: top.id,
                  name: top.name,
                  score: same ? Math.max(prev.score, top.score) : top.score,
                  seen: same
                    ? Math.min(8, prev.seen + (embedCost === "reused" ? 0 : 1))
                    : 1,
                };
              } else if (top) {
                artSeedRef.current = null;
              }
            }
            // Fetch the likely cards' printings now, while the text reader is
            // still working, so the lookup that follows is a cache hit.
            {
              const names: string[] = [];
              for (const hit of hits.slice(0, 5)) {
                if (hit.score < 0.58 || !hit.name) continue;
                if (!names.includes(hit.name)) names.push(hit.name);
              }
              artNamesRef.current = names;
              for (const name of names.slice(0, 2)) prefetchPool(name);
            }
            // Warp may have rotated/flipped the card (garbage OCR too).
            // If this orientation embeds weakly, try the raw crop and
            // switch the whole attempt to whichever orients correctly.
            const rawCrop = rawCropRef.current;
            if (
              rawCrop &&
              rawCrop !== canvas &&
              !embedBusy() &&
              (hits[0]?.score ?? 0) < 0.62
            ) {
              const rawVec = await withTimeout(
                embedCanvas(rawCrop),
                embedBudgetRef.current,
              ).catch(() => null);
              if (rawVec && tokenRef.current === token) {
                const rawHits = await withTimeout(
                  searchIndex(rawVec, readyNow.index, 10),
                  6000,
                ).catch(() => [] as EmbeddingHit[]);
                if ((rawHits[0]?.score ?? 0) > (hits[0]?.score ?? 0) + 0.03) {
                  photoVec = rawVec;
                  canvas = rawCrop;
                  hits.length = 0;
                  hits.push(...rawHits);
                  embedDiag = `embed(raw) ${hits[0]?.id ?? "—"} ${hits[0]?.score.toFixed(2) ?? ""}`;
                  for (const hit of hits) {
                    const prev = bestCosRef.current.get(hit.id);
                    if (!prev || hit.score > prev.score) {
                      bestCosRef.current.set(hit.id, {
                        score: hit.score,
                        at: seq,
                      });
                    } else {
                      prev.at = seq;
                    }
                  }
                }
              }
              if (tokenRef.current !== token) return;
            }
            // Sideways card? Try both quarter-turns; whichever embeds
            // clearly better becomes the attempt's canvas.
            // Skip the sweeps once a name has been read: a legible name means
            // the card is upright, and every extra angle costs another ~1 s
            // embed on a phone. They are also held back until the second
            // attempt (the first read usually names the card) and then to one
            // sweep every few seconds: re-sweeping six angles on frame after
            // frame is what made a hard card take several seconds per attempt.
            const nameKnown = Boolean(
              summarizeEvidence(evidenceRef.current).name,
            );
            let sweepRan = false;
            const sweepDue =
              !nameKnown && seq >= 2 && Date.now() - sweepAtRef.current > 5000;
            if (sweepDue && (hits[0]?.score ?? 0) < 0.75 && !embedBusy()) {
              sweepRan = true;
              sweepAtRef.current = Date.now();
              for (const { rotated, label } of [
                { rotated: rotate90Canvas(canvas, 90), label: "rot90" },
                { rotated: rotate90Canvas(canvas, -90), label: "rot-90" },
                { rotated: rotate180Canvas(canvas), label: "rot180" },
              ]) {
                if (embedBusy() && photoVec) break;
                const rotVec = await withTimeout(
                  embedCanvas(rotated),
                  embedBudgetRef.current,
                ).catch(() => null);
                if (!rotVec || tokenRef.current !== token) continue;
                const rotHits = await withTimeout(
                  searchIndex(rotVec, readyNow.index, 10),
                  6000,
                ).catch(() => [] as EmbeddingHit[]);
                if ((rotHits[0]?.score ?? 0) > (hits[0]?.score ?? 0) + 0.03) {
                  photoVec = rotVec;
                  canvas = rotated;
                  hits.length = 0;
                  hits.push(...rotHits);
                  embedDiag = `embed(${label}) ${hits[0]?.id ?? "—"} ${hits[0]?.score.toFixed(2) ?? ""}`;
                  for (const hit of hits) {
                    const prev = bestCosRef.current.get(hit.id);
                    if (!prev || hit.score > prev.score) {
                      bestCosRef.current.set(hit.id, {
                        score: hit.score,
                        at: seq,
                      });
                    } else {
                      prev.at = seq;
                    }
                  }
                  break;
                }
              }
              if (tokenRef.current !== token) return;
            }
            // Arbitrary tilt (20-40deg) defeats both OCR and upright
            // embeddings: sweep embed angles and adopt the best.
            if (sweepDue && !sweepRan && (hits[0]?.score ?? 0) < 0.62) {
              sweepAtRef.current = Date.now();
              for (const deg of [25, -25, 40, -40] as const) {
                const rotated = rotateCanvasByAngle(canvas, deg);
                const rotVec = await withTimeout(
                  embedCanvas(rotated),
                  embedBudgetRef.current,
                ).catch(() => null);
                if (!rotVec || tokenRef.current !== token) continue;
                const rotHits = await withTimeout(
                  searchIndex(rotVec, readyNow.index, 10),
                  6000,
                ).catch(() => [] as EmbeddingHit[]);
                console.log(
                  "[scan] embed angle",
                  deg,
                  rotHits[0]?.id,
                  rotHits[0]?.score,
                );
                if ((rotHits[0]?.score ?? 0) > (hits[0]?.score ?? 0) + 0.03) {
                  photoVec = rotVec;
                  canvas = rotated;
                  hits.length = 0;
                  hits.push(...rotHits);
                  embedDiag = `embed(ang${deg}) ${hits[0]?.id ?? "—"} ${hits[0]?.score.toFixed(2) ?? ""}`;
                  for (const hit of hits) {
                    const prev = bestCosRef.current.get(hit.id);
                    if (!prev || hit.score > prev.score) {
                      bestCosRef.current.set(hit.id, {
                        score: hit.score,
                        at: seq,
                      });
                    } else {
                      prev.at = seq;
                    }
                  }
                  break;
                }
              }
              if (tokenRef.current !== token) return;
            }
            const best = [...bestCosRef.current.entries()]
              .sort((a, b) => b[1].score - a[1].score)
              .slice(0, 3)
              .map(([id, v]) => ({ id, score: v.score }));
            if (best[0]) {
              setConfidence(confidenceReport(null, best[0].score));
            }
            const topNow = hits[0];
            // Artwork alone must be near-certain to claim a card. Raw cosine
            // ~0.9 is a real photo of that card; 0.7 is a different printing
            // or a look-alike, and presenting it is a "weird miss".
            const useBest = Boolean(
              best[0] &&
              best[0].score >= 0.85 &&
              topNow &&
              topNow.score >= 0.8 &&
              best[0].id === topNow.id &&
              best[0].score - (best[1]?.score ?? 0) >= 0.02,
            );
            // Single-frame: also require daylight to the runner-up. Two ids of
            // the same artwork (reprints, promos) sit within a hundredth of
            // each other, and picking between them needs the corroborated
            // pipeline below — which this attempt falls through to for free.
            // A vector borrowed from a previous frame (the worker was busy)
            // describes a different picture, so it has to earn agreement
            // across frames instead of claiming a card off one frame.
            const staleVec = embedCost === "reused";
            // Barcode-speed path: the artwork alone decides as soon as it
            // clearly beats every *different* card. Same-art reprints of the
            // leader don't count as rivals (no frame can separate them) —
            // the printing is taken from the top hit and flagged for a check.
            // Thresholds measured on located crops (scratch eval): cos ≥ 0.82
            // with a 0.05 lead over the next other-name card made no wrong
            // picks; two fresh frames agreeing allow 0.75 / 0.04.
            const sameArt = (h: EmbeddingHit) =>
              !!topNow && normalizeKey(h.name) === normalizeKey(topNow.name);
            const otherName = hits.find((h) => !sameArt(h));
            const lead = topNow
              ? topNow.score -
                (otherName?.score ?? hits[hits.length - 1]?.score ?? 0)
              : 0;
            const seed = artSeedRef.current;
            const agreed =
              !!seed && !!topNow && seed.id === topNow.id && seed.seen >= 2;
            const fastArt = Boolean(
              !staleVec &&
              topNow &&
              ((topNow.score >= 0.82 && lead >= 0.05) ||
                (agreed && topNow.score >= 0.75 && lead >= 0.04)),
            );
            const reprintTie =
              fastArt &&
              hits.some(
                (h) =>
                  h !== topNow &&
                  sameArt(h) &&
                  (topNow as EmbeddingHit).score - h.score < 0.03,
              );
            const useCurrent = fastArt;
            if (useBest || useCurrent) {
              const list = useBest
                ? best
                : hits.slice(0, 3).map((h) => ({ id: h.id, score: h.score }));
              // Present immediately from index metadata (name + constructed
              // image URL); enrich prices/details in the background.
              const stubFor = (id: string): CardInfo => {
                const row = readyNow.index.byId.get(id);
                const name = row !== undefined ? readyNow.index.names[row] : id;
                const metaImg =
                  row !== undefined ? readyNow.index.imgs[row] : null;
                const dash = id.indexOf("-");
                const setId = dash > 0 ? id.slice(0, dash) : "";
                const number = dash > 0 ? id.slice(dash + 1) : "";
                return {
                  id,
                  name,
                  number,
                  setId,
                  setName: "",
                  imageSmall:
                    metaImg ??
                    `https://images.pokemontcg.io/${setId}/${number}.png`,
                  imageLarge:
                    metaImg ??
                    `https://images.pokemontcg.io/${setId}/${number}_hires.png`,
                  price: {},
                };
              };
              const pairs = list.map((hit) => ({
                hit,
                card: stubFor(hit.id),
              }));
              void (async () => {
                const fresh = await fetchCardsByIds(
                  list.map((h) => h.id),
                ).catch(() => [] as CardInfo[]);
                const byId = new Map(fresh.map((c) => [c.id, c]));
                for (const hit of list) {
                  if (!byId.has(hit.id)) {
                    const row = readyNow.index.byId.get(hit.id);
                    const resolved = await withTimeout(
                      resolveHitCard({
                        id: hit.id,
                        name:
                          row !== undefined
                            ? readyNow.index.names[row]
                            : undefined,
                      }),
                      5000,
                    ).catch(() => null);
                    if (resolved) byId.set(hit.id, resolved);
                    if (tokenRef.current !== token) return;
                  }
                }
                if (tokenRef.current !== token || byId.size === 0) return;
                setCandidates((prev) =>
                  prev[0] && list.some((h) => h.id === prev[0].card.id)
                    ? list
                        .map((hit) => ({
                          card: byId.get(hit.id) ?? stubFor(hit.id),
                          score: hit.score,
                          reason: `artwork ${hit.score.toFixed(2)}`,
                        }))
                        .filter((c) => c.card)
                    : prev,
                );
                const topFresh = byId.get(list[0].id);
                if (topFresh) {
                  // A card captured before its lookup landed gets its prices
                  // and set name filled in on the scanned list.
                  onRefreshRef.current?.(topFresh, list[0].id);
                  setGuess((prev) =>
                    prev
                      ? {
                          ...prev,
                          name: topFresh.name,
                          number: topFresh.number,
                        }
                      : prev,
                  );
                }
              })().catch(() => undefined);
              if (pairs.length > 0) {
                const captured = pairs[0];
                if (autoScanRef.current) {
                  // Artwork at this score is a near-certain read, so collect
                  // it and keep scanning. The block above fetches the full
                  // card data and refreshes the row in place.
                  const hold = heldCardRef.current;
                  const now = Date.now();
                  if (
                    hold &&
                    hold.id === captured.card.id &&
                    now - hold.lastSeen < 8000
                  ) {
                    heldCardRef.current = { id: hold.id, lastSeen: now };
                    return;
                  }
                  // A same-art reprint tie goes in under the "check" mark
                  // (ScannedSheet CHECK_BELOW = 70) so the printing gets a look.
                  acceptScanned(
                    captured.card,
                    reprintTie
                      ? 60
                      : Math.max(70, Math.round(captured.hit.score * 100)),
                    captured.card.number,
                  );
                  return;
                }
                setPreview(previewUrl(canvas));
                setGuess({
                  name: pairs[0].card.name,
                  alternates: [],
                  number: pairs[0].card.number,
                  raw: "",
                });
                setNameInput(pairs[0].card.name);
                setCandidates(
                  pairs.map((p) => ({
                    card: p.card,
                    score: p.hit.score,
                    reason: `artwork ${p.hit.score.toFixed(2)}`,
                  })),
                );
                setSearchError("");
                setAdded({});
                setLiveGuess(null);
                setConfidence(null);
                setPhase("results");
                try {
                  navigator.vibrate?.(25);
                } catch {
                  /* unsupported */
                }
                return;
              }
            }
          }
        } catch {
          /* fall through to the OCR evidence pipeline */
        }
        if (tokenRef.current !== token) return;
      }

      if (!hasVision && visionEnabled()) {
        setStageNote("Vision model loading — scanning by text…");
      }
      let parsed: ScanGuess;
      let observation: Observation;
      let ocrResult: Awaited<ReturnType<typeof observeCanvas>> | null = null;
      let ocrDiag = reuseOcr ? "ocr cached" : "";
      try {
        const ocrStart = performance.now();
        const settled = await withTimeout(ocrPromise, 10000);
        ocrResult = settled;
        noteOcrSuccess();
        if (!reuseOcr)
          ocrDiag = `ocr ${((performance.now() - ocrStart) / 1000).toFixed(1)}s`;
        parsed = settled.guess;
        observation =
          quality < 1
            ? { ...settled.observation, weight: quality }
            : settled.observation;
      } catch {
        // Hung or crashed OCR: recycle the worker and retry next tick.
        parallelOkRef.current = false;
        noteOcrTimeout();
        setStageNote("Text reader timed out — retrying…");
        setDiag((prev) => ({ ...prev, last: `${embedDiag} · ocr: timeout` }));
        {
          const bestCosTop = [...bestCosRef.current.values()].sort(
            (a, b) => b.score - a.score,
          )[0]?.score;
          if (bestCosTop != null) {
            setConfidence((prev) => {
              const next = confidenceReport(null, bestCosTop);
              return prev && prev.pct > 0
                ? prev
                : prev?.pct === next.pct && prev?.topName === next.topName
                  ? prev
                  : next;
            });
          }
        }
        return;
      }
      attemptsRef.current += 1;
      if (!parsed.name && rawCropRef.current && rawCropRef.current !== canvas) {
        try {
          const alt = await withTimeout(
            observeCanvas(rawCropRef.current, () => undefined, setsRef.current),
            6000,
          );
          if (alt.guess.name && tokenRef.current === token) {
            parsed = alt.guess;
            observation =
              quality < 1
                ? { ...alt.observation, weight: quality }
                : alt.observation;
            canvas = rawCropRef.current;
            embedDiag += " · ocr raw";
          }
        } catch {
          /* keep the first read */
        }
        if (tokenRef.current !== token) return;
      }
      if (tokenRef.current !== token) return;
      // Waste counter for the back-off in the capture loop: only attempts that
      // read nothing count. This used to be incremented on every attempt and
      // never reset, so the scanner permanently slowed to one frame every
      // 2.5 s — and stopped straightening the card — after the third frame.
      failStreakRef.current = parsed.name ? 0 : failStreakRef.current + 1;
      // Tesseract is deterministic: the same pixels give the same reading, so
      // keep this frame's result for the next attempt to reuse.
      if (ocrResult && !reuseOcr) {
        lastOcrRef.current = { sig: frameSig, result: ocrResult };
      }

      // No readable name? Ask the embedding index (nearest neighbour).
      let workingObs = observation;
      if (!workingObs.name) {
        try {
          const ready = peekReadyEmbeddings();
          if (ready) {
            photoVec ??= await withTimeout(embedCanvas(canvas), 4000).catch(
              () => null,
            );
            if (photoVec && tokenRef.current === token) {
              const hits = await withTimeout(
                searchIndex(photoVec, ready.index, 1),
                5000,
              ).catch(() => [] as EmbeddingHit[]);
              // A name borrowed from artwork needs the same near-certainty as a
              // claim: at 0.75 the neighbour is usually a look-alike, and a
              // wrong name is worse than one more frame of scanning.
              if (hits[0] && hits[0].score >= 0.85) {
                workingObs = { ...workingObs, name: hits[0].name };
              }
            }
          }
        } catch {
          /* embedding seed is a bonus */
        }
        if (tokenRef.current !== token) return;
      }

      // Check the read name against every card name the phone already knows.
      // A near miss is corrected ("Dewot" -> "Dewott"); junk is dropped
      // before it can trigger a doomed database search. A name read with
      // high confidence is kept even if unknown (the index may lag a set).
      let nameNote = "";
      if (workingObs.name) {
        const ready = peekReadyEmbeddings();
        if (ready) {
          const snapped = snapToKnownName(
            workingObs.name,
            ready.index,
            artNamesRef.current,
          );
          if (snapped) {
            if (snapped !== workingObs.name) nameNote = ` → "${snapped}"`;
            ocrNamesRef.current.add(normalizeKey(snapped));
            workingObs = { ...workingObs, name: snapped };
          } else if ((parsed.confidence ?? 0) < 85) {
            nameNote = " (unknown, skipped)";
            workingObs = { ...workingObs, name: undefined };
          }
        }
      }

      evidenceRef.current = addObservation(evidenceRef.current, workingObs);
      let summary = summarizeEvidence(evidenceRef.current);
      const nameVote = topVote(evidenceRef.current.names);
      let poolMs = "";
      let poolTriedNow = false;

      // Number + printed total ("8/182") is the cheapest exact lookup there
      // is: one or two cards, no name needed. It runs before the name query,
      // so a card with a stylised or glare-covered name is still found on
      // the first frame its bottom line is legible.
      if (
        !poolRef.current &&
        summary.number &&
        summary.total &&
        numTotalTriedRef.current !== `${summary.number}/${summary.total}`
      ) {
        numTotalTriedRef.current = `${summary.number}/${summary.total}`;
        const ntStart = performance.now();
        const pool = await withTimeout(
          searchByNumberTotal(summary.number, summary.total),
          5000,
        ).catch(() => {
          numTotalTriedRef.current = ""; // timed out: allow a retry
          return [] as CardDetail[];
        });
        if (tokenRef.current !== token) return;
        poolMs = `${((performance.now() - ntStart) / 1000).toFixed(1)}s`;
        if (pool.length > 0) {
          poolRef.current = pool;
          poolFailureRef.current = "";
          // Name the pool after the card the reader's text resembles (or the
          // only name in it), so the name lookup below does not throw this
          // precise pool away for a broad one.
          const ocrName = summary.name ?? "";
          const named =
            pool.find(
              (c) => ocrName && nameSimilarity(ocrName, c.name) >= 0.55,
            ) ??
            (new Set(pool.map((c) => c.name)).size === 1 ? pool[0] : undefined);
          poolNameRef.current = named ? ocrName || named.name : ocrName;
          if (named && !ocrName) {
            evidenceRef.current = {
              ...evidenceRef.current,
              names: { [named.name]: 1 },
            };
            summary = summarizeEvidence(evidenceRef.current);
          }
          embedDiag += ` · #${summary.number}/${summary.total}`;
        }
      }

      // (Re)fetch the candidate pool when the leading name changes — and keep
      // retrying a name whose fetch failed. The API fails per-request, so a
      // single bad request used to leave this card permanently at "pool 0"
      // because the name had not changed since.
      const sameName =
        summary.name &&
        summary.name.toLowerCase() === poolNameRef.current.toLowerCase();
      const retryDue = Date.now() - poolTriedAtRef.current > 2500;
      if (summary.name && (!sameName || (!poolRef.current && retryDue))) {
        // Votes are sharpness-weighted (0.35–1 per frame), not frame counts:
        // a dark room adds 0.35 a frame, so ">= 1" meant three agreeing reads
        // before the first lookup — and the OCR name varies frame to frame
        // ("Bounsweet", "BounsweEIT"), so the sum never got there and the app
        // sat at "pool 0" without ever asking the database. One sighting is
        // enough to fetch the first pool; only replacing a pool with a
        // different name needs corroboration.
        const votesNeeded = poolRef.current ? 2 : 0;
        if ((nameVote?.votes ?? 0) > votesNeeded) {
          const wanted = summary.name;
          poolTriedNow = true;
          poolTriedAtRef.current = Date.now();
          let poolNote = "";
          // A stalled database used to freeze the capture loop for 12 s. The
          // proxy keeps retrying server-side and caches whatever lands, so
          // giving up after 5 s costs at most one retry (2.5 s later) and the
          // scanner keeps reading frames in the meantime.
          const poolStart = performance.now();
          const pool = await withTimeout(
            searchCardsDetailed(wanted, { number: summary.number }),
            5000,
          ).catch(() => {
            poolNote = "lookup timeout";
            return [] as CardDetail[];
          });
          poolMs = `${((performance.now() - poolStart) / 1000).toFixed(1)}s`;
          if (tokenRef.current !== token) return;
          if (pool.length === 0 && !poolNote)
            poolNote = `no cards named "${wanted}"`;
          poolFailureRef.current = pool.length > 0 ? "" : poolNote;
          poolNameRef.current = wanted;
          // A failed or empty lookup must not throw away a pool already
          // found (e.g. by number/total) — that used to reset to "pool 0".
          if (pool.length > 0) poolRef.current = pool;
        }
      }

      // The OCR name found no such card in the database (or there was no
      // name at all) — the artwork neighbour is then the only way back to a
      // pool. One frame at 0.6 is a look-alike as often as not, so the seed
      // has to be the *same* neighbour on two frames. Even then it only picks
      // the pool, never the card: which printing it is stays with the number,
      // set and artwork scorer.
      const seed = artSeedRef.current;
      const seedName =
        seed &&
        seed.name &&
        (seed.score >= 0.85 || (seed.seen >= 2 && seed.score >= 0.58)) &&
        seed.name.toLowerCase() !== (summary.name ?? "").toLowerCase()
          ? seed
          : null;
      if (!poolRef.current && seedName && (poolTriedNow || retryDue)) {
        try {
          poolTriedAtRef.current = Date.now();
          // The name is a hypothesis. When the reader's name was a dead end
          // ("no cards named Rls") it is dropped, because without a name the
          // scorer cannot tell six printings of one card apart and the pool
          // would sit there unused. A name whose lookup merely timed out is
          // kept as well: the seed then only adds a vote.
          const keepOcrNames =
            poolTriedNow &&
            !poolFailureRef.current.startsWith("no cards named");
          const names: Record<string, number> = keepOcrNames
            ? { ...evidenceRef.current.names }
            : {};
          names[seedName.name] = (names[seedName.name] ?? 0) + 3;
          evidenceRef.current = { ...evidenceRef.current, names };
          summary = summarizeEvidence(evidenceRef.current);
          const seedStart = performance.now();
          const pool = await withTimeout(
            searchCardsDetailed(seedName.name, { number: summary.number }),
            5000,
          ).catch(() => [] as CardDetail[]);
          poolMs = `${((performance.now() - seedStart) / 1000).toFixed(1)}s`;
          if (tokenRef.current !== token) return;
          poolNameRef.current = seedName.name;
          poolRef.current = pool.length > 0 ? pool : null;
          poolFailureRef.current =
            pool.length > 0
              ? ""
              : `no cards named "${seedName.name}" (artwork)`;
          embedDiag += ` · art "${seedName.name}" ${seedName.score.toFixed(2)}`;
        } catch {
          /* the next frame tries again */
        }
      }

      // From here on the evidence only speaks in real database names.
      if (poolRef.current) {
        evidenceRef.current = canonicalizeName(
          evidenceRef.current,
          poolRef.current,
        );
        summary = summarizeEvidence(evidenceRef.current);
      }

      const frameType = frameTypeGuess(canvas) ?? undefined;

      let scored: ScoredCandidate[] | null = poolRef.current
        ? scoreCandidates(
            poolRef.current,
            evidenceRef.current,
            undefined,
            frameType,
          )
        : null;

      // Artwork pass: embedding similarity first (pretrained index),
      // perceptual-hash matching as fallback — decisive between arts.
      if (scored && poolRef.current && !isDecided(scored)) {
        try {
          const leaders = scored
            .filter((c) => !c.eliminated)
            .slice(0, 12)
            .map((c) => c.card);
          if (leaders.length > 1) {
            let visual: Map<string, number> | null = null;
            try {
              const ready = peekReadyEmbeddings();
              if (ready) {
                photoVec ??= await withTimeout(embedCanvas(canvas), 4000).catch(
                  () => null,
                );
                if (photoVec) {
                  const cos = candidateCosines(photoVec, leaders, ready.index);
                  // Semi-OK frames add up: keep each candidate's best
                  // cosine seen across recent frames, not just this one.
                  for (const [id, entry] of bestCosRef.current) {
                    const current = cos.get(id);
                    if (current === undefined || entry.score > current) {
                      cos.set(id, entry.score);
                    }
                  }
                  if (cos.size > 0) {
                    visual = new Map(
                      [...cos].map(([id, v]) => [id, calibrateCosine(v)]),
                    );
                  }
                }
              }
            } catch {
              /* fall through to hash matching */
            }
            if (tokenRef.current !== token) return;
            if (!visual) {
              const photo = featuresFromCanvas(canvas);
              if (photo) {
                const feats = await withTimeout(
                  candidateFeatures(leaders, visualCacheRef.current),
                  6000,
                ).catch(() => null);
                if (tokenRef.current !== token) return;
                if (feats) visual = scoreAgainst(photo, feats);
              }
            }
            if (visual && visual.size > 0) {
              scored = scoreCandidates(
                poolRef.current,
                evidenceRef.current,
                visual,
                frameType,
              );
            }
          }
        } catch {
          /* visual pass is a bonus, never fatal */
        }
      }

      const apiNote = poolRef.current?.length
        ? ""
        : poolFailureRef.current || lastApiError();
      setDiag((prev) => ({
        ...prev,
        last: `${embedDiag} · ocr "${parsed.name || "no text"}"${nameNote}${ocrDiag ? ` · ${ocrDiag}` : ""}${poolMs ? ` · lookup ${poolMs}` : ""} · pool ${poolRef.current?.length ?? 0}${apiNote ? ` · api ${apiNote}` : ""}`,
      }));
      if (scored) {
        setStageNote("");
      } else if (!poolRef.current && summary.name) {
        setStageNote("Looking that name up…");
      } else if (!summary.name) {
        setStageNote(
          hasVision
            ? "No text read yet — fill the frame with the card"
            : "No text read yet — vision model still loading",
        );
      }

      const hint = progressHint(evidenceRef.current, scored);
      // A card that was just captured must leave the guide before it can be
      // captured again. Keep that hold alive for as long as it is still the
      // leading candidate, even on frames that do not decide anything.
      {
        const leading = scored?.find((c) => !c.eliminated);
        if (
          heldCardRef.current &&
          leading?.card.id === heldCardRef.current.id
        ) {
          heldCardRef.current.lastSeen = Date.now();
        }
      }
      {
        const bestCosTop = [...bestCosRef.current.values()].sort(
          (a, b) => b.score - a.score,
        )[0]?.score;
        setConfidence(confidenceReport(scored, bestCosTop));
      }

      // The text reader confirmed the name and the artwork clearly picks one
      // printing of it: add it now instead of waiting for the number.
      const artPick =
        scored && autoScanRef.current ? artworkPicksPrinting(scored) : null;
      const artPickOk =
        artPick && ocrNamesRef.current.has(normalizeKey(artPick.card.name))
          ? artPick
          : null;
      if (artPickOk) {
        setDiag((prev) => ({
          ...prev,
          last: `${prev.last} · art picks printing`,
        }));
      }
      const presentTop = scored ? (presentationTop(scored) ?? artPickOk) : null;
      const forcedTop =
        !presentTop && scored && attemptsRef.current >= 3
          ? scored.find((c) => !c.eliminated)
          : undefined;
      if (scored && (presentTop || forcedTop)) {
        const top = presentTop ?? forcedTop;
        if (top) {
          const hold = heldCardRef.current;
          const now = Date.now();
          // The card that was just captured is still in frame: keep watching
          // (and keep its hold alive) instead of adding a second copy.
          if (hold && hold.id === top.card.id && now - hold.lastSeen < 8000) {
            heldCardRef.current = { id: top.card.id, lastSeen: now };
            return;
          }

          const bestCosTop = [...bestCosRef.current.values()].sort(
            (a, b) => b.score - a.score,
          )[0]?.score;
          const report = confidenceReport(scored, bestCosTop);

          if (autoScanRef.current && presentTop) {
            // Hands-free: a confident read goes straight into the scanned
            // list and the loop keeps running, ready for the next card.
            // Same-art reprints can never be told apart from the frame: keep
            // the speed, but flag the row (below CHECK_BELOW) to check the
            // printing in the list.
            acceptScanned(
              top.card,
              isReprintTie(scored)
                ? Math.min(60, report?.pct ?? 60)
                : report?.pct,
              summary.number ?? parsed.number ?? undefined,
            );
            return;
          }

          // Auto-scan off (or a deliberate one-off capture): stop at the
          // match so it can be checked or corrected before it goes in.
          const lockedGuess: ScanGuess = {
            name: top.card.name,
            alternates: [],
            number: summary.number ?? parsed.number,
            total: parsed.total,
            raw: parsed.raw,
          };
          setPreview(previewUrl(canvas));
          setGuess(lockedGuess);
          setNameInput(top.card.name);
          setCandidates(
            scored
              .filter((c) => !c.eliminated)
              .slice(0, 12)
              .map((c) => ({
                card: c.card,
                score: Math.min(1, c.score / 100),
                reason: c.reasons.join(" · ") || "matches",
              })),
          );
          setSearchError("");
          setAdded({});
          setLiveGuess(null);
          setConfidence(null);
          lockConfidenceRef.current = report.pct;
          setPhase("results");
          try {
            navigator.vibrate?.(25);
          } catch {
            /* unsupported */
          }
          return;
        }
      }

      const displayName = summary.name ?? parsed.name;
      if (displayName) {
        setLiveGuess({
          name: displayName,
          number: summary.number ?? parsed.number,
          matched: Boolean(
            scored?.find((c) => !c.eliminated)?.score &&
            (scored?.find((c) => !c.eliminated)?.score ?? 0) >= 85,
          ),
          info: hint,
        });
      }
    },
    [],
  );

  const performScan = useCallback(
    async (
      canvas: HTMLCanvasElement,
      manual: boolean,
      quality = 1,
      rawCanvas?: HTMLCanvasElement,
      cardFull = false,
    ) => {
      prewarmEmbeddings();
      if (manual) tokenRef.current += 1; // invalidate any in-flight auto attempt
      {
        let spins = 0;
        while (busyRef.current && manual && spins++ < 40) {
          await new Promise((resolve) => window.setTimeout(resolve, 120));
        }
      }
      if (busyRef.current) return;
      attemptStartedRef.current = Date.now();
      attemptKindRef.current = manual ? "manual" : "auto";
      const manualDeadline = manual ? Date.now() + 45000 : Infinity;
      const token = tokenRef.current;
      busyRef.current = token;

      if (manual) {
        setPreview(previewUrl(canvas));
        setPhase("reading");
        setError("");
        setSearchError("");
        setCandidates([]);
        setAdded({});
        setLiveGuess(null);
        setProgress({ label: "Reading the card", pct: 0.05 });
        setScanning(true);
      }

      try {
        if (!manual) {
          await autoObserve(canvas, token, quality, cardFull);
          return;
        }
        let parsed = await withTimeout(
          scanCanvas(
            canvas,
            (label, pct) => {
              if (manual) setProgress({ label, pct: pct ?? 0 });
            },
            setsRef.current,
            { cardFull },
          ),
          15000,
        );
        console.log(
          "[scan] ocr done:",
          JSON.stringify(parsed.name),
          parsed.number ?? "",
        );
        if (tokenRef.current !== token) return;

        if (!parsed.name && manual) {
          for (const rotatedCanvas of [
            rotate90Canvas(canvas, 90),
            rotate90Canvas(canvas, -90),
            rotate180Canvas(canvas),
          ]) {
            if (Date.now() > manualDeadline) break;
            try {
              const alt = await withTimeout(
                scanCanvas(rotatedCanvas, () => undefined, setsRef.current),
                12000,
              );
              console.log(
                "[scan] ocr rot",
                `${rotatedCanvas.width}x${rotatedCanvas.height}`,
                JSON.stringify(alt.name),
              );
              if (
                alt.name &&
                (alt.confidence ?? 0) >= 55 &&
                tokenRef.current === token
              ) {
                parsed = alt;
                canvas = rotatedCanvas;
                break;
              }
            } catch {
              /* try next orientation */
            }
            if (tokenRef.current !== token) return;
          }
        }

        // No readable name: auto attempts just retry next frame, but a
        // manual upload should still reach the artwork rescue below
        // instead of dying here.
        if (!parsed.name && !manual) return;

        const key = `${parsed.name.toLowerCase()}|${parsed.number ?? ""}|${parsed.alternates.join(",")}`;
        const cachedLookup = lookupCacheRef.current.get(key);
        // A hit is good for the session; a miss is retried after a few
        // seconds, because "no such card" is far more often "the database
        // was down for that one request".
        const cacheFresh =
          cachedLookup &&
          (cachedLookup.items.length > 0 ||
            Date.now() - cachedLookup.at < 6000);
        let found = cacheFresh ? cachedLookup.items : null;
        let lookupFailed = false;
        if (!found) {
          try {
            found = await withTimeout(
              lookup(parsed.name, parsed.number, parsed.alternates),
              20000,
            );
          } catch {
            // A timeout here is "the database did not answer", not "no such
            // card". Conflating the two is what let the artwork rescue take
            // over and confidently show the wrong card.
            lookupFailed = true;
            found = [];
          }
          lookupCacheRef.current.set(key, { items: found, at: Date.now() });
        }
        console.log("[scan] lookup done:", found.length, "candidates");
        if (tokenRef.current !== token) return;

        // The name was misread (glare, tilt, a band that caught a logo). One
        // retry on the untouched capture: if it reads a different name that
        // the database knows, that reading wins over an artwork guess.
        if (found.length === 0 && rawCanvas) {
          const retry = await withTimeout(
            scanCanvas(rawCanvas, () => undefined, setsRef.current),
            12000,
          ).catch(() => null);
          if (tokenRef.current !== token) return;
          if (
            retry?.name &&
            retry.name.toLowerCase() !== parsed.name.toLowerCase()
          ) {
            const retryFound = await withTimeout(
              lookup(retry.name, retry.number, retry.alternates),
              20000,
            ).catch(() => [] as MatchCandidate[]);
            if (tokenRef.current !== token) return;
            if (retryFound.length > 0) {
              found = retryFound;
              parsed = {
                ...parsed,
                name: retry.name,
                number: retry.number ?? parsed.number,
                alternates: retry.alternates,
              };
              console.log(
                "[scan] raw retry name:",
                retry.name,
                retryFound.length,
              );
            }
          }
        }

        // Artwork rerank: embeddings first, perceptual hash as fallback.
        let ranked = found;
        let nnTop: { hit: EmbeddingHit; card: CardInfo } | null = null;
        try {
          let visual: Map<string, number> | null = null;
          try {
            const ready = peekReadyEmbeddings();
            if (ready && found.length > 0) {
              // Every one of these can stall on a phone (worker round-trip,
              // 11M-flop search, card lookup). None may hold the attempt.
              const vec = await withTimeout(embedCanvas(canvas), 4000).catch(
                () => null,
              );
              {
                const cos = vec
                  ? candidateCosines(
                      vec,
                      found.slice(0, 12).map((c) => c.card),
                      ready.index,
                    )
                  : new Map<string, number>();
                if (cos.size > 0) {
                  visual = new Map(
                    [...cos].map(([id, v]) => [id, calibrateCosine(v)]),
                  );
                }
                if (vec && tokenRef.current === token) {
                  const topHit = (
                    await withTimeout(
                      searchIndex(vec, ready.index, 1),
                      5000,
                    ).catch(() => [] as EmbeddingHit[])
                  )[0];
                  if (
                    topHit &&
                    topHit.score >= 0.62 &&
                    tokenRef.current === token
                  ) {
                    const resolved = await withTimeout(
                      resolveHitCard(topHit),
                      5000,
                    ).catch(() => null);
                    if (resolved && tokenRef.current === token) {
                      nnTop = { hit: topHit, card: resolved };
                    }
                  }
                }
                if (
                  (!nnTop || nnTop.hit.score < 0.72) &&
                  rawCanvas &&
                  rawCanvas !== canvas &&
                  tokenRef.current === token
                ) {
                  const rawVec = await withTimeout(
                    embedCanvas(rawCanvas),
                    4000,
                  ).catch(() => null);
                  if (rawVec && tokenRef.current === token) {
                    const rawHit = (
                      await withTimeout(
                        searchIndex(rawVec, ready.index, 1),
                        5000,
                      ).catch(() => [] as EmbeddingHit[])
                    )[0];
                    if (
                      rawHit &&
                      rawHit.score >= 0.62 &&
                      tokenRef.current === token
                    ) {
                      const resolved = await withTimeout(
                        resolveHitCard(rawHit),
                        5000,
                      ).catch(() => null);
                      if (resolved && tokenRef.current === token) {
                        nnTop = { hit: rawHit, card: resolved };
                      }
                    }
                  }
                }
                if (
                  (!nnTop || nnTop.hit.score < 0.72) &&
                  tokenRef.current === token
                ) {
                  let bestRotHit: EmbeddingHit | undefined;
                  for (const variant of [
                    rotate90Canvas(canvas, 90),
                    rotate90Canvas(canvas, -90),
                    rotate180Canvas(canvas),
                  ]) {
                    const rotVec = await withTimeout(
                      embedCanvas(variant),
                      4000,
                    ).catch(() => null);
                    if (!rotVec || tokenRef.current !== token) break;
                    const rotHit = (
                      await withTimeout(
                        searchIndex(rotVec, ready.index, 1),
                        5000,
                      ).catch(() => [] as EmbeddingHit[])
                    )[0];
                    console.log("[scan] rerank rot", rotHit?.id, rotHit?.score);
                    if (
                      rotHit &&
                      rotHit.score > (bestRotHit?.score ?? -1) &&
                      rotHit.score > (nnTop?.hit.score ?? -1)
                    ) {
                      bestRotHit = rotHit;
                    }
                  }
                  if (
                    bestRotHit &&
                    bestRotHit.score >= 0.62 &&
                    tokenRef.current === token
                  ) {
                    const resolved = await withTimeout(
                      resolveHitCard(bestRotHit),
                      5000,
                    ).catch(() => null);
                    if (resolved && tokenRef.current === token) {
                      nnTop = { hit: bestRotHit, card: resolved };
                    }
                  }
                }
              }
            }
          } catch {
            /* fall through to hash matching */
          }
          if (tokenRef.current !== token) return;
          if (!visual && found.length > 1) {
            const photo = featuresFromCanvas(canvas);
            if (photo) {
              const feats = await withTimeout(
                candidateFeatures(
                  found.slice(0, 12).map((c) => c.card),
                  visualCacheRef.current,
                ),
                6000,
              ).catch(() => null);
              if (tokenRef.current !== token) return;
              if (feats) visual = scoreAgainst(photo, feats);
            }
          }
          if (visual && visual.size > 0) {
            ranked = found
              .map((candidate) => {
                const v = visual.get(candidate.card.id);
                if (v == null) return candidate;
                return {
                  card: candidate.card,
                  score: Math.min(1.5, candidate.score + v * 0.35),
                  reason:
                    v >= 0.55
                      ? `${candidate.reason} · artwork`
                      : candidate.reason,
                };
              })
              .sort((x, y) => y.score - x.score);
          }
        } catch {
          /* keep the OCR ranking */
        }

        // Embedding top hit not among OCR candidates: inject it first, but only
        // on a near-certain score. A photo of the actual card embeds at ~0.9
        // cosine; 0.7 is just a look-alike (same era layout, similar palette)
        // and used to silently replace a correctly read name.
        const nnFloor = nnTop
          ? normalizeKey(nnTop.card.name) === normalizeKey(parsed.name)
            ? 0.9
            : parsed.name
              ? 0.72
              : 0.62
          : 0.9;
        if (
          nnTop &&
          nnTop.hit.score >= nnFloor &&
          ranked[0]?.card.id !== nnTop.card.id
        ) {
          ranked = [
            {
              card: nnTop.card,
              score: 0.99,
              reason: `artwork ${nnTop.hit.score.toFixed(2)}`,
            },
            ...ranked.filter((c) => c.card.id !== nnTop!.card.id),
          ];
          parsed = {
            ...parsed,
            name: nnTop.card.name,
            number: nnTop.card.number,
          };
        }

        // Text lookup found nothing at all: identify by artwork. Not when the
        // database merely failed to answer, though — that must be retried, not
        // papered over with a guess.
        if (
          ranked.length === 0 &&
          !lookupFailed &&
          Date.now() < manualDeadline
        ) {
          try {
            const ready = peekReadyEmbeddings();
            if (ready) {
              let hit: EmbeddingHit | undefined;
              let bestHits: EmbeddingHit[] = [];
              // Rescue is a pricy sweep (up to ten embeds); give it a hard
              // wall-clock budget so a bad frame cannot eat the attempt.
              const rescueUntil = Date.now() + 12000;
              const sources = [
                ...new Set(
                  [canvas, rawCanvas].filter(Boolean) as HTMLCanvasElement[],
                ),
              ];
              for (const src of sources) {
                const variants = [
                  src,
                  rotate90Canvas(src, 90),
                  rotate90Canvas(src, -90),
                  rotate180Canvas(src),
                ];
                for (const variant of variants) {
                  if (Date.now() > rescueUntil) break;
                  const v = await withTimeout(embedCanvas(variant), 3000).catch(
                    () => null,
                  );
                  if (!v || tokenRef.current !== token) break;
                  const hs = await withTimeout(
                    searchIndex(v, ready.index, 3),
                    5000,
                  ).catch(() => [] as EmbeddingHit[]);
                  console.log("[scan] rescue try", hs[0]?.id, hs[0]?.score);
                  if (hs[0] && hs[0].score > (hit?.score ?? -1)) {
                    hit = hs[0];
                    bestHits = hs;
                  }
                }
                if (tokenRef.current !== token) break;
              }
              if ((!hit || hit.score < 0.72) && tokenRef.current === token) {
                for (const deg of [25, -25, 40, -40] as const) {
                  if (Date.now() > rescueUntil) break;
                  const rotVec = await withTimeout(
                    embedCanvas(rotateCanvasByAngle(canvas, deg)),
                    3000,
                  ).catch(() => null);
                  if (!rotVec || tokenRef.current !== token) break;
                  const rotHits = await withTimeout(
                    searchIndex(rotVec, ready.index, 3),
                    5000,
                  ).catch(() => [] as EmbeddingHit[]);
                  console.log(
                    "[scan] rescue angle",
                    deg,
                    rotHits[0]?.id,
                    rotHits[0]?.score,
                  );
                  if (rotHits[0] && rotHits[0].score > (hit?.score ?? -1)) {
                    hit = rotHits[0];
                    bestHits = rotHits;
                  }
                }
              }
              // Only a near-certain artwork match may stand in for an unreadable
              // name. A real photo of the card lands around 0.9 cosine; 0.6–0.7
              // is a look-alike and was being presented as fact.
              if (hit && hit.score >= 0.7) {
                const floor = Math.max(0.7, hit.score - 0.04);
                const resolvedList: MatchCandidate[] = [];
                for (const h of bestHits.filter((b) => b.score >= floor)) {
                  const resolved = await withTimeout(
                    resolveHitCard(h),
                    5000,
                  ).catch(() => null);
                  console.log(
                    "[scan] rescue resolved:",
                    resolved?.id,
                    "from hit",
                    h.id,
                  );
                  if (resolved && tokenRef.current === token) {
                    resolvedList.push({
                      card: resolved,
                      score: h.score,
                      reason: `artwork ${h.score.toFixed(2)}`,
                    });
                  }
                  if (tokenRef.current !== token) break;
                }
                if (resolvedList.length > 0 && tokenRef.current === token) {
                  ranked = resolvedList;
                  parsed = {
                    ...parsed,
                    name: resolvedList[0].card.name,
                    number: resolvedList[0].card.number,
                  };
                }
              }
            }
          } catch {
            /* fall through to the editable empty state */
          }
          if (tokenRef.current !== token) return;
        }

        // Manual scans always lock in: freeze the frame and show candidates.
        setPreview(previewUrl(canvas));
        setGuess(parsed);
        setNameInput(parsed.name);
        setCandidates(ranked);
        setSearchError(
          ranked.length === 0
            ? lookupFailed
              ? "The card database did not answer. Check your connection and press Find to retry."
              : "No cards matched that name. Edit it and press Find."
            : "",
        );
        setAdded({});
        setLiveGuess(null);
        setConfidence(null);
        // A one-off capture is on screen for review; its own confidence is
        // not the accumulated auto-scan score, so do not flag it.
        lockConfidenceRef.current = undefined;
        setPhase("results");
        try {
          navigator.vibrate?.(25);
        } catch {
          /* unsupported */
        }
      } catch (err) {
        if (manual && tokenRef.current === token) {
          if (err instanceof Error && err.message === "timeout")
            noteOcrTimeout();
          setError(
            err instanceof Error && err.message === "timeout"
              ? "Reading timed out — try a clearer, straight-on photo."
              : errorText(err),
          );
          setPhase("error");
        }
      } finally {
        // Only the attempt that still owns the slot may release it.
        if (busyRef.current === token) busyRef.current = 0;
        if (manual) setScanning(false);
      }
    },
    [autoObserve, lookup],
  );

  // Fully automatic capture: the app itself takes the pictures. While
  // live, it grabs a frame whenever the view changes (you're moving a
  // card into frame, panning across it) or periodically while holding
  // still, feeds every picture through OCR + embeddings, and accumulates
  // the evidence until the printing is certain. There is no shutter.
  useEffect(() => {
    if (phase !== "live" || !autoScan) return;
    let cancelled = false;
    let timer = 0;

    // Watchdog on its own timer: a hung attempt blocks the tick loop itself,
    // so it can never clean up after itself. Every 2 s, abandon an attempt
    // that has run past its budget, invalidate it, and let scanning retry.
    const watchdog = window.setInterval(() => {
      if (!busyRef.current) return;
      // Manual attempts have their own deadline management; never abort them.
      if (attemptKindRef.current === "manual") return;
      const stuckMs = Date.now() - attemptStartedRef.current;
      if (stuckMs < 25000) return;
      tokenRef.current += 1;
      busyRef.current = 0;
      parallelOkRef.current = false;
      void resetOcrWorker();
      setScanning(false);
      setDiag((prev) => ({
        ...prev,
        last: `attempt abandoned after ${Math.round(stuckMs / 1000)}s`,
      }));
    }, 2000);

    /**
     * Outlines the card the locator finds in this frame (same finder the
     * matcher uses), so it's visible what is being read. Drawn by setting
     * the SVG attribute directly — no React render per frame. A couple of
     * missed frames keep the last outline to avoid flicker.
     */
    const drawOutline = (canvas: HTMLCanvasElement) => {
      const poly = outlineRef.current;
      const map = cropMapRef.current;
      if (!poly || !map) return;
      let quad: ReturnType<typeof locateCard> = null;
      try {
        quad = locateCard(canvas, { minArea: 0.12 });
      } catch {
        quad = null;
      }
      if (!quad || quad.score < 0.55) {
        outlineMissRef.current += 1;
        if (outlineMissRef.current >= 3) poly.classList.remove("on");
        return;
      }
      outlineMissRef.current = 0;
      const pts = quad.points
        .map((p) => {
          const vx = map.x + p.x / map.k;
          const vy = map.y + p.y / map.k;
          return `${(map.left + vx * map.scale).toFixed(1)},${(
            map.top +
            vy * map.scale
          ).toFixed(1)}`;
        })
        .join(" ");
      poly.setAttribute("points", pts);
      poly.classList.add("on");
    };

    const tick = async () => {
      if (cancelled) return;
      tickCountRef.current += 1;
      if (tickCountRef.current % 7 === 0 || tickCountRef.current === 1) {
        const t = tickCountRef.current;
        setDiag((prev) => (prev.tick === t ? prev : { ...prev, tick: t }));
      }
      const canvas = grabGuideCanvas();
      if (canvas) {
        drawOutline(canvas);
        const sig = frameSignature(canvas);
        lastSigRef.current = sig;
        if (visionEnabled() && !peekReadyEmbeddings()) {
          if (!modelChipShownRef.current) {
            modelChipShownRef.current = true;
            setLiveGuess({
              name: "",
              matched: false,
              info: "Loading vision model — scanning by text…",
            });
          }
        } else {
          modelChipShownRef.current = false;
          setLiveGuess((prev) =>
            prev?.info?.startsWith("Loading vision model") ? null : prev,
          );
        }
        {
          const ls = embeddingLoadState();
          const timing = embedTiming();
          const cost =
            timing.ms > 0 ? ` ${(timing.ms / 1000).toFixed(1)}s/frame` : "";
          const backend = timing.backend ? ` (${timing.backend})` : "";
          const modelStr =
            ls.state === "failed"
              ? `failed (${ls.error})`
              : `${ls.state}${backend}${ls.state === "ready" ? cost : ""}${gpuProbeStatus() ? ` · ${gpuProbeStatus()}` : ""}`;
          setDiag((prev) =>
            prev.model === modelStr ? prev : { ...prev, model: modelStr },
          );
        }
        // Keep the confidence bar fed from artwork matches even while
        // OCR attempts are still in flight or failing.
        if (peekReadyEmbeddings() && bestCosRef.current.size > 0) {
          const bestCosTop = [...bestCosRef.current.values()].sort(
            (a, b) => b.score - a.score,
          )[0]?.score;
          if (bestCosTop != null) {
            setConfidence((prev) =>
              prev && prev.pct > 0 ? prev : confidenceReport(null, bestCosTop),
            );
          }
        }
        // Sharpness is a full-frame gradient pass (~10–20 ms on a phone
        // photo). While an attempt is already running no new one can start,
        // so don't pay for it every 200 ms tick.
        const sharp = busyRef.current ? Infinity : frameSharpness(canvas);
        const now = Date.now();
        const sinceLast = now - lastAttemptRef.current;
        // Back off only while frames are unreadable. A clean read resets the
        // streak (see autoObserve), so a card in view is captured as fast as
        // the last attempt finishes.
        const minGap = failStreakRef.current >= 3 ? 1500 : 300;
        if (sharp >= BLUR_FLOOR && sinceLast >= minGap && !busyRef.current) {
          const quality = Math.max(0.35, Math.min(1, sharp / 0.1));
          lastAttemptRef.current = now;
          lastAttemptSigRef.current = sig;
          emptyFramesRef.current = 0;
          setScanning(true);
          // A real scan is starting: clear any stale "can't see" message.
          setLiveGuess((prev) =>
            prev && prev.info?.startsWith("Hold steady") ? null : prev,
          );
          try {
            // Always locate: the edge-based finder (rectfind.ts) is a few ms
            // and is what makes the artwork match work on a hand-held card.
            const frame = await straighten(canvas);
            await performScan(
              frame.canvas,
              false,
              quality,
              undefined,
              frame.warped,
            );
            if (debugFramesRef.current) {
              void postDebugFrame(
                canvas,
                frame.canvas,
                frame.warped,
                diagRef.current.last,
              );
            }
          } catch {
            /* a failed attempt just retries on the next tick */
          }
          setScanning(false);
          if (cancelled) return;
        } else if (sharp < BLUR_FLOOR) {
          emptyFramesRef.current += 1;
          if (emptyFramesRef.current === 8) {
            setLiveGuess((prev) =>
              prev?.name
                ? prev
                : {
                    name: "",
                    matched: false,
                    info: "Show the card to the camera",
                  },
            );
          }
        }
      }
      timer = window.setTimeout(() => {
        void tick().catch((err) => {
          setDiag((prev) => ({
            ...prev,
            last: `tick error: ${String(err).slice(0, 60)}`,
          }));
        });
      }, 200);
    };

    timer = window.setTimeout(() => void tick(), 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.clearInterval(watchdog);
      setScanning(false);
    };
  }, [phase, autoScan, grabGuideCanvas, performScan]);

  const toggleAutoScan = useCallback(() => {
    tokenRef.current += 1;
    setAutoScan((value) => {
      if (!value) {
        // Turning auto-scan back on starts a fresh identification.
        evidenceRef.current = emptyEvidence();
        bestCosRef.current.clear();
        attemptSeqRef.current = 0;
        artSeedRef.current = null;
        artNamesRef.current = [];
        ocrNamesRef.current.clear();
        numTotalTriedRef.current = "";
        poolRef.current = null;
        poolNameRef.current = "";
        poolTriedAtRef.current = 0;
        lastKeyRef.current = "";
      }
      return !value;
    });
    setLiveGuess(null);
    setConfidence(null);
    lastSigRef.current = null;
    lastAttemptSigRef.current = null;
    lastOcrRef.current = null;
  }, []);

  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as unknown as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      /* torch unsupported here — silently stay off */
    }
  }, [torchOn]);

  const handleFile = useCallback(
    async (file: File) => {
      setPhase("reading");
      setError("");
      setPreview(null);
      setProgress({ label: "Preparing photo", pct: 0.04 });
      try {
        const bitmap = await withTimeout(createImageBitmap(file), 8000);
        let canvas: HTMLCanvasElement;
        if (bitmap.width > bitmap.height * 1.15) {
          // Landscape photo: the card is usually centred, so crop to its aspect.
          const width = Math.round(bitmap.height * CARD_ASPECT);
          canvas = cropToCanvas(bitmap, {
            x: Math.max(0, (bitmap.width - width) / 2),
            y: 0,
            width,
            height: bitmap.height,
          });
        } else {
          canvas = imageToCanvas(bitmap);
        }
        const straightened = await straighten(canvas);
        await performScan(
          straightened.canvas,
          true,
          1,
          canvas,
          straightened.warped,
        );
      } catch (err) {
        setError(errorText(err));
        setPhase("error");
      }
    },
    [performScan],
  );

  const retrySearch = useCallback(async () => {
    const name = nameInput.trim();
    if (!name) return;
    setSearching(true);
    setSearchError("");
    try {
      const found = await lookup(name, guess?.number);
      setCandidates(found);
      if (found.length === 0)
        setSearchError("No cards matched that name. Check the spelling.");
    } catch (err) {
      setSearchError(errorText(err));
    } finally {
      setSearching(false);
    }
  }, [guess?.number, lookup, nameInput]);

  const reset = useCallback(() => {
    tokenRef.current += 1;
    lastKeyRef.current = "";
    lastSigRef.current = null;
    lastAttemptSigRef.current = null;
    lastAttemptRef.current = 0;
    lastOcrRef.current = null;
    lastEmbedRef.current = null;
    heldCardRef.current = null;
    lockConfidenceRef.current = undefined;
    evidenceRef.current = emptyEvidence();
    bestCosRef.current.clear();
    attemptSeqRef.current = 0;
    sweepAtRef.current = 0;
    artSeedRef.current = null;
    artNamesRef.current = [];
    ocrNamesRef.current.clear();
    numTotalTriedRef.current = "";
    attemptsRef.current = 0;
    failStreakRef.current = 0;
    parallelOkRef.current = true;
    poolRef.current = null;
    poolNameRef.current = "";
    setPreview(null);
    setGuess(null);
    setNameInput("");
    setCandidates([]);
    setSearchError("");
    setError("");
    setAdded({});
    setLiveGuess(null);
    setStageNote("");
    setConfidence(null);
    setPhase(streamRef.current ? "live" : "error");
  }, []);

  const handleAdd = useCallback(
    (card: CardInfo) => {
      onAdd(card, {
        confidence: lockConfidenceRef.current,
        readNumber: guess?.number ?? undefined,
      });
      setAdded((prev) => ({ ...prev, [card.id]: true }));
      setFlash({ text: `Added ${card.name}`, at: Date.now() });
      // Auto-scan: after confirming a match from the results panel, drop back
      // to the camera so the next card can be scanned without another tap.
      if (!autoScanRef.current) return;
      const token = tokenRef.current;
      window.setTimeout(() => {
        if (tokenRef.current === token) reset();
      }, 1200);
    },
    [onAdd, guess?.number, reset],
  );

  const reading = phase === "reading";

  return (
    <div className="scan">
      <div className="stage">
        <div className="viewport">
          <video ref={videoRef} className="video" muted playsInline autoPlay />

          {!preview && phase !== "error" ? (
            <svg className="card-outline" aria-hidden>
              <polygon
                ref={outlineRef}
                className={scanning ? "reading" : undefined}
              />
            </svg>
          ) : null}

          {!preview && phase === "live" && (liveGuess || scanning) ? (
            <div
              className={`live-chip${liveGuess?.matched ? " ok" : ""}`}
              role="status"
              aria-live="polite"
            >
              {liveGuess?.matched ? (
                <Icon name="check" size={15} />
              ) : (
                <Spinner size={14} />
              )}
              <span>
                {scanning && !liveGuess?.name && !liveGuess?.matched
                  ? "Reading…"
                  : liveGuess
                    ? (liveGuess.info ??
                      `Detected: ${liveGuess.name}${liveGuess.number ? ` · ${liveGuess.number}` : ""}`)
                    : "Looking for a card…"}
              </span>
            </div>
          ) : null}

          {flash ? (
            <div className="scan-flash" role="status" aria-live="polite">
              <Icon name="check" size={15} />
              <span>{flash.text}</span>
            </div>
          ) : null}

          {(phase === "starting" || reading) && (
            <div className="stage-overlay">
              <Spinner size={22} />
              <p>
                {phase === "starting" ? "Starting camera…" : progress.label}
              </p>
              {reading ? (
                <div className="progress">
                  <span
                    style={{
                      width: `${Math.round((progress.pct || 0) * 100)}%`,
                    }}
                  />
                </div>
              ) : null}
            </div>
          )}

          {phase === "error" ? (
            <div className="stage-overlay stage-error">
              <Icon name="alert" size={22} />
              <p>{error}</p>
            </div>
          ) : null}
        </div>

        {phase === "live" && confidence ? (
          <div className="scan-progress" role="status" aria-live="polite">
            <div className="scan-progress-head">
              <span>
                {confidence.presentable
                  ? "Ready — check the match below"
                  : confidence.topName
                    ? `Best match: ${confidence.topName}`
                    : "Listening for a card…"}
              </span>
              <strong>{confidence.pct}%</strong>
            </div>
            <div className="scan-progress-bar">
              <span
                className={confidence.presentable ? "ok" : ""}
                style={{ width: `${confidence.pct}%` }}
              />
            </div>
            <p className="scan-progress-sub">
              {stageNote ||
                (confidence.alive > 1
                  ? `${confidence.alive} possibilities left — keep holding it up`
                  : confidence.alive === 1
                    ? "1 match left"
                    : "Gathering evidence from each frame…")}
            </p>
            <details className="scan-diag">
              <summary>Diagnostics</summary>
              <label className="scan-diag-toggle">
                <input
                  type="checkbox"
                  checked={debugFrames}
                  onChange={(event) => {
                    const on = event.target.checked;
                    localStorage.setItem(
                      "cardfolio.debugFrames",
                      on ? "1" : "0",
                    );
                    setDebugFrames(on);
                  }}
                />{" "}
                Save frames to the server for tuning
              </label>
              <pre>{`model: ${diag.model}\nlast attempt: ${diag.last}\nticks: ${diag.tick}${diagLog.length ? `\n\n${diagLog.join("\n")}` : ""}`}</pre>
            </details>
          </div>
        ) : null}

        <div className="stage-actions">
          <button
            type="button"
            className="btn ghost sm"
            onClick={reset}
            disabled={phase === "starting"}
          >
            <Icon name="refresh" size={15} /> New card
          </button>

          <button
            type="button"
            className={`btn sm ${autoScan ? "ghost" : "quiet"}`}
            onClick={toggleAutoScan}
            aria-pressed={autoScan}
            disabled={Boolean(preview)}
          >
            <Icon name="scan" size={15} /> Auto-scan {autoScan ? "on" : "off"}
          </button>

          {scanned > 0 ? (
            <button type="button" className="btn primary sm" onClick={onReview}>
              <Icon name="check" size={15} /> Review {scanned}{" "}
              {scanned === 1 ? "card" : "cards"}
            </button>
          ) : null}

          {!preview ? (
            <button
              type="button"
              className={`btn sm ${torchOn ? "ghost" : "quiet"}`}
              onClick={() => void toggleTorch()}
              aria-pressed={torchOn}
              disabled={phase !== "live"}
            >
              <Icon name="torch" size={15} /> Light {torchOn ? "on" : "off"}
            </button>
          ) : null}

          <label className={`btn sm ${preview ? "primary" : "quiet"}`}>
            <Icon name="upload" size={15} /> Upload photo
            <input
              type="file"
              accept="image/*"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void handleFile(file);
              }}
            />
          </label>

          <p className="hint">
            {preview
              ? "Check the match, then add it to the scanned list."
              : autoScan
                ? "Just hold each card in frame — every one read is collected in the scanned list, and nothing joins your collection until you review it."
                : "Turn on Auto-scan to collect cards hands-free. Glare is the main reason a scan fails."}
          </p>
        </div>
      </div>

      <aside className="scan-panel">
        {phase === "results" && guess ? (
          <>
            <div className="panel-head">
              <div>
                <p className="micro">Detected card</p>
                <h2>{guess.name}</h2>
              </div>
              <button className="btn quiet xs" onClick={reset}>
                New card
              </button>
              {scanned > 0 ? (
                <button className="btn primary xs" onClick={onReview}>
                  List ({scanned})
                </button>
              ) : null}
            </div>

            <form
              className="detect"
              onSubmit={(event) => {
                event.preventDefault();
                void retrySearch();
              }}
            >
              <label className="field">
                <span>Name on the card</span>
                <div className="input-row">
                  <input
                    value={nameInput}
                    onChange={(event) => setNameInput(event.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                    aria-label="Card name"
                  />
                  <button
                    className="btn primary sm"
                    type="submit"
                    disabled={searching || !nameInput.trim()}
                  >
                    {searching ? (
                      <Spinner size={14} />
                    ) : (
                      <Icon name="search" size={15} />
                    )}
                    Find
                  </button>
                </div>
              </label>
              {guess.number ? (
                <p className="detect-number">
                  Number read:{" "}
                  <strong>
                    {guess.number}
                    {guess.total ? `/${guess.total}` : ""}
                  </strong>
                </p>
              ) : (
                <p className="detect-number subtle">
                  No collector number read — pick the printing below.
                </p>
              )}
            </form>

            {searchError ? (
              <p className="error-line">
                <Icon name="alert" size={15} /> {searchError}
              </p>
            ) : null}

            <div className="cand-list" aria-live="polite">
              {searching && candidates.length === 0 ? (
                <>
                  <div className="cand skeleton" />
                  <div className="cand skeleton" />
                  <div className="cand skeleton" />
                </>
              ) : (
                candidates.map((candidate) => (
                  <CandidateRow
                    key={candidate.card.id}
                    card={candidate.card}
                    currency={currency}
                    reason={candidate.reason}
                    added={Boolean(added[candidate.card.id])}
                    onAdd={handleAdd}
                  />
                ))
              )}
            </div>

            <button
              className="link-btn"
              onClick={() => onManualSearch(nameInput)}
            >
              Not the right card? Search the database{" "}
              <Icon name="chevron" size={13} />
            </button>

            <details className="raw">
              <summary>What the camera read</summary>
              <pre>{guess.raw?.trim() || "No text detected."}</pre>
            </details>
          </>
        ) : (
          <div className="panel-intro">
            <p className="micro">Scan</p>
            <h2>{reading ? progress.label : "Frame the card"}</h2>
            <p className="panel-copy">
              Cardfolio reads the card name and collector number, then looks the
              printing up in the Pokémon TCG database and prices it from
              TCGplayer and Cardmarket.
            </p>

            {reading ? (
              <div className="progress big">
                <span
                  style={{ width: `${Math.round((progress.pct || 0) * 100)}%` }}
                />
              </div>
            ) : null}

            <ol className="steps">
              <li>
                <span className="step-n">1</span>
                <div>
                  <strong>Frame it</strong>
                  <p>Top edge up, card flat, light from the side.</p>
                </div>
              </li>
              <li>
                <span className="step-n">2</span>
                <div>
                  <strong>Just hold it up</strong>
                  <p>
                    The app takes pictures on its own while you scan — pan
                    across the card and it gathers the name, set, number and
                    artwork by itself. The first scan downloads the OCR and
                    vision models, so it takes a moment.
                  </p>
                </div>
              </li>
              <li>
                <span className="step-n">3</span>
                <div>
                  <strong>Confirm the printing</strong>
                  <p>
                    Same name, many sets — pick the one that matches the art.
                  </p>
                </div>
              </li>
            </ol>

            <button
              className="btn ghost sm full"
              onClick={() => onManualSearch("")}
            >
              <Icon name="search" size={15} /> Search the database instead
            </button>

            {phase === "error" ? (
              <p className="error-line">
                <Icon name="alert" size={15} /> {error}
              </p>
            ) : null}

            <p className="tip">
              Prices are market averages from TCGplayer and Cardmarket, not
              appraisals. Condition adjustments are estimates.
            </p>
          </div>
        )}
      </aside>
    </div>
  );
}
