import { describe, expect, it } from "vitest";
import type { CardDetail, Observation } from "../src/types";
import {
  addObservation,
  canonicalizeName,
  confidenceReport,
  emptyEvidence,
  isDecided,
  isReprintTie,
  artworkPicksPrinting,
  nameSimilarity,
  numberDistance,
  presentationTop,
  progressHint,
  scoreCandidates,
  summarizeEvidence,
} from "../src/lib/identify";

function detail(overrides: Partial<CardDetail> & { id: string }): CardDetail {
  return {
    name: "Archeops",
    number: "272",
    setId: "swsh12",
    setName: "Silver Tempest",
    imageSmall: "s.png",
    imageLarge: "l.png",
    price: {},
    hp: 150,
    artist: "Hisao Naito",
    subtypes: ["Stage 2"],
    evolvesFrom: "Archen",
    attacks: ["Primal Turbo", "Speed Wing"],
    nationalPokedexNumbers: [567],
    ...overrides,
  };
}

const a = detail({ id: "a" });
const b = detail({
  id: "b",
  number: "131",
  setId: "xy11",
  setName: "Steam Siege",
  hp: 140,
  artist: "Kouki Saitou",
  attacks: ["Wing Attack"],
});
const c = detail({
  id: "c",
  name: "Archen",
  number: "68",
  setId: "base2",
  setName: "Jungle",
  hp: 70,
  subtypes: ["Basic"],
});

function evidenceFrom(...observations: Observation[]) {
  let evidence = emptyEvidence();
  for (const obs of observations) evidence = addObservation(evidence, obs);
  return evidence;
}

describe("evidence accumulation", () => {
  it("votes across frames and summarizes the leaders", () => {
    const evidence = evidenceFrom(
      { name: "EE Archeops" },
      { name: "Archeops", setId: "swsh12", setName: "Silver Tempest", hp: 150 },
      { name: "Archeops", artist: "Hisao Naito" },
    );
    const summary = summarizeEvidence(evidence);
    expect(summary.name).toBe("Archeops");
    expect(summary.setName).toBe("Silver Tempest");
    expect(summary.hp).toBe(150);
    expect(summary.artistKey).toBe("HISAO NAITO");
  });

  it("outvotes a one-off misread", () => {
    const evidence = evidenceFrom(
      { name: "Archseops" },
      { name: "Archeops" },
      { name: "Archeops" },
    );
    expect(summarizeEvidence(evidence).name).toBe("Archeops");
  });

  it("weights votes by frame quality", () => {
    const evidence = evidenceFrom(
      { name: "Archeops", weight: 1 },
      { name: "Archseops", weight: 0.35 },
      { name: "Archseops", weight: 0.35 },
    );
    // 1.0 sharp vote beats 0.7 of blurry misreads.
    expect(summarizeEvidence(evidence).name).toBe("Archeops");
  });
});

