import { z } from 'zod';
import { comparePaired } from './app.js';
import { canonicalJson } from './fixture.js';
import { clientCount, hash } from './run.js';
import { median, p95, pairedVerdict, spread } from './stats.js';
import { LEGACY_SCHEMA, REPORT_SCHEMA, workloadNames, type FailureCode, type Observation, type Phases, type RecallBenchmarkReport, type Scores, type Workload } from './types.js';

const codes = [
  'incompatible', 'request-failed', 'unknown-id', 'forbidden-leak', 'stale-answer', 'missing-required',
  'lost-item', 'score-shape-changed', 'order-changed', 'flag-changed', 'page-order-changed', 'text-changed', 'side-effect-changed', 'tracing-changed-reply',
] as const satisfies readonly FailureCode[];
const number = z.number().nonnegative();
const count = number.int();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const ids = z.array(z.string());
const workload = z.enum(workloadNames);
const flags = z.object({
  weak: z.boolean(), timeRange: z.object({ from: z.string(), to: z.string(), source: z.enum(['question', 'given']) }).nullable(),
  fellBack: z.boolean(), nearestWins: z.boolean(), notSettled: z.boolean(), saveNudge: z.boolean(),
});
const reply = z.object({ rawScores: z.array(z.array(z.number())).optional(), factIds: ids, pageHits: ids, flags, textHash: digest });
const observation = reply.extend({
  bytes: count, notFound: ids,
  rows: z.array(z.object({
    id: z.string(), replacedBy: z.string().optional(), current: z.string().nullable().optional(),
    replacementDeleted: z.boolean().optional(), level: z.string().optional(), from: z.string().optional(),
    distance: count.optional(), inRange: z.boolean().optional(), newerStatus: z.string().optional(),
    replaces: ids.optional(), disagreesWith: ids.optional(), mayConflictWith: ids.optional(),
  })),
});
const rerankCache = z.object({ hits: count, misses: count }).optional();
const timing = z.object({
  memoryAfter: z.object({ rss: count, heapUsed: count, heapTotal: count, external: count }).optional(),
  rerankCache,
  samplesMs: z.array(number).nonempty(), medianMs: number.positive(), p95Ms: number.positive(),
  cpuMsPerRequest: number, throughputPerSec: number.positive(), failures: count,
  observations: z.array(z.union([
    reply.extend({ id: z.string(), forbiddenLeak: z.literal(true).optional() }), z.object({ id: z.string(), error: z.enum(['request-failed', 'unknown-id']) }),
  ])),
});
const identity = z.object({ sha: z.string(), dirty: z.boolean(), sourceHash: digest });
const reportSchema = z.object({
  schema: z.enum([LEGACY_SCHEMA, REPORT_SCHEMA]), runId: z.uuid().optional(), createdAt: z.iso.datetime(), quick: z.boolean(),
  harness: identity, app: identity, deps: z.object({ lockHash: digest }),
  host: z.object({ platform: z.string(), arch: z.string(), cpuModel: z.string(), cores: count, memoryBytes: count, node: z.string() }),
  threads: z.object({ modelThreads: count.nullable(), sessionOptions: z.record(z.string(), z.unknown()) }),
  models: z.object({
    kind: z.enum(['real', 'fake']),
    embedder: z.object({ id: z.string(), files: z.record(z.string(), digest) }),
    reranker: z.object({ id: z.string(), files: z.record(z.string(), digest) }),
  }),
  fixture: z.object({ seed: count, hash: digest, facts: count, projects: count, pages: count, sections: count }),
  workloads: z.record(workload, z.object({ requests: count.positive(), clients: count.positive(), caseIdsHash: digest })),
  cold: z.object({ startMs: number, modelLoadMs: number, firstRequestMs: number }),
  build: z.object({ elapsedMs: number, cacheHits: count, cacheMisses: count, cacheVerified: count.max(24) }),
  timings: z.record(workload, timing),
  memory: z.object({ peakRssBytes: count.positive(), timedPeakRssBytes: count.positive() }),
  phases: z.record(workload, z.object({
    rerankCache,
    embedMs: number, retrieveMs: number, rerankMs: number, pagesMs: number, respondMs: number,
    paddingEstimate: z.object({ batches: count, realTokens: count, paddedTokens: count, wastePct: number.max(100) }),
  })),
  correctness: z.object({
    cases: z.array(z.object({
      id: z.string().min(1), workload, observation: observation.nullable(), rank: count.positive().nullable(),
      coverage: number.max(1), missing: ids,
      score: z.object({ ids, scores: z.array(z.number()), bestScore: z.number().nullable(), weak: z.boolean() }).nullable(),
      checks: z.array(z.object({ code: z.enum(codes), ok: z.boolean(), detail: z.string() })),
    })).nonempty(),
    caseIdsHash: digest, sideEffects: z.object({ recalledHash: digest }),
    tracingChangedReplies: ids, tracingFailedRequests: ids,
  }),
});

