import { useSyncExternalStore } from "react";
import type {
  CardInfo,
  CollectionState,
  Condition,
  OwnedCard,
  Totals,
} from "../types";
import { computeTotals, defaultFinish } from "./format";

const STORAGE_KEY = "cardfolio.collection.v1";

function emptyState(): CollectionState {
  return { items: [], pricesUpdatedAt: null };
}

function isOwnedCard(value: any): value is OwnedCard {
  return (
    value &&
    typeof value.uid === "string" &&
    typeof value.card?.id === "string" &&
    typeof value.quantity === "number" &&
    typeof value.condition === "string"
  );
}

/**
 * Older builds listed the reverse-holo price first, so every scanned card was
 * stored as `reverseHolofoil` — even ordinary commons that were never printed
 * that way. Re-point those at the card's own default print once; a real
 * reverse holo can still be set by hand in the card sheet.
 */
const FINISH_FIX_KEY = "cardfolio.finishFix.v1";

function fixDefaultFinishes(items: OwnedCard[]): OwnedCard[] {
  try {
    if (localStorage.getItem(FINISH_FIX_KEY) === "1") return items;
    localStorage.setItem(FINISH_FIX_KEY, "1");
  } catch {
    return items;
  }
  let changed = false;
  const fixed = items.map((item) => {
    if (item.finish !== "reverseHolofoil") return item;
    const fallback = defaultFinish(item.card);
    if (!fallback || fallback === "reverseHolofoil") return item;
    changed = true;
    return { ...item, finish: fallback };
  });
  return changed ? fixed : items;
}

function load(): CollectionState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw);
    const stored = Array.isArray(parsed?.items)
      ? parsed.items.filter(isOwnedCard)
      : [];
    const items = fixDefaultFinishes(stored);
    const next: CollectionState = {
      items,
      pricesUpdatedAt:
        typeof parsed?.pricesUpdatedAt === "string"
          ? parsed.pricesUpdatedAt
          : null,
    };
    if (items !== stored) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* keep the fixed state in memory even if it cannot be saved */
      }
    }
    return next;
  } catch {
    return emptyState();
  }
}

let state: CollectionState = load();
const listeners = new Set<() => void>();

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage full or disabled: keep the in-memory session usable.
  }
}

