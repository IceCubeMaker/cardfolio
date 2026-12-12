import { describe, expect, it } from "vitest";
import { cleanNameLine, parseScan, type OcrResult } from "../src/lib/parse";

function ocr(partial: Partial<OcrResult>): OcrResult {
  return { text: "", lines: [], width: 900, height: 1200, ...partial };
}

describe("cleanNameLine", () => {
  it("removes HP values and stray glyphs", () => {
    expect(cleanNameLine("Charizard ex HP 330")).toBe("Charizard ex");
    expect(cleanNameLine("| Pikachu |")).toBe("Pikachu");
    expect(cleanNameLine("Mr. Mime 90")).toBe("Mr. Mime");
  });

  it("keeps names that contain digits or apostrophes", () => {
    expect(cleanNameLine("Farfetch'd")).toBe("Farfetch'd");
    expect(cleanNameLine("Mewtwo ★")).toBe("Mewtwo");
  });
});

describe("parseScan", () => {
  it("picks the tallest line at the top of the card as the name", () => {
    const guess = parseScan(
      ocr({
        text: "Charizard ex\nHP 330\n6/165",
        lines: [
          { text: "Charizard ex", top: 110, height: 84, confidence: 93 },
          { text: "HP 330", top: 118, height: 34, confidence: 88 },
          { text: "Stage 2", top: 96, height: 22, confidence: 75 },
          { text: "6/165", top: 1140, height: 18, confidence: 60 },
        ],
      }),
    );

    expect(guess.name).toBe("Charizard ex");
    expect(guess.number).toBe("6");
    expect(guess.total).toBe("165");
  });

  it("reads collector numbers with padding and letter prefixes", () => {
    const padded = parseScan(ocr({ text: "Mew 004/165" }));
    expect(padded.number).toBe("4");
    expect(padded.total).toBe("165");

    const promo = parseScan(ocr({ text: "Pikachu TG05/TG30" }));
    expect(promo.number).toBe("TG05");
    expect(promo.total).toBe("TG30");
  });

  it("ignores rules text and body copy when choosing a name", () => {
    const guess = parseScan(
      ocr({
        text: "Pikachu\nHP 60\nThis attack does 20 damage to each Pokémon.",
        lines: [
          { text: "Pikachu", top: 90, height: 70, confidence: 95 },
          { text: "Ability", top: 420, height: 18, confidence: 70 },
          {
            text: "This attack does 20 damage",
            top: 700,
            height: 24,
            confidence: 80,
          },
        ],
      }),
    );
    expect(guess.name).toBe("Pikachu");
  });

  it("falls back to plain text when the engine returns no blocks", () => {
    const guess = parseScan(
      ocr({ text: "Blastoise\nHP 100\nThis card is a Stage 2 Pokémon." }),
    );
    expect(guess.name).toBe("Blastoise");
  });

  it("returns an empty name when there is nothing readable", () => {
    const guess = parseScan(ocr({ text: "12 / 34\nBASIC" }));
    expect(guess.name).toBe("");
    expect(guess.raw).toContain("12 / 34");
  });
});
