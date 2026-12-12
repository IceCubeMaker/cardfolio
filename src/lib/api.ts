import type { CardInfo, Price } from "../types";

const BASE = "https://api.pokemontcg.io/v2";
const API_KEY_STORAGE = "cardfolio.apikey";

const SELECT_FIELDS = "id,name,number,set,rarity,images,tcgplayer,cardmarket";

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
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { headers: requestHeaders() });
  } catch {
    throw new ApiError(
      "No connection to the card database. Check your network.",
      0,
    );
  }
  if (!res.ok) {
    if (res.status === 429) {
      throw new ApiError(
        "Daily rate limit reached. Add a free API key in Settings to raise it, or try again tomorrow.",
        429,
      );
    }
    if (res.status === 404) throw new ApiError("Card not found.", 404);
    throw new ApiError(`Card database error (${res.status}).`, res.status);
  }
  return (await res.json()) as T;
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
  const variants: Record<string, any> = raw?.tcgplayer?.prices ?? {};
  const keys = Object.keys(variants);
  const ordered = [
    ...VARIANT_PREFERENCE.filter((k) => keys.includes(k)),
    ...keys.filter((k) => !VARIANT_PREFERENCE.includes(k)),
  ];

  let usd: number | undefined;
  for (const key of ordered) {
    const v = variants[key] ?? {};
    const candidate = v.market ?? v.mid ?? v.low;
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      usd = candidate;
      break;
    }
  }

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

async function queryCards(q: string, pageSize: number): Promise<CardInfo[]> {
  const path = `/cards?q=${encodeURIComponent(q)}&pageSize=${pageSize}&select=${SELECT_FIELDS}`;
  const data = await getJson<{ data?: unknown[] }>(path);
  return (data.data ?? [])
    .map(toCardInfo)
    .filter((c): c is CardInfo => c !== null);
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
  const phrase = clean.toLowerCase();
  const pageSize = opts.pageSize ?? 40;

  const attempts: string[] = [];
  if (opts.number) attempts.push(`name:"${phrase}" number:${opts.number}`);
  attempts.push(`name:"${phrase}"`);

  const words = clean.split(" ").filter((w) => w.length >= 3);
  if (words.length > 1) attempts.push(`name:${words[0].toLowerCase()}*`);
  if (words.length > 0)
    attempts.push(`name:${words[words.length - 1].toLowerCase()}*`);

  for (const q of attempts) {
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
