import { cosine, isZeroVector } from './embedder.js';
import { STOPWORDS } from './stopwords.js';
import type { ProjectScope } from './projectScope.js';
import type { MemoryStore } from './store.js';
import type { Kind, Memory } from './types.js';

const CANDIDATES = 50;
const RRF_K = 60;
/**
 * A keyword rank counts half as much as a vector rank: words shared with many memories (a project name, "owner")
 * otherwise lift keyword-only matches above the best match by meaning. Tuned with the recall test (2026-10-18).
 */
const KEYWORD_WEIGHT = 0.5;
export const DEFAULT_KEYWORD_WEIGHT = KEYWORD_WEIGHT;


/** Builds a safe FTS5 query: every non-filler token quoted, OR-joined. Null when nothing usable remains. */
export function toFtsQuery(text: string): string | null {
  const tokens = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}.]+/u)
    .map((t) => t.replace(/^\.+|\.+$/g, ''))
    .filter((t) => t.length > 0 && !STOPWORDS.has(t));
  const unique = [...new Set(tokens)];
  return unique.length ? unique.map((t) => `"${t}"`).join(' OR ') : null;
}

/**
 * Keyword and vector results fused by rank. A memory is returned only when it has a keyword hit or its similarity
 * reaches `minSimilarity` and, with a `window`, is within `window` of the best similarity for this query. Of those, only keyword hits and matches reaching `confidentSimilarity` are marked
 * recalled, so filler returned for a vague query never counts as the memory being used. `touch: false` marks
 * nothing (for test runs).
 *
 * Replaced facts (section 16) are left out. With `replaced: 'include'` the current hits are exactly the ones 'hide'
 * returns, and replaced hits follow, flagged `replaced`: they come from one joint ranking of current and replaced
 * candidates whose relative floor comes from the best current candidate only. `replacedCut` 'follow' (recall) returns
 * every qualifying replaced candidate in joint order, at most `replacedLimit` (default 5); 'joint-top' (the header
 * search and All facts) only those ranked within the joint top `limit`. Replaced facts are never marked recalled.
 *
 * `pool` (default `limit`): how many current results to return, for a caller that reorders them and keeps `limit`
 * itself (recall's reranker). Each current result says whether it is `sure` (a keyword hit or a match reaching
 * `confidentSimilarity`): the ones marking recalled would mark, for a caller that marks after reordering.
 *
 * Beside the pool's own, places are kept for each extra phrasing's best facts (`reserve`), for the question's best
 * keyword hits (`keywordPlaces`) and for the best facts of a `prefer`red kind; these follow the pool's own. With `reach`, more facts
 * follow in the search's own order until there are that many current ones, flagged `beyond`; they are never marked recalled.
 */
