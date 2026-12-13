import { describe, expect, it } from "vitest";
import type { OwnedCard, ValueSnapshot } from "../src/types";
import {
  computeTotals,
  adjustedSeries,
  itemValue,
  money,
  netFlowBetween,
  priceOf,
  pricesStale,
  relativeTime,
  sortItems,
  splitMoney,
} from "../src/lib/format";

function owned(
  partial: Partial<OwnedCard> & {
    uid: string;
    name: string;
    eur?: number;
    usd?: number;
    cardId?: string;
    setId?: string;
  },
): OwnedCard {
  return {
    uid: partial.uid,
    quantity: partial.quantity ?? 1,
    condition: partial.condition ?? "NM",
    finish: partial.finish,
    addedAt: partial.addedAt ?? "2026-01-01T00:00:00.000Z",
    scanned: false,
    card: {
      id: partial.cardId ?? partial.uid,
      name: partial.name,
      number: "1",
      setId: partial.setId ?? "base1",
      setName: "Base",
      imageSmall: "s.png",
      imageLarge: "l.png",
      price: { eur: partial.eur, usd: partial.usd },
      finishes: partial.card?.finishes,
    },
  };
}

describe("computeTotals", () => {
  it("sums price times quantity in both currencies", () => {
    const totals = computeTotals([
      owned({ uid: "a", name: "Charizard", eur: 100, usd: 120, quantity: 2 }),
      owned({ uid: "b", name: "Pikachu", eur: 5, usd: 6 }),
    ]);
    expect(totals.valueEur).toBe(205);
    expect(totals.valueUsd).toBe(246);
    expect(totals.cards).toBe(3);
    expect(totals.unique).toBe(2);
    expect(totals.sets).toBe(1);
    expect(totals.unpriced).toBe(0);
  });

  it("counts cards without any price instead of treating them as free", () => {
    const totals = computeTotals([
      owned({ uid: "a", name: "Charizard", eur: 100 }),
      owned({ uid: "b", name: "Unknown", quantity: 2 }),
    ]);
    expect(totals.valueEur).toBe(100);
    expect(totals.unpriced).toBe(2);
    expect(totals.cards).toBe(3);
    expect(totals.pricedShare).toBeCloseTo(1 / 3);
  });

  it("discounts each card by its condition", () => {
    const totals = computeTotals([
      owned({ uid: "a", name: "Charizard", eur: 100, usd: 120, condition: "LP" }),
      owned({ uid: "b", name: "Pikachu", eur: 10, usd: 10, condition: "DMG", quantity: 2 }),
    ]);
    expect(totals.valueEur).toBeCloseTo(85 + 6);
    expect(totals.valueUsd).toBeCloseTo(102 + 6);
  });

  it("values each card at its finish's price in both currencies", () => {
    const card = {
      finishes: [
        { id: "normal", label: "Normal", usd: 2 },
        { id: "reverseHolofoil", label: "Reverse Holo", usd: 9, eur: 7 },
      ],
    } as never;
    const totals = computeTotals([
      owned({ uid: "a", name: "Riolu", eur: 1, usd: 2, card, finish: "reverseHolofoil" }),
    ]);
    expect(totals.valueEur).toBe(7);
    expect(totals.valueUsd).toBe(9);
    expect(itemValue(owned({ uid: "a", name: "Riolu", eur: 1, usd: 2, card, finish: "reverseHolofoil", condition: "MP" }), "USD")).toBeCloseTo(6.3);
  });

  it("handles an empty collection", () => {
    const totals = computeTotals([]);
    expect(totals).toMatchObject({
      valueEur: 0,
      cards: 0,
      unique: 0,
      pricedShare: 0,
    });
  });
});

describe("netFlowBetween", () => {
  it("counts a pure price refresh as zero flow", () => {
    const before = [owned({ uid: "a", name: "A", eur: 10, usd: 12 })];
    const after = [owned({ uid: "a", name: "A", eur: 25, usd: 30 })];
    expect(netFlowBetween(before, after)).toEqual({ eur: 0, usd: 0 });
  });

  it("counts bought cards positive and removed cards negative", () => {
    const a = owned({ uid: "a", name: "A", eur: 10, usd: 12 });
    const b = owned({ uid: "b", name: "B", eur: 5, usd: 6, quantity: 2 });
    expect(netFlowBetween([], [a, b])).toEqual({ eur: 20, usd: 24 });
    expect(netFlowBetween([a, b], [a])).toEqual({ eur: -10, usd: -12 });
  });

  it("counts quantity and condition edits at current prices", () => {
    const before = [owned({ uid: "a", name: "A", eur: 10, usd: 10 })];
    const after = [
      owned({
        uid: "a",
        name: "A",
        eur: 10,
        usd: 10,
        quantity: 2,
        condition: "LP",
      }),
    ];
    // 2 × €10 × 0.85 (LP) − €10 = €7 of "new money in", not a gain.
    expect(netFlowBetween(before, after).eur).toBeCloseTo(7);
  });
});