describe("scoreCandidates + isDecided", () => {
  it("name alone is not decided — many printings share a name", () => {
    const scored = scoreCandidates(
      [a, b, c],
      evidenceFrom({ name: "Archeops" }),
    );
    expect(isDecided(scored)).toBe(false);
    // Both Archeops printings score 50; Archen trails with no name points.
    expect(scored[2].card.id).toBe("c");
  });

  it("a corroborated set sighting eliminates the other printings", () => {
    const obs = {
      name: "Archeops",
      setId: "swsh12",
      setName: "Silver Tempest",
    };
    const scored = scoreCandidates([a, b, c], evidenceFrom(obs, obs));
    expect(isDecided(scored)).toBe(true);
    expect(scored[0].card.id).toBe("a");
    expect(scored.find((s) => s.card.id === "b")?.eliminated).toBe(true);
    expect(scored[0].reasons).toContain("Silver Tempest");
  });

  it("a single set sighting scores but does not eliminate", () => {
    // One frame can misread a logo; only corroboration may delete a card.
    const scored = scoreCandidates(
      [a, b],
      evidenceFrom({ name: "Archeops", setId: "swsh12" }),
    );
    expect(scored.find((s) => s.card.id === "b")?.eliminated).toBe(false);
    expect(scored[0].card.id).toBe("a");
    expect(isDecided(scored)).toBe(false);
  });

  it("a corroborated collector number eliminates mismatches", () => {
    const obs = { number: "272" };
    const full = scoreCandidates([a, b], evidenceFrom(obs, obs));
    expect(full.find((s) => s.card.id === "a")?.eliminated).toBe(false);
    expect(full.find((s) => s.card.id === "b")?.eliminated).toBe(true);

    const prefixObs = { numberPrefix: "27" };
    const prefix = scoreCandidates(
      [a, b],
      evidenceFrom(prefixObs, prefixObs),
    );
    expect(prefix.find((s) => s.card.id === "a")?.reasons.join(" ")).toContain(
      "27",
    );
    expect(prefix.find((s) => s.card.id === "b")?.eliminated).toBe(true);
    expect(isDecided(prefix)).toBe(true);
  });

  it("one misread number keeps the card in play", () => {
    // The phone reads "131" off the card in the user's hand: number 131
    // matches b, yet a (the real card) must survive so a later frame can fix it.
    const scored = scoreCandidates(
      [a, b],
      evidenceFrom({ name: "Archeops", number: "131" }),
    );
    expect(scored.find((s) => s.card.id === "a")?.eliminated).toBe(false);
    expect(scored[0].card.id).toBe("b");
  });

  it("tolerates a one-glyph number misread", () => {
    // "278" for "272": one digit off, still the same printing.
    const obs = { name: "Archeops", number: "278" };
    const scored = scoreCandidates([a, b], evidenceFrom(obs, obs));
    const top = scored.find((s) => s.card.id === "a");
    expect(top?.eliminated).toBe(false);
    expect(top?.reasons.join(" ")).toContain("≈");
    // b is corroborated out, so the near-miss leader is the only survivor.
    expect(isDecided(scored)).toBe(true);
  });

  it("folds glyph confusions so a promo number survives OCR", () => {
    expect(numberDistance("SWSH272", "5WSH272")).toBe(0);
    expect(numberDistance("272", "27Z")).toBe(0);
    expect(numberDistance("272", "131")).toBe(3);
    // A digits-only compare used to conflate these.
    expect(numberDistance("272", "SWSH272")).toBe(Infinity);
  });

  it("a corroborated HP mismatch eliminates", () => {
    const obs = { name: "Archeops", hp: 150 };
    const scored = scoreCandidates([a, b], evidenceFrom(obs, obs));
    expect(scored.find((s) => s.card.id === "b")?.eliminated).toBe(true);
  });

  it("artist and attack sightings add confidence without eliminating", () => {
    const scored = scoreCandidates(
      [a, b],
      evidenceFrom({
        name: "Archeops",
        artist: "Hisao Naitou",
        attacks: ["Primal Turbo"],
      }),
    );
    const top = scored.find((s) => s.card.id === "a");
    expect(top?.eliminated).toBe(false);
    expect(top?.score).toBeGreaterThan(85);
    expect(top?.reasons).toContain("Hisao Naito");
    expect(scored.find((s) => s.card.id === "b")?.eliminated).toBe(false);
  });

  it("decides on score margin when several candidates survive", () => {
    const obs = {
      name: "Archeops",
      setId: "swsh12",
      setName: "Silver Tempest",
      hp: 150,
    };
    const scored = scoreCandidates([a, b], evidenceFrom(obs, obs));
    expect(scored.find((s) => s.card.id === "b")?.eliminated).toBe(true);
    expect(isDecided(scored)).toBe(true);
  });
});