export function hybridSearch(
  store: MemoryStore,
  q: {
    vector: Float32Array; text: string; kind?: Kind; project?: string; projects?: string[]; scope?: ProjectScope; limit: number; pool?: number; minSimilarity: number; confidentSimilarity: number; window?: number; touch?: boolean;
    /** How much a keyword rank counts against a by-meaning rank (the embedding model's profile); default 0.5. */
    keywordWeight?: number;
    variants?: { vector: Float32Array; text: string; weight?: number; reserve?: number }[];
    replaced?: 'hide' | 'include'; replacedLimit?: number; replacedCut?: 'follow' | 'joint-top';
    /** B10: the facts dated in the time the question asks about; `strict` searches only them (see timeLane). */
    time?: { ids: ReadonlySet<string>; strict: boolean };
    /** With `pool`: the question's first this many keyword hits are in it however far their meaning is (a name, a number, a code). */
    keywordPlaces?: number;
    /** This kind's best `places` facts are always among the results, ranked against the question alone. */
    prefer?: { kind: Kind; places: number };
    /** How many current results to return in all, when there are that many (see `beyond`). */
    reach?: number;
  },
): SearchHit[] {
  const filter = { kind: q.kind, project: q.project, projects: q.projects, scope: q.scope };
  const ftsQuery = toFtsQuery(q.text);
  const strict = q.time?.strict ? q.time.ids : undefined;
  const fts = (query: string) => { const hits = store.ftsSearch(query, filter, CANDIDATES); return strict ? hits.filter((id) => strict.has(id)) : hits; };
  // A joint search needs the original order of all rows for ties. Its current ranking still sees only
  // unreplaced facts, and a strict date range only applies to that current ranking.
  const all = { ...filter, replaced: 'include' as const };
  const embeddings = isZeroVector(q.vector) ? [] : store.activeEmbeddings(q.replaced === 'include' ? all : filter);
  const stored = strict || q.replaced === 'include'
    ? embeddings.filter((e) => !e.replaced && (!strict || strict.has(e.id)))
    : embeddings;
  // Keywords only while no search model is ready (a zero question vector, src/models/switchable.ts), or when the
  // question's vector is not the stored vectors' model: meaning off, and a keyword rank counts fully.
  const meaning = byMeaning(q.vector, stored);
  if (!meaning) q = { ...q, keywordWeight: 1 };
  const live = meaning ? stored : [];
  // The question and each other phrasing (B4) are ranked on their own, each with its own keywords and floor; their
  // fused scores add up (weighted per variant, question = 1), and a fact is sure when any active phrasing calls it sure.
  const questionFts = ftsQuery ? fts(ftsQuery) : [];
  const questionRanking = rank(live, questionFts, q);
  const variantParts = (q.variants ?? [])
    .filter((v) => (v.weight ?? 1) > 0)
    .map((v) => {
      const vq = toFtsQuery(v.text);
      return {
        ranking: rank(live, vq ? fts(vq) : [], { ...q, vector: v.vector }),
        weight: v.weight ?? 1,
        reserve: v.reserve ?? 0,
      };
    });
  const merged = merge([{ ranking: questionRanking, weight: 1 }, ...variantParts]);
  const current = q.time && meaning ? timeLane(merged, live, q.time.ids, q.vector, Math.max(q.minSimilarity, q.window === undefined ? -Infinity : merged.best - q.window)) : merged;
  const top = current.ranked.slice(0, Math.max(q.pool ?? q.limit, q.limit));
  const selected: [string, number][] = [...top];
  const seen = new Set(selected.map(([id]) => id));
  const scoreMap = new Map(current.ranked);
  // Only a preferred kind's fact can be missing from the merged ranking (it holds every other one kept here).
  const keep = (id: string): void => { if (!seen.has(id)) { seen.add(id); selected.push([id, scoreMap.get(id) ?? 0]); } };
  // When reranking (`pool` set), each damped extra phrasing (weight < 1) keeps its top `reserve` facts in the pool
  // even when the weighted merge ranks them below the cut, so cross-language / alt-only hits still reach the reranker.
  // So do the question's best keyword hits: with a model that ranks by meaning alone, nothing else brings them in.
  if (q.pool !== undefined) {
    for (const part of variantParts) {
      if (part.weight >= 1 || part.reserve <= 0) continue;
      for (const [id] of part.ranking.ranked.slice(0, Math.min(Math.trunc(part.reserve), q.pool))) keep(id);
    }
    for (const id of questionFts.slice(0, q.keywordPlaces ?? 0)) keep(id);
  }
  let ofKind: Ranking | undefined;
  if (q.prefer) {
    const only = { ...filter, kind: q.prefer.kind };
    const inTime = <T>(rows: T[], id: (row: T) => string) => (strict ? rows.filter((r) => strict.has(id(r))) : rows);
    ofKind = rank(meaning ? inTime(store.activeEmbeddings(only), (e) => e.id) : [], ftsQuery ? inTime(store.ftsSearch(ftsQuery, only, CANDIDATES), (id) => id) : [], q);
    for (const [id] of ofKind.ranked.slice(0, q.prefer.places)) keep(id);
  }
  const beyond = q.reach === undefined ? [] : current.ranked.filter(([id]) => !seen.has(id)).slice(0, Math.max(0, q.reach - selected.length));
  // One joint ranking of current and replaced candidates; the floor is the best current candidate's.
  const older: [string, number][] = [];
  if (q.replaced === 'include') {
    const joint = rank(meaning ? embeddings : [], ftsQuery ? store.ftsSearch(ftsQuery, all, CANDIDATES) : [], q, current.best);
    const pool = q.replacedCut === 'joint-top' ? joint.ranked.slice(0, q.limit) : joint.ranked;
    // Only the ranked ids need a replacement check, even when keyword-only search read no vectors.
    const replaced = store.supersessions.liveForMany(pool.map(([id]) => id));
    for (const hit of pool) {
      if (older.length >= (q.replacedLimit ?? DEFAULT_REPLACED)) break;
      if (replaced.has(hit[0])) older.push(hit);
    }
  }

  const memories = store.getMany([...selected, ...beyond, ...older].map(([id]) => id));
  const results: SearchHit[] = [];
  const sure = (id: string) => [current, ofKind].some((r) => r !== undefined && (r.ftsIds.has(id) || (r.sims.get(id) ?? 0) >= q.confidentSimilarity));
  for (const [id, score] of selected) {
    const memory = memories.get(id);
    if (memory) results.push({ memory, score, sure: sure(id) });
  }
  if (q.touch !== false) store.markRecalled(results.filter((r) => r.sure).map((r) => r.memory.id));
  for (const [id, score] of beyond) {
    const memory = memories.get(id);
    if (memory) results.push({ memory, score, sure: false, beyond: true });
  }
  for (const [id, score] of older) {
    const memory = memories.get(id);
    if (memory) results.push({ memory, score, sure: false, replaced: true });
  }
  return results;
}

