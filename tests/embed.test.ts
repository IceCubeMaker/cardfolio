import { describe, expect, it } from "vitest";
import {
  calibrateCosine,
  candidateCosines,
  searchIndex,
  type EmbeddingIndex,
} from "../src/lib/embed";

const DIM = 512;

function makeIndex(rows: Float32Array[]): EmbeddingIndex {
  const ids = rows.map((_, i) => `card-${i}`);
  const names = rows.map((_, i) => `Card ${i}`);
  const flat = new Float32Array(rows.length * DIM);
  rows.forEach((row, r) => flat.set(row, r * DIM));
  const data = new Uint16Array(new Float16Array(flat).buffer);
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

  it("finds the matching row first", () => {
    const hits = searchIndex(unitVector(1), index, 3);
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

  it("handles near-duplicates with partial overlap", () => {
    const query = unitVector(0, 0.8);
    query[1] = 0.6;
    const index2 = makeIndex([unitVector(0), unitVector(1)]);
    const hits = searchIndex(query, index2, 2);
    expect(hits[0].id).toBe("card-0");
    expect(hits[0].score).toBeCloseTo(0.8, 2);
  });
});
