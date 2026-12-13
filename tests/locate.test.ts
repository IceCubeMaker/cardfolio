import { describe, expect, it } from "vitest";
import { homography, invert3, type Point } from "../src/lib/locate";

function apply(m: number[], p: Point): Point {
  const w = m[6] * p.x + m[7] * p.y + 1;
  return {
    x: (m[0] * p.x + m[1] * p.y + m[2]) / w,
    y: (m[3] * p.x + m[4] * p.y + m[5]) / w,
  };
}

const QUAD: Point[] = [
  { x: 100, y: 80 },
  { x: 420, y: 140 },
  { x: 380, y: 520 },
  { x: 60, y: 460 },
];
const RECT: Point[] = [
  { x: 0, y: 0 },
  { x: 630, y: 0 },
  { x: 630, y: 880 },
  { x: 0, y: 880 },
];

describe("homography", () => {
  it("maps each source corner onto its destination corner", () => {
    const h = homography(QUAD, RECT);
    expect(h).not.toBeNull();
    QUAD.forEach((p, i) => {
      const out = apply(h!, p);
      expect(out.x).toBeCloseTo(RECT[i].x, 4);
      expect(out.y).toBeCloseTo(RECT[i].y, 4);
    });
  });

  it("round-trips through the inverse matrix", () => {
    const h = homography(QUAD, RECT)!;
    const inv = invert3([...h.slice(0, 6), h[6], h[7], 1]);
    expect(inv).not.toBeNull();
    const mid = apply(h, QUAD[2]);
    const back = apply(inv!, mid);
    expect(back.x).toBeCloseTo(QUAD[2].x, 4);
    expect(back.y).toBeCloseTo(QUAD[2].y, 4);
  });

  it("returns null for a degenerate (collinear) quad", () => {
    const bad: Point[] = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
      { x: 30, y: 0 },
    ];
    expect(homography(bad, RECT)).toBeNull();
  });
});