function commit(next: CollectionState): void {
  state = next;
  persist();
  listeners.forEach((fn) => fn());
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getSnapshot(): CollectionState {
  return state;
}

export function newUid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto)
    return crypto.randomUUID();
  return `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

function finishKeyOf(item: OwnedCard): string {
  return item.finish ?? defaultFinish(item.card) ?? "";
}

export function findEntry(
  cardId: string,
  condition: Condition,
  finish?: string,
): OwnedCard | undefined {
  return state.items.find(
    (item) =>
      item.card.id === cardId &&
      item.condition === condition &&
      (finish === undefined || finishKeyOf(item) === finish),
  );
}

export function addCard(
  card: CardInfo,
  opts: {
    quantity?: number;
    condition?: Condition;
    finish?: string;
    scanned?: boolean;
  } = {},
): OwnedCard {
  const quantity = Math.max(1, Math.round(opts.quantity ?? 1));
  const condition = opts.condition ?? "NM";
  const finishKey = opts.finish ?? defaultFinish(card) ?? "";

  const existing = state.items.find(
    (item) =>
      item.card.id === card.id &&
      item.condition === condition &&
      finishKeyOf(item) === finishKey,
  );
  if (existing) {
    const items = state.items.map((item) =>
      item.uid === existing.uid
        ? {
            ...item,
            quantity: item.quantity + quantity,
            card: mergeCard(item.card, card),
          }
        : item,
    );
    commit({ ...state, items });
    return { ...existing, quantity: existing.quantity + quantity };
  }

  const entry: OwnedCard = {
    uid: newUid(),
    card,
    quantity,
    condition,
    finish: opts.finish,
    addedAt: new Date().toISOString(),
    scanned: Boolean(opts.scanned),
  };
  commit({ ...state, items: [entry, ...state.items] });
  return entry;
}

/** Newer API data wins, but never lose an existing price to a missing one. */
function mergeCard(oldCard: CardInfo, fresh: CardInfo): CardInfo {
  return {
    ...oldCard,
    ...fresh,
    price: {
      usd: fresh.price.usd ?? oldCard.price.usd,
      eur: fresh.price.eur ?? oldCard.price.eur,
      updatedAt: fresh.price.updatedAt ?? oldCard.price.updatedAt,
    },
    finishes:
      fresh.finishes && fresh.finishes.length > 0
        ? fresh.finishes
        : oldCard.finishes,
  };
}

export function setQuantity(uid: string, quantity: number): void {
  const qty = Math.max(0, Math.round(quantity));
  if (qty === 0) {
    removeCard(uid);
    return;
  }
  commit({
    ...state,
    items: state.items.map((item) =>
      item.uid === uid ? { ...item, quantity: qty } : item,
    ),
  });
}

export function setCondition(uid: string, condition: Condition): void {
  const entry = state.items.find((item) => item.uid === uid);
  if (!entry) return;
  const clash = state.items.find(
    (item) =>
      item.uid !== uid &&
      item.card.id === entry.card.id &&
      item.condition === condition &&
      finishKeyOf(item) === finishKeyOf(entry),
  );
  if (clash) {
    // Merge instead of creating two identical entries.
    const items = state.items
      .map((item) =>
        item.uid === clash.uid
          ? { ...item, quantity: item.quantity + entry.quantity }
          : item,
      )
      .filter((item) => item.uid !== uid);
    commit({ ...state, items });
    return;
  }
  commit({
    ...state,
    items: state.items.map((item) =>
      item.uid === uid ? { ...item, condition } : item,
    ),
  });
}

export function setFinish(uid: string, finish: string): void {
  const entry = state.items.find((item) => item.uid === uid);
  if (!entry) return;
  const clash = state.items.find(
    (item) =>
      item.uid !== uid &&
      item.card.id === entry.card.id &&
      item.condition === entry.condition &&
      finishKeyOf(item) === finish,
  );
  if (clash) {
    // Merge instead of creating two identical entries.
    const items = state.items
      .map((item) =>
        item.uid === clash.uid
          ? { ...item, quantity: item.quantity + entry.quantity }
          : item,
      )
      .filter((item) => item.uid !== uid);
    commit({ ...state, items });
    return;
  }
  commit({
    ...state,
    items: state.items.map((item) =>
      item.uid === uid ? { ...item, finish } : item,
    ),
  });
}

/**
 * Merges fresh card data (used to backfill finishes on entries saved before
 * finish pricing existed) without pretending prices were just refreshed.
 */
export function applyCardData(fresh: CardInfo[]): number {
  const byId = new Map(fresh.map((card) => [card.id, card]));
  if (byId.size === 0) return 0;
  let updated = 0;
  const items = state.items.map((item) => {
    const freshCard = byId.get(item.card.id);
    if (!freshCard) return item;
    updated += 1;
    return { ...item, card: mergeCard(item.card, freshCard) };
  });
  if (updated > 0) commit({ ...state, items });
  return updated;
}

/**
 * Swaps a stub saved under one id for the real card (another id). Prices,
 * image and set come from the real card; quantity/condition/finish stay.
 */
export function replaceCardData(oldId: string, fresh: CardInfo): number {
  let updated = 0;
  const items = state.items.map((item) => {
    if (item.card.id !== oldId) return item;
    updated += 1;
    return { ...item, card: mergeCard(item.card, fresh) };
  });
  if (updated > 0) commit({ ...state, items });
  return updated;
}

export function removeCard(uid: string): void {
  commit({ ...state, items: state.items.filter((item) => item.uid !== uid) });
}

export function applyPrices(fresh: CardInfo[]): number {
  const byId = new Map(fresh.map((card) => [card.id, card]));
  if (byId.size === 0) return 0;
  let updated = 0;
  const items = state.items.map((item) => {
    const freshCard = byId.get(item.card.id);
    if (!freshCard) return item;
    updated += 1;
    return { ...item, card: mergeCard(item.card, freshCard) };
  });
  commit({ items, pricesUpdatedAt: new Date().toISOString() });
  return updated;
}

export function clearAll(): void {
  commit(emptyState());
}

export function exportJson(): string {
  return JSON.stringify(
    {
      app: "cardfolio",
      version: 1,
      exportedAt: new Date().toISOString(),
      ...state,
    },
    null,
    2,
  );
}

export function importJson(text: string): { added: number } {
  const parsed = JSON.parse(text);
  const incoming: unknown = parsed?.items ?? parsed;
  if (!Array.isArray(incoming))
    throw new Error("That file does not look like a Cardfolio export.");
  const valid = incoming.filter(isOwnedCard);
  if (valid.length === 0) throw new Error("No cards found in that file.");

  const byUid = new Map(state.items.map((item) => [item.uid, item]));
  for (const entry of valid) {
    byUid.set(entry.uid, { ...entry, uid: entry.uid || newUid() });
  }
  commit({
    items: [...byUid.values()],
    pricesUpdatedAt:
      state.pricesUpdatedAt ??
      (typeof parsed?.pricesUpdatedAt === "string"
        ? parsed.pricesUpdatedAt
        : null),
  });
  return { added: valid.length };
}

export function replaceAll(
  items: OwnedCard[],
  pricesUpdatedAt: string | null = null,
): void {
  commit({ items, pricesUpdatedAt });
}

export function isDemoRequested(): boolean {
  try {
    return new URLSearchParams(window.location.search).has("demo");
  } catch {
    return false;
  }
}

export interface CollectionApi extends CollectionState {
  totals: Totals;
}

export function useCollection(): CollectionApi {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...snapshot, totals: computeTotals(snapshot.items) };
}
