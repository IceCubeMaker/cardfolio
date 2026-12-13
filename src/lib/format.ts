import type {
  CardInfo,
  Condition,
  OwnedCard,
  Totals,
  CollectionState,
  ValueSnapshot,
} from "../types";

export const CONDITIONS: { value: Condition; label: string; note: string }[] = [
  { value: "NM", label: "Near Mint", note: "Like new, no visible wear" },
  { value: "LP", label: "Lightly Played", note: "Minor edge or surface wear" },
  {
    value: "MP",
    label: "Moderately Played",
    note: "Clear wear, still sleeve-worthy",
  },
  { value: "HP", label: "Heavily Played", note: "Major creases or scuffs" },
  { value: "DMG", label: "Damaged", note: "Tears, bends, heavy damage" },
];

export const CONDITION_FACTOR: Record<Condition, number> = {
  NM: 1,
  LP: 0.85,
  MP: 0.7,
  HP: 0.5,
  DMG: 0.3,
};

export function money(value: number, currency: "EUR" | "USD"): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

/** Splits a formatted amount into integer and decimal parts for hero display. */
export function splitMoney(
  value: number,
  currency: "EUR" | "USD",
): { main: string; cents: string } {
  const formatted = money(value, currency);
  const match = formatted.match(/^(.*?)([.,]\d{2})$/);
  if (!match) return { main: formatted, cents: "" };
  return { main: match[1], cents: match[2] };
}

