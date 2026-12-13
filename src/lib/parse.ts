/**
 * Pure text parsing for card scans. Kept free of tesseract.js imports so it can
 * be unit-tested and reasoned about without the OCR engine.
 */

import type { Observation, SetLite, StageLabel } from "../types";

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
  /** OCR confidence of the chosen name line (0-100), when known. */
  confidence?: number;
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

  // Lowercase junk before the name: a misread stage badge, HP icon or
  // stray dash reads as "oes od Snubbull", "yr - Charizard". Card names are
  // title-cased and never start with a runt token, so drop them.
  while (
    tokens.length > 1 &&
    tokens[0].length <= 3 &&
    !/\p{Lu}/u.test(tokens[0])
  ) {
    tokens.shift();
  }

  // Trailing junk from misread glyphs: a stage badge, an HP icon or the tail
  // of a rarity symbol reads as "Snubbull a", "Pikachu A", "Dedenne NNN".
  // Genuine suffixes ("Mew ex", "Pikachu V", "Charizard GX") are kept.
  const SUFFIX_LOWER = new Set(["ex", "gx", "v", "vmax", "vstar"]);
  const SUFFIX_OK = new Set(["GX", "VMAX", "VSTAR", "EX"]);
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    if (SUFFIX_LOWER.has(last.toLowerCase()) || SUFFIX_OK.has(last)) break;
    // Short runoff ("a", "A", "NNN") is never the end of a card name.
    if (last.length <= 3 || /^[A-Z]{2,}$/.test(last)) {
      tokens.pop();
      continue;
    }
    break;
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

  // Slash eaten by OCR: the collector row is only a few pixels tall, so
  // "070/189" often comes back as "070.189", "070 189" or "070:189". Only
  // trusted when the total looks like a set size and the number is smaller
  // than it, so card body text ("HT: 2' WT. 17.2 lbs") cannot match.
  const loose =
    text.match(/\b(\d{1,3})\s*[.,|:`]\s*(\d{3})(?!\d)/) ??
    text.match(/\b(\d{1,3})\s+(\d{3})(?!\d)/);
  if (loose) {
    const value = parseInt(loose[1], 10);
    const total = parseInt(loose[2], 10);
    if (value > 0 && value <= total && total >= 20 && total <= 400) {
      return { number: String(value), total: String(total) };
    }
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
  stripConfidence?: number,
): ScanGuess {
  const fromStrip = stripName ? cleanCardName(stripName) : "";
  // The strip is a rescue, not an override: if both reads exist, trust
  // whichever OCR was more confident (a garbage strip read must not
  // clobber a readable full-frame name).
  const stripWins =
    fromStrip.length >= 3 &&
    (full.name.length < 3 ||
      stripConfidence == null ||
      full.confidence == null ||
      stripConfidence >= full.confidence);
  const candidates = [
    ...(stripWins ? [fromStrip] : [full.name]),
    ...full.alternates,
    ...(stripWins ? [] : [fromStrip]),
  ]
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
    // Only the number band (plus any full-frame read merged into it) counts.
    // A number scraped from the name strip is usually an HP value or a
    // regulation mark, and a wrong number vetoes the right card.
    number: found?.number,
    total: found?.total,
    confidence:
      stripWins && name === fromStrip ? stripConfidence : full.confidence,
    raw: full.raw,
  };
}

export function parseScan(result: OcrResult): ScanGuess {
  const raw = result.text;

  const found = extractNumber(raw);
  const number = found?.number;
  const total = found?.total;

  // Name zone: top 50% of the (now margin-padded) capture; the tallest
  // confident line there is the printed card name.
  const band = result.height * 0.5;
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
    confidence: ranked[0]?.confidence,
    raw,
  };
}

/** Uppercase alphanumeric key for fuzzy comparisons ("Sword & Shield" -> "SWORD SHIELD"). */
export function normalizeKey(input: string): string {
  return input
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function titleWords(input: string): string {
  return input
    .trim()
    .split(/\s+/)
    .filter((w) => /^[A-Z][A-Za-z.'-]*$/.test(w))
    .slice(0, 3)
    .join(" ");
}

/**
 * Pulls every identifying feature an OCR result carries, wherever on the
 * card it was looking. This is what makes partial views useful: a frame
 * showing only the bottom half still yields number, artist and weakness
 * lines; a frame of the middle yields set logo and attack names.
 * The card name itself comes from parseScan, not here.
 */
/**
 * Prefixes that really appear in collector numbers (promos, Radiant/Crown
 * collections, Trainer Gallery). Anything else in "letters + digits" shape is
 * card-body noise.
 */
const PROMO_PREFIX_RE =
  /(?:^|[^A-Z0-9])((?:SWSH|SVP|SVE|SV|SW|SM|XY|BW|DP|PL|PR|HGSS|GG|TG|RC|MCD|WCD|WB|CLB)\d{1,4})(?!\d)/;

export function extractFeatures(
  result: OcrResult,
  sets: SetLite[],
  excludeName?: string,
): Observation {
  const text = result.text;
  const upper = text.toUpperCase();
  const obs: Observation = {};

  const hpMatch =
    upper.match(/\bHP\s*(\d{2,4})\b/) ?? upper.match(/\b(\d{2,4})\s*HP\b/);
  if (hpMatch) {
    const hp = Number(hpMatch[1]);
    if (hp >= 30 && hp <= 400) obs.hp = hp;
  }

  // Illustrator: leading capitalised words after "Illus.", stopping before
  // collector codes ("Hisao Naito SWSH272" -> "Hisao Naito").
  for (const line of result.lines) {
    if (obs.artist) break;
    const illus = line.text.match(/illus\.?\s*:?\s*/i);
    if (!illus || illus.index === undefined) continue;
    const rest = line.text.slice(illus.index + illus[0].length);
    const words: string[] = [];
    for (const token of rest.split(/\s+/)) {
      if (words.length >= 3) break;
      if (/^[A-Z][a-z][A-Za-z.'-]*$/.test(token)) words.push(token);
      else break;
    }
    const artist = words.join(" ");
    if (artist.length >= 3) obs.artist = artist;
  }
  if (!obs.artist) {
    const artistMatch = text.match(
      /[Ii]llus\.?\s*:?\s*([A-Z][a-z][A-Za-z.'-]*(?:\s+[A-Z][a-z][A-Za-z.'-]*){0,2})/,
    );
    if (artistMatch && artistMatch[1].length >= 3)
      obs.artist = artistMatch[1].trim();
  }

  const dexMatch =
    text.match(/\bNO\.\s*(\d{1,4})\b/) ?? text.match(/\bNo\.\s*(\d{1,4})\b/);
  if (dexMatch) {
    const no = Number(dexMatch[1]);
    if (no >= 1 && no <= 1100) obs.pokedexNo = no;
  }

  for (const line of result.lines) {
    const t = line.text.trim();
    const stageMatch = t.match(/^stage\s*([12])\b/i);
    if (stageMatch && !obs.stage)
      obs.stage = `Stage ${stageMatch[1]}` as StageLabel;
    if (!obs.stage && /^basic\b/i.test(t)) obs.stage = "Basic";
    if (!obs.evolvesFrom) {
      const evo = t.match(
        /evolves?\s+from\s+([A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*){0,2})/i,
      );
      if (evo) {
        const name = titleWords(evo[1]);
        if (name.length >= 3) obs.evolvesFrom = name;
      }
    }
  }

  // Set logo: longest known set name read as (nearly) a line of its own.
  // A set name inside ordinary card text is not a logo: "Dragon Rush" is not
  // the set "Dragon", an "Arceus" card is not from the set "Arceus". Such a
  // false set vetoes every correct printing, so single-word set names (which
  // collide with Pokémon and attack names) are never matched, and the name
  // must make up most of the line it was read on.
  if (sets.length > 0) {
    const lineKeys = (result.lines.length
      ? result.lines.map((l) => l.text)
      : text.split("\n")
    )
      .map((t) => normalizeKey(t))
      .filter(Boolean);
    let best: SetLite | null = null;
    let bestLen = 0;
    for (const set of sets) {
      const key = normalizeKey(set.name);
      if (key.length < 4 || key === "BASE" || !key.includes(" ")) continue;
      if (key.length <= bestLen) continue;
      const onOwnLine = lineKeys.some(
        (lk) => ` ${lk} `.includes(` ${key} `) && key.length >= lk.length * 0.7,
      );
      if (onOwnLine) {
        best = set;
        bestLen = key.length;
      }
    }
    if (best) {
      obs.setId = best.id;
      obs.setName = best.name;
    }
  }

  // Partial collector number when no complete one was read. Only the bottom
  // band of the card holds one, and only real promo/lettered prefixes exist:
  // an "HP60" or "LV20" read from the card body must never become a prefix,
  // because a prefix no card starts with vetoes the entire pool.
  if (!extractNumber(text)) {
    const bottomLines = result.lines.filter(
      (line) => line.top >= result.height * 0.62,
    );
    const bottom = bottomLines.length
      ? bottomLines.map((line) => line.text).join("\n")
      : text;
    const bottomUpper = bottom.toUpperCase();
    const slashLeft = bottomUpper.match(/\b(\d{1,3})\s*\/(?!\s*\d)/);
    const promoPrefix = bottomUpper.match(PROMO_PREFIX_RE);
    const prefix =
      slashLeft?.[1]?.replace(/^0+(?=\d)/, "") ?? promoPrefix?.[1];
    if (prefix && prefix.length >= 2) obs.numberPrefix = prefix;
  }

  // Attack / ability phrases: short title-case lines from the card body.
  const excluded = excludeName ? normalizeKey(excludeName) : "";
  const phrases: string[] = [];
  const seenPhrases = new Set<string>();
  for (const line of result.lines) {
    if (line.top > result.height * 0.88) continue;
    if (result.height > 0 && line.height < result.height * 0.018) continue;
    const cleaned = cleanCardName(
      line.text
        .replace(/[^\p{L}\p{N}\s'.:-]/gu, " ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    if (cleaned.length < 4 || cleaned.length > 30) continue;
    if (/\d/.test(cleaned)) continue;
    if (NOISE_LINE.test(cleaned)) continue;
    if (cleaned.length > 6 && cleaned === cleaned.toUpperCase()) continue; // set logos, headers
    const tokens = cleaned.split(" ").filter(Boolean);
    if (tokens.length < 1 || tokens.length > 4) continue;
    if (
      !tokens.every(
        (t) =>
          /^[A-Z][A-Za-z.'-]*$/.test(t) ||
          t === "ex" ||
          t === "GX" ||
          t === "V" ||
          t === "VMAX" ||
          t === "VSTAR",
      )
    )
      continue;
    const key = normalizeKey(cleaned);
    if (!key || key === excluded || seenPhrases.has(key)) continue;
    seenPhrases.add(key);
    phrases.push(cleaned);
    if (phrases.length >= 5) break;
  }
  if (phrases.length > 0) obs.attacks = phrases;

  // Attack damage numbers ("Speed Wing 120") — printings differ here.
  const damages: { name: string; damage: number }[] = [];
  const seenDamages = new Set<string>();
  for (const line of result.lines) {
    if (line.top < result.height * 0.22 || line.top > result.height * 0.85)
      continue;
    if (/\bHP\b/i.test(line.text)) continue;
    const cleaned = line.text
      .replace(/[^\p{L}\p{N}\s'.:-]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    const m = cleaned.match(/^(.+?)\s+(\d{2,3})\+?\.?$/);
    if (!m) continue;
    const namePart = m[1].split(" ").filter(Boolean);
    const damage = Number(m[2]);
    if (namePart.length < 1 || namePart.length > 3) continue;
    if (damage < 10 || damage > 400) continue;
    if (!namePart.every((t) => /^[A-Z][A-Za-z.'-]*$/.test(t))) continue;
    const key = `${normalizeKey(m[1])}|${damage}`;
    if (seenDamages.has(key)) continue;
    seenDamages.add(key);
    damages.push({ name: m[1], damage });
    if (damages.length >= 4) break;
  }
  if (damages.length > 0) obs.attackDamages = damages;

  // Weakness / resistance values from the stat row.
  const weaknessMatch = text.match(/weakness[^0-9]{0,24}?(\d)/i);
  if (weaknessMatch) obs.weakness = weaknessMatch[1];
  const resistanceMatch = text.match(/resistance[^0-9-]{0,24}?(-?\d+)/i);
  if (resistanceMatch) obs.resistance = resistanceMatch[1];

  // Card level (old-style cards print "LV.76").
  const levelMatch = text.match(/\bLV\.?\s*(\d{1,3})\b/);
  if (levelMatch) obs.level = Number(levelMatch[1]);

  // Copyright year narrows the era (sets release ~that year +/- 1).
  const yearMatch =
    text.match(/©\s*((?:19|20)\d\d)/) ?? text.match(/\(c\)\s*((?:19|20)\d\d)/i);
  if (yearMatch) obs.copyrightYear = Number(yearMatch[1]);

  // Flavor text words from the bottom paragraph — near-unique per printing.
  const flavorWords: string[] = [];
  const seenWords = new Set<string>();
  for (const line of result.lines) {
    if (result.height > 0 && line.top < result.height * 0.72) continue;
    if (
      /illus|©|weakness|resistance|retreat|nintendo|creatures/i.test(line.text)
    )
      continue;
    for (const raw of line.text.toLowerCase().match(/[\p{L}]{4,}/gu) ?? []) {
      if (seenWords.has(raw)) continue;
      seenWords.add(raw);
      flavorWords.push(raw);
      if (flavorWords.length >= 28) break;
    }
    if (flavorWords.length >= 28) break;
  }
  if (flavorWords.length >= 3) obs.flavorWords = flavorWords;

  return obs;
}
