import { beforeEach, describe, expect, it } from "vitest";
import type { CardInfo } from "../src/types";
import {
  addScanned,
  clearBasket,
  commitBasket,
  countScanned,
  entryFinish,
  getSnapshot,
  removeScanned,
  refreshScanned,
  updateScanned,
} from "../src/lib/basket";
import { getSnapshot as getCollection, replaceAll } from "../src/lib/store";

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

const COMMON = card("swsh1-1", {
  name: "Bounsweet",
  rarity: "Common",
  finishes: [
    { id: "normal", label: "Normal", usd: 0.12 },
    { id: "reverseHolofoil", label: "Reverse Holofoil", usd: 0.88 },
  ],
});

beforeEach(() => {
  clearBasket();
  replaceAll([]);
});

describe("scanned list", () => {
  it("collects every capture without touching the collection", () => {
    addScanned(COMMON, { confidence: 88 });
    addScanned(card("swsh1-2"));
    expect(countScanned(getSnapshot().entries)).toBe(2);
    expect(getCollection().items).toHaveLength(0);
  });

  it("merges a repeated card into one row with a quantity", () => {
    addScanned(COMMON);
    const second = addScanned(COMMON, { confidence: 91 });
    expect(second.merged).toBe(true);
    expect(second.entry.quantity).toBe(2);
    expect(second.count).toBe(2);
    expect(getSnapshot().entries).toHaveLength(1);
    expect(getSnapshot().entries[0].confidence).toBe(91);
  });

  it("keeps a different printing as its own row", () => {
    addScanned(COMMON);
    addScanned(COMMON, { finish: "reverseHolofoil" });
    expect(getSnapshot().entries).toHaveLength(2);
    expect(countScanned(getSnapshot().entries)).toBe(2);
  });

  it("edits quantity, condition and finish on a row", () => {
    const { entry } = addScanned(COMMON);
    updateScanned(entry.id, {
      quantity: 3,
      condition: "LP",
      finish: "reverseHolofoil",
    });
    const [row] = getSnapshot().entries;
    expect(row.quantity).toBe(3);
    expect(row.condition).toBe("LP");
    expect(entryFinish(row)).toBe("reverseHolofoil");
  });

  it("drops a row when the quantity goes to zero, or when removed", () => {
    const first = addScanned(COMMON).entry;
    const second = addScanned(card("swsh1-2")).entry;
    updateScanned(first.id, { quantity: 0 });
    expect(getSnapshot().entries.map((row) => row.id)).toEqual([second.id]);
    removeScanned(second.id);
    expect(getSnapshot().entries).toHaveLength(0);
  });

  it("swapping a wrongly matched card clears the old printing", () => {
    const { entry } = addScanned(COMMON, { finish: "reverseHolofoil" });
    updateScanned(entry.id, { card: card("swsh1-9", { name: "Gossifleur" }) });
    const [row] = getSnapshot().entries;
    expect(row.card.name).toBe("Gossifleur");
    expect(row.finish).toBeUndefined();
    expect(row.quantity).toBe(1);
  });

  it("collapses two rows when an edit makes them the same printing", () => {
    addScanned(COMMON);
    const { entry } = addScanned(COMMON, { finish: "reverseHolofoil" });
    updateScanned(entry.id, { finish: "normal" });
    expect(getSnapshot().entries).toHaveLength(1);
    expect(getSnapshot().entries[0].quantity).toBe(2);
  });

  it("commits the whole list to the collection in one go", () => {
    addScanned(COMMON, { confidence: 90 });
    const holo = addScanned(
      card("base1-4", {
        name: "Charizard",
        rarity: "Rare Holo",
        finishes: [{ id: "holofoil", label: "Holofoil", usd: 342.5 }],
      }),
    ).entry;
    updateScanned(holo.id, { quantity: 2, condition: "MP" });

    const result = commitBasket();
    expect(result.cards).toBe(3);
    expect(getSnapshot().entries).toHaveLength(0);

    const { items } = getCollection();
    expect(items).toHaveLength(2);
    const common = items.find((item) => item.card.id === "swsh1-1")!;
    expect(common.finish).toBe("normal");
    expect(common.quantity).toBe(1);
    expect(common.scanned).toBe(true);
    const zard = items.find((item) => item.card.id === "base1-4")!;
    expect(zard.finish).toBe("holofoil");
    expect(zard.quantity).toBe(2);
    expect(zard.condition).toBe("MP");
  });

  it("fills in prices/set name captured before the lookup landed", () => {
    const stub = card("swsh1-1", { setName: "", price: {} });
    const { entry } = addScanned(stub, { finish: "normal", confidence: 90 });
    updateScanned(entry.id, { quantity: 2, condition: "LP" });
    refreshScanned(COMMON);
    const [row] = getSnapshot().entries;
    expect(row.card.setName).toBe("Test Set");
    expect(row.card.price).toEqual({ eur: 10, usd: 11 });
    // The row's own edits survive the refresh.
    expect(row.quantity).toBe(2);
    expect(row.condition).toBe("LP");
    expect(row.finish).toBe("normal");
  });

  it("replaces a stub saved under the artwork index id", () => {
    const stub = card("swsh12pt5-071", { name: "Riolu", setName: "", price: {} });
    addScanned(stub);
    refreshScanned(card("swsh12pt5-71", { name: "Riolu" }), "swsh12pt5-071");
    const [row] = getSnapshot().entries;
    expect(row.card.id).toBe("swsh12pt5-71");
    expect(row.card.setName).toBe("Test Set");
  });

  it("ignores a refresh for a card that is not listed", () => {
    addScanned(COMMON);
    refreshScanned(card("swsh1-7", { name: "Elsewhere" }));
    expect(getSnapshot().entries[0].card.name).toBe("Bounsweet");
  });

  it("merges a committed card into an entry already owned", () => {    addScanned(COMMON);
    commitBasket();
    addScanned(COMMON);
    commitBasket();
    const { items } = getCollection();
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBe(2);
  });
});
