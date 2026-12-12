import { describe, expect, it } from "vitest";
import type { CardInfo } from "../src/types";
import { rankCandidates } from "../src/lib/match";

function card(
  overrides: Partial<CardInfo> & { id: string; name: string },
): CardInfo {
  return {
    number: "1",
    setId: "set",
    setName: "Test Set",
    imageSmall: "small.png",
    imageLarge: "large.png",
    price: {},
    ...overrides,
  };
}

describe("rankCandidates", () => {
  it("returns nothing for an empty pool", () => {
    expect(rankCandidates([], { name: "Pikachu" })).toEqual([]);
  });

  it("puts an exact name first", () => {
    const ranked = rankCandidates(
      [
        card({ id: "a", name: "Pikachu ex" }),
        card({ id: "b", name: "Pikachu" }),
      ],
      { name: "Pikachu" },
    );
    expect(ranked[0].card.id).toBe("b");
    expect(ranked[0].reason).toBe("Exact name");
  });

  it("uses the collector number to pick the right printing", () => {
    const ranked = rankCandidates(
      [
        card({ id: "x", name: "Charizard", number: "11" }),
        card({ id: "y", name: "Charizard", number: "4" }),
        card({ id: "z", name: "Charizard", number: "100" }),
      ],
      { name: "Charizard", number: "4" },
    );
    expect(ranked[0].card.id).toBe("y");
    expect(ranked[0].reason).toBe("Name and number match");
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
  });

  it("matches padded and prefixed numbers loosely", () => {
    const ranked = rankCandidates(
      [card({ id: "p", name: "Pikachu", number: "TG05" })],
      {
        name: "Pikachu",
        number: "5",
      },
    );
    expect(ranked[0].score).toBeGreaterThan(0.5);
  });

  it("survives a one-letter OCR mistake", () => {
    const ranked = rankCandidates([card({ id: "c", name: "Charizard" })], {
      name: "Charizord",
    });
    expect(ranked.length).toBe(1);
    expect(ranked[0].card.name).toBe("Charizard");
  });

  it("drops wildly unrelated cards", () => {
    const ranked = rankCandidates(
      [card({ id: "a", name: "Squirtle" }), card({ id: "b", name: "Pikachu" })],
      { name: "Pikachu" },
    );
    expect(ranked.map((r) => r.card.id)).toEqual(["b"]);
  });
});
