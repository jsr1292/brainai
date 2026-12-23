import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppOptions, BenchApp, BenchClient, BenchPass } from './app.js';
import { checkExpected, limitedConcurrentClient, makeCases, makePreparation, makeWorkloads, type Expectation, type RecallCase, type TimingRequest } from './cases.js';
import { canonicalJson, fixtureHash, makeFixture } from './fixture.js';
import { createObserver } from './observe.js';
import { median, p95 } from './stats.js';
import {
  REPORT_SCHEMA, workloadNames, type Check, type Models, type Observation, type PaddingEstimate,
  type Phases, type RecallBenchmarkReport, type TimedObservation, type Timing, type Workload,
} from './types.js';

export const DEFAULT_RESULTS = 'bench-results/recall';
export const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export const clientCount = (workload: Workload) => workload === 'concurrent' ? 4 : 1;

type Revision = Omit<RecallBenchmarkReport['app'], 'sourceHash'>;
type Result = RecallBenchmarkReport['correctness']['cases'][number];
export interface RunOptions extends Pick<AppOptions, 'wrapEmbedderForTest' | 'wrapRerankerForTest'> {
  quick?: boolean;
  models?: Models['kind'];
  modelDir?: string;
  embedModel?: string;
  facts?: number;
  seed?: number;
  label?: string;
  resultsDir?: string;
  cacheDir?: string;
  tempParent?: string;
  harness?: Revision;
  app?: Revision;
  onError?: (id: string, error: unknown) => void;
  clock?: () => number;
  reportRealModelsForTest?: boolean;
  wrapAppForTest?: (app: BenchApp) => BenchApp;
}

export function gitRevision(dir = process.cwd()): Revision {
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  return { sha: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain') !== '' };
}

const harnessDir = 'src/bench/recall';
const harnessScript = 'src/scripts/benchRecall.ts';
const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));

export function lockHash(root: string) {
  return createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).digest('hex');
}

function sourceHashes(root: string) {
  const app: [string, string][] = [];
  const harness: [string, string][] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) visit(file);
      else {
        const isHarness = file.startsWith(harnessDir + '/') || file === harnessScript;
        if (isHarness && file.endsWith('.test.ts')) continue;
        const digest = createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
        (isHarness ? harness : app).push([file, digest]);
      }
    }
  };
  visit('src');
  return { app: hash(app), harness: hash(harness) };
}

export function reportPath(dir: string, label: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(label)) throw new Error('Invalid report label');
  return resolve(dir, `${label}.json`);
}

