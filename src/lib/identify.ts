import type { CardDetail, Observation } from "../types";
import { normalizeKey } from "./parse";

/**
 * Accumulated evidence from every auto-scan frame so far. Each scalar field
 * is a vote counter (OCR misreads outvote themselves over time); attack
 * phrases accumulate as a set of weighted keys.
 */
export interface Evidence {
  names: Record<string, number>;
  numbers: Record<string, number>;
  numberPrefixes: Record<string, number>;
  sets: Record<string, number>; // setId -> votes (display name kept alongside)
  setNames: Record<string, string>;
  artists: Record<string, number>;
  hps: Record<string, number>;
  pokedexNos: Record<string, number>;
  stages: Record<string, number>;
  evolvesFrom: Record<string, number>;
  attacks: Record<string, number>; // normalized phrase -> votes
}

export function emptyEvidence(): Evidence {
  return {
    names: {},
    numbers: {},
    numberPrefixes: {},
    sets: {},
    setNames: {},
    artists: {},
    hps: {},
    pokedexNos: {},
    stages: {},
    evolvesFrom: {},
    attacks: {},
  };
}

function bump(record: Record<string, number>, key: string, by = 1): void {
  if (!key) return;
  record[key] = (record[key] ?? 0) + by;
}

/** Display form of a normalized attack/artist key: stored as given, keyed normalized. */
export function addObservation(evidence: Evidence, obs: Observation): Evidence {
  const next: Evidence = {
    names: { ...evidence.names },
    numbers: { ...evidence.numbers },
    numberPrefixes: { ...evidence.numberPrefixes },
    sets: { ...evidence.sets },
    setNames: { ...evidence.setNames },
    artists: { ...evidence.artists },
    hps: { ...evidence.hps },
    pokedexNos: { ...evidence.pokedexNos },
    stages: { ...evidence.stages },
    evolvesFrom: { ...evidence.evolvesFrom },
    attacks: { ...evidence.attacks },
  };

  if (obs.name) bump(next.names, obs.name.trim());
  if (obs.number) bump(next.numbers, obs.number.toUpperCase());
  if (obs.numberPrefix)
    bump(next.numberPrefixes, obs.numberPrefix.toUpperCase());
  if (obs.setId) {
    bump(next.sets, obs.setId);
    if (obs.setName) next.setNames[obs.setId] = obs.setName;
  }
  if (obs.artist) bump(next.artists, normalizeKey(obs.artist));
  if (obs.hp) bump(next.hps, String(obs.hp));
  if (obs.pokedexNo) bump(next.pokedexNos, String(obs.pokedexNo));
  if (obs.stage) bump(next.stages, obs.stage);
  if (obs.evolvesFrom) bump(next.evolvesFrom, normalizeKey(obs.evolvesFrom));
  for (const phrase of obs.attacks ?? [])
    bump(next.attacks, normalizeKey(phrase));

  return next;
}

export function topVote(
  record: Record<string, number>,
): { key: string; votes: number } | null {
  let best: { key: string; votes: number } | null = null;
  for (const [key, votes] of Object.entries(record)) {
    if (!best || votes > best.votes) best = { key, votes };
  }
  return best;
}

export interface EvidenceSummary {
  name?: string;
  number?: string;
  numberPrefix?: string;
  setId?: string;
  setName?: string;
  artistKey?: string;
  hp?: number;
  pokedexNo?: number;
  stage?: string;
  evolvesFromKey?: string;
  attacks: string[];
}

export function summarizeEvidence(evidence: Evidence): EvidenceSummary {
  const name = topVote(evidence.names)?.key;
  const number = topVote(evidence.numbers)?.key;
  const setVote = topVote(evidence.sets);
  const hpVote = topVote(evidence.hps);
  const dexVote = topVote(evidence.pokedexNos);
  return {
    name,
    number,
    numberPrefix: topVote(evidence.numberPrefixes)?.key,
    setId: setVote?.key,
    setName: setVote ? evidence.setNames[setVote.key] : undefined,
    artistKey: topVote(evidence.artists)?.key,
    hp: hpVote ? Number(hpVote.key) : undefined,
    pokedexNo: dexVote ? Number(dexVote.key) : undefined,
    stage: topVote(evidence.stages)?.key,
    evolvesFromKey: topVote(evidence.evolvesFrom)?.key,
    attacks: Object.keys(evidence.attacks),
  };
}

