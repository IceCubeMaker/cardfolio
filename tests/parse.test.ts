import { describe, expect, it } from "vitest";
import {
  cleanCardName,
  cleanNameLine,
  extractFeatures,
  extractNumber,
  mergeScanGuess,
  parseScan,
  type OcrResult,
} from "../src/lib/parse";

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

  it("cleans phone-photo junk glued to real names", () => {
    // Stage-icon glyphs + HP fragment, as read from a held-up card photo.
    expect(cleanCardName("EE Archeops 7-")).toBe("Archeops");
    expect(cleanNameLine("EE Archeops 150")).toBe("Archeops");
    // Trailing ALL-CAPS glyphs from the HP icon area.
    expect(cleanCardName("Dedenng NNN")).toBe("Dedenng");
    expect(cleanCardName("Gengar VMAX")).toBe("Gengar VMAX");
    expect(cleanCardName("Charizard GX")).toBe("Charizard GX");
  });

  it("exposes the chosen name line's OCR confidence", () => {
    const guess = parseScan(
      ocr({
        text: "Dedenne\nHP 70",
        lines: [{ text: "Dedenne", top: 90, height: 70, confidence: 61 }],
      }),
    );
    expect(guess.name).toBe("Dedenne");
    expect(guess.confidence).toBe(61);
  });
});

describe("cleanCardName", () => {
  it("keeps legitimate suffixes and the Mega M prefix", () => {
    expect(cleanCardName("Mewtwo ex")).toBe("Mewtwo ex");
    expect(cleanCardName("Gengar VMAX")).toBe("Gengar VMAX");
    expect(cleanCardName("M Charizard-EX")).toBe("M Charizard-EX");
    expect(cleanCardName("Mr. Mime")).toBe("Mr. Mime");
  });

  it("strips leading ALL-CAPS junk tokens repeatedly", () => {
    expect(cleanCardName("EE Archeops")).toBe("Archeops");
    expect(cleanCardName("OKIDOGI ex")).toBe("OKIDOGI ex");
  });
});

describe("extractFeatures (extended signals)", () => {
  const line = (text: string, top: number, height = 30) => ({
    text,
    top,
    height,
    confidence: 90,
  });

  it("reads flavor words, weakness/resistance, level, year and attack damage", () => {
    const obs = extractFeatures(
      ocr({
        text: "Archeops 150 HP LV.76\nSpeed Wing 120\nweakness x2 resistance -30 retreat\nIt needs a running start to take off\n(c)2022 Pokemon",
        height: 1200,
        lines: [
          line("Archeops LV.76 150 HP", 100, 60),
          line("Speed Wing 120", 640, 28),
          line("weakness x2 resistance -30 retreat", 940, 22),
          line("It needs a running start to take off", 1020, 18),
          line("(c)2022 Pokemon", 1120, 16),
        ],
      }),
      [],
      "Archeops",
    );
    expect(obs.level).toBe(76);
    expect(obs.weakness).toBe("2");
    expect(obs.resistance).toBe("-30");
    expect(obs.copyrightYear).toBe(2022);
    expect(obs.attackDamages).toEqual([{ name: "Speed Wing", damage: 120 }]);
    expect(obs.flavorWords).toContain("running");
    expect(obs.flavorWords).toContain("take");
  });
});

describe("extractNumber", () => {
  it("reads slash numbers with padding and prefixes", () => {
    expect(extractNumber("004/165")).toEqual({ number: "4", total: "165" });
    expect(extractNumber("TG05/TG30")).toEqual({
      number: "TG05",
      total: "TG30",
    });
  });

  it("reads promo codes, including common misreads", () => {
    expect(extractNumber("SWSH272")).toEqual({ number: "SWSH272" });
    expect(extractNumber("5WSH272")).toEqual({ number: "SWSH272" });
    expect(extractNumber("FSWSH272")).toEqual({ number: "SWSH272" });
    expect(extractNumber("illus. Hisao Naitou SWSH272")).toEqual({
      number: "SWSH272",
    });
  });

  it("ignores copyright years and attack numbers", () => {
    expect(extractNumber("©2022 Pokémon. Nintendo")).toBeUndefined();
    expect(extractNumber("Speed Wing 120")).toBeUndefined();
  });
});