export function writeReport(path: string, value: unknown): void {
  mkdirSync(resolve(path, '..'), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function failureCode(error: unknown) {
  return error instanceof Error && error.message.startsWith('unknown-id:') ? 'unknown-id' : 'request-failed';
}

function forbiddenIds(observation: Observation, forbid?: Expectation['forbid']) {
  return [...observation.factIds, ...observation.listed ?? [], ...observation.pageHits].filter((id) => forbid?.ids?.includes(id));
}

function compact({ id, forbid }: TimingRequest, text: string, observe: ReturnType<typeof createObserver>): TimedObservation {
  const observation = observe(text);
  const { factIds, pageHits, flags, textHash } = observation;
  const leak = forbid && (forbiddenIds(observation, forbid).length > 0 || forbid.markers?.some((marker) => text.includes(marker)));
  return { id, factIds, pageHits, flags, textHash, ...(leak && { forbiddenLeak: true }) };
}

async function usingClients<T>(pass: BenchPass, workload: Workload, fn: (clients: BenchClient[]) => Promise<T>): Promise<T> {
  const clients: BenchClient[] = [];
  try {
    for (let i = 0; i < clientCount(workload); i++) {
      clients.push(await pass.connect(workload === 'concurrent' && i === limitedConcurrentClient ? { access: 'projects' } : undefined));
    }
    return await fn(clients);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
  }
}

async function measure(app: BenchApp, workload: Workload, work: TimingRequest[], rss: () => void, clock: () => number, onError?: RunOptions['onError']): Promise<Timing> {
  const observe = createObserver(app.idMap);
  const samplesMs: number[] = [];
  const replies: ({ text: string; rawScores: number[][] } | { error: unknown })[] = [];
  const count = clientCount(workload);
  let failures = 0;
  let wallMs = 0;
  let cpuMs = 0;
  await usingClients(app, workload, async (clients) => {
    const startCpu = process.cpuUsage();
    const start = clock();
    // Each client processes its share in order. Report entries always follow fixture order.
    await Promise.all(clients.map(async (client, clientIndex) => {
      for (let i = clientIndex; i < work.length; i += count) {
        const { args } = work[i];
        const at = clock();
        try {
          const rawScores: number[][] = [];
          replies[i] = { text: await client.recall(args, { requireRerank: workload === 'mixed-length', rawScores }), rawScores };
        } catch (error) {
          replies[i] = { error };
        } finally {
          samplesMs[i] = clock() - at;
        }
        rss();
      }
    }));
    wallMs = clock() - start;
    const { user, system } = process.cpuUsage(startCpu);
    cpuMs = (user + system) / 1000;
  });
  const { rss: resident, heapUsed, heapTotal, external } = process.memoryUsage();
  const observations = replies.map<TimedObservation>((reply, i) => {
    const { id } = work[i];
    try {
      if ('error' in reply) throw reply.error;
      return { ...compact(work[i], reply.text, observe), rawScores: reply.rawScores };
    } catch (error) {
      failures++;
      onError?.(id, error);
      return { id, error: failureCode(error) };
    }
  });
  return {
    memoryAfter: { rss: resident, heapUsed, heapTotal, external },
    samplesMs, observations, medianMs: median(samplesMs), p95Ms: p95(samplesMs), failures,
    throughputPerSec: work.length * 1000 / wallMs, cpuMsPerRequest: cpuMs / work.length,
  };
}

function checkReply(expect: Expectation, text: string, observed: Observation, edited: boolean) {
  const checks: Check[] = [];
  const requiredCode = edited ? 'stale-answer' : 'missing-required';
  const check = (ok: boolean, detail: string, code: Check['code'] = requiredCode) => checks.push({ code, ok, detail });
  const { rank, coverage, missing } = checkExpected(observed.factIds, expect);
  if (expect.expect) check(rank !== null && rank <= (expect.expectTop ?? Infinity), `rank=${rank ?? 0} expected=${expect.expect.join(',')}`);
  for (const id of expect.expectAll ?? []) check(!missing.includes(id), `required=${id}`);
  for (const id of expect.expectPageHits ?? []) check(observed.pageHits.includes(id), `page=${id}`);
  for (const id of expect.expectNotFound ?? []) check(observed.notFound.includes(id), `not-found=${id}`);
  for (const id of expect.expectReplaced ?? []) check(observed.rows.some((row) => row.id === id && row.replacedBy !== undefined), `replaced=${id}`);
  for (const id of expect.expectInRange ?? []) check(observed.rows.some((row) => row.id === id && row.inRange), `in-range=${id}`);
  if (expect.expectOrder) {
    const order = observed.factIds.filter((id) => expect.expectOrder!.includes(id));
    check(canonicalJson(order) === canonicalJson(expect.expectOrder), `order=${order.join(',')}`);
  }
  if (expect.expectFirst) {
    const first = observed.factIds.slice(0, expect.expectFirst.length);
    check(canonicalJson([...first].sort()) === canonicalJson([...expect.expectFirst].sort()), `first=${first.join(',')}`);
  }
  for (const [flag, expected] of Object.entries(expect.expectFlag ?? {})) {
    check(Boolean(observed.flags[flag as keyof Observation['flags']]) === expected, `flag=${flag} expected=${Number(expected)}`);
  }
  const count = observed.factIds.length;
  if (expect.expectCount !== undefined) check(count === expect.expectCount, `count=${count} expected=${expect.expectCount}`);
  if (expect.expectBudget) {
    check(count < expect.expectBudget.shorterThan && count > (expect.expectBudget.moreThan ?? 0), `budget-count=${count}`);
  }
  for (const [i, marker] of (expect.expectMarkers ?? []).entries()) {
    check(text.includes(marker), `required-marker=${i + 1}`);
  }
  const forbidden = forbiddenIds(observed, expect.forbid);
  if (expect.forbid?.ids) {
    check(forbidden.length === 0, `forbidden-ids=${forbidden.join(',')}`, edited ? 'stale-answer' : 'forbidden-leak');
  }
  for (const [i, marker] of (expect.forbid?.markers ?? []).entries()) {
    check(!text.includes(marker), `forbidden-marker=${i + 1}`, edited ? 'stale-answer' : 'forbidden-leak');
  }
  return { rank, coverage, missing, checks };
}

function stages(c: RecallCase) {
  return [c, ...(c.changes ?? [])].map((stage, i) => ({ stage, id: i === 0 ? c.id : `${c.id}:${i}` }));
}

async function visitCases(
  app: BenchApp,
  cases: RecallCase[],
  visit: (c: RecallCase, pass: BenchPass, client: BenchClient) => Promise<void>,
): Promise<string[]> {
  const marks: string[] = [];
  const main = await app.cleanCopy();
  try {
    const full = await main.connect();
    const limited = await main.connect({ access: 'projects' });
    for (const c of cases) {
      const pass = c.changes ? await app.cleanCopy() : main;
      try {
        const client = c.changes ? await pass.connect({ access: c.access }) : c.access === 'projects' ? limited : full;
        await visit(c, pass, client);
        if (c.changes) marks.push(hash(pass.recallMarks()));
      } finally {
        if (c.changes) await pass.close();
      }
    }
    marks.push(hash(main.recallMarks()));
    return marks;
  } finally {
    await main.close();
  }
}

async function correctness(app: BenchApp, cases: RecallCase[], timingMarks: string, onError?: RunOptions['onError']) {
  const results = new Map<string, Result>();
  const marks = await visitCases(app, cases, async (c, pass, client) => {
    const observe = createObserver(pass.idMap);
    for (const { id, stage } of stages(c)) {
      const result: Result = {
        id, workload: c.workload, observation: null, score: null, rank: null, coverage: 0, missing: [], checks: [],
      };
      results.set(id, result);
      try {
        if ('action' in stage) await pass.apply(stage.action, client);
        const rawScores: number[][] = [];
        const text = await client.recall(c.args, { requireRerank: c.requiresRerank, rawScores });
        result.observation = { ...observe(text), rawScores };
        Object.assign(result, checkReply(stage, text, result.observation, 'action' in stage));
      } catch (error) {
        onError?.(id, error);
        result.checks.push({ code: failureCode(error), ok: false, detail: 'recall' });
      }
    }
  });
  await visitCases(app, cases, async (c, pass, client) => {
    for (const { id, stage } of stages(c)) {
      const result = results.get(id)!;
      try {
        if ('action' in stage) await pass.apply(stage.action, client);
        if (!c.args.query) continue;
        // A freshness grant stage supplies the currently active project list.
        const projects = 'action' in stage && stage.action.kind === 'grant' ? stage.action.projects : undefined;
        const opts = { access: c.access, projects, requireRerank: c.requiresRerank };
        result.score = await pass.diagnose(c.args, opts);
        if (stage.withoutAlt) {
          const { ids } = await pass.diagnose({ ...c.args, alt_queries: undefined }, { access: c.access });
          result.checks.push({
            code: 'missing-required', ok: !ids.some((fact) => stage.withoutAlt!.includes(fact)),
            detail: `alternate-only=${stage.withoutAlt.join(',')}`,
          });
        }
      } catch (error) {
        onError?.(id, error);
        result.checks.push({ code: failureCode(error), ok: false, detail: 'diagnostic' });
      }
    }
  });
  return { cases: [...results.values()], caseIdsHash: hash([...results.keys()].sort()), sideEffects: { recalledHash: hash([timingMarks, ...marks]) } };
}

async function traceWorkload(app: BenchApp, name: Workload, work: TimingRequest[], timing: Timing, onError?: RunOptions['onError']) {
  const copy = await app.cleanCopy({ trace: true });
  const measurements: Phases[] = [];
  const changed: string[] = [];
  const failed: string[] = [];
  const observe = createObserver(copy.idMap);
  const sample = work.slice(0, 50);
  const replies: (Awaited<ReturnType<BenchClient['traceRecall']>> | undefined)[] = [];
  try {
    await usingClients(copy, name, async (clients) => {
      await Promise.all(clients.map(async (client, index) => {
        for (let i = index; i < sample.length; i += clients.length) {
          try {
            replies[i] = await client.traceRecall(sample[i].args, { requireRerank: name === 'mixed-length' });
          } catch (error) {
            onError?.(sample[i].id, error);
          }
        }
      }));
    });
    // Analyze in request order after all clients finish. Only visible replies
    // are compared here. Raw scores are compared between revisions separately.
    for (const [i, req] of sample.entries()) {
      const reply = replies[i];
      if (!reply) { failed.push(req.id); continue; }
      try {
        const timed = timing.observations[i];
        const actual = compact(req, reply.text, observe);
        if ('error' in timed || canonicalJson(actual) !== canonicalJson({ ...timed, rawScores: undefined })) changed.push(req.id);
        measurements.push(reply.phases);
      } catch (error) {
        onError?.(req.id, error);
        failed.push(req.id);
      }
    }
  } finally {
    await copy.close();
  }
  const paddingEstimate: PaddingEstimate = { batches: 0, realTokens: 0, paddedTokens: 0, wastePct: 0 };
  for (const values of measurements) {
    paddingEstimate.batches += values.paddingEstimate.batches;
    paddingEstimate.realTokens += values.paddingEstimate.realTokens;
    paddingEstimate.paddedTokens += values.paddingEstimate.paddedTokens;
  }
  if (paddingEstimate.paddedTokens > 0) paddingEstimate.wastePct = 100 * (1 - paddingEstimate.realTokens / paddingEstimate.paddedTokens);
  const phase = (key: Exclude<keyof Phases, 'paddingEstimate'>) => measurements.length ? median(measurements.map((p) => p[key])) : 0;
  return {
    changed, failed,
    phases: { embedMs: phase('embedMs'), retrieveMs: phase('retrieveMs'), rerankMs: phase('rerankMs'), pagesMs: phase('pagesMs'), respondMs: phase('respondMs'), paddingEstimate },
  };
}

async function openFixture(opts: RunOptions, spec = makeFixture({ seed: opts.seed, facts: opts.facts })) {
  const { openBenchApp } = await import('./app.js');
  return openBenchApp({
    spec, dir: opts.tempParent, models: opts.models, modelDir: opts.modelDir, embedModel: opts.embedModel,
    wrapEmbedderForTest: opts.wrapEmbedderForTest, wrapRerankerForTest: opts.wrapRerankerForTest,
    cacheDir: opts.cacheDir ?? join(opts.resultsDir ?? DEFAULT_RESULTS, 'cache'),
  });
}

export async function primeBenchmark(opts: RunOptions) {
  const app = await openFixture(opts);
  try {
    return { hits: app.cache.hits, misses: app.cache.misses, verified: app.cache.verified };
  } finally {
    await app.close();
  }
}

export async function runBenchmark(opts: RunOptions = {}) {
  const clock = opts.clock ?? (() => performance.now());
  const createdAt = new Date().toISOString();
  const quick = opts.quick ?? false;
  const resultsDir = opts.resultsDir ?? DEFAULT_RESULTS;
  const path = reportPath(resultsDir, opts.label ?? createdAt.replaceAll(':', '-'));
  const appRevision = opts.app ?? gitRevision(sourceRoot);
  const sources = sourceHashes(sourceRoot);
  const harness = { ...(opts.harness ?? appRevision), sourceHash: sources.harness };
  const spec = makeFixture({ seed: opts.seed, facts: opts.facts });
  const cases = makeCases(spec);
  const workloads = makeWorkloads(spec, quick ? 30 : 200);
  const startMs = process.uptime() * 1000;
  const opened = await openFixture(opts, spec);
  let timedPeakRssBytes = 0;
  const sampleTimedRss = () => { timedPeakRssBytes = Math.max(timedPeakRssBytes, process.memoryUsage.rss()); };
  try {
    const app = opts.wrapAppForTest?.(opened) ?? opened;
    const { cold, warmup } = makePreparation(spec);
    const firstRequestMs = await usingClients(app, 'unique', async ([client]) => {
      const at = clock();
      await client.recall(cold, { requireRerank: true });
      const elapsed = clock() - at;
      for (const args of warmup) await client.recall(args);
      return elapsed;
    });
    const timings = {} as RecallBenchmarkReport['timings'];
    // Match each trace's initial cache state. Keep intra-workload reuse, including repeats.
    for (const name of workloadNames) {
      app.batchCache?.reset();
      timings[name] = await measure(app, name, workloads[name], sampleTimedRss, clock, opts.onError);
      if (app.batchCache) timings[name].rerankCache = app.batchCache.stats();
    }
    app.batchCache?.reset();
    const checks = await correctness(app, cases, hash(app.recallMarks()), opts.onError);
    const phases = {} as RecallBenchmarkReport['phases'];
    const tracingChangedReplies: string[] = [];
    const tracingFailedRequests: string[] = [];
    for (const name of workloadNames) {
      app.batchCache?.reset();
      const traced = await traceWorkload(app, name, workloads[name], timings[name], opts.onError);
      phases[name] = traced.phases;
      if (app.batchCache) phases[name].rerankCache = app.batchCache.stats();
      tracingChangedReplies.push(...traced.changed);
      tracingFailedRequests.push(...traced.failed);
    }
    const peakRssBytes = Math.max(timedPeakRssBytes, process.resourceUsage().maxRSS * 1024);
    const cpu = cpus();
    const report: RecallBenchmarkReport = {
      schema: REPORT_SCHEMA, runId: randomUUID(), createdAt, quick, harness, app: { ...appRevision, sourceHash: sources.app },
      deps: { lockHash: lockHash(sourceRoot) },
      host: { platform: platform(), arch: arch(), cpuModel: cpu[0]?.model ?? 'unknown', cores: cpu.length, memoryBytes: totalmem(), node: process.version },
      threads: app.threads,
      models: opts.reportRealModelsForTest && opts.wrapRerankerForTest && app.models.kind === 'fake'
        ? { ...app.models, kind: 'real' } : app.models,
      fixture: { seed: spec.seed, hash: fixtureHash(spec), facts: spec.facts.length, projects: spec.projects.length, pages: spec.pages.length, sections: spec.pages.reduce((sum, p) => sum + p.sections.length, 0) },
      workloads: Object.fromEntries(workloadNames.map((name) => [name, {
        requests: workloads[name].length, clients: clientCount(name), caseIdsHash: hash(workloads[name].map((r) => r.id)),
      }])) as RecallBenchmarkReport['workloads'],
      cold: { startMs, modelLoadMs: app.modelLoadMs, firstRequestMs },
      build: { elapsedMs: app.buildMs, cacheHits: app.cache.hits, cacheMisses: app.cache.misses, cacheVerified: app.cache.verified },
      timings, memory: { peakRssBytes, timedPeakRssBytes }, phases, correctness: { ...checks, tracingChangedReplies, tracingFailedRequests },
    };
    writeReport(path, report);
    const failed = workloadNames.some((name) => timings[name].failures > 0
      || timings[name].observations.some((o) => 'forbiddenLeak' in o)) || tracingChangedReplies.length > 0
      || tracingFailedRequests.length > 0 || checks.cases.some((c) => c.checks.some((check) => !check.ok));
    return { report, path, exitCode: failed ? 1 : 0 };
  } finally {
    await opened.close();
  }
}
