import type {
  CardDetail,
  CardInfo,
  FinishPrice,
  Price,
  SetLite,
} from "../types";

const DIRECT_BASE = "https://api.pokemontcg.io/v2";
// Served from franz2 the database is proxied through the same origin (fast on
// the tailnet, disk-cached server-side). Elsewhere (vite dev server, a laptop
// preview) /api/v2 does not exist, so fall back to the public API.
const PROXY_BASE = "/api/v2";
const API_KEY_STORAGE = "cardfolio.apikey";

/** null = not yet known, true = proxy works, false = use the direct API. */
let proxyWorks: boolean | null = null;

/** Why the last card-database request failed ("" = it worked). */
let lastApiFailure = "";

/**
 * Human-readable reason the card lookup failed, for the on-screen
 * diagnostics. Without this the scan just says "pool 0" and the user cannot
 * tell an unreadable card from a dead database.
 */
export function lastApiError(): string {
  return lastApiFailure;
}

function apiBases(): string[] {
  if (proxyWorks === true) return [PROXY_BASE];
  if (proxyWorks === false) return [DIRECT_BASE];
  return [PROXY_BASE, DIRECT_BASE];
}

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
  bases: for (const base of apiBases()) {
    const viaProxy = base === PROXY_BASE;
    // The proxy already retries the flaky upstream itself, so one client
    // retry is enough there; going direct needs the full ladder.
    const maxAttempts = viaProxy ? 2 : 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, attempt === 1 ? 350 : 1000),
        );
      }
      let res: Response;
      try {
        res = await fetch(`${base}${path}`, { headers: requestHeaders() });
      } catch {
        lastError = new ApiError(
          "No connection to the card database. Check your network.",
          0,
        );
        lastApiFailure = viaProxy ? "proxy unreachable" : "api unreachable";
        if (viaProxy) break;
        continue;
      }
      if (res.ok) {
        let parsed: T;
        try {
          parsed = (await res.json()) as T;
        } catch {
          // A static server without the proxy answers with the app shell.
          if (viaProxy) {
            proxyWorks = false;
            lastError = new ApiError("Card database error.", 0);
            lastApiFailure = "proxy returned non-JSON";
            break;
          }
          throw new ApiError("Card database error.", 0);
        }
        if (viaProxy) proxyWorks = true;
        lastApiFailure = "";
        return parsed;
      }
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
      lastApiFailure = `${viaProxy ? "proxy" : "api"} ${res.status}`;
      if (res.status < 500) throw lastError;
      // A 5xx means the upstream API is down, not that the proxy is absent:
      // retry a couple of times, then fail fast rather than repeating the
      // whole dance against the direct API (which would hit the same outage).
      if (viaProxy && attempt === maxAttempts - 1) break bases;
    }
  }
  throw lastError ?? new ApiError("Card database error.", 0);
}

/**
 * TCGplayer variant keys with the ordinary printing first. A card is not a
 * reverse holo unless it has to be: a modern common has both a `normal` and a
 * `reverseHolofoil` price, and putting the reverse holo first made every
 * scanned common default to the reverse-holo finish and quote its price.
 */
const BASE_PREFERENCE = [
  "normal",
  "unlimited",
  "1stEditionNormal",
  "holofoil",
  "unlimitedHolofoil",
  "1stEditionHolofoil",
  "1stEdition",
  "reverseHolofoil",
];

/**
 * Holo rarities are only ever printed holo, so their holo price is the real
 * one even when the data also carries a `normal` row (non-holo promo print).
 */
const HOLO_PREFERENCE = [
  "holofoil",
  "unlimitedHolofoil",
  "1stEditionHolofoil",
  "1stEdition",
  "normal",
  "unlimited",
  "1stEditionNormal",
  "reverseHolofoil",
];

/** Rarities that are always printed as a holo. */
const HOLO_RARITY =
  /holo|shining|radiant|rainbow|secret|amazing|gold|prism|ultra/i;

export function finishesAreHolo(rarity: string | undefined): boolean {
  return HOLO_RARITY.test(rarity ?? "");
}

