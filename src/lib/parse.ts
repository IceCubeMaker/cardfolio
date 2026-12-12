/**
 * Pure text parsing for card scans. Kept free of tesseract.js imports so it can
 * be unit-tested and reasoned about without the OCR engine.
 */

export interface OcrLine {
  text: string;
  height: number;
  top: number;
  confidence: number;
}

export interface OcrResult {
  text: string;
  lines: OcrLine[];
  width: number;
  height: number;
}

export interface ScanGuess {
  /** Best name guess, cleaned up for searching. */
  name: string;
  /** Other plausible names, best first (offered as alternates). */
  alternates: string[];
  number?: string;
  total?: string;
  /** Raw OCR text, shown under a "what the camera saw" toggle. */
  raw: string;
}

const NOISE_LINE =
  /^(basic|stage\s*\d?|stage|evolves?\s+from|hp\b|weakness|resistance|retreat|ability|pokemon|pokémon|trainer|supporter|item|energy|basic energy|special energy|no\.?\s*\d|illus\.?|illustrator)\b/i;

/** Strips HP values, stray glyphs and decoration from an OCR line. */
export function cleanNameLine(input: string): string {
  let text = input
    .replace(/\|/g, " ")
    .replace(/[_~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  text = text.replace(/\bHP\s*\d*/gi, " ");
  text = text.replace(/[^\p{L}\p{N}\s'.:-]/gu, " ");
  text = text.replace(/\s+/g, " ").trim();
  return cleanCardName(text);
}

/**
 * Token-level cleanup for a would-be card name. Phone OCR glues junk to real
 * names: stage-icon glyphs read as "EE", HP fragments as "7-", etc.
 * - drops tokens containing digits ("150", "7-")
 * - drops leading short ALL-CAPS tokens before a normal capitalised word
 *   ("EE Archeops" -> "Archeops"), except a leading "M" (M Charizard-EX)
 * - caps at 4 tokens (names are short; longer is card body text)
 */
export function cleanCardName(input: string): string {
  const tokens = input
    .split(" ")
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => !/\d/.test(t));

  while (
    tokens.length > 1 &&
    /^[A-Z]{1,3}$/.test(tokens[0]) &&
    tokens[0] !== "M" &&
    /^\p{Lu}/u.test(tokens[1])
  ) {
    tokens.shift();
  }

  const text = tokens.slice(0, 4).join(" ").trim();
  // Card names are 2-30 characters; anything longer is a sentence from the card body.
  if (text.length > 30) return text.split(" ").slice(0, 4).join(" ");
  return text;
}

/** Extracts a collector number from raw OCR text (any region). */
export function extractNumber(
  raw: string,
): { number: string; total?: string } | undefined {
  const text = raw.toUpperCase();

  // "125/198", "TG05/TG30", "004/165"
  const slash =
    text.match(/\b([A-Z]{1,3}\d{1,3})\s*\/\s*([A-Z]{0,3}\d{2,3})\b/) ??
    text.match(/\b(\d{1,3})\s*\/\s*(\d{2,3})(?!\d)/);
  if (slash) {
    return {
      number: slash[1].replace(/^0+(?=\d)/, ""),
      total: slash[2],
    };
  }

  // Promo / lettered numbers: "SWSH272", "XY123", "SM191"
  const plain = text.match(/(?:^|[^A-Z0-9])([A-Z]{2,4}\d{3})(?!\d)/);
  if (plain) return { number: plain[1] };
  // Common 5/S misread at the start of the code: "5WSH272" -> "SWSH272".
  const five = text.match(/(?:^|[^A-Z0-9])5([A-Z]{3,4}\d{3})(?!\d)/);
  if (five) return { number: `S${five[1]}` };
  // Embedded in junk glyphs, e.g. "FSWSH272" -> "SWSH272".
  const embedded = text.match(/([A-Z]{2,4}\d{3})(?!\d)/);
  if (embedded) return { number: embedded[1] };

  return undefined;
}

/**
 * Merges guesses from different OCR regions: the focused name strip usually
 * beats the full-frame read, and the bottom strip is the best place to find
 * the collector number.
 */
export function mergeScanGuess(
  full: ScanGuess,
  stripName: string | null,
  numberText: string,
): ScanGuess {
  const fromStrip = stripName ? cleanCardName(stripName) : "";
  const candidates = [fromStrip, full.name, ...full.alternates]
    .map((n) => n.trim())
    .filter(
      (n, i, arr) =>
        n.length >= 3 &&
        arr.findIndex((m) => m.toLowerCase() === n.toLowerCase()) === i,
    );

  const name = candidates[0] ?? "";
  const found = extractNumber(numberText);
  return {
    name,
    alternates: candidates.slice(1, 3),
    number: found?.number ?? full.number,
    total: found?.total ?? full.total,
    raw: full.raw,
  };
}

export function parseScan(result: OcrResult): ScanGuess {
  const raw = result.text;

  const found = extractNumber(raw);
  const number = found?.number;
  const total = found?.total;

  const band = result.height * 0.42;
  const minHeight = result.height * 0.025;

  const seen = new Set<string>();
  const ranked = result.lines
    .filter(
      (line) =>
        line.top <= band && line.height >= minHeight && line.confidence >= 25,
    )
    .map((line) => ({ ...line, text: cleanNameLine(line.text) }))
    .filter((line) => {
      if (line.text.length < 3) return false;
      if (!/\p{L}{3}/u.test(line.text)) return false;
      if (NOISE_LINE.test(line.text)) return false;
      if (seen.has(line.text.toLowerCase())) return false;
      seen.add(line.text.toLowerCase());
      return true;
    })
    .sort(
      (a, b) =>
        b.height * Math.max(1, b.confidence) -
        a.height * Math.max(1, a.confidence),
    );

  // If blocks are unavailable (some tesseract builds), fall back to plain text lines.
  if (ranked.length === 0) {
    for (const line of raw.split("\n")) {
      const text = cleanNameLine(line);
      if (
        text.length >= 3 &&
        /\p{L}{3}/u.test(text) &&
        !NOISE_LINE.test(text)
      ) {
        ranked.push({ text, height: 0, top: 0, confidence: 0 });
      }
    }
  }

  const names = ranked.map((line) => line.text).slice(0, 3);
  return {
    name: names[0] ?? "",
    alternates: names.slice(1),
    number,
    total,
    raw,
  };
}
