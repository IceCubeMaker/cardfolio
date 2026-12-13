import type {
  CardDetail,
  CardInfo,
  FinishPrice,
  Price,
  SetLite,
} from "../types";

const BASE = "https://api.pokemontcg.io/v2";
const API_KEY_STORAGE = "cardfolio.apikey";

const SELECT_FIELDS = "id,name,number,set,rarity,images,tcgplayer,cardmarket";
const DETAIL_FIELDS =
  SELECT_FIELDS +
  ",hp,subtypes,artist,attacks,weaknesses,resistances,flavor,level,nationalPokedexNumbers,evolvesFrom,types";

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function getApiKey(): string {
  try {
    return localStorage.getItem(API_KEY_STORAGE) ?? "";
  } catch {
    return "";
  }
}

export function setApiKey(key: string): void {
  const trimmed = key.trim();
  if (trimmed) localStorage.setItem(API_KEY_STORAGE, trimmed);
  else localStorage.removeItem(API_KEY_STORAGE);
}

function requestHeaders(): HeadersInit {
  const key = getApiKey();
  return key ? { "X-Api-Key": key } : {};
}

async function getJson<T>(path: string): Promise<T> {
  // The upstream API 500s intermittently; retry transient failures with
  // backoff instead of surfacing them to the scan immediately.
  let lastError: ApiError | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, attempt === 1 ? 350 : 1000),
      );
    }
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, { headers: requestHeaders() });
    } catch {
      lastError = new ApiError(
        "No connection to the card database. Check your network.",
        0,
      );
      continue;
    }
    if (res.ok) return (await res.json()) as T;
    if (res.status === 429) {
      throw new ApiError(
        "Daily rate limit reached. Add a free API key in Settings to raise it, or try again tomorrow.",
        429,
      );
    }
    if (res.status === 404) throw new ApiError("Card not found.", 404);
    lastError = new ApiError(
      `Card database error (${res.status}).`,
      res.status,
    );
    if (res.status < 500) throw lastError;
  }
  throw lastError ?? new ApiError("Card database error.", 0);
}

/** Preferred TCGplayer variants, most representative first. */
const VARIANT_PREFERENCE = [
  "holofoil",
  "1stEditionHolofoil",
  "unlimitedHolofoil",
  "reverseHolofoil",
  "1stEditionNormal",
  "unlimited",
  "normal",
];

export function priceFromApi(raw: any): Price {
  const finishes = finishesFromApi(raw);
  const usd = finishes[0]?.usd;

  const cm = raw?.cardmarket?.prices ?? {};
  const eurRaw = cm.trendPrice ?? cm.averageSellPrice ?? cm.lowPrice;
  const eur =
    typeof eurRaw === "number" && Number.isFinite(eurRaw) ? eurRaw : undefined;

  const updatedAt = raw?.tcgplayer?.updatedAt ?? raw?.cardmarket?.updatedAt;
  return {
    usd,
    eur,
    updatedAt: typeof updatedAt === "string" ? updatedAt : undefined,
  };
}

const FINISH_LABELS: Record<string, string> = {
  normal: "Normal",
  holofoil: "Holofoil",
  reverseHolofoil: "Reverse Holofoil",
  "1stEditionNormal": "1st Edition Normal",
  "1stEditionHolofoil": "1st Edition Holofoil",
  unlimited: "Unlimited",
  unlimitedHolofoil: "Unlimited Holofoil",
};

export function finishLabel(id: string): string {
  if (FINISH_LABELS[id]) return FINISH_LABELS[id];
  return id
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/^./, (c) => c.toUpperCase());
}

/**
 * Every TCGplayer finish of this printing with its USD market price,
 * preferred first (so finishes[0] is the default). Cardmarket publishes a
 * single trend price per card, so EUR comes from the card-level price.
 */
export function finishesFromApi(raw: any): FinishPrice[] {
  const variants: Record<string, any> = raw?.tcgplayer?.prices ?? {};
  const keys = Object.keys(variants);
  const ordered = [
    ...VARIANT_PREFERENCE.filter((k) => keys.includes(k)),
    ...keys.filter((k) => !VARIANT_PREFERENCE.includes(k)),
  ];
  const out: FinishPrice[] = [];
  for (const key of ordered) {
    const v = variants[key] ?? {};
    const candidate = v.market ?? v.mid ?? v.low;
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      out.push({ id: key, label: finishLabel(key), usd: candidate });
    }
  }
  return out;
}