describe("adjustedSeries", () => {
  const snap = (
    eur: number,
    flowEur = 0,
    at = "2026-01-01T00:00:00.000Z",
  ): ValueSnapshot => ({ at, eur, usd: eur, flowEur, flowUsd: flowEur });

  it("does not move when a card is bought", () => {
    const series = adjustedSeries(
      [snap(100), snap(200, 100, "2026-01-02T00:00:00.000Z")],
      "EUR",
    );
    expect(series.map((p) => p.value)).toEqual([100, 100]);
  });

  it("moves only with the repricing of cards already held", () => {
    const series = adjustedSeries(
      [
        snap(100),
        snap(150, 50, "2026-01-02T00:00:00.000Z"), // bought €50 of cards
        snap(180, 0, "2026-01-03T00:00:00.000Z"), // basket repriced +20%
        snap(120, -60, "2026-01-04T00:00:00.000Z"), // sold a €60 card
      ],
      "EUR",
    );
    expect(series.map((p) => p.value)).toEqual([100, 100, 120, 120]);
  });

  it("survives an empty start and an empty snapshot list", () => {
    expect(adjustedSeries([], "EUR")).toEqual([]);
    const series = adjustedSeries(
      [snap(0), snap(50, 50, "2026-01-02T00:00:00.000Z")],
      "EUR",
    );
    expect(series.map((p) => p.value)).toEqual([0, 0]);
  });
});

describe("money formatting", () => {
  it("formats EUR and USD with two decimals", () => {
    expect(money(1234.5, "EUR")).toBe("€1,234.50");
    expect(money(9.99, "USD")).toBe("$9.99");
  });

  it("splits the hero display into main and cents", () => {
    expect(splitMoney(8069.83, "EUR")).toEqual({
      main: "€8,069",
      cents: ".83",
    });
  });
});

describe("pricesStale", () => {
  const now = new Date("2026-12-12T12:00:00.000Z").getTime();
  const hoursAgo = (h: number) => new Date(now - h * 3600_000).toISOString();

  it("is stale when never refreshed or older than the max age", () => {
    expect(pricesStale(null, now)).toBe(true);
    expect(pricesStale(undefined, now)).toBe(true);
    expect(pricesStale("not-a-date", now)).toBe(true);
    expect(pricesStale(hoursAgo(13), now)).toBe(true);
  });

  it("is fresh inside the window", () => {
    expect(pricesStale(hoursAgo(1), now)).toBe(false);
    expect(pricesStale(hoursAgo(11), now)).toBe(false);
    expect(pricesStale(hoursAgo(24), now, 48 * 3600_000)).toBe(false);
  });
});

describe("relativeTime", () => {
  const now = new Date("2026-12-12T12:00:00.000Z").getTime();

  it("describes recent updates", () => {
    expect(relativeTime(null, now)).toBe("never");
    expect(relativeTime("2026-12-12T11:59:40.000Z", now)).toBe("just now");
    expect(relativeTime("2026-12-12T11:40:00.000Z", now)).toBe("20 min ago");
    expect(relativeTime("2026-12-12T09:00:00.000Z", now)).toBe("3 h ago");
    expect(relativeTime("2026-12-11T12:00:00.000Z", now)).toBe("yesterday");
    expect(relativeTime("2026-11-20T12:00:00.000Z", now)).toBe("22 days ago");
  });
});

describe("sortItems", () => {
  const items = [
    owned({
      uid: "a",
      name: "Blastoise",
      eur: 10,
      addedAt: "2026-01-02T00:00:00.000Z",
    }),
    owned({
      uid: "b",
      name: "Charizard",
      eur: 300,
      addedAt: "2026-01-01T00:00:00.000Z",
    }),
    owned({
      uid: "c",
      name: "Abra",
      eur: 2,
      addedAt: "2026-01-03T00:00:00.000Z",
    }),
  ];

  it("sorts by value, name and recency", () => {
    expect(sortItems(items, "value", "EUR").map((i) => i.uid)).toEqual([
      "b",
      "a",
      "c",
    ]);
    expect(sortItems(items, "name", "EUR").map((i) => i.uid)).toEqual([
      "c",
      "a",
      "b",
    ]);
    expect(sortItems(items, "added", "EUR").map((i) => i.uid)).toEqual([
      "c",
      "a",
      "b",
    ]);
  });
});

describe("finish-aware pricing", () => {
  const finishes = [
    { id: "holofoil", label: "Holofoil", usd: 100 },
    { id: "normal", label: "Normal", usd: 10 },
  ];

  it("priceOf picks the selected finish for USD, card price for EUR", () => {
    const item = owned({
      uid: "a",
      name: "Charizard",
      eur: 90,
      usd: 100,
      finish: "normal",
      card: { finishes } as never,
    });
    expect(priceOf(item.card, "USD", item.finish)).toBe(10);
    expect(priceOf(item.card, "EUR", item.finish)).toBe(90);
    expect(priceOf(item.card, "USD")).toBe(100);
  });

  it("totals follow the finish of each entry", () => {
    const totals = computeTotals([
      owned({
        uid: "a",
        name: "Charizard",
        eur: 90,
        usd: 100,
        quantity: 2,
        finish: "normal",
        card: { finishes } as never,
      }),
      owned({
        uid: "b",
        name: "Charizard",
        eur: 90,
        usd: 100,
        card: { finishes } as never,
      }),
    ]);
    expect(totals.valueUsd).toBe(10 * 2 + 100);
    expect(totals.valueEur).toBe(90 * 3);
  });
});