describe("nameSimilarity", () => {
  it("ranks exact > containment > fuzzy", () => {
    expect(nameSimilarity("Archeops", "Archeops")).toBe(1);
    expect(nameSimilarity("Archeops ex", "Archeops")).toBeGreaterThan(0.8);
    expect(nameSimilarity("Archseops", "Archeops")).toBeGreaterThan(0.8);
    expect(nameSimilarity("Archen", "Archeops")).toBeLessThan(0.8);
  });
});

describe("progressHint", () => {
  it("narrates seen evidence and remaining possibilities", () => {
    const evidence = evidenceFrom({ name: "Archeops" }, { name: "Archeops" });
    const scored = scoreCandidates([a, b], evidence);
    const hint = progressHint(evidence, scored);
    expect(hint).toContain("2 possibilities");
    expect(hint).toContain("Archeops");
  });

  it("says looking when nothing has been seen", () => {
    expect(progressHint(emptyEvidence(), null)).toBe("Looking for a card…");
  });
});

describe("canonicalizeName", () => {
  it("snaps a misread OCR name to the real database spelling", () => {
    const evidence = evidenceFrom({ name: "Archseops" }, { name: "Archseops" });
    const snapped = canonicalizeName(evidence, [a, b]);
    expect(summarizeEvidence(snapped).name).toBe("Archeops");
    expect(snapped.names["Archseops"]).toBeUndefined();
    expect(snapped.names["Archeops"]).toBe(2);
  });

  it("leaves names alone when nothing in the pool is close", () => {
    const evidence = evidenceFrom({ name: "Zzzqqqmon" });
    const snapped = canonicalizeName(evidence, [a, b]);
    expect(summarizeEvidence(snapped).name).toBe("Zzzqqqmon");
  });

  it("progress hint never narrates an unverified raw OCR name", () => {
    const evidence = evidenceFrom({ name: "Archseops", hp: 150 });
    const scored = scoreCandidates([a, b], evidence);
    const hint = progressHint(evidence, scored);
    expect(hint).not.toContain("Archseops");
    expect(hint).toContain("Archeops");
  });
});

describe("extended signals", () => {
  it("flavor word overlap and attack damage tip the scoring", () => {
    const withFlavor = detail({
      id: "fav",
      flavor: "It needs a running start to take off",
      attackDamages: [{ name: "Speed Wing", damage: 120 }],
      weaknessValues: ["×2"],
      level: 76,
      setReleaseYear: 2022,
    });
    const other = detail({
      id: "oth",
      flavor: "Totally different words about sleeping",
      attackDamages: [{ name: "Speed Wing", damage: 90 }],
      weaknessValues: ["×3"],
      setReleaseYear: 2016,
    });
    const evidence = evidenceFrom({
      name: "Archeops",
      flavorWords: ["running", "start", "take", "needs"],
      attackDamages: [{ name: "Speed Wing", damage: 120 }],
      weakness: "2",
      level: 76,
      copyrightYear: 2022,
    });
    const scored = scoreCandidates([withFlavor, other], evidence);
    expect(scored[0].card.id).toBe("fav");
    expect(scored[0].reasons).toContain("flavor text");
    expect(scored[0].reasons).toContain("attack damage");
    // Soft signals rank, but with a same-name rival still alive only a
    // printing signal (or a very strong artwork match) may lock the result.
    expect(isDecided(scored)).toBe(false);
  });

  it("frame type adds a matching bonus", () => {
    const fire = detail({ id: "f", types: ["Fire"] });
    const water = detail({ id: "w", types: ["Water"] });
    const scored = scoreCandidates(
      [fire, water],
      evidenceFrom({ name: "Archeops" }),
      undefined,
      "Fire",
    );
    expect(scored.find((s) => s.card.id === "f")?.reasons).toContain("Fire");
    expect(scored[0].card.id).toBe("f");
  });
});