export function relativeTime(
  iso: string | null | undefined,
  now = Date.now(),
): string {
  if (!iso) return "never";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "never";
  const diff = Math.max(0, now - then);
  const min = Math.round(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} h ago`;
  const days = Math.round(hr / 24);
  if (days === 1) return "yesterday";
  if (days < 30) return `${days} days ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months} mo ago`;
  return `${Math.round(months / 12)} y ago`;
}

export function displayNumber(card: CardInfo): string {
  const total = card.setPrintedTotal;
  return total ? `${card.number}/${total}` : card.number;
}

/**
 * Routes pokemontcg.io card art through the same-origin /img proxy when
 * available (franz2), so tiles load even when the phone cannot reach the
 * image CDN directly. Callers keep the direct URL as onerror fallback
 * (e.g. GitHub Pages, where no proxy exists).
 */
export function proxiedImageUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "images.pokemontcg.io") {
      return `/img?u=${encodeURIComponent(url)}`;
    }
  } catch {
    /* relative or data URL: use as-is */
  }
  return url;
}

export function priceOf(
  card: CardInfo,
  currency: "EUR" | "USD",
  finish?: string,
): number | undefined {
  if (currency === "EUR") {
    const match = finish
      ? card.finishes?.find((f) => f.id === finish && f.eur != null)
      : undefined;
    return match?.eur ?? card.price.eur;
  }
  if (finish) {
    const match = card.finishes?.find((f) => f.id === finish && f.usd != null);
    if (match) return match.usd;
  }
  return card.price.usd;
}

/** The finish used when an entry doesn't pin one explicitly (preferred first). */
export function defaultFinish(card: CardInfo): string | undefined {
  return card.finishes?.[0]?.id;
}

export function effectiveFinish(item: {
  card: CardInfo;
  finish?: string;
}): string | undefined {
  return item.finish ?? defaultFinish(item.card);
}

/**
 * What one copy of an owned/scanned card is worth: the price of its finish,
 * discounted by its condition. Use this for every total, tile and sort, so
 * condition and finish always count the same way.
 */
export function itemValue(
  item: { card: CardInfo; finish?: string; condition?: Condition },
  currency: "EUR" | "USD",
): number | undefined {
  const price = priceOf(item.card, currency, effectiveFinish(item));
  if (price == null) return undefined;
  return price * CONDITION_FACTOR[item.condition ?? "NM"];
}

export function finishOf(card: CardInfo, finishId: string | undefined) {
  if (!finishId) return undefined;
  return card.finishes?.find((f) => f.id === finishId);
}

const FINISH_SHORT: Record<string, string> = {
  normal: "Normal",
  holofoil: "Holo",
  reverseHolofoil: "Rev Holo",
  "1stEditionNormal": "1st Ed",
  "1stEditionHolofoil": "1st Ed Holo",
  unlimited: "Unlimited",
  unlimitedHolofoil: "Unlimited Holo",
};

export function finishShortLabel(finishId: string): string {
  return FINISH_SHORT[finishId] ?? finishId;
}

export function computeTotals(items: CollectionState["items"]): Totals {
  let valueEur = 0;
  let valueUsd = 0;
  let cards = 0;
  let unpriced = 0;
  const sets = new Set<string>();

  for (const item of items) {
    const qty = Math.max(1, item.quantity);
    cards += qty;
    if (item.card.setId) sets.add(item.card.setId);
    const eur = itemValue(item, "EUR");
    const usd = itemValue(item, "USD");
    if (eur != null) valueEur += eur * qty;
    if (usd != null) valueUsd += usd * qty;
    if (eur == null && usd == null) unpriced += qty;
  }

  const priced = Math.max(0, cards - unpriced);
  return {
    valueEur,
    valueUsd,
    cards,
    unique: items.length,
    sets: sets.size,
    unpriced,
    pricedShare: cards === 0 ? 0 : priced / cards,
  };
}

/** Total worth of one entry (unit value × quantity); 0 when unpriced. */
export function itemTotalValue(
  item: OwnedCard,
  currency: "EUR" | "USD",
): number {
  return (itemValue(item, currency) ?? 0) * Math.max(1, item.quantity);
}

/**
 * Net value of the holdings changes between two item lists — buys positive,
 * sells negative — in both currencies. The previous basket is valued at the
 * *new* list's prices, so a pure price refresh counts as zero flow (its
 * movement belongs in the chart, not in flows), while adds, removals and
 * quantity/condition/finish edits count at current prices.
 */
export function netFlowBetween(
  before: OwnedCard[],
  after: OwnedCard[],
): { eur: number; usd: number } {
  let eur = 0;
  let usd = 0;
  const beforeByUid = new Map(before.map((i) => [i.uid, i]));
  const seen = new Set<string>();
  for (const a of after) {
    seen.add(a.uid);
    const b = beforeByUid.get(a.uid);
    const aEur = itemTotalValue(a, "EUR");
    const aUsd = itemTotalValue(a, "USD");
    if (!b) {
      eur += aEur;
      usd += aUsd;
      continue;
    }
    if (a.card.id !== b.card.id) {
      // Card swapped under the same entry: remove old, add new.
      eur += aEur - itemTotalValue(b, "EUR");
      usd += aUsd - itemTotalValue(b, "USD");
      continue;
    }
    const qty = Math.max(1, b.quantity);
    const bEur =
      (itemValue(
        { card: a.card, finish: b.finish, condition: b.condition },
        "EUR",
      ) ?? 0) * qty;
    const bUsd =
      (itemValue(
        { card: a.card, finish: b.finish, condition: b.condition },
        "USD",
      ) ?? 0) * qty;
    eur += aEur - bEur;
    usd += aUsd - bUsd;
  }
  for (const b of before) {
    if (seen.has(b.uid)) continue;
    eur -= itemTotalValue(b, "EUR");
    usd -= itemTotalValue(b, "USD");
  }
  return { eur, usd };
}

export interface AdjustedPoint {
  at: string;
  value: number;
}

/**
 * The value-over-time series with buys/sells removed, for the chart.
 * Chain-linked: each step scales the running value by
 * (total − net flow) / previous total, i.e. how the previously held basket
 * repriced. Starts at the first snapshot's total, then only market movement
 * moves the line — adding a card leaves it flat.
 */
export function adjustedSeries(
  snapshots: ValueSnapshot[],
  currency: "EUR" | "USD",
): AdjustedPoint[] {
  if (snapshots.length === 0) return [];
  const val = (s: ValueSnapshot) => (currency === "EUR" ? s.eur : s.usd);
  const flow = (s: ValueSnapshot) =>
    currency === "EUR" ? s.flowEur : s.flowUsd;
  let adj = val(snapshots[0]);
  const points: AdjustedPoint[] = [{ at: snapshots[0].at, value: adj }];
  for (let i = 1; i < snapshots.length; i++) {
    const denom = val(snapshots[i - 1]);
    const numer = Math.max(0, val(snapshots[i]) - flow(snapshots[i]));
    adj = adj > 0 && denom > 0 ? adj * (numer / denom) : numer;
    points.push({ at: snapshots[i].at, value: adj });
  }
  return points;
}

export function sortItems<
  T extends {
    card: CardInfo;
    addedAt: string;
    finish?: string;
    condition?: Condition;
  },
>(items: T[], sort: "added" | "value" | "name", currency: "EUR" | "USD"): T[] {
  const copy = [...items];
  switch (sort) {
    case "value":
      return copy.sort(
        (a, b) => (itemValue(b, currency) ?? 0) - (itemValue(a, currency) ?? 0),
      );
    case "name":
      return copy.sort((a, b) => a.card.name.localeCompare(b.card.name));
    case "added":
    default:
      return copy.sort((a, b) => b.addedAt.localeCompare(a.addedAt));
  }
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Prices auto-refresh when older than this (12 h by default). */
export const PRICE_MAX_AGE_MS = 12 * 60 * 60 * 1000;

export function pricesStale(
  updatedAt: string | null | undefined,
  now: number,
  maxAgeMs: number = PRICE_MAX_AGE_MS,
): boolean {
  if (!updatedAt) return true;
  const then = new Date(updatedAt).getTime();
  if (Number.isNaN(then)) return true;
  return now - then > maxAgeMs;
}