export function toCardInfo(raw: any): CardInfo | null {
  if (!raw?.id || !raw?.images?.small) return null;
  return {
    id: String(raw.id),
    name: String(raw.name ?? "Unknown card"),
    number: String(raw.number ?? ""),
    rarity: raw.rarity ? String(raw.rarity) : undefined,
    setId: raw.set?.id ? String(raw.set.id) : "",
    setName: raw.set?.name ? String(raw.set.name) : "Unknown set",
    setSeries: raw.set?.series ? String(raw.set.series) : undefined,
    setPrintedTotal:
      typeof raw.set?.printedTotal === "number"
        ? raw.set.printedTotal
        : undefined,
    imageSmall: String(raw.images.small),
    imageLarge: String(raw.images.large ?? raw.images.small),
    price: priceFromApi(raw),
    finishes: (() => {
      const finishes = finishesFromApi(raw);
      return finishes.length > 0 ? finishes : undefined;
    })(),
    tcgUrl: raw.tcgplayer?.url,
    cmUrl: raw.cardmarket?.url,
  };
}

function sanitizeName(name: string): string {
  return name
    .replace(/[^\p{L}\p{N}\s'.:-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function queryRaw(
  q: string,
  pageSize: number,
  fields: string,
): Promise<any[]> {
  const path = `/cards?q=${encodeURIComponent(q)}&pageSize=${pageSize}&select=${fields}`;
  const data = await getJson<{ data?: unknown[] }>(path);
  return (data.data ?? []) as any[];
}

async function queryCards(
  q: string,
  pageSize: number,
  fields: string = SELECT_FIELDS,
): Promise<CardInfo[]> {
  return (await queryRaw(q, pageSize, fields))
    .map(toCardInfo)
    .filter((c): c is CardInfo => c !== null);
}

/** Full record (HP, artist, attacks…) used to eliminate candidates while scanning. */
export function toCardDetail(raw: any): CardDetail | null {
  const base = toCardInfo(raw);
  if (!base) return null;
  return {
    ...base,
    hp: typeof raw.hp === "number" ? raw.hp : undefined,
    artist: raw.artist ? String(raw.artist) : undefined,
    subtypes: Array.isArray(raw.subtypes)
      ? raw.subtypes.map(String)
      : undefined,
    evolvesFrom: raw.evolvesFrom ? String(raw.evolvesFrom) : undefined,
    attacks: Array.isArray(raw.attacks)
      ? raw.attacks.map((a: any) => String(a?.name ?? "")).filter(Boolean)
      : undefined,
    attackDamages: Array.isArray(raw.attacks)
      ? raw.attacks
          .map((a: any) => {
            const damage = parseInt(
              String(a?.damage ?? "").replace(/[^\d-]/g, ""),
              10,
            );
            return Number.isFinite(damage) && a?.name
              ? { name: String(a.name), damage }
              : null;
          })
          .filter((d: any): d is { name: string; damage: number } => d !== null)
      : undefined,
    flavor: raw.flavor ? String(raw.flavor) : undefined,
    level: (() => {
      const n = parseInt(String(raw.level ?? ""), 10);
      return Number.isFinite(n) ? n : undefined;
    })(),
    weaknessValues: Array.isArray(raw.weaknesses)
      ? raw.weaknesses.map((w: any) => String(w?.value ?? "")).filter(Boolean)
      : undefined,
    resistanceValues: Array.isArray(raw.resistances)
      ? raw.resistances.map((w: any) => String(w?.value ?? "")).filter(Boolean)
      : undefined,
    setReleaseYear: (() => {
      const m = String(raw.set?.releaseDate ?? "").match(/(19|20)\d\d/);
      return m ? Number(m[0]) : undefined;
    })(),
    nationalPokedexNumbers: Array.isArray(raw.nationalPokedexNumbers)
      ? raw.nationalPokedexNumbers.filter((n: any) => typeof n === "number")
      : undefined,
    types: Array.isArray(raw.types) ? raw.types.map(String) : undefined,
  };
}

export /**
 * Splits a manual search term like "Charizard 4/102" or "Pikachu 58" into
 * name + collector number, so the right printing surfaces first even among
 * 100+ printings of the same Pokémon.
 */
function parseNameNumber(term: string): { name: string; number?: string } {
  const trimmed = term.trim();
  const match = trimmed.match(
    /^(.*?)\s+(\d{1,3}(?:\s*\/\s*\d{2,3})?|[A-Z]{2,4}\d{2,3})$/i,
  );
  if (!match || match[1].trim().length < 2) return { name: trimmed };
  const rawNumber = match[2].replace(/\s+/g, "");
  const number = rawNumber.includes("/") ? rawNumber.split("/")[0] : rawNumber;
  return { name: match[1].trim(), number: number.toUpperCase() };
}

export function widenedAttempts(clean: string, number?: string): string[] {
  const phrase = clean.toLowerCase();
  const attempts: string[] = [];
  if (number) attempts.push(`name:"${phrase}" number:${number}`);
  attempts.push(`name:"${phrase}"`);
  const words = clean.split(" ").filter((w) => w.length >= 3);
  const first = words[0]?.toLowerCase();
  const last = words[words.length - 1]?.toLowerCase();
  if (first && words.length > 1) attempts.push(`name:${first}*`);
  if (last && words.length > 0) attempts.push(`name:${last}*`);
  // Shortened prefixes rescue 1-2 character OCR errors at a word's end
  // ("dedenng" -> "deden*" still finds Dedenne).
  for (const word of [first, last]) {
    if (!word || word.length < 5) continue;
    attempts.push(`name:${word.slice(0, word.length - 1)}*`);
    if (word.length - 2 >= 4)
      attempts.push(`name:${word.slice(0, word.length - 2)}*`);
  }
  return [...new Set(attempts)];
}

/**
 * Looks a card up by (OCR'd) name, widening the query until something matches.
 * Results are ranked by the caller; this just gets plausible cards back.
 */
export async function searchCardsByName(
  name: string,
  opts: { number?: string; pageSize?: number } = {},
): Promise<CardInfo[]> {
  const clean = sanitizeName(name);
  if (clean.length < 2) return [];
  const pageSize = opts.pageSize ?? 250;

  for (const q of widenedAttempts(clean, opts.number)) {
    try {
      const cards = await queryCards(q, pageSize);
      if (cards.length > 0) return cards;
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) throw err;
      // A malformed lucene query should not abort the whole lookup.
    }
  }
  return [];
}

/**
 * Same widening search as searchCardsByName, but with the full card records
 * (HP, artist, attacks…) the incremental identifier eliminates candidates with.
 */
const detailedPoolCache = new Map<string, CardDetail[]>();

export async function searchCardsDetailed(
  name: string,
  opts: { number?: string; pageSize?: number } = {},
): Promise<CardDetail[]> {
  const clean = sanitizeName(name);
  if (clean.length < 2) return [];
  const cacheKey = `${clean.toLowerCase()}|${opts.number ?? ""}`;
  const cached = detailedPoolCache.get(cacheKey);
  if (cached) return cached;
  const pageSize = opts.pageSize ?? 100;

  for (const q of widenedAttempts(clean, opts.number)) {
    try {
      const raw = await queryRaw(q, pageSize, DETAIL_FIELDS);
      const cards = raw
        .map(toCardDetail)
        .filter((c): c is CardDetail => c !== null);
      if (cards.length > 0) {
        detailedPoolCache.set(cacheKey, cards);
        return cards;
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) throw err;
      // API is down right now (getJson already retried): fail fast so the
      // scan attempt ends quickly and the next one can retry the pool.
      if (err instanceof ApiError && err.status >= 500) return [];
    }
  }
  return [];
}

const SETS_STORAGE_KEY = "cardfolio.sets.v1";
let setsCache: SetLite[] | null = null;
let setsPromise: Promise<SetLite[]> | null = null;

/** All set names (cached in localStorage), for recognising set logos in OCR. */
export function getSetNames(): Promise<SetLite[]> {
  if (setsCache) return Promise.resolve(setsCache);
  try {
    const stored = localStorage.getItem(SETS_STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed?.sets) && parsed.sets.length > 20) {
        setsCache = parsed.sets as SetLite[];
        return Promise.resolve(setsCache);
      }
    }
  } catch {
    /* cache unavailable */
  }
  if (!setsPromise) {
    setsPromise = (async () => {
      const sets: SetLite[] = [];
      for (let page = 1; page <= 3; page++) {
        const data = await getJson<{ data?: any[] }>(
          `/sets?pageSize=250&page=${page}&select=id,name`,
        );
        const rows = data.data ?? [];
        for (const row of rows) {
          if (row?.id && row?.name)
            sets.push({ id: String(row.id), name: String(row.name) });
        }
        if (rows.length < 250) break;
      }
      setsCache = sets;
      try {
        localStorage.setItem(
          SETS_STORAGE_KEY,
          JSON.stringify({ at: Date.now(), sets }),
        );
      } catch {
        /* storage full/disabled */
      }
      return sets;
    })().catch(() => {
      setsPromise = null;
      return [] as SetLite[];
    });
  }
  return setsPromise;
}

/** Fetches fresh price data for the given card ids (used by "Refresh prices"). */
export async function fetchCardsByIds(ids: string[]): Promise<CardInfo[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  const out: CardInfo[] = [];
  const CHUNK = 20;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const q = chunk.map((id) => `id:${id}`).join(" OR ");
    const cards = await queryCards(q, 250);
    out.push(...cards);
  }
  return out;
}