describe("presentationTop", () => {
  it("presents a strong leader with a clear margin even before full decision", () => {
    const scored = scoreCandidates(
      [a, b],
      evidenceFrom({
        name: "Archeops",
        setId: "swsh12",
        setName: "Silver Tempest",
      }),
    );
    // a: name 50 + set 30 = 80; b eliminated by set -> decided anyway.
    expect(presentationTop(scored)?.card.id).toBe("a");
  });

  it("stays silent when the leader is weak or contested", () => {
    const scored = scoreCandidates([a, b], evidenceFrom({ name: "Archeops" }));
    // Both at 50, margin 0 -> nothing presented yet.
    expect(presentationTop(scored)).toBeNull();
  });

  it("presents at score >= 70 with margin >= 10", () => {
    const evidence = evidenceFrom({
      name: "Archeops",
      hp: 150,
      artist: "Hisao Naito",
    });
    const scored = scoreCandidates([a, b], evidence);
    const top = presentationTop(scored);
    expect(top?.card.id).toBe("a");
    expect(top?.score).toBeGreaterThanOrEqual(70);
  });

  it("presents a 60+ leader with a clear margin (OCR-only path)", () => {
    const fake = (id: string, score: number, name: string) =>
      ({
        card: detail({ id, name }),
        score,
        eliminated: false,
        reasons: [],
      }) as never;
    expect(presentationTop([fake("a", 65, "Archeops"), fake("b", 50, "Archen")])?.card.id).toBe("a");
    expect(presentationTop([fake("a", 62, "Archeops"), fake("b", 55, "Archen")])).toBeNull();
    expect(presentationTop([fake("a", 59, "Archeops"), fake("b", 0, "Archen")])).toBeNull();
  });

  it("presents a tie between same-art reprints so the user can pick the printing", () => {
    const fake = (id: string, name: string, score: number, visual?: number) =>
      ({
        card: detail({ id, name }),
        score,
        eliminated: false,
        reasons: [],
        visual,
      }) as never;
    // Garchomp C LV.X: Rising Rivals, Celebrations and the DP promo share
    // artwork and text — nothing on the frame can ever separate them.
    const scored = [
      fake("pl3-145", "Garchomp C LV.X", 92, 0.9),
      fake("cel25c-145_A", "Garchomp C LV.X", 92, 0.9),
      fake("dpp-DP46", "Garchomp C LV.X", 90, 0.88),
      fake("sm5-99", "Garchomp", 70, 0.5),
    ];
    expect(presentationTop(scored)?.card.id).toBe("pl3-145");
    expect(isReprintTie(scored)).toBe(true);
    // Different artwork is a real open question, not a reprint tie.
    const differentArt = [
      fake("a", "Garchomp C LV.X", 92, 0.9),
      fake("b", "Garchomp C LV.X", 92, 0.6),
      fake("c", "Garchomp", 70, 0.5),
    ];
    expect(isReprintTie(differentArt)).toBe(false);
    // ...and the group must stand clear of other cards.
    const crowded = [...scored.slice(0, 3), fake("x", "Garchomp", 85, 0.7)];
    expect(presentationTop(crowded)).toBeNull();
    // No artwork evidence: stay silent as before.
    expect(
      presentationTop([
        fake("a", "Archeops", 50),
        fake("b", "Archeops", 50),
      ]),
    ).toBeNull();
  });

  it("holds back a same-name leader that lacks printing evidence", () => {
    const fake = (id: string, score: number) =>
      ({
        card: detail({ id, name: "Archeops" }),
        score,
        eliminated: false,
        reasons: [],
      }) as never;
    // 65 vs 50 is "the name, plus a nudge" — likely the wrong printing.
    expect(presentationTop([fake("a", 65), fake("b", 50)])).toBeNull();
    // 80 vs 20 is the same name plus a printing signal's worth of score.
    expect(presentationTop([fake("a", 80), fake("b", 20)])?.card.id).toBe("a");
  });
});

