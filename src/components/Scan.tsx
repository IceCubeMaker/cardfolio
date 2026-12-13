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
  searchCardsByName,
  searchCardsDetailed,
} from "../lib/api";
import { rankCandidates, type MatchCandidate } from "../lib/match";
import {
  addObservation,
  canonicalizeName,
  emptyEvidence,
  isDecided,
  presentationTop,
  confidenceReport,
  type ConfidenceReport,
  progressHint,
  scoreCandidates,
  summarizeEvidence,
  topVote,
  type Evidence,
  type ScoredCandidate,
} from "../lib/identify";
import {
  calibrateCosine,
  candidateCosines,
  type EmbeddingHit,
  embedCanvas,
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
 * Finds the card in a capture and warps it upright; falls back to the
 * untouched crop when no card-like quadrilateral is confident.
 */
async function straighten(
  canvas: HTMLCanvasElement,
): Promise<HTMLCanvasElement> {
  try {
    const quad = locateCard(canvas, { minArea: 0.25 });
    if (quad && quad.score >= 0.55 && quadSkew(quad) >= 0.03) {
      const warped = await warpQuad(canvas, quad, 504, 704);
      if (warped) return warped;
    }
  } catch {
    /* fall through to the raw crop */
  }
  return canvas;
}

function dedupe(cards: CardInfo[]): CardInfo[] {
  const seen = new Set<string>();
  return cards.filter((card) =>
    seen.has(card.id) ? false : (seen.add(card.id), true),
  );
}

export function Scan({
  currency,
  onAdd,
  onManualSearch,
}: {
  currency: Currency;
  onAdd: (card: CardInfo) => void;
  onManualSearch: (prefill: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const guideRef = useRef<HTMLDivElement>(null);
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
  const [diag, setDiag] = useState<{
    model: string;
    last: string;
    tick: number;
  }>({
    model: "—",
    last: "—",
    tick: 0,
  });
  const tickCountRef = useRef(0);

  const busyRef = useRef(false);
  const tokenRef = useRef(0);
  const lastSigRef = useRef<Float32Array | null>(null);
  const lastAttemptRef = useRef(0);
  const lastAttemptSigRef = useRef<Float32Array | null>(null);
  const lastKeyRef = useRef("");
  const lookupCacheRef = useRef(new Map<string, MatchCandidate[]>());
  const evidenceRef = useRef<Evidence>(emptyEvidence());
  const poolRef = useRef<CardDetail[] | null>(null);
  const poolNameRef = useRef("");
  const setsRef = useRef<SetLite[]>([]);
  const visualCacheRef = useRef(new Map<string, VisualFeatures>());
  const rawCropRef = useRef<HTMLCanvasElement | null>(null);
  const lastEmbedRef = useRef<{
    sig: Float32Array;
    vec: Float32Array;
    hits: EmbeddingHit[];
  } | null>(null);
  const bestCosRef = useRef(new Map<string, { score: number; at: number }>());
  const attemptSeqRef = useRef(0);
  const modelChipShownRef = useRef(false);
  const embedBudgetRef = useRef(6000);
  const parallelOkRef = useRef(true);
  const attemptStartedRef = useRef(0);
  const attemptsRef = useRef(0);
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
    const guide = guideRef.current;
    if (!video || !guide || !video.videoWidth) return null;

    const view = video.getBoundingClientRect();
    const frame = guide.getBoundingClientRect();
    if (view.width === 0 || view.height === 0) return null;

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

    // Capture a wider region than the dashed guide: people naturally hold
    // cards a little low, so the name bar often sits above the guide. The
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
      return cropped;
    } catch {
      return null;
    }
  }, []);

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
    async (canvas: HTMLCanvasElement, token: number, quality = 1) => {
      // Sequential on purpose: running OCR and the embedding model at the
      // same time exhausts memory on some phones and hangs the OCR worker
      // (attempts then never complete). Embed first (fast exit when it
      // presents), OCR only when needed.

      // Start OCR immediately: it runs in its own worker, in parallel
      // with the embedding pass below (also a worker, off the main
      // thread). Wall-clock per attempt is whichever finishes first.
      setDiag((prev) => ({ ...prev, last: "attempt running…" }));
      const ocrPromise = observeCanvas(
        canvas,
        () => undefined,
        setsRef.current,
      );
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
          const sigNow = frameSignature(canvas);
          const cachedEmbed = lastEmbedRef.current;
          let hits: EmbeddingHit[];
          if (cachedEmbed && meanAbsDiff(cachedEmbed.sig, sigNow) < 2.5) {
            // Frame barely changed: reuse the last embedding + search
            // instead of paying both again on the main thread.
            photoVec = cachedEmbed.vec;
            hits = cachedEmbed.hits;
          } else {
            const embedStart = performance.now();
            photoVec = await withTimeout(
              embedCanvas(canvas),
              embedBudgetRef.current,
            ).catch(() => null);
            const embedMs = performance.now() - embedStart;
            if (!photoVec) {
              embedDiag = "embed timeout";
            } else {
              embedBudgetRef.current = Math.min(
                9000,
                Math.max(2500, embedMs * 1.5),
              );
            }
            if (!photoVec || tokenRef.current !== token) {
              if (tokenRef.current !== token) return;
              hits = [];
            } else {
              hits = await searchIndex(photoVec, readyNow.index, 10);
              lastEmbedRef.current = { sig: sigNow, vec: photoVec, hits };
            }
          }
          if (photoVec && tokenRef.current === token) {
            const seq = (attemptSeqRef.current += 1);
            embedDiag = `embed ${hits[0]?.id ?? "—"} ${hits[0]?.score.toFixed(2) ?? ""}`;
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
            // Warp may have rotated/flipped the card (garbage OCR too).
            // If this orientation embeds weakly, try the raw crop and
            // switch the whole attempt to whichever orients correctly.
            const rawCrop = rawCropRef.current;
            if (rawCrop && rawCrop !== canvas && (hits[0]?.score ?? 0) < 0.62) {
              const rawVec = await withTimeout(
                embedCanvas(rawCrop),
                3000,
              ).catch(() => null);
              if (rawVec && tokenRef.current === token) {
                const rawHits = await searchIndex(rawVec, readyNow.index, 10);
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
            const best = [...bestCosRef.current.entries()]
              .sort((a, b) => b[1].score - a[1].score)
              .slice(0, 3)
              .map(([id, v]) => ({ id, score: v.score }));
            if (best[0]) {
              setConfidence(confidenceReport(null, best[0].score));
            }
            const topNow = hits[0];
            const useBest = Boolean(
              best[0] &&
              best[0].score >= 0.62 &&
              topNow &&
              topNow.score >= 0.55 &&
              best[0].id === topNow.id,
            );
            const useCurrent = Boolean(topNow && topNow.score >= 0.72);
            if (useBest || useCurrent) {
              const list = useBest
                ? best
                : hits.slice(0, 3).map((h) => ({ id: h.id, score: h.score }));
              // Present immediately from index metadata (name + constructed
              // image URL); enrich prices/details in the background.
              const stubFor = (id: string): CardInfo => {
                const row = readyNow.index.byId.get(id);
                const name = row !== undefined ? readyNow.index.names[row] : id;
                const dash = id.indexOf("-");
                const setId = dash > 0 ? id.slice(0, dash) : "";
                const number = dash > 0 ? id.slice(dash + 1) : "";
                return {
                  id,
                  name,
                  number,
                  setId,
                  setName: "",
                  imageSmall: `https://images.pokemontcg.io/${setId}/${number}.png`,
                  imageLarge: `https://images.pokemontcg.io/${setId}/${number}_hires.png`,
                  price: {},
                };
              };
              const pairs = list.map((hit) => ({
                hit,
                card: stubFor(hit.id),
              }));
              void fetchCardsByIds(list.map((h) => h.id))
                .then((fresh) => {
                  if (tokenRef.current !== token || fresh.length === 0) return;
                  const byId = new Map(fresh.map((c) => [c.id, c]));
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
                })
                .catch(() => undefined);
              if (pairs.length > 0) {
                setPreview(canvas.toDataURL("image/jpeg", 0.86));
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
      try {
        const settled = await withTimeout(ocrPromise, 8000);
        parsed = settled.guess;
        observation =
          quality < 1
            ? { ...settled.observation, weight: quality }
            : settled.observation;
      } catch {
        // Hung or crashed OCR: recycle the worker and retry next tick.
        parallelOkRef.current = false;
        void resetOcrWorker();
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
      failStreakRef.current += 1;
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

      // No readable name? Ask the embedding index (nearest neighbour).
      let workingObs = observation;
      if (!workingObs.name) {
        try {
          const ready = peekReadyEmbeddings();
          if (ready) {
            photoVec ??= await embedCanvas(canvas);
            if (photoVec && tokenRef.current === token) {
              const hits = await searchIndex(photoVec, ready.index, 1);
              if (hits[0] && hits[0].score >= 0.75) {
                workingObs = { ...workingObs, name: hits[0].name };
              }
            }
          }
        } catch {
          /* embedding seed is a bonus */
        }
        if (tokenRef.current !== token) return;
      }

      evidenceRef.current = addObservation(evidenceRef.current, workingObs);
      let summary = summarizeEvidence(evidenceRef.current);
      const nameVote = topVote(evidenceRef.current.names);

      // (Re)fetch the candidate pool when the leading name changes.
      if (
        summary.name &&
        summary.name.toLowerCase() !== poolNameRef.current.toLowerCase()
      ) {
        const votesNeeded = poolRef.current ? 2 : 1;
        if ((nameVote?.votes ?? 0) >= votesNeeded) {
          const wanted = summary.name;
          const pool = await withTimeout(
            searchCardsDetailed(wanted, { number: summary.number }),
            8000,
          ).catch(() => [] as CardDetail[]);
          if (tokenRef.current !== token) return;
          poolNameRef.current = wanted;
          poolRef.current = pool.length > 0 ? pool : null;
        }
      }

      // The OCR name found no such card in the database — let the
      // embedding index name the card from the picture instead.
      if (!poolRef.current && summary.name) {
        try {
          const ready = peekReadyEmbeddings();
          if (ready) {
            photoVec ??= await embedCanvas(canvas);
            if (photoVec && tokenRef.current === token) {
              const hits = await searchIndex(photoVec, ready.index, 1);
              const hit = hits[0];
              if (
                hit &&
                hit.score >= 0.75 &&
                hit.name.toLowerCase() !== summary.name.toLowerCase()
              ) {
                evidenceRef.current = {
                  ...evidenceRef.current,
                  names: { [hit.name]: 2 },
                };
                summary = summarizeEvidence(evidenceRef.current);
                const pool = await withTimeout(
                  searchCardsDetailed(hit.name, { number: summary.number }),
                  8000,
                ).catch(() => [] as CardDetail[]);
                if (tokenRef.current !== token) return;
                poolNameRef.current = hit.name;
                poolRef.current = pool.length > 0 ? pool : null;
              }
            }
          }
        } catch {
          /* keep accumulating evidence */
        }
        if (tokenRef.current !== token) return;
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
                photoVec ??= await embedCanvas(canvas);
                if (photoVec) {
                  const cos = candidateCosines(
                    photoVec,
                    leaders.map((c) => c.id),
                    ready.index,
                  );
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
                const feats = await candidateFeatures(
                  leaders,
                  visualCacheRef.current,
                );
                if (tokenRef.current !== token) return;
                visual = scoreAgainst(photo, feats);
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

      setDiag((prev) => ({
        ...prev,
        last: `${embedDiag} · ocr "${parsed.name || "no text"}" · pool ${poolRef.current?.length ?? 0}`,
      }));
      if (scored) {
        setStageNote("");
      } else if (!poolRef.current && summary.name) {
        setStageNote("Looking that name up…");
      } else if (!summary.name) {
        setStageNote(
          hasVision
            ? "No text read yet — fill the guide with the card"
            : "No text read yet — vision model still loading",
        );
      }

      const hint = progressHint(evidenceRef.current, scored);
      {
        const bestCosTop = [...bestCosRef.current.values()].sort(
          (a, b) => b.score - a.score,
        )[0]?.score;
        setConfidence(confidenceReport(scored, bestCosTop));
      }

      const presentTop = scored ? presentationTop(scored) : null;
      const forcedTop =
        !presentTop && scored && attemptsRef.current >= 3
          ? scored.find((c) => !c.eliminated)
          : undefined;
      if (scored && (presentTop || forcedTop)) {
        const top = presentTop ?? forcedTop;
        if (top) {
          const lockedGuess: ScanGuess = {
            name: top.card.name,
            alternates: [],
            number: summary.number ?? parsed.number,
            total: parsed.total,
            raw: parsed.raw,
          };
          setPreview(canvas.toDataURL("image/jpeg", 0.86));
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
    async (canvas: HTMLCanvasElement, manual: boolean, quality = 1) => {
      prewarmEmbeddings();
      if (manual) tokenRef.current += 1; // invalidate any in-flight auto attempt
      while (busyRef.current && manual) {
        await new Promise((resolve) => window.setTimeout(resolve, 120));
      }
      if (busyRef.current) return;
      busyRef.current = true;
      attemptStartedRef.current = Date.now();
      const token = tokenRef.current;

      if (manual) {
        setPreview(canvas.toDataURL("image/jpeg", 0.86));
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
          await autoObserve(canvas, token, quality);
          return;
        }
        let parsed = await scanCanvas(canvas, (label, pct) => {
          if (manual) setProgress({ label, pct: pct ?? 0 });
        });
        if (tokenRef.current !== token) return;

        if (!parsed.name) {
          if (manual) {
            setError(
              "Could not read a card name. Fill the frame with the card, add light, and try again — or type the name below.",
            );
            setPhase("error");
          }
          return;
        }

        const key = `${parsed.name.toLowerCase()}|${parsed.number ?? ""}|${parsed.alternates.join(",")}`;
        let found = lookupCacheRef.current.get(key);
        if (!found) {
          found = await lookup(parsed.name, parsed.number, parsed.alternates);
          lookupCacheRef.current.set(key, found);
        }
        if (tokenRef.current !== token) return;

        // Artwork rerank: embeddings first, perceptual hash as fallback.
        let ranked = found;
        try {
          let visual: Map<string, number> | null = null;
          try {
            const ready = peekReadyEmbeddings();
            if (ready && found.length > 1) {
              const vec = await embedCanvas(canvas);
              if (vec) {
                const cos = candidateCosines(
                  vec,
                  found.slice(0, 12).map((c) => c.card.id),
                  ready.index,
                );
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
            if (photo && found.length > 1) {
              const feats = await candidateFeatures(
                found.slice(0, 12).map((c) => c.card),
                visualCacheRef.current,
              );
              if (tokenRef.current !== token) return;
              visual = scoreAgainst(photo, feats);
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
              .sort((a, b) => b.score - a.score);
          }
        } catch {
          /* keep the OCR ranking */
        }

        // Text lookup found nothing (garbled OCR): identify by artwork.
        if (ranked.length === 0) {
          try {
            const ready = peekReadyEmbeddings();
            if (ready) {
              const vec = await embedCanvas(canvas);
              if (vec && tokenRef.current === token) {
                const hits = await searchIndex(vec, ready.index, 3);
                const hit = hits[0];
                if (hit && hit.score >= 0.75) {
                  const fresh = await fetchCardsByIds([hit.id]);
                  if (fresh[0] && tokenRef.current === token) {
                    ranked = [
                      { card: fresh[0], score: 0.99, reason: "artwork match" },
                    ];
                    parsed = {
                      ...parsed,
                      name: fresh[0].name,
                      number: fresh[0].number,
                    };
                  }
                }
              }
            }
          } catch {
            /* fall through to the editable empty state */
          }
          if (tokenRef.current !== token) return;
        }

        // Manual scans always lock in: freeze the frame and show candidates.
        setPreview(canvas.toDataURL("image/jpeg", 0.86));
        setGuess(parsed);
        setNameInput(parsed.name);
        setCandidates(ranked);
        setSearchError(
          ranked.length === 0
            ? "No cards matched that name. Edit it and press Find."
            : "",
        );
        setAdded({});
        setLiveGuess(null);
        setConfidence(null);
        setPhase("results");
        try {
          navigator.vibrate?.(25);
        } catch {
          /* unsupported */
        }
      } catch (err) {
        if (manual && tokenRef.current === token) {
          setError(errorText(err));
          setPhase("error");
        }
      } finally {
        busyRef.current = false;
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

    const tick = async () => {
      if (cancelled) return;
      // Watchdog: a hung attempt (dead OCR worker) must never freeze scanning.
      if (busyRef.current && Date.now() - attemptStartedRef.current > 25000) {
        tokenRef.current += 1;
        busyRef.current = false;
        parallelOkRef.current = false;
        void resetOcrWorker();
        setScanning(false);
      }
      tickCountRef.current += 1;
      if (tickCountRef.current % 7 === 0 || tickCountRef.current === 1) {
        const t = tickCountRef.current;
        setDiag((prev) => (prev.tick === t ? prev : { ...prev, tick: t }));
      }
      const canvas = grabGuideCanvas();
      if (canvas) {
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
          const modelStr =
            ls.state === "failed" ? `failed (${ls.error})` : ls.state;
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
        const sharp = frameSharpness(canvas);
        const now = Date.now();
        const sinceLast = now - lastAttemptRef.current;
        const minGap = failStreakRef.current >= 3 ? 2500 : 700;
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
            await performScan(
              failStreakRef.current >= 3 ? canvas : await straighten(canvas),
              false,
              quality,
            );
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
      }, 300);
    };

    timer = window.setTimeout(() => void tick(), 600);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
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
        poolRef.current = null;
        poolNameRef.current = "";
        lastKeyRef.current = "";
      }
      return !value;
    });
    setLiveGuess(null);
    setConfidence(null);
    lastSigRef.current = null;
    lastAttemptSigRef.current = null;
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
        const bitmap = await createImageBitmap(file);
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
        await performScan(await straighten(canvas), true);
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
    evidenceRef.current = emptyEvidence();
    bestCosRef.current.clear();
    attemptSeqRef.current = 0;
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
      onAdd(card);
      setAdded((prev) => ({ ...prev, [card.id]: true }));
    },
    [onAdd],
  );

  const reading = phase === "reading";

  return (
    <div className="scan">
      <div className="stage">
        <div className="viewport">
          <video ref={videoRef} className="video" muted playsInline autoPlay />

          {!preview && phase !== "error" ? (
            <div
              className={`guide${scanning ? " scanning" : ""}`}
              ref={guideRef}
              aria-hidden
            >
              <span className="guide-tip">
                {scanning
                  ? "Reading…"
                  : autoScan
                    ? "Show the card"
                    : "Turn on Auto-scan"}
              </span>
            </div>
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
              <pre>{`model: ${diag.model}\nlast attempt: ${diag.last}\nticks: ${diag.tick}`}</pre>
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
              ? "Check the match on the right, then add it."
              : autoScan
                ? "Just hold the card in frame — pictures are taken automatically, no button to press."
                : "Turn on Auto-scan to capture automatically. Glare is the main reason a scan fails."}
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
