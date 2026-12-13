import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CardInfo } from "../src/types";
import { effectiveFinish } from "../src/lib/format";
import {
  addCard,
  applyCardData,
  applyPrices,
  getSnapshot,
  getValueHistory,
  recordValueSnapshot,
  importJson,
  removeCard,
  replaceAll,
  setCondition,
  setFinish,
  setQuantity,
} from "../src/lib/store";

function card(id: string, overrides: Partial<CardInfo> = {}): CardInfo {
  return {
    id,
    name: id,
    number: "1",
    setId: "set",
    setName: "Test Set",
    imageSmall: "s.png",
    imageLarge: "l.png",
    price: { eur: 10, usd: 11 },
    ...overrides,
  };
}

beforeEach(() => {
  replaceAll([]);
});

describe("collection store", () => {
  it("adds cards and merges the same card in the same condition", () => {
    addCard(card("base1-4"));
    addCard(card("base1-4"));
    const { items } = getSnapshot();
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBe(2);
  });

  it("leaves a new card on its ordinary print, not a reverse holo", () => {
    const entry = addCard(
      card("swsh1-1", {
        rarity: "Common",
        finishes: [
          { id: "normal", label: "Normal", usd: 0.12 },
          { id: "reverseHolofoil", label: "Reverse Holofoil", usd: 0.88 },
        ],
      }),
    );
    expect(entry.finish).toBeUndefined();
    expect(effectiveFinish(entry)).toBe("normal");
  });

  it("re-points reverse-holo defaults saved by older builds", async () => {
    const memory = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
      removeItem: (key: string) => void memory.delete(key),
    });
    memory.set(
      "cardfolio.collection.v1",
      JSON.stringify({
        items: [
          {
            uid: "u1",
            card: card("swsh1-1", {
              rarity: "Common",
              finishes: [
                { id: "normal", label: "Normal", usd: 0.12 },
                { id: "reverseHolofoil", label: "Reverse Holofoil", usd: 0.88 },
              ],
            }),
            quantity: 1,
            condition: "NM",
            finish: "reverseHolofoil",
            addedAt: "2026-01-01T00:00:00Z",
            scanned: true,
          },
        ],
        pricesUpdatedAt: null,
      }),
    );
    vi.resetModules();
    try {
      const fresh = await import("../src/lib/store");
      expect(fresh.getSnapshot().items[0].finish).toBe("normal");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps different conditions as separate entries", () => {
    addCard(card("base1-4"));
    addCard(card("base1-4"), { condition: "LP" });
    expect(getSnapshot().items).toHaveLength(2);
  });

  it("removes an entry when quantity drops to zero", () => {
    const entry = addCard(card("base1-4"));
    setQuantity(entry.uid, 0);
    expect(getSnapshot().items).toHaveLength(0);
  });

  it("merges entries when a condition edit collides", () => {
    const a = addCard(card("base1-4"), { quantity: 2 });
    addCard(card("base1-4"), { condition: "LP" });
    setCondition(a.uid, "LP");
    const { items } = getSnapshot();
    expect(items).toHaveLength(1);
    expect(items[0].condition).toBe("LP");
    expect(items[0].quantity).toBe(3);
  });

  it("refreshes prices without losing quantity, condition or existing values", () => {
    addCard(card("base1-4"), { quantity: 3, condition: "LP" });
    const updated = applyPrices([
      card("base1-4", { price: { eur: undefined, usd: 42 } }),
    ]);
    const [entry] = getSnapshot().items;
    expect(updated).toBe(1);
    expect(entry.quantity).toBe(3);
    expect(entry.condition).toBe("LP");
    expect(entry.card.price.eur).toBe(10);
    expect(entry.card.price.usd).toBe(42);
    expect(getSnapshot().pricesUpdatedAt).not.toBeNull();
  });

  it("ignores remove calls for unknown entries", () => {
    addCard(card("base1-4"));
    removeCard("nope");
    expect(getSnapshot().items).toHaveLength(1);
  });

  it("imports an exported collection without duplicating entries", () => {
    addCard(card("base1-4"));
    const exported = JSON.stringify({ items: getSnapshot().items });
    replaceAll([]);
    expect(importJson(exported).added).toBe(1);
    expect(importJson(exported).added).toBe(1);
    expect(getSnapshot().items).toHaveLength(1);
  });

  it("rejects files that are not Cardfolio exports", () => {
    expect(() => importJson('{"hello":"world"}')).toThrow();
    expect(() => importJson("not json")).toThrow();
  });

  it("keeps different finishes as separate entries and merges on setFinish collision", () => {
    const withFinishes = card("base1-4", {
      finishes: [
        { id: "holofoil", label: "Holofoil", usd: 100 },
        { id: "normal", label: "Normal", usd: 10 },
      ],
    });
    addCard(withFinishes, { finish: "holofoil" });
    const normal = addCard(withFinishes, { finish: "normal", quantity: 2 });
    expect(getSnapshot().items).toHaveLength(2);

    setFinish(normal.uid, "holofoil");
    const { items } = getSnapshot();
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBe(3);
    expect(items[0].finish).toBe("holofoil");
  });

  it("does not merge conditions across different finishes", () => {
    const withFinishes = card("base1-4", {
      finishes: [
        { id: "holofoil", label: "Holofoil", usd: 100 },
        { id: "normal", label: "Normal", usd: 10 },
      ],
    });
    const holo = addCard(withFinishes, { finish: "holofoil" });
    addCard(withFinishes, { finish: "normal" });
    setCondition(holo.uid, "LP");
    expect(getSnapshot().items).toHaveLength(2);
  });

  it("backfills finishes onto pre-finish entries without touching the price timestamp", () => {
    addCard(card("base1-4"));
    expect(getSnapshot().items[0].card.finishes).toBeUndefined();
    const updated = applyCardData([
      card("base1-4", {
        finishes: [{ id: "holofoil", label: "Holofoil", usd: 100 }],
      }),
    ]);
    expect(updated).toBe(1);
    expect(getSnapshot().items[0].card.finishes?.[0]?.id).toBe("holofoil");
    expect(getSnapshot().pricesUpdatedAt).toBeNull();
  });

  it("records buys as value-history flow, but not price refreshes", () => {
    replaceAll([]);
    recordValueSnapshot(true); // clean baseline, clears pending flows
    addCard(card("base1-9", { price: { eur: 10, usd: 11 } }));
    expect(getValueHistory().pendingFlowEur).toBe(10);

    applyPrices([card("base1-9", { price: { eur: 40, usd: 44 } })]);
    expect(getValueHistory().pendingFlowEur).toBe(10);

    const snap = recordValueSnapshot(true);
    expect(snap?.eur).toBe(40);
    expect(snap?.flowEur).toBe(10);
    expect(getValueHistory().pendingFlowEur).toBe(0);
  });
});