const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

export function readReport(value: unknown): RecallBenchmarkReport {
  const validated = reportSchema.safeParse(value);
  if (!validated.success) throw new Error(`Invalid report field ${validated.error.issues[0].path.join('.') || 'root'}`);
  const report: RecallBenchmarkReport = validated.data;
  const cases = report.correctness.cases;
  if (report.schema === REPORT_SCHEMA) {
    if (!report.runId) throw new Error('Missing run ID');
    const replies = [...cases.map((c) => c.observation), ...workloadNames.flatMap((n) => report.timings[n].observations)];
    if (replies.some((o) => o && !('error' in o) && !o.rawScores)) throw new Error('Missing raw reranker scores');
  }
  const caseIds = cases.map((c) => c.id).sort();
  if (new Set(caseIds).size !== cases.length || hash(caseIds) !== report.correctness.caseIdsHash) {
    throw new Error('Missing, duplicate or stale correctness cases');
  }
  for (const c of cases) {
    if (c.score && c.score.ids.length !== c.score.scores.length) throw new Error(`Incomplete scores for case ${c.id}`);
    if (!c.observation && !c.checks.some((check) => !check.ok)) throw new Error(`Missing observation for case ${c.id}`);
  }
  const timedIds = new Set<string>();
  for (const name of workloadNames) {
    const { requests, clients, caseIdsHash } = report.workloads[name];
    const { samplesMs, observations, failures, medianMs, p95Ms } = report.timings[name];
    const requestIds = observations.map((o) => o.id);
    if (requests !== samplesMs.length || requests !== observations.length || clients !== clientCount(name)
      || requestIds.some((id, i) => id !== `${name}:${i + 1}`) || hash(requestIds) !== caseIdsHash
      || observations.filter((o) => 'error' in o).length !== failures || median(samplesMs) !== medianMs || p95(samplesMs) !== p95Ms) {
      throw new Error(`Incomplete or inconsistent ${name} workload`);
    }
    for (const id of requestIds.slice(0, 50)) timedIds.add(id);
  }
  for (const id of [...report.correctness.tracingChangedReplies, ...report.correctness.tracingFailedRequests]) {
    if (!timedIds.has(id)) throw new Error(`Unknown traced request ${id}`);
  }
  return report;
}

interface Issue { code: FailureCode; id: string; detail: string; round: number }
interface Warning { code: 'score-drift' | 'uncertain-regression' | 'legacy-report' | 'rss-limit' | 'threads-differ'; detail: string; id?: string; difference?: number }
interface Speed { latency: ReturnType<typeof pairedVerdict>; p95Regressed: boolean; cpuRegressed: boolean }
type MetricPair = [base: number, candidate: number];
interface WorkloadSummary {
  medianMs: MetricPair;
  p95Ms: MetricPair;
  cpuMsPerRequest: MetricPair;
  basePhases: Omit<Phases, 'paddingEstimate'> & { paddingWasteEstimatePct: number };
  candidatePhases: WorkloadSummary['basePhases'];
}
interface MeasurementSummary {
  workloads: Record<Workload, WorkloadSummary>;
  timedPeakRssBytes: MetricPair;
}
export interface CompareOptions { target?: Workload; rssLimitMb?: number; allowThreadsDiffer?: boolean }
export interface Comparison {
  target: Workload;
  exitCode: 0 | 1 | 2 | 3 | 4;
  decision: 'accept' | 'reject' | 'no-change' | 'inconclusive';
  failures: Issue[];
  baselineMisses: Issue[];
  warnings: Warning[];
  speed: Record<Workload, Speed> | null;
  measurements: MeasurementSummary | null;
  regressions: string[];
}

interface Round { base: RecallBenchmarkReport; candidate: RecallBenchmarkReport }
type Fail = (code: FailureCode, id: string, detail: string) => void;