/**
 * Whether a search can rank by meaning: the question has a real vector, and every real stored vector has its length (a
 * zero placeholder of another length, saved just before a model change, compares as 0 and is no obstacle).
 */
export function byMeaning(vector: Float32Array, stored: readonly { embedding: Float32Array }[]): boolean {
  if (isZeroVector(vector)) return false;
  return !stored.some((e) => e.embedding.length !== vector.length && !isZeroVector(e.embedding));
}

/** A search result; `sure` is false for replaced hits and those `beyond` the pool, which are never marked recalled. */
export interface SearchHit { memory: Memory; score: number; sure: boolean; replaced?: true; beyond?: true }

/** Replaced hits that follow recall's current ones, at most. */
const DEFAULT_REPLACED = 5;

type Ranking = { ranked: [string, number][]; ftsIds: Set<string>; sims: Map<string, number>; best: number };

/** How many in-range facts the time lane takes by meaning alone, beyond those already among the candidates. */
const TIME_BY_MEANING = 20;

/**
 * B10: one more ranked list in the fusion, with a vector rank's weight: the in-range facts among the fused candidates
 * and the in-range facts closest in meaning, ordered by similarity. A soft boost: nothing is hidden, and with no range
 * nothing changes.
 */
function timeLane(r: Ranking, live: { id: string; embedding: Float32Array }[], ids: ReadonlySet<string>, vector: Float32Array, floor: number): Ranking {
  const sim = new Map(live.filter((e) => ids.has(e.id)).map((e) => [e.id, cosine(vector, e.embedding)]));
  // A range holding most of the facts (a young brain asked about "this week") tells nothing apart: it would only
  // repeat the ranking by meaning. With strict dates the candidates are all in range already.
  if (sim.size === 0 || sim.size * 2 > live.length) return r;
  const inPool = r.ranked.slice(0, CANDIDATES).map(([id]) => id).filter((id) => sim.has(id));
  // By meaning, only facts the search's own floor would let in: the lane boosts matches, it never adds unrelated ones.
  const byMeaning = [...sim.entries()].filter(([, s]) => s >= floor).sort((a, b) => b[1] - a[1]).slice(0, TIME_BY_MEANING).map(([id]) => id);
  const lane = [...new Set([...inPool, ...byMeaning])].sort((a, b) => sim.get(b)! - sim.get(a)!);
  const scores = new Map(r.ranked);
  lane.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
  return { ...r, ranked: [...scores.entries()].sort((a, b) => b[1] - a[1]) };
}

