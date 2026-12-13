import { describe, expect, it, vi } from "vitest";
import {
  finishLabel,
  finishesFromApi,
  priceFromApi,
  toCardDetail,
  toCardInfo,
  parseNameNumber,
  searchCardsByName,
  searchCardsDetailed,
  widenedAttempts,
} from "../src/lib/api";

const RAW = {
  id: "base1-4",
  name: "Charizard",
  number: "4",
  rarity: "Rare Holo",
  images: {
    small: "https://images.pokemontcg.io/base1/4.png",
    large: "https://images.pokemontcg.io/base1/4_hires.png",
  },
  set: { id: "base1", name: "Base", series: "Base", printedTotal: 102 },
  tcgplayer: {
    url: "https://prices.pokemontcg.io/tcgplayer/base1-4",
    updatedAt: "2026/11/30",
    prices: {
      normal: { low: 100, mid: 150, market: 120 },
      holofoil: { low: 200, mid: 300, market: 342.5 },
    },
  },
  cardmarket: {
    url: "https://prices.pokemontcg.io/cardmarket/base1-4",
    updatedAt: "2026/11/30",
    prices: { averageSellPrice: 300, trendPrice: 318.4 },
  },
};

describe("priceFromApi", () => {
  it("prefers the holo market price and the Cardmarket trend price", () => {
    const price = priceFromApi(RAW);
    expect(price.usd).toBe(342.5);
    expect(price.eur).toBe(318.4);
    expect(price.updatedAt).toBe("2026/11/30");
  });

  it("falls back through variant and field order", () => {
    expect(
      priceFromApi({ tcgplayer: { prices: { normal: { mid: 12 } } } }).usd,
    ).toBe(12);
    expect(
      priceFromApi({ cardmarket: { prices: { averageSellPrice: 7 } } }).eur,
    ).toBe(7);
  });

  it("returns empty prices when a new set has none yet", () => {
    expect(priceFromApi({})).toEqual({
      usd: undefined,
      eur: undefined,
      updatedAt: undefined,
    });
    expect(priceFromApi({ tcgplayer: { prices: {} } }).usd).toBeUndefined();
  });
});

describe("toCardInfo", () => {
  it("normalises the API card into the app shape", () => {
    const card = toCardInfo(RAW);
    expect(card).toMatchObject({
      id: "base1-4",
      name: "Charizard",
      number: "4",
      setId: "base1",
      setName: "Base",
      setPrintedTotal: 102,
      imageSmall: "https://images.pokemontcg.io/base1/4.png",
      imageLarge: "https://images.pokemontcg.io/base1/4_hires.png",
    });
    expect(card?.price.usd).toBe(342.5);
  });

  it("rejects records without an id or image", () => {
    expect(toCardInfo({ name: "Mystery" })).toBeNull();
    expect(toCardInfo(null)).toBeNull();
  });

  it("keeps working when images.large is missing", () => {
    const card = toCardInfo({ ...RAW, images: { small: "s.png" } });
    expect(card?.imageLarge).toBe("s.png");
  });
});

describe("toCardDetail", () => {
  it("keeps lean fields and adds identification fields", () => {
    const detail = toCardDetail({
      ...RAW,
      hp: 150,
      artist: "Hisao Naito",
      subtypes: ["Stage 2"],
      evolvesFrom: "Archen",
      attacks: [{ name: "Primal Turbo" }, { name: "Speed Wing" }],
      nationalPokedexNumbers: [567],
      types: ["Colorless"],
    });
    expect(detail).toMatchObject({
      id: "base1-4",
      hp: 150,
      artist: "Hisao Naito",
      evolvesFrom: "Archen",
      attacks: ["Primal Turbo", "Speed Wing"],
      nationalPokedexNumbers: [567],
      types: ["Colorless"],
    });
  });

  it("tolerates missing detail fields", () => {
    const detail = toCardDetail(RAW);
    expect(detail?.hp).toBeUndefined();
    expect(detail?.attacks).toBeUndefined();
  });
});

describe("finishesFromApi", () => {
  it("lists every priced variant, preferred first, with labels", () => {
    const finishes = finishesFromApi(RAW);
    expect(finishes).toEqual([
      { id: "holofoil", label: "Holofoil", usd: 342.5 },
      { id: "normal", label: "Normal", usd: 120 },
    ]);
    expect(finishLabel("reverseHolofoil")).toBe("Reverse Holofoil");
    expect(finishLabel("1stEditionHolofoil")).toBe("1st Edition Holofoil");
  });

  it("single-price card carries its finishes onto CardInfo", () => {
    const card = toCardInfo(RAW);
    expect(card?.finishes?.[0]?.usd).toBe(342.5);
    expect(priceFromApi(RAW).usd).toBe(card?.finishes?.[0]?.usd);
  });
});

describe("widenedAttempts", () => {
  it("starts exact, then widens with shortened prefixes", () => {
    const attempts = widenedAttempts("Dedenng");
    expect(attempts[0]).toBe('name:"dedenng"');
    expect(attempts).toContain("name:dedenng*");
    expect(attempts).toContain("name:dedenn*");
    expect(attempts).toContain("name:deden*");
  });

  it("puts the number query first when a number was read", () => {
    expect(widenedAttempts("Dedenne", "145")[0]).toBe(
      'name:"dedenne" number:145',
    );
  });
});

describe("parseNameNumber", () => {
  it("splits trailing numbers and slash numbers", () => {
    expect(parseNameNumber("Charizard 4/102")).toEqual({
      name: "Charizard",
      number: "4",
    });
    expect(parseNameNumber("Pikachu 58")).toEqual({
      name: "Pikachu",
      number: "58",
    });
    expect(parseNameNumber("Archeops SWSH272")).toEqual({
      name: "Archeops",
      number: "SWSH272",
    });
  });

  it("leaves plain names alone", () => {
    expect(parseNameNumber("Mr. Mime")).toEqual({ name: "Mr. Mime" });
    expect(parseNameNumber("Porygon-Z")).toEqual({ name: "Porygon-Z" });
  });
});

describe("searchCardsDetailed resilience", () => {
  it("fails fast on persistent 5xx instead of trying every widened query", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response("bad gateway", { status: 502 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const cards = await searchCardsDetailed("Pikachu");
      expect(cards).toEqual([]);
      // One widened query x getJson's 3 retries, not ~7 queries x 3.
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("API resilience", () => {
  it("retries transient 5xx responses instead of failing the search", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [RAW] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const cards = await searchCardsByName("Charizard");
      expect(cards).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
