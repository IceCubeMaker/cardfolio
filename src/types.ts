export type Condition = "NM" | "LP" | "MP" | "HP" | "DMG";

export type Currency = "EUR" | "USD";

export interface Price {
  usd?: number;
  eur?: number;
  /** ISO date from the price source (TCGplayer/Cardmarket), not when we fetched it. */
  updatedAt?: string;
}

export interface CardInfo {
  id: string;
  name: string;
  number: string;
  rarity?: string;
  setId: string;
  setName: string;
  setSeries?: string;
  setPrintedTotal?: number;
  imageSmall: string;
  imageLarge: string;
  price: Price;
  tcgUrl?: string;
  cmUrl?: string;
}

export interface OwnedCard {
  /** Stable per-entry id (same card can be owned twice with different conditions). */
  uid: string;
  card: CardInfo;
  quantity: number;
  condition: Condition;
  addedAt: string;
  /** True when the entry came from the camera rather than manual search. */
  scanned: boolean;
}

export interface CollectionState {
  items: OwnedCard[];
  /** When prices were last refreshed. */
  pricesUpdatedAt: string | null;
}

export interface Totals {
  valueEur: number;
  valueUsd: number;
  cards: number;
  unique: number;
  sets: number;
  unpriced: number;
  pricedShare: number;
}
