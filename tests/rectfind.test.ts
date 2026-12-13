import { describe, expect, it } from "vitest";
import { findCardRect } from "../src/lib/rectfind";

/** Deterministic PRNG so the noisy background is the same every run. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

/**
 * A grey frame with a tilted card: plain border, a busy "artwork" window
 * and text box inside (rectangles of their own), a textured background and
 * a "finger" covering part of the left edge.
 */
function scene(deg: number, cardW: number, w = 148, h = 192) {
  const rand = rng(42);
  const img = new Float32Array(w * h);
  for (let i = 0; i < img.length; i++) img[i] = 70 + rand() * 60;
  const cardH = cardW * (88 / 63);
  const cx = w / 2 + 3;
  const cy = h / 2 - 2;
  const a = (deg * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Card-local coordinates (u right, v down) for a card rotated by `a`.
      const dx = x - cx;
      const dy = y - cy;
      const u = dx * cos + dy * sin;
      const v = -dx * sin + dy * cos;
      if (Math.abs(u) > cardW / 2 || Math.abs(v) > cardH / 2) continue;
      const fu = u / cardW + 0.5;
      const fv = v / cardH + 0.5;
      let val = 215; // border
      if (fu > 0.08 && fu < 0.92 && fv > 0.12 && fv < 0.48)
        val = 40 + ((Math.floor(fu * 40) * 7 + Math.floor(fv * 40) * 13) % 9) * 20;
      else if (fu > 0.06 && fu < 0.94 && fv > 0.52 && fv < 0.9) val = 170;
      img[y * w + x] = val;
    }
  }
  // Finger over the lower left edge.
  for (let y = Math.round(cy + 10); y < cy + 26; y++)
    for (let x = 0; x < cx - cardW / 2 + 8; x++) img[y * w + x] = 150;
  const corners = [
    [-cardW / 2, -cardH / 2],
    [cardW / 2, -cardH / 2],
    [cardW / 2, cardH / 2],
    [-cardW / 2, cardH / 2],
  ].map(([u, v]) => ({ x: cx + u * cos - v * sin, y: cy + u * sin + v * cos }));
  return { img, w, h, corners, diag: Math.hypot(cardW, cardH) };
}

describe("findCardRect", () => {
  for (const [deg, cardW] of [
    [0, 100],
    [8, 90],
    [-12, 80],
    [15, 70],
  ]) {
    it(`finds a card tilted ${deg}° at width ${cardW}px despite inner rectangles and a finger`, () => {
      const s = scene(deg, cardW);
      const r = findCardRect(s.img, s.w, s.h);
      expect(r).not.toBeNull();
      r!.points.forEach((p, i) => {
        const err = Math.hypot(p.x - s.corners[i].x, p.y - s.corners[i].y);
        expect(err / s.diag).toBeLessThan(0.05);
      });
    });
  }

  it("finds nothing in a frame without a card", () => {
    const rand = rng(1);
    const w = 148;
    const h = 192;
    const img = new Float32Array(w * h);
    for (let i = 0; i < img.length; i++) img[i] = 90 + rand() * 50;
    const r = findCardRect(img, w, h);
    expect(r === null || r.score < 0.6).toBe(true);
  });
});
