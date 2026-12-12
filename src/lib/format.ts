import type { CardInfo, Condition, Totals, CollectionState } from "../types";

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

export function priceOf(
  card: CardInfo,
  currency: "EUR" | "USD",
): number | undefined {
  return currency === "EUR" ? card.price.eur : card.price.usd;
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
    const { eur, usd } = item.card.price;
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

export function sortItems<T extends { card: CardInfo; addedAt: string }>(
  items: T[],
  sort: "added" | "value" | "name",
  currency: "EUR" | "USD",
): T[] {
  const copy = [...items];
  switch (sort) {
    case "value":
      return copy.sort(
        (a, b) =>
          (priceOf(b.card, currency) ?? 0) - (priceOf(a.card, currency) ?? 0),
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