function replyParity(before: Pick<Observation, 'factIds' | 'pageHits' | 'flags' | 'textHash'>, after: typeof before, id: string, fail: Fail) {
  const missing = before.factIds.filter((fact) => !after.factIds.includes(fact));
  if (missing.length) fail('lost-item', id, missing.join(','));
  else if (!equal(before.factIds, after.factIds)) fail('order-changed', id, 'fact IDs');
  if (!equal(before.pageHits, after.pageHits)) fail('page-order-changed', id, 'page hits');
  if (!equal(before.flags, after.flags)) fail('flag-changed', id, 'reply flags');
  if (before.textHash !== after.textHash) fail('text-changed', id, 'reply hash');
}

function scoreParity(before: Scores | null, after: Scores | null, id: string, fail: Fail): number {
  if (!before || !after) {
    if (before !== after) fail('flag-changed', id, 'diagnostic presence');
    return 0;
  }
  if (!equal(before.ids, after.ids)) fail('order-changed', id, 'diagnostic candidate IDs');
  if (before.weak !== after.weak || (before.bestScore === null) !== (after.bestScore === null)) {
    fail('flag-changed', id, 'diagnostic confidence');
  }
  const scores = new Map(before.ids.map((fact, i) => [fact, before.scores[i]]));
  let max = before.bestScore !== null && after.bestScore !== null ? Math.abs(before.bestScore - after.bestScore) : 0;
  for (const [i, fact] of after.ids.entries()) {
    const old = scores.get(fact);
    if (old !== undefined) max = Math.max(max, Math.abs(old - after.scores[i]));
  }
  return max;
}

function regressed(base: number[], candidate: number[], uncertain: () => void): boolean {
  if (base.length < 3) return false;
  if (median(base) === 0) return median(candidate) > 0;
  const ratios = candidate.map((value, i) => base[i] === 0 ? (value === 0 ? 1 : Number.MAX_VALUE) : value / base[i]);
  const ratio = median(ratios);
  const noise = Math.max(spread(base), spread(candidate));
  if (ratio <= 1.1) return false;
  // Variation in the size of a loss must not hide a loss in every pair.
  if (ratios.every((r) => r > 1.1) || ratio - 1 > 2 * noise) return true;
  uncertain();
  return false;
}

export function compare(base: unknown, candidate: unknown, options?: CompareOptions) {
  return compareRounds([{ base, candidate }], options);
}

