import { describe, expect, it } from "vitest";
import {
  cleanCardName,
  extractNumber,
  mergeScanGuess,
  parseScan,
  type OcrResult,
} from "../src/lib/parse";

/**
 * These strings are real Tesseract output from the strip pipeline, run against
 * official card art (Base Set Pikachu, Sword & Shield Snubbull, Scarlet &
 * Violet Charizard ex). The bands are measured from the detected card box, so
 * the reader sees the printed name row plus whatever junk bleeds into it.
 */
function ocr(text: string, confidence = 88): OcrResult {
  return {
    text,
    lines: text ? [{ text, top: 4, height: 60, confidence }] : [],
    width: 2112,
    height: 160,
  };
}

describe("name row junk", () => {
  it("drops a misread stage badge before the name", () => {
    expect(cleanCardName("oes od Snubbull")).toBe("Snubbull");
    expect(cleanCardName("oad Snubbull")).toBe("Snubbull");
    expect(cleanCardName("yr - Charizard")).toBe("Charizard");
  });

  it("keeps a leading 'M' and real suffixes", () => {
    expect(cleanCardName("M Charizard-EX")).toBe("M Charizard-EX");
    expect(cleanCardName("Charizard GX")).toBe("Charizard GX");
  });

  it("reads the name out of the tight band", () => {
    expect(parseScan(ocr("oad Snubbull a) )")).name).toBe("Snubbull");
    expect(parseScan(ocr("Pikachu 40up A")).name).toBe("Pikachu");
    expect(parseScan(ocr("a ow, Charizard Gx bw330%")).name).toBe(
      "Charizard Gx",
    );
  });
});

describe("collector number with a lost slash", () => {
  it("accepts a dot or space in place of the slash", () => {
    expect(extractNumber("st 070/185")).toEqual({ number: "70", total: "185" });
    expect(extractNumber("125.197 res ie")).toEqual({
      number: "125",
      total: "197",
    });
    expect(extractNumber("st 070 185")).toEqual({ number: "70", total: "185" });
  });

  it("rejects numbers that cannot be a set total", () => {
    expect(extractNumber("HT: 2' WT. 17.2 lbs")).toBeUndefined();
    expect(extractNumber("© 1995, 96, 98, 99 Nintendo, Creatures")).toBeUndefined();
    expect(extractNumber("125.797")).toBeUndefined();
  });

  it("never takes a number from the name strip", () => {
    // "bw330" in the name band is a misread regulation mark, not a number:
    // a wrong number vetoes the right card during identification.
    const nameGuess = parseScan(ocr("a ow, Charizard Gx bw330%"));
    const merged = mergeScanGuess(nameGuess, null, "is Knocked Out, your");
    expect(merged.number).toBeUndefined();
    expect(merged.name).toBe("Charizard Gx");
  });
});
