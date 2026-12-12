import { describe, expect, it } from "vitest";
import type { OwnedCard } from "../src/types";
import {
  computeTotals,
  money,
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