export interface ScoredCandidate {
  card: CardDetail;
  score: number;
  eliminated: boolean;
  /** Human-readable reasons, e.g. "number 272", "Silver Tempest". */
  reasons: string[];
}

function normalizeNumber(value: string): string {
  return value
    .toUpperCase()
    .replace(/^0+(?=\d)/, "")
    .trim();
}

function numberDigits(value: string): string {
  return normalizeNumber(value)
    .replace(/\D/g, "")
    .replace(/^0+(?=\d)/, "");
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[n];
}

export function nameSimilarity(a: string, b: string): number {
  const ka = normalizeKey(a);
  const kb = normalizeKey(b);
  if (!ka || !kb) return 0;
  if (ka === kb) return 1;
  if (ka.includes(kb) || kb.includes(ka)) return 0.85;
  const ta = new Set(ka.split(" "));
  const tb = new Set(kb.split(" "));
  const inter = [...ta].filter((t) => tb.has(t)).length;
  const union = new Set([...ta, ...tb]).size;
  const jaccard = union ? inter / union : 0;
  const dist = levenshtein(ka, kb);
  const ratio = 1 - dist / Math.max(ka.length, kb.length);
  return Math.max(jaccard, ratio);
}

function tokenOverlap(a: string, b: string): boolean {
  const ka = normalizeKey(a);
  const kb = normalizeKey(b);
  if (!ka || !kb) return false;
  if (ka === kb || ka.includes(kb) || kb.includes(ka)) return true;
  const ta = ka.split(" ");
  const tb = new Set(kb.split(" "));
  const shared = ta.filter((t) => tb.has(t)).length;
  return shared >= Math.ceil(Math.min(ta.length, tb.size) * 0.66);
}

function stageOf(card: CardDetail): string | undefined {
  for (const sub of card.subtypes ?? []) {
    if (/^Stage [12]$/i.test(sub)) return sub;
    if (/^Basic$/i.test(sub)) return "Basic";
  }
  return undefined;
}

/**
 * Scores every candidate in the pool against the accumulated evidence.
 * Strong mismatches (collector number, set, HP, Pokédex №, stage) eliminate;
 * everything else nudges. The winner is only trusted once isDecided() says so.
 */
export function scoreCandidates(
  pool: CardDetail[],
  evidence: Evidence,
  visualScores?: Map<string, number>,
): ScoredCandidate[] {
  const seen = summarizeEvidence(evidence);

  const scored = pool.map((card) => {
    let score = 0;
    let eliminated = false;
    const reasons: string[] = [];
    const normNumber = normalizeNumber(card.number);

    if (seen.name) {
      const sim = nameSimilarity(seen.name, card.name);
      if (sim >= 0.99) {
        score += 50;
        reasons.push("name");
      } else if (sim >= 0.8) {
        score += 38;
        reasons.push("name close");
      } else if (sim >= 0.55) {
        score += 18;
        reasons.push("name partial");
      }
    }

    if (seen.number) {
      if (
        normNumber === seen.number ||
        numberDigits(card.number) === numberDigits(seen.number)
      ) {
        score += 60;
        reasons.push(`№ ${card.number}`);
      } else {
        eliminated = true;
      }
    } else if (seen.numberPrefix) {
      const prefix = seen.numberPrefix;
      const prefixDigits = numberDigits(prefix);
      const byPrefix =
        normNumber.startsWith(prefix) ||
        numberDigits(card.number).startsWith(prefixDigits);
      if (byPrefix) {
        score += 22;
        reasons.push(`№ ${prefix}…`);
      } else if (card.number) {
        eliminated = true;
      }
    }

    if (seen.setId && card.setId) {
      if (card.setId === seen.setId) {
        score += 30;
        reasons.push(card.setName);
      } else {
        eliminated = true;
      }
    }

    if (seen.hp != null && card.hp != null) {
      if (card.hp === seen.hp) {
        score += 15;
        reasons.push(`${seen.hp} HP`);
      } else {
        eliminated = true;
      }
    }

    if (seen.pokedexNo != null && card.nationalPokedexNumbers?.length) {
      if (card.nationalPokedexNumbers.includes(seen.pokedexNo)) {
        score += 20;
        reasons.push(`№ ${seen.pokedexNo}`);
      } else {
        eliminated = true;
      }
    }

    if (seen.stage) {
      const cardStage = stageOf(card);
      if (cardStage) {
        if (cardStage.toLowerCase() === seen.stage.toLowerCase()) {
          score += 8;
          reasons.push(seen.stage);
        } else {
          eliminated = true;
        }
      }
    }

    if (seen.artistKey && card.artist) {
      if (tokenOverlap(seen.artistKey, card.artist)) {
        score += 25;
        reasons.push(card.artist);
      } else {
        score -= 10;
      }
    }

    if (seen.evolvesFromKey && card.evolvesFrom) {
      if (tokenOverlap(seen.evolvesFromKey, card.evolvesFrom)) {
        score += 12;
        reasons.push(`from ${card.evolvesFrom}`);
      } else {
        score -= 5;
      }
    }

    if (seen.attacks.length > 0 && card.attacks?.length) {
      let hits = 0;
      for (const observed of seen.attacks) {
        if (card.attacks.some((attack) => tokenOverlap(observed, attack)))
          hits++;
      }
      if (hits > 0) {
        score += Math.min(30, hits * 15);
        reasons.push("attack");
      }
    }

    const visual = visualScores?.get(card.id);
    if (visual != null) {
      score += Math.round(visual * 45);
      if (visual >= 0.55) reasons.push("artwork");
      else if (visual < 0.25) score -= 10;
    }

    return { card, score, eliminated, reasons };
  });

  return scored.sort((a, b) => {
    if (a.eliminated !== b.eliminated) return a.eliminated ? 1 : -1;
    return b.score - a.score;
  });
}