/** Variant display order for a card, most likely physical print first. */
export function finishPreference(rarity: string | undefined): string[] {
  return finishesAreHolo(rarity) ? HOLO_PREFERENCE : BASE_PREFERENCE;
}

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
  const preference = finishPreference(raw?.rarity);
  const ordered = [
    ...preference.filter((k) => keys.includes(k)),
    ...keys
      .filter((k) => !preference.includes(k))
      .sort((a, b) => a.localeCompare(b)),
  ];
  const out: FinishPrice[] = [];
  for (const key of ordered) {
    const v = variants[key] ?? {};
    const candidate = v.market ?? v.mid ?? v.low;
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      out.push({ id: key, label: finishLabel(key), usd: candidate });
    }
  }
  // Cardmarket prices the reverse holo separately; without this a EUR user
  // saw the same value whichever finish they picked.
  const cm = raw?.cardmarket?.prices ?? {};
  const reverseEur = [cm.reverseHoloTrend, cm.reverseHoloSell].find(
    (v) => typeof v === "number" && Number.isFinite(v) && v > 0,
  );
  if (reverseEur != null) {
    const reverse = out.find((f) => f.id === "reverseHolofoil");
    // Only where TCGplayer confirms the print exists: Cardmarket reports a
    // reverse-holo trend even for cards never printed that way (LV.X).
    if (reverse) reverse.eur = reverseEur;
  }
  if (out.length === 0) {
    // No price rows at all (promos, brand-new sets): still record which print
    // this most likely is, so adding the card does not leave its finish blank.
    const id = finishesAreHolo(raw?.rarity) ? "holofoil" : "normal";
    out.push({ id, label: finishLabel(id) });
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
  // The API indexes collector numbers without leading zeros ("71", not "071").
  const normalizedNumber = number && /^\d+$/.test(number) ? String(parseInt(number, 10)) : number;
  const numberFilter = normalizedNumber ? ` number:${normalizedNumber}` : "";
  if (normalizedNumber) attempts.push(`name:"${phrase}" number:${normalizedNumber}`);
  attempts.push(`name:"${phrase}"`);
  // Bare token form. The API tokenises the name field, so a one-word name
  // matches exactly — and it keeps working when the quoted phrase query is the
  // one the (flaky) upstream is 500-ing on. Two forms give the caller a real
  // second chance instead of a dead end.
  if (!phrase.includes(" ")) attempts.push(`name:${phrase}`);
  const words = clean.split(" ").filter((w) => w.length >= 3);
  const first = words[0]?.toLowerCase();
  const last = words[words.length - 1]?.toLowerCase();
  if (first && words.length > 1) attempts.push(`name:${first}*`);
  if (last && words.length > 0) attempts.push(`name:${last}*`);
  // Wildcard stems: OCR mangles the tail of a name far more often than the
  // head, so "DedennSlNN" and "Bounsweett" are rescued by a prefix. Short
  // stems are tried too, because the tail is not always the only damage.
  // The collector number rides along when it was read: the database indexes
  // it separately, so a stem + number is a tiny pool and usually the first
  // query that hits.
  const stems: string[] = [];
  for (const word of [first, last]) {
    if (!word || word.length < 5) continue;
    for (const cut of [word.length - 1, word.length - 2, 5]) {
      if (cut < 5 || cut >= word.length) continue;
      const stem = word.slice(0, cut);
      if (!stems.includes(stem)) stems.push(stem);
    }
  }
  for (const stem of stems) attempts.push(`name:${stem}*${numberFilter}`);
  for (const stem of stems) attempts.push(`name:${stem}*`);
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

  let serverFailures = 0;
  for (const q of widenedAttempts(clean, opts.number)) {
    try {
      const cards = await queryCards(q, pageSize);
      if (cards.length > 0) return cards;
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) throw err;
      // API down (getJson already retried per query): widen anyway, because
      // failures are per-request, and only give up after three dead queries.
      if (err instanceof ApiError && err.status >= 500) {
        serverFailures += 1;
        if (serverFailures >= 3) return [];
      }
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

/**
 * Every card printed as "<number>/<total>". The bottom line is read far more
 * reliably than a stylised name, and the pair narrows the whole database to
 * one or two cards — so the scanner can have a pool before it has a name.
 */
export async function searchByNumberTotal(
  number: string,
  total: number,
): Promise<CardDetail[]> {
  if (!/^\d{1,3}$/.test(number) || !(total > 0)) return [];
  const n = String(parseInt(number, 10));
  const key = `#${n}/${total}`;
  const cached = detailedPoolCache.get(key);
  if (cached) return cached;
  const raw = await queryRaw(
    `number:${n} set.printedTotal:${total}`,
    50,
    DETAIL_FIELDS,
  );
  const cards = raw
    .map(toCardDetail)
    .filter((c): c is CardDetail => c !== null);
  if (cards.length > 0) detailedPoolCache.set(key, cards);
  return cards;
}

const poolInflight = new Map<string, Promise<CardDetail[]>>();

/**
 * Starts fetching every printing of a name without waiting for it. Called with
 * the artwork's best guess as soon as the image model answers, so the pool is
 * usually there by the time the text reader has confirmed the name.
 */
export function prefetchPool(name: string): void {
  const clean = sanitizeName(name);
  if (clean.length < 2) return;
  const key = `${clean.toLowerCase()}|`;
  if (detailedPoolCache.has(key) || poolInflight.has(key)) return;
  const pending = searchCardsDetailed(clean).finally(() =>
    poolInflight.delete(key),
  );
  poolInflight.set(key, pending);
  void pending.catch(() => undefined);
}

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
  // A complete name-only pool (prefetched from the artwork while the text
  // reader was still busy) already holds every printing with that number;
  // the scorer uses the number, so no second round trip is needed.
  if (opts.number) {
    const nameKey = `${clean.toLowerCase()}|`;
    const whole =
      detailedPoolCache.get(nameKey) ??
      (poolInflight.has(nameKey)
        ? await poolInflight.get(nameKey)!.catch(() => [] as CardDetail[])
        : undefined);
    if (whole && whole.length > 0 && whole.length < pageSize) return whole;
  }

  let serverFailures = 0;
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
      // One upstream 5xx must not end the search: the next attempt is a
      // different query, and the API fails per-request, not per-name. Give up
      // only when three separate attempts have all died.
      if (err instanceof ApiError && err.status >= 500) {
        serverFailures += 1;
        if (serverFailures >= 3) return [];
      }
    }
  }

  // Nothing matched the name at all. The collector number is read far more
  // reliably than the name on a photographed card, so use it to pull every
  // card printed with that number and let the scorer pick among them by name
  // similarity and artwork. This is what turns "pool 0 · no cards named …"
  // into a match when the name came out as "DedennSlNN".
  const byNumber =
    opts.number && /^\d+$/.test(opts.number)
      ? String(parseInt(opts.number, 10))
      : undefined;
  if (byNumber) {
    try {
      const raw = await queryRaw(`number:${byNumber}`, 250, DETAIL_FIELDS);
      const cards = raw
        .map(toCardDetail)
        .filter((c): c is CardDetail => c !== null);
      if (cards.length > 0) {
        detailedPoolCache.set(cacheKey, cards);
        return cards;
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) throw err;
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

/**
 * A card saved before its database lookup landed: built from the artwork
 * index alone, so it has no set name, no prices and often an image URL that
 * does not exist.
 */
export function isCardStub(card: CardInfo): boolean {
  return !card.setName || card.setName === "Unknown set";
}

/**
 * Finds the real database card behind a stub. The artwork index uses another
 * id scheme ("swsh12pt5-071" style numbers with zeros), so a direct id fetch
 * often misses; name + collector number is the reliable fallback.
 */
export async function resolveCardStub(card: {
  id: string;
  name?: string;
  number?: string;
}): Promise<CardInfo | null> {
  const byId = await fetchCardsByIds([card.id]).catch(() => [] as CardInfo[]);
  if (byId[0] && !isCardStub(byId[0])) return byId[0];
  if (!card.name) return null;
  const dash = card.id.indexOf("-");
  const rawNumber = card.number || (dash > 0 ? card.id.slice(dash + 1) : "");
  const norm = (v: string) =>
    v.toUpperCase().replace(/[0-9]+/g, (d) => String(parseInt(d, 10)));
  const number = rawNumber ? norm(rawNumber) : undefined;
  const found = await searchCardsByName(card.name, {
    number,
    pageSize: 50,
  }).catch(() => [] as CardInfo[]);
  if (found.length === 0) return null;
  const setGuess = dash > 0 ? card.id.slice(0, dash).replace(/\./g, "pt") : "";
  return (
    found.find((c) => number && norm(c.number) === number && c.setId === setGuess) ??
    found.find((c) => number && norm(c.number) === number) ??
    (number ? null : found[0])
  );
}
