import { useCallback, useEffect, useRef, useState } from "react";
import type { CardInfo, Currency } from "../types";
import { searchCardsByName } from "../lib/api";
import { rankCandidates, type MatchCandidate } from "../lib/match";
import {
  cropToCanvas,
  imageToCanvas,
  parseScan,
  prewarmOcr,
  recognize,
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
  if (name === "timeout") return "The camera did not respond. Close other apps using it, or upload a photo.";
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

  useEffect(() => {
    let cancelled = false;

    async function start() {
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
          void opening.then((late) => late.getTracks().forEach((track) => track.stop())).catch(() => undefined);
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
      } catch (err) {
        if (cancelled) return;
        setError(describeCameraError(err));
        setPhase("error");
      }
    }

    void start();
    return () => {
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
          pageSize: 40,
        });
        pool = pool.concat(cards);
        if (pool.length >= 8) break;
      }
      return rankCandidates(dedupe(pool), { name: names[0] ?? name, number });
    },
    [],
  );

  const runScan = useCallback(
    async (canvas: HTMLCanvasElement) => {
      setPreview(canvas.toDataURL("image/jpeg", 0.86));
      setPhase("reading");
      setError("");
      setSearchError("");
      setCandidates([]);
      setAdded({});
      setProgress({ label: "Reading the card", pct: 0.02 });

      try {
        const result = await recognize(canvas, (label, pct) =>
          setProgress({ label, pct: pct ?? 0 }),
        );
        const parsed = parseScan(result);
        if (!parsed.name) {
          setError(
            "Could not read a card name. Fill the frame with the card, add light, and try again — or type the name below.",
          );
          setPhase("error");
          return;
        }
        setGuess(parsed);
        setNameInput(parsed.name);
        const found = await lookup(
          parsed.name,
          parsed.number,
          parsed.alternates,
        );
        setCandidates(found);
        if (found.length === 0)
          setSearchError("No cards matched that name. Edit it and press Find.");
        setPhase("results");
      } catch (err) {
        setError(errorText(err));
        setPhase("error");
      }
    },
    [lookup],
  );

  const capture = useCallback(async () => {
    const video = videoRef.current;
    const guide = guideRef.current;
    if (!video || !guide || !video.videoWidth) return;

    const view = video.getBoundingClientRect();
    const frame = guide.getBoundingClientRect();
    if (view.width === 0 || view.height === 0) return;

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

    try {
      await runScan(cropToCanvas(video, rect));
    } catch (err) {
      setError(errorText(err));
      setPhase("error");
    }
  }, [runScan]);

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
        await runScan(canvas);
      } catch (err) {
        setError(errorText(err));
        setPhase("error");
      }
    },
    [runScan],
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
    setPreview(null);
    setGuess(null);
    setNameInput("");
    setCandidates([]);
    setSearchError("");
    setError("");
    setAdded({});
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
          {preview ? (
            <img className="shot" src={preview} alt="Captured card" />
          ) : (
            <video
              ref={videoRef}
              className="video"
              muted
              playsInline
              autoPlay
            />
          )}

          {!preview && phase !== "error" ? (
            <div className="guide" ref={guideRef} aria-hidden>
              <span className="guide-tip">Place the card inside</span>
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

        <div className="stage-actions">
          {!preview ? (
            <button
              className="shutter"
              onClick={() => void capture()}
              disabled={phase !== "live"}
              aria-label="Capture card"
            >
              <span />
            </button>
          ) : (
            <button className="btn ghost sm" onClick={reset}>
              <Icon name="refresh" size={15} /> Scan another
            </button>
          )}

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
              : "Fill the frame with the card front. Glare is the main reason a scan fails."}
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
                New scan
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
                  <strong>Capture</strong>
                  <p>
                    The first scan downloads the OCR engine, so it takes a
                    moment.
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
