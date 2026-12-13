export type Condition = "NM" | "LP" | "MP" | "HP" | "DMG";

export type Currency = "EUR" | "USD";

export interface Price {
  usd?: number;
  eur?: number;
  /** ISO date from the price source (TCGplayer/Cardmarket), not when we fetched it. */
  updatedAt?: string;
}

/** One purchasable finish of a card (TCGplayer variant), with its USD market price. */
export interface FinishPrice {
  /** TCGplayer variant key, e.g. "holofoil", "reverseHolofoil", "1stEditionHolofoil". */
  id: string;
  label: string;
  usd?: number;
  /** Cardmarket price for this finish, when it publishes one (reverse holo). */
  eur?: number;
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
  /** Available finishes with USD prices (preferred first). Absent when unpriced. */
  finishes?: FinishPrice[];
  tcgUrl?: string;
  cmUrl?: string;
}

export interface OwnedCard {
  /** Stable per-entry id (same card can be owned twice with different conditions). */
  uid: string;
  card: CardInfo;
  quantity: number;
  condition: Condition;
  /** Finish/variant id (see FinishPrice). Undefined = the card's default finish. */
  finish?: string;
  addedAt: string;
  /** True when the entry came from the camera rather than manual search. */
  scanned: boolean;
}

export interface CollectionState {
  items: OwnedCard[];
  /** When prices were last refreshed. */
  pricesUpdatedAt: string | null;
}

/**
 * One point of collection-value history: the total at `at`, plus the net
 * value of buys/sells/edits since the previous point ("flows"). The chart
 * chain-links (value − flow) ratios, so buying a card never looks like a
 * gain. Recorded in store.ts; see lib/format.ts adjustedSeries.
 */
export interface ValueSnapshot {
  at: string;
  eur: number;
  usd: number;
  flowEur: number;
  flowUsd: number;
}

export interface ValueHistory {
  snapshots: ValueSnapshot[];
  pendingFlowEur: number;
  pendingFlowUsd: number;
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

/** Lightweight set record, used to recognise set logos in OCR text. */
export interface SetLite {
  id: string;
  name: string;
}

/** Full card record used for candidate elimination during scanning. */
export interface CardDetail extends CardInfo {
  hp?: number;
  artist?: string;
  subtypes?: string[];
  evolvesFrom?: string;
  attacks?: string[];
  /** Attack names with printed damage (e.g. { name: "Speed Wing", damage: 120 }). */
  attackDamages?: { name: string; damage: number }[];
  nationalPokedexNumbers?: number[];
  types?: string[];
  flavor?: string;
  level?: number;
  weaknessValues?: string[];
  resistanceValues?: string[];
  setReleaseYear?: number;
}

/**
 * Everything one OCR pass can glean about the card in front of the camera,
 * possibly only part of it (the user may be panning across the card).
 * Auto-scan accumulates these across frames and eliminates candidates
 * until the printing is certain.
 */
export interface Observation {
  name?: string;
  number?: string;
  total?: string;
  /** Partial collector number, e.g. "SWSH27" or slash left side "12/". */
  numberPrefix?: string;
  setId?: string;
  setName?: string;
  hp?: number;
  artist?: string;
  pokedexNo?: number;
  /** "Basic" | "Stage 1" | "Stage 2" */
  stage?: string;
  evolvesFrom?: string;
  /** Attack / ability name phrases spotted in the card body. */
  attacks?: string[];
  /** Attack name + printed damage, e.g. { name: "Speed Wing", damage: 120 }. */
  attackDamages?: { name: string; damage: number }[];
  /** Flavor text words (bottom paragraph) — near-unique per printing. */
  flavorWords?: string[];
  weakness?: string;
  resistance?: string;
  copyrightYear?: number;
  level?: number;
  /** Frame quality weight (0..1) applied to every vote from this observation. */
  weight?: number;
}

export type StageLabel = "Basic" | "Stage 1" | "Stage 2";
