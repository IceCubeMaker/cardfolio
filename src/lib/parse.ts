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
  text = text.replace(/\b\d{2,3}\b/g, " ");
  text = text.replace(/[^\p{L}\p{N}\s'.:-]/gu, " ");
  text = text.replace(/\s+/g, " ").trim();
  // Card names are 2-30 characters; anything longer is a sentence from the card body.
  if (text.length > 30) text = text.split(" ").slice(0, 4).join(" ");
  return text;
}

export function parseScan(result: OcrResult): ScanGuess {
  const raw = result.text;

  // Collector number, e.g. "125/198", "TG05/TG30", "SWSH039", "004/165".
  const numberMatch =
    raw.match(/\b([A-Z]{1,3}\d{1,3})\s*\/\s*([A-Z]{0,3}\d{2,3})\b/) ??
    raw.match(/\b(\d{1,3})\s*\/\s*(\d{2,3})\b/) ??
    raw.match(/\b([A-Z]{2,4}\d{3})\b/);

  const number = numberMatch?.[1]?.replace(/^0+(?=\d)/, "");
  const total = numberMatch?.[2] ?? undefined;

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
