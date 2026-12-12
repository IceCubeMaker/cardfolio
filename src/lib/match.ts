import Fuse from "fuse.js";
import type { CardInfo } from "../types";

export interface MatchCandidate {
  card: CardInfo;
  score: number;
  /** Why this card ranked where it did, shown in the confirm list. */
  reason: string;
}

function normalizeNumber(value: string | undefined): string {
  if (!value) return "";
  return value
    .toUpperCase()
    .replace(/^0+(?=\d)/, "")
    .replace(/\s+/g, "");
}

function numberMatches(card: CardInfo, wanted: string | undefined): boolean {
  const target = normalizeNumber(wanted);
  if (!target) return false;
  const cardNumber = normalizeNumber(card.number);
  if (!cardNumber) return false;
  if (cardNumber === target) return true;
  // "TG05" vs "TG5", "SWSH039" vs "39"
  const digits = target.match(/\d+/)?.[0];
  const cardDigits = cardNumber.match(/\d+/)?.[0];
  return Boolean(
    digits &&
    cardDigits &&
    Number(digits) === Number(cardDigits) &&
    cardNumber.endsWith(digits),
  );
}

export function rankCandidates(
  cards: CardInfo[],
  query: { name: string; number?: string; setTotal?: string },
): MatchCandidate[] {
  if (cards.length === 0) return [];
  const name = query.name.trim();

  const fuse = new Fuse(cards, {
    keys: [
      { name: "name", weight: 0.9 },
      { name: "setName", weight: 0.1 },
    ],
    includeScore: true,
    threshold: 0.6,
    ignoreLocation: true,
    minMatchCharLength: 3,
  });

  const scores = new Map<string, number>();
  const reasons = new Map<string, string>();
  for (const hit of fuse.search(name)) {
    const card = hit.item as CardInfo;
    const similarity = 1 - (hit.score ?? 1);
    scores.set(card.id, similarity);
    reasons.set(card.id, similarity > 0.85 ? "Name matches" : "Name is close");
  }

  const out: MatchCandidate[] = [];
  for (const card of cards) {
    const exactName = card.name.toLowerCase() === name.toLowerCase();
    let score = scores.get(card.id) ?? (exactName ? 0.95 : 0);
    let reason =
      reasons.get(card.id) ??
      (exactName ? "Exact name" : "Listed for that name");

    if (exactName) {
      score = Math.max(score, 0.95);
      reason = "Exact name";
    }

    if (numberMatches(card, query.number)) {
      score += 0.5;
      reason = "Name and number match";
    }

    // A number match on the wrong card is a strong signal, so keep it even when the name is fuzzy.
    if (score <= 0.12 && !numberMatches(card, query.number)) continue;
    out.push({ card, score: Math.round(score * 100) / 100, reason });
  }

  return out.sort((a, b) => b.score - a.score).slice(0, 12);
}
