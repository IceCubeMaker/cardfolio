import { describe, expect, it } from "vitest";
import {
  calibrateCosine,
  candidateCosines,
  decodeHalfArray,
  searchIndex,
  visionEnabled,
  type EmbeddingIndex,
} from "../src/lib/embed";

const DIM = 512;

function makeIndex(rows: Float32Array[]): EmbeddingIndex {
  const ids = rows.map((_, i) => `card-${i}`);
  const names = rows.map((_, i) => `Card ${i}`);
  const flat = new Float32Array(rows.length * DIM);
  rows.forEach((row, r) => flat.set(row, r * DIM));
  const data = flat;
  return {
    ids,
    names,
    dim: DIM,
    data,
    byId: new Map(ids.map((id, i) => [id, i])),
  };
}

function unitVector(index: number, value = 1): Float32Array {
  const v = new Float32Array(DIM);
  v[index] = value;
  return v;
}

describe("calibrateCosine", () => {
  it("maps the useful cosine band onto 0..1", () => {
    expect(calibrateCosine(0.35)).toBe(0);
    expect(calibrateCosine(0.9)).toBeCloseTo(1);
    expect(calibrateCosine(0.625)).toBeCloseTo(0.5);
    expect(calibrateCosine(-0.5)).toBe(0);
    expect(calibrateCosine(1)).toBe(1);
  });
});

describe("index search", () => {
  const index = makeIndex([unitVector(0), unitVector(1), unitVector(2)]);

  it("finds the matching row first", async () => {
    const hits = await searchIndex(unitVector(1), index, 3);
    expect(hits[0].id).toBe("card-1");
    expect(hits[0].score).toBeCloseTo(1);
    expect(hits[1].score).toBeCloseTo(0);
  });

  it("scores only requested candidates, skipping unknown ids", () => {
    const scores = candidateCosines(
      unitVector(0),
      ["card-0", "card-2", "nope"],
      index,
    );
    expect(scores.get("card-0")).toBeCloseTo(1);
    expect(scores.get("card-2")).toBeCloseTo(0);
    expect(scores.has("nope")).toBe(false);
  });

  it("handles near-duplicates with partial overlap", async () => {
    const query = unitVector(0, 0.8);
    query[1] = 0.6;
    const index2 = makeIndex([unitVector(0), unitVector(1)]);
    const hits = await searchIndex(query, index2, 2);
    expect(hits[0].id).toBe("card-0");
    expect(hits[0].score).toBeCloseTo(0.8, 2);
  });
});

describe("decodeHalfArray", () => {
  it("decodes float16 bit patterns", () => {
    const raw = new Uint16Array([0x3c00, 0xbc00, 0x0000, 0x7c00, 0x3555]);
    const out = decodeHalfArray(raw);
    expect(out[0]).toBe(1);
    expect(out[1]).toBe(-1);
    expect(out[2]).toBe(0);
    expect(out[3]).toBe(Infinity);
    expect(out[4]).toBeCloseTo(0.3333, 3);
  });
});

describe("visionEnabled", () => {
  it("defaults to enabled when storage is unavailable", () => {
    expect(visionEnabled()).toBe(true);
  });
});