/**
 * Enough evidence? True when one candidate survives, or the leader is both
 * strong and clear of the runner-up.
 */
export function isDecided(scored: ScoredCandidate[]): boolean {
  const alive = scored.filter((c) => !c.eliminated);
  if (alive.length === 0) return false;
  if (alive.length === 1) return true;
  const [top, second] = alive;
  return top.score >= 85 && top.score - second.score >= 25;
}

/**
 * Snaps the leading raw OCR name to the canonical database spelling when
 * the pool contains a close-enough real card name. The evidence then only
 * ever speaks in names that actually exist in the database.
 */
export function canonicalizeName(
  evidence: Evidence,
  pool: CardDetail[],
): Evidence {
  const top = topVote(evidence.names);
  if (!top) return evidence;
  let best: { name: string; sim: number } | null = null;
  for (const card of pool) {
    const sim = nameSimilarity(top.key, card.name);
    if (!best || sim > best.sim) best = { name: card.name, sim };
  }
  if (!best || best.sim < 0.8 || best.name === top.key) return evidence;
  const names = { ...evidence.names };
  delete names[top.key];
  names[best.name] = (names[best.name] ?? 0) + top.votes;
  return { ...evidence, names };
}

/** One-line progress narration for the live chip / status area. */
export function progressHint(
  evidence: Evidence,
  scored: ScoredCandidate[] | null,
): string {
  const seen = summarizeEvidence(evidence);
  const parts: string[] = [];
  // Only narrate a name that exists in the database (i.e. in the pool).
  if (seen.name && scored) {
    const verified = scored.find(
      (c) => nameSimilarity(seen.name as string, c.card.name) >= 0.85,
    );
    if (verified) parts.push(`name “${verified.card.name}”`);
  }
  if (seen.setName) parts.push(seen.setName);
  if (seen.number) parts.push(`№ ${seen.number}`);
  else if (seen.numberPrefix) parts.push(`№ ${seen.numberPrefix}…`);
  if (seen.hp != null) parts.push(`${seen.hp} HP`);
  if (seen.artistKey) parts.push("artist");

  if (scored) {
    const alive = scored.filter((c) => !c.eliminated);
    const top = alive[0];
    if (top) {
      const count = alive.length;
      return `${top.card.name} · ${count} ${count === 1 ? "match" : "possibilities left"}${
        parts.length ? ` · seen ${parts.join(", ")}` : ""
      }`;
    }
    return parts.length
      ? `Seen ${parts.join(", ")} — no matches yet`
      : "Looking for a card…";
  }
  return parts.length ? `Seen ${parts.join(", ")}` : "Looking for a card…";
}