/** Several rankings as one: scores added (each multiplied by its weight), keyword hits joined, each fact's best similarity; `best` is the first's. */
function merge(parts: { ranking: Ranking; weight: number }[]): Ranking {
  if (parts.length === 1) return parts[0]!.ranking;
  const scores = new Map<string, number>();
  const ftsIds = new Set<string>();
  const sims = new Map<string, number>();
  for (const { ranking: p, weight } of parts) {
    if (weight <= 0) continue;
    for (const [id, score] of p.ranked) scores.set(id, (scores.get(id) ?? 0) + score * weight);
    for (const id of p.ftsIds) ftsIds.add(id);
    for (const [id, sim] of p.sims) sims.set(id, Math.max(sims.get(id) ?? -Infinity, sim));
  }
  return { ranked: [...scores.entries()].sort((a, b) => b[1] - a[1]), ftsIds, sims, best: parts[0]!.ranking.best };
}

/**
 * Fuses vector and keyword ranks. `best` is the similarity the relative floor is measured from (default: the best
 * candidate here); returns every qualifying id with its score, best first.
 */
function rank(
  embeddings: { id: string; embedding: Float32Array }[],
  ftsRanked: string[],
  q: { vector: Float32Array; minSimilarity: number; window?: number; keywordWeight?: number },
  best?: number,
): Ranking {
  const vectorRanked = embeddings
    .map((e) => ({ id: e.id, sim: cosine(q.vector, e.embedding) }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, CANDIDATES);
  const ftsIds = new Set(ftsRanked);
  const sims = new Map(vectorRanked.map((v) => [v.id, v.sim]));
  const scores = new Map<string, number>();
  const add = (id: string, weight: number, r: number) => scores.set(id, (scores.get(id) ?? 0) + weight / (RRF_K + r));
  ftsRanked.forEach((id, i) => add(id, q.keywordWeight ?? KEYWORD_WEIGHT, i + 1));
  const from = best ?? vectorRanked[0]?.sim ?? 0;
  const floor = Math.max(q.minSimilarity, q.window === undefined ? -Infinity : from - q.window);
  vectorRanked.forEach((v, i) => {
    if (v.sim < floor && !ftsIds.has(v.id)) return;
    add(v.id, 1, i + 1);
  });
  return { ranked: [...scores.entries()].sort((a, b) => b[1] - a[1]), ftsIds, sims, best: vectorRanked[0]?.sim ?? 0 };
}

/**
 * With a `project`, memories of other projects are left out (those with no project are still compared). `exclude`:
 * ids never returned (the facts a save is replacing). Replaced facts are never compared.
 */
export function findSimilar(
  store: MemoryStore,
  vector: Float32Array,
  f: { kind?: Kind; project?: string | null; exclude?: ReadonlySet<string> },
  threshold: number,
): { memory: Memory; similarity: number }[] {
  const out: { memory: Memory; similarity: number }[] = [];
  for (const e of store.activeEmbeddings({ kind: f.kind })) {
    if (f.exclude?.has(e.id)) continue;
    const similarity = cosine(vector, e.embedding);
    if (similarity < threshold) continue;
    const memory = store.get(e.id);
    if (memory && (typeof f.project !== 'string' || memory.project === null || memory.project === f.project)) out.push({ memory, similarity });
  }
  return out.sort((a, b) => b.similarity - a.similarity);
}
