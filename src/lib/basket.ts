import { useSyncExternalStore } from "react";
import type { CardInfo, Condition } from "../types";
import { defaultFinish } from "./format";
import { addCard, newUid } from "./store";

/**
 * A card the scanner captured but did not commit yet. Scanning fills this
 * list; the review sheet lets every entry be corrected (wrong card, wrong
 * finish, wrong condition, quantity) before the whole list is added to the
 * collection in one go.
 */
export interface ScannedEntry {
  /** Stable id of this row (not the card id: the card can be swapped). */
  id: string;
  card: CardInfo;
  quantity: number;
  condition: Condition;
  /** TCGplayer variant id. Undefined = the card's default printing. */
  finish?: string;
  /** Identification confidence (0-100) at capture time, for a "check this" flag. */
  confidence?: number;
  /** Collector number read off the photo, handy when the match looks wrong. */
  readNumber?: string;
  scannedAt: string;
}

export interface BasketState {
  entries: ScannedEntry[];
}

const STORAGE_KEY = "cardfolio.basket.v1";

function emptyState(): BasketState {
  return { entries: [] };
}

function isEntry(value: any): value is ScannedEntry {
  return (
    value &&
    typeof value.id === "string" &&
    typeof value.card?.id === "string" &&
    typeof value.card?.name === "string" &&
    typeof value.quantity === "number" &&
    value.quantity > 0 &&
    typeof value.condition === "string"
  );
}

function load(): BasketState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed?.entries)
      ? parsed.entries.filter(isEntry)
      : [];
    return { entries };
  } catch {
    return emptyState();
  }
}

let state: BasketState = load();
const listeners = new Set<() => void>();

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* storage full or disabled: keep the session usable */
  }
}

function commit(next: BasketState): void {
  state = next;
  persist();
  for (const fn of listeners) fn();
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function getSnapshot(): BasketState {
  return state;
}

/** Total number of physical cards in the list (quantities included). */
export function countScanned(entries: ScannedEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.quantity, 0);
}

/** The printing this row prices and stores as (explicit pick or card default). */
export function entryFinish(entry: ScannedEntry): string | undefined {
  return entry.finish ?? defaultFinish(entry.card);
}

function samePrinting(
  a: { card: CardInfo; condition: Condition; finish?: string },
  b: { card: CardInfo; condition: Condition; finish?: string },
): boolean {
  return (
    a.card.id === b.card.id &&
    a.condition === b.condition &&
    (a.finish ?? defaultFinish(a.card) ?? "") ===
      (b.finish ?? defaultFinish(b.card) ?? "")
  );
}

/** Fold a duplicate row into an existing one (same card, printing, condition). */
function collapse(entries: ScannedEntry[]): ScannedEntry[] {
  const out: ScannedEntry[] = [];
  for (const entry of entries) {
    const hit = out.find((other) => samePrinting(other, entry));
    if (hit) {
      hit.quantity += entry.quantity;
      const confidence = Math.max(hit.confidence ?? -1, entry.confidence ?? -1);
      hit.confidence = confidence < 0 ? undefined : confidence;
      hit.readNumber = hit.readNumber ?? entry.readNumber;
      // Keep the fresher card data (prices, finishes) of the two.
      hit.card = entry.card;
    } else {
      out.push({ ...entry });
    }
  }
  return out;
}

export interface AddScannedResult {
  entry: ScannedEntry;
  /** True when it merged into an existing row instead of adding a new one. */
  merged: boolean;
  /** Cards in the list after this add. */
  count: number;
}

/**
 * Append a captured card. The same card in the same printing and condition
 * just bumps the quantity — scanning a second copy is the common case.
 */
export function addScanned(
  card: CardInfo,
  opts: {
    confidence?: number;
    readNumber?: string;
    condition?: Condition;
    finish?: string;
  } = {},
): AddScannedResult {
  const draft: ScannedEntry = {
    id: newUid(),
    card,
    quantity: 1,
    condition: opts.condition ?? "NM",
    finish: opts.finish,
    confidence: opts.confidence,
    readNumber: opts.readNumber,
    scannedAt: new Date().toISOString(),
  };
  const existing = state.entries.find((entry) => samePrinting(entry, draft));
  if (existing) {
    const entries = state.entries.map((entry) =>
      entry.id === existing.id
        ? {
            ...entry,
            card,
            quantity: entry.quantity + 1,
            confidence:
              Math.max(entry.confidence ?? -1, opts.confidence ?? -1) < 0
                ? undefined
                : Math.max(entry.confidence ?? -1, opts.confidence ?? -1),
            readNumber: entry.readNumber ?? opts.readNumber,
          }
        : entry,
    );
    commit({ entries });
    const updated = entries.find((entry) => entry.id === existing.id)!;
    return { entry: updated, merged: true, count: countScanned(entries) };
  }
  const entries = [draft, ...state.entries];
  commit({ entries });
  return { entry: draft, merged: false, count: countScanned(entries) };
}

export function updateScanned(
  id: string,
  patch: Partial<
    Pick<ScannedEntry, "card" | "quantity" | "condition" | "finish">
  >,
): void {
  const current = state.entries.find((entry) => entry.id === id);
  if (!current) return;
  if (patch.quantity !== undefined && patch.quantity <= 0) {
    removeScanned(id);
    return;
  }
  let entries = state.entries.map((entry) => {
    if (entry.id !== id) return entry;
    const next: ScannedEntry = { ...entry, ...patch };
    if (patch.quantity !== undefined) {
      next.quantity = Math.max(1, Math.round(patch.quantity));
    }
    // A swapped card no longer shares the old printing's variant list.
    if (patch.card && patch.card.id !== entry.card.id && !patch.finish) {
      next.finish = undefined;
      next.readNumber = undefined;
    }
    return next;
  });
  entries = collapse(entries);
  commit({ entries });
}

/**
 * Replace the stored copy of a card with fresher data (prices, set name,
 * finishes) once a background lookup lands. The row's own edits — quantity,
 * condition, chosen printing — are left alone. No-op if it is not listed.
 */
export function refreshScanned(card: CardInfo, fromId?: string): void {
  // The row may hold a stub under the artwork index's id, which differs from
  // the database id of the card that replaces it.
  const match = fromId ?? card.id;
  let touched = false;
  const entries = state.entries.map((entry) => {
    if (entry.card.id !== match && entry.card.id !== card.id) return entry;
    touched = true;
    return { ...entry, card };
  });
  if (!touched) return;
  commit({ entries });
}

export function removeScanned(id: string): void {
  commit({ entries: state.entries.filter((entry) => entry.id !== id) });
}

export function clearBasket(): void {
  commit(emptyState());
}

/**
 * Move the whole list into the collection. Entries are added through the
 * regular store path, so the same card/condition/finish already owned merges
 * into its existing row.
 */
export function commitBasket(): { cards: number; rows: number } {
  const cards = countScanned(state.entries);
  const rows = state.entries.length;
  for (const entry of state.entries.slice().reverse()) {
    addCard(entry.card, {
      quantity: entry.quantity,
      condition: entry.condition,
      finish: entryFinish(entry),
      scanned: true,
    });
  }
  commit(emptyState());
  return { cards, rows };
}

export interface BasketApi extends BasketState {
  /** Cards (quantities included) waiting to be added to the collection. */
  count: number;
}

export function useBasket(): BasketApi {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...snapshot, count: countScanned(snapshot.entries) };
}