describe("mergeScanGuess", () => {
  const full = {
    name: "Archeops",
    alternates: ["Speed Wing"],
    number: undefined,
    total: undefined,
    raw: "Archeops 150",
  };

  it("prefers the name-strip read and the number-strip number", () => {
    const merged = mergeScanGuess(full, "Archeops", "SWSH272");
    expect(merged.name).toBe("Archeops");
    expect(merged.number).toBe("SWSH272");
    expect(merged.alternates).toEqual(["Speed Wing"]);
  });

  it("falls back to the full-frame guess when the strip misses", () => {
    const merged = mergeScanGuess(full, null, "no number here");
    expect(merged.name).toBe("Archeops");
    expect(merged.number).toBeUndefined();
  });

  it("dedupes candidates case-insensitively", () => {
    const merged = mergeScanGuess(
      { ...full, alternates: ["archeops"] },
      "Archeops",
      "",
    );
    expect(merged.alternates).toEqual([]);
  });
});

describe("extractFeatures", () => {
  const sets = [
    { id: "swsh12", name: "Silver Tempest" },
    { id: "base1", name: "Base" },
  ];
  const line = (text: string, top: number, height = 30) => ({
    text,
    top,
    height,
    confidence: 90,
  });

  it("pulls HP, artist, set logo, Pokédex №, stage and attacks from one frame", () => {
    const obs = extractFeatures(
      ocr({
        text: "Archeops 150 HP\nSILVER TEMPEST\nAbility Primal Turbo\nSpeed Wing 120\nIllus. Hisao Naito SWSH272\nNO. 567 First Bird Pokemon",
        height: 1200,
        lines: [
          line("Archeops 150 HP", 100, 60),
          line("SILVER TEMPEST", 420, 44),
          line("Stage 2", 60, 24),
          line("Primal Turbo", 520, 28),
          line("Speed Wing 120", 640, 28),
          line("Illus. Hisao Naito", 1080, 20),
          line("NO. 567 First Bird Pokemon HT. 4'7\"", 480, 18),
        ],
      }),
      sets,
      "Archeops",
    );

    expect(obs.hp).toBe(150);
    expect(obs.artist).toBe("Hisao Naito");
    expect(obs.setId).toBe("swsh12");
    expect(obs.setName).toBe("Silver Tempest");
    expect(obs.pokedexNo).toBe(567);
    expect(obs.stage).toBe("Stage 2");
    expect(obs.attacks).toContain("Primal Turbo");
  });

  it("does not read a set name out of attack, ability or Pokémon names", () => {
    // Garchomp C LV.X: "Dragon Rush" must not become the set "Dragon" (ex3),
    // which would veto every real Garchomp in the pool.
    const withSets = [
      ...sets,
      { id: "ex3", name: "Dragon" },
      { id: "pl4", name: "Arceus" },
      { id: "ex14", name: "Crystal Guardians" },
    ];
    const obs = extractFeatures(
      ocr({
        text: "Garchomp C LV.X\nHealing Breath\nDragon Rush 80\nArceus\nCrystal Guardians shield your Pokémon",
        height: 1200,
        lines: [
          line("Garchomp C LV.X", 100, 60),
          line("Healing Breath", 520, 28),
          line("Dragon Rush 80", 640, 28),
          line("Arceus", 300, 40),
          line("Crystal Guardians shield your Pokémon", 760, 20),
        ],
      }),
      withSets,
      "Garchomp",
    );
    expect(obs.setId).toBeUndefined();
    expect(obs.setName).toBeUndefined();
  });

  it("captures a partial collector number when the full one is cut off", () => {
    const obs = extractFeatures(
      ocr({
        text: "Illus. Hisao Naito SWSH27",
        lines: [line("SWSH27", 1100, 20)],
      }),
      sets,
    );
    expect(obs.numberPrefix).toBe("SWSH27");
    expect(obs.artist).toBe("Hisao Naito");
  });

  it("works partially: bottom-of-card frames still yield artist and number", () => {
    const obs = extractFeatures(
      ocr({
        text: "weakness x2 resistance -30 retreat\nIllus. Hisao Naito\nSWSH272",
        height: 1200,
        lines: [
          line("weakness x2 resistance -30 retreat", 900, 22),
          line("Illus. Hisao Naito", 1080, 20),
          line("SWSH272", 1120, 20),
        ],
      }),
      sets,
    );
    expect(obs.artist).toBe("Hisao Naito");
    expect(obs.attacks ?? []).not.toContain("weakness");
  });
});