export function compareRounds(input: { base: unknown; candidate: unknown }[], { target = 'unique', rssLimitMb, allowThreadsDiffer = false }: CompareOptions = {}): Comparison {
  const result: Comparison = { target, exitCode: 0, decision: 'no-change', failures: [], baselineMisses: [], warnings: [], speed: null, measurements: null, regressions: [] };
  const rounds: Round[] = [];
  let round = 0;
  try {
    if (input.length === 0) throw new Error('Missing paired rounds');
    for (const pair of input) {
      round++;
      const base = readReport(pair.base);
      const candidate = readReport(pair.candidate);
      const first = rounds[0];
      for (const key of ['schema', 'quick', 'deps', 'fixture', 'models', 'host', 'workloads'] as const) {
        if (!equal(base[key], candidate[key]) || (first && !equal(base[key], first.base[key]))) throw new Error(`Mismatched ${key}`);
      }
      if (first && (!equal(base.threads, first.base.threads) || !equal(candidate.threads, first.candidate.threads))) {
        throw new Error('Threads changed between rounds');
      }
      if (!equal(base.threads, candidate.threads)) {
        if (!allowThreadsDiffer) throw new Error('Mismatched threads');
        if (!first) result.warnings.push({ code: 'threads-differ', detail: 'Base and candidate thread settings differ' });
      }
      if (base.harness.sourceHash !== candidate.harness.sourceHash
        || (first && base.harness.sourceHash !== first.base.harness.sourceHash)) throw new Error('Mismatched harness');
      if (first && (base.app.sourceHash !== first.base.app.sourceHash
        || candidate.app.sourceHash !== first.candidate.app.sourceHash)) throw new Error('App source changed between rounds');
      const caseKey = (r: RecallBenchmarkReport) => r.correctness.cases.map((c) => `${c.workload}/${c.id}`).sort();
      if (!equal(caseKey(base), caseKey(candidate)) || (first && !equal(caseKey(base), caseKey(first.base)))) {
        throw new Error('Mismatched correctness cases');
      }
      rounds.push({ base, candidate });
    }
    const seen = new Set<string>();
    for (const [i, pair] of rounds.entries()) {
      for (const report of [pair.base, pair.candidate]) {
        const id = report.schema === LEGACY_SCHEMA ? report.createdAt : report.runId!;
        if (seen.has(id) && rounds.length > 1) {
          round = i + 1;
          throw new Error('Duplicate run in paired comparison');
        }
        seen.add(id);
      }
    }
    if (rounds[0].base.schema === LEGACY_SCHEMA) {
      result.warnings.push({ code: 'legacy-report', detail: 'v1 lacks per-request writes and raw scores. Concurrent phases were traced serially.' });
    }
  } catch (error) {
    result.failures.push({ code: 'incompatible', id: 'report', detail: (error as Error).message, round });
    return { ...result, exitCode: 2, decision: 'reject' };
  }

  let maxDrift: Warning | undefined;
  const checkRaw = (before: Observation['rawScores'], after: Observation['rawScores'], id: string, fail: Fail) => {
    if (!before || !after) return; // v1
    if (before.length !== after.length || before.some((v, i) => v.length !== after[i].length)) {
      fail('score-shape-changed', id, 'reranker calls or candidate counts changed');
      return;
    }
    for (const [call, vector] of before.entries()) {
      for (const [index, score] of vector.entries()) {
        const difference = Math.abs(score - after[call][index]);
        if (difference > (maxDrift?.difference ?? 0)) {
          maxDrift = { code: 'score-drift', detail: `Raw reranker call ${call + 1}, candidate ${index + 1}`, id, difference };
        }
      }
    }
  };
  for (const [i, { base, candidate }] of rounds.entries()) {
    const fail: Fail = (code, id, detail) => result.failures.push({ code, id, detail, round: i + 1 });
    for (const cutoff of [1, 3]) {
      const { lost } = comparePaired(base.correctness.cases, candidate.correctness.cases, cutoff);
      for (const id of lost) fail('lost-item', id, `expected answer dropped out of top ${cutoff}`);
    }
    const baseCases = new Map(base.correctness.cases.map((c) => [c.id, c]));
    for (const next of candidate.correctness.cases) {
      const prev = baseCases.get(next.id)!;
      for (const check of prev.checks) {
        if (!check.ok && check.code === 'missing-required') {
          result.baselineMisses.push({ code: check.code, id: prev.id, detail: check.detail, round: i + 1 });
        } else if (!check.ok) {
          fail(check.code, prev.id, `base ${check.detail}`);
        }
      }
      for (const [index, check] of next.checks.entries()) {
        const old = prev.checks[index];
        if (!check.ok && (check.code !== 'missing-required' || old?.code !== check.code || old.ok)) fail(check.code, next.id, check.detail);
      }
      if (prev.observation && next.observation) {
        replyParity(prev.observation, next.observation, next.id, fail);
        checkRaw(prev.observation.rawScores, next.observation.rawScores, next.id, fail);
        if (!equal(prev.observation.rows, next.observation.rows) || !equal(prev.observation.notFound, next.observation.notFound)
          || prev.observation.bytes !== next.observation.bytes) fail('text-changed', next.id, 'reply metadata');
      }
      const drift = scoreParity(prev.score, next.score, next.id, fail);
      if (drift > (maxDrift?.difference ?? 0)) maxDrift = { code: 'score-drift', detail: 'Largest absolute score difference', id: next.id, difference: drift };
    }
    for (const side of ['base', 'candidate'] as const) {
      const report = side === 'base' ? base : candidate;
      for (const id of report.correctness.tracingChangedReplies) fail('tracing-changed-reply', id, side);
      for (const id of report.correctness.tracingFailedRequests) fail('request-failed', id, `${side} trace`);
    }
    for (const name of workloadNames) {
      for (const [index, before] of base.timings[name].observations.entries()) {
        const after = candidate.timings[name].observations[index];
        if ('error' in before) fail(before.error, before.id, 'base');
        if ('error' in after) fail(after.error, after.id, 'candidate');
        if ('forbiddenLeak' in before) fail('forbidden-leak', before.id, 'base timed reply');
        if ('forbiddenLeak' in after) fail('forbidden-leak', after.id, 'candidate timed reply');
        if (!('error' in before) && !('error' in after)) {
          replyParity(before, after, before.id, fail);
          checkRaw(before.rawScores, after.rawScores, before.id, fail);
        }
      }
    }
    if (!equal(base.correctness.sideEffects, candidate.correctness.sideEffects)) fail('side-effect-changed', 'recalled', 'recall marks hash');
  }
  if (maxDrift) result.warnings.push(maxDrift);
  const values = (metric: (r: RecallBenchmarkReport) => number): [number[], number[]] => [
    rounds.map(({ base }) => metric(base)), rounds.map(({ candidate }) => metric(candidate)),
  ];
  const rss = values((r) => r.memory.timedPeakRssBytes);
  const workloads = {} as MeasurementSummary['workloads'];
  for (const name of workloadNames) {
    const timing = (key: 'medianMs' | 'p95Ms' | 'cpuMsPerRequest'): MetricPair => {
      const [base, candidate] = values((r) => r.timings[name][key]);
      return [median(base), median(candidate)];
    };
    const phases = (side: keyof Round) => {
      const phase = (key: keyof Omit<Phases, 'paddingEstimate'>) => median(rounds.map((pair) => pair[side].phases[name][key]));
      return {
        embedMs: phase('embedMs'), retrieveMs: phase('retrieveMs'), rerankMs: phase('rerankMs'),
        pagesMs: phase('pagesMs'), respondMs: phase('respondMs'),
        paddingWasteEstimatePct: median(rounds.map((pair) => pair[side].phases[name].paddingEstimate.wastePct)),
      };
    };
    workloads[name] = {
      medianMs: timing('medianMs'), p95Ms: timing('p95Ms'), cpuMsPerRequest: timing('cpuMsPerRequest'),
      basePhases: phases('base'), candidatePhases: phases('candidate'),
    };
  }
  result.measurements = { workloads, timedPeakRssBytes: [Math.max(...rss[0]), Math.max(...rss[1])] };
  const peak = Math.max(...result.measurements.timedPeakRssBytes);
  if (rssLimitMb !== undefined && peak > rssLimitMb * 1024 ** 2) result.warnings.push({ code: 'rss-limit', detail: `Timed peak RSS ${(peak / 1024 ** 2).toFixed(1)} MiB exceeds ${rssLimitMb} MiB` });
  if (result.failures.length) {
    result.exitCode = 1;
    result.decision = 'reject';
  }
  const { models, quick } = rounds[0].base;
  if (models.kind === 'fake' || quick) {
    if (result.failures.length || (models.kind === 'fake' && rounds.length >= 3)) return result;
    return { ...result, exitCode: 4, decision: 'inconclusive' };
  }

  const uncertain = (metric: string) => result.warnings.push({
    code: 'uncertain-regression', detail: `${metric} exceeds its threshold but the rounds are noisy`,
  });
  result.speed = {} as Record<Workload, Speed>;
  for (const name of workloadNames) {
    const latency = pairedVerdict(...values((r) => r.timings[name].medianMs));
    const p95Regressed = regressed(...values((r) => r.timings[name].p95Ms), () => uncertain(`${name}:p95`));
    const cpuRegressed = regressed(...values((r) => r.timings[name].cpuMsPerRequest), () => uncertain(`${name}:cpu`));
    if (latency.verdict === 'slower') result.regressions.push(`${name}:median`);
    else if (rounds.length >= 3 && median(latency.ratios) >= 1.05) uncertain(`${name}:median`);
    if (p95Regressed) result.regressions.push(`${name}:p95`);
    if (cpuRegressed) result.regressions.push(`${name}:cpu`);
    result.speed[name] = { latency, p95Regressed, cpuRegressed };
  }
  if (regressed(...rss, () => uncertain('peak-rss'))) result.regressions.push('peak-rss');
  if (result.failures.length) return result;
  if (result.regressions.length) return { ...result, exitCode: 3, decision: 'reject' };
  if (maxDrift || result.warnings.some((w) => w.code === 'uncertain-regression')) {
    return { ...result, exitCode: 4, decision: 'inconclusive' };
  }
  if (result.speed[target].latency.verdict === 'faster') result.decision = 'accept';
  else if (result.speed[target].latency.verdict === 'same') result.decision = 'no-change';
  else return { ...result, exitCode: 4, decision: 'inconclusive' };
  return result;
}