describe("confidenceReport", () => {
  it("is zero with no evidence", () => {
    expect(confidenceReport(null)).toMatchObject({ pct: 0, alive: 0 });
    expect(confidenceReport([]).pct).toBe(0);
  });

  it("rises with artwork cosine alone", () => {
    expect(confidenceReport(null, 0.9).pct).toBeGreaterThan(90);
    expect(confidenceReport(null, 0.5).pct).toBeLessThan(40);
  });

  it("rises with a strong, clear evidence leader and flags presentable", () => {
    const obs = {
      name: "Archeops",
      setId: "swsh12",
      setName: "Silver Tempest",
      hp: 150,
    };
    const scored = scoreCandidates([a, b], evidenceFrom(obs, obs));
    const report = confidenceReport(scored);
    expect(report.topName).toBe("Archeops");
    expect(report.alive).toBe(1);
    expect(report.presentable).toBe(true);
    expect(report.pct).toBeGreaterThan(70);
  });

  it("stays low for a contested tie", () => {
    const scored = scoreCandidates([a, b], evidenceFrom({ name: "Archeops" }));
    const report = confidenceReport(scored);
    expect(report.presentable).toBe(false);
    expect(report.pct).toBeLessThan(60);
    expect(report.alive).toBe(2);
  });
});

describe("visual bonus", () => {
  it("artwork similarity can tip an undecided pool to a decision", () => {
    const evidence = evidenceFrom({ name: "Archeops" });
    const plain = scoreCandidates([a, b], evidence);
    expect(isDecided(plain)).toBe(false);

    const visual = new Map([
      ["a", 0.95],
      ["b", 0.2],
    ]);
    const scored = scoreCandidates([a, b], evidence, visual);
    const top = scored.find((s) => s.card.id === "a");
    expect(top?.reasons).toContain("artwork");
    expect(top?.score).toBeGreaterThan(
      (scored.find((s) => s.card.id === "b")?.score ?? 0) + 25,
    );
  });
});

describe("printed set total", () => {
  it("separates same-number cards from different sets by the /total", () => {
    const sv4 = detail({ id: "sv4-8", name: "Bounsweet", number: "8", setId: "sv4", setPrintedTotal: 182, hp: undefined, nationalPokedexNumbers: undefined });
    const sv10 = detail({ id: "sv10-8", name: "Bounsweet", number: "8", setId: "sv10", setPrintedTotal: 182 + 9, hp: undefined, nationalPokedexNumbers: undefined });
    let ev = emptyEvidence();
    const obs: Observation = { name: "Bounsweet", number: "008", total: "182" };
    ev = addObservation(ev, obs);
    ev = addObservation(ev, obs);
    expect(summarizeEvidence(ev).total).toBe(182);
    const scored = scoreCandidates([sv10, sv4], ev);
    const alive = scored.filter((c) => !c.eliminated);
    expect(alive[0].card.id).toBe("sv4-8");
    expect(alive[0].score).toBeGreaterThan((alive[1]?.score ?? -Infinity));
  });
});

describe("artworkPicksPrinting", () => {
  const p = (id: string, visual: number | undefined, score = 80) => ({
    card: detail({ id, name: "Dewott" }),
    score,
    eliminated: false,
    reasons: ["name"],
    visual,
  });
  it("picks the printing whose artwork stands clear of the others", () => {
    expect(artworkPicksPrinting([p("bw4-42", 0.73), p("bw1-41", 0.4, 60)])?.card.id).toBe("bw4-42");
  });
  it("waits for the number when reprints share the artwork", () => {
    expect(artworkPicksPrinting([p("bw4-42", 0.73), p("bw9-30", 0.7, 78)])).toBeNull();
  });
  it("waits when a printing was never compared", () => {
    expect(artworkPicksPrinting([p("bw4-42", 0.73), p("bw1-41", undefined, 50)])).toBeNull();
  });
});
