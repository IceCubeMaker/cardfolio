import { describe, expect, it } from "vitest";
import {
  classifyFrameColor,
  hashSimilarity,
  histSimilarity,
  thumbSimilarity,
  visualSimilarity,
  type VisualFeatures,
} from "../src/lib/visual";

function features(overrides: Partial<VisualFeatures> = {}): VisualFeatures {
  return {
    bits: new Uint8Array(64).fill(1),
    hist: new Float32Array(64).fill(0.125),
    thumb: new Float32Array(192).fill(Math.sqrt(1 / 192)),
    ...overrides,
  };
}

describe("visual similarity components", () => {
  it("identical features score 1 everywhere", () => {
    const a = features();
    expect(hashSimilarity(a.bits, a.bits)).toBe(1);
    expect(histSimilarity(a.hist, a.hist)).toBeCloseTo(1);
    expect(thumbSimilarity(a.thumb, a.thumb)).toBeCloseTo(1);
    expect(visualSimilarity(a, a)).toBeCloseTo(1);
  });

  it("inverted hash scores 0", () => {
    const a = features();
    const b = features({ bits: new Uint8Array(64).fill(0) });
    expect(hashSimilarity(a.bits, b.bits)).toBe(0);
  });

  it("disjoint histograms score 0", () => {
    const a = features();
    const bHist = new Float32Array(64);
    bHist[63] = 1;
    const aHist = new Float32Array(64);
    aHist[0] = 1;
    expect(histSimilarity(aHist, bHist)).toBe(0);
    expect(histSimilarity(a.hist, bHist)).toBeGreaterThanOrEqual(0);
  });

  it("combined similarity separates same-art from different-art", () => {
    const same = features();
    const bits = new Uint8Array(64).fill(1);
    for (let i = 0; i < 10; i++) bits[i] = 0;
    const near = features({ bits });
    const far = features({
      bits: new Uint8Array(64),
      hist: new Float32Array(64).fill(0),
      thumb: new Float32Array(192).fill(-0.05),
    });
    far.hist[63] = 1;
    expect(visualSimilarity(same, near)).toBeGreaterThan(0.85);
    expect(visualSimilarity(same, far)).toBeLessThan(0.45);
    expect(visualSimilarity(same, near)).toBeGreaterThan(
      visualSimilarity(same, far),
    );
  });
});

describe("classifyFrameColor", () => {
  it("maps representative frame colours to energy types", () => {
    expect(classifyFrameColor(235, 110, 55).type).toBe("Fire");
    expect(classifyFrameColor(70, 130, 215).type).toBe("Water");
    expect(classifyFrameColor(238, 197, 58).type).toBe("Lightning");
    expect(classifyFrameColor(168, 88, 182).type).toBe("Psychic");
    expect(classifyFrameColor(165, 165, 172).type).toBe("Metal");
    expect(classifyFrameColor(62, 58, 74).type).toBe("Darkness");
  });

  it("reports high confidence near a prototype", () => {
    expect(classifyFrameColor(235, 110, 55).confidence).toBeGreaterThan(0.9);
  });
});
