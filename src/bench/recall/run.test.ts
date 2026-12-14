import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { oneAtATime, scoreCache } from '../../memory/reranker.js';
import { makeCases } from './cases.js';
import { compare, readReport } from './compare.js';
import { formatRun } from './format.js';
import { makeFixture, RESTRICTED_MARKERS } from './fixture.js';
import { primeBenchmark, runBenchmark } from './run.js';
import { REPORT_SCHEMA, workloadNames } from './types.js';

// Release checks run these fixtures from a source archive without Git metadata.
const testRevision = { sha: '0'.repeat(40), dirty: false };

test('a quick fake run stores redacted observations and deterministic correctness', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-run-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let samples = 0;
  const timedRequests = 4 * 30;
  t.mock.method(process.memoryUsage, 'rss', () => (++samples <= timedRequests ? samples : 1_000_000) * 1024);
  t.mock.method(process, 'resourceUsage', () => ({ maxRSS: 512 * 1024 }));
  const options = { app: testRevision, models: 'fake' as const, facts: 80, quick: true, resultsDir: dir };
  const first = await runBenchmark({ ...options, label: 'first' });
  assert.equal(samples, timedRequests);
  assert.deepEqual(first.report.memory, { peakRssBytes: 512 * 1024 ** 2, timedPeakRssBytes: timedRequests * 1024 });
  assert.match(formatRun(first.report), /Timed peak RSS 0\.1 MiB.*process lifetime 512\.0 MiB/);
  const second = await runBenchmark({ ...options, label: 'second' });
  assert.equal(first.report.schema, REPORT_SCHEMA);
  assert.equal(first.report.models.kind, 'fake');
  assert.equal(first.report.fixture.facts, 80);
  assert.equal(first.report.build.cacheHits, 0);
  assert.equal(second.report.build.cacheMisses, 0);
  assert.deepEqual(first.report.correctness, second.report.correctness);
  assert.deepEqual(first.report.correctness.tracingChangedReplies, []);
  assert.ok(first.report.correctness.cases.length >= 40);
  assert.ok(first.report.correctness.cases.some((c) => c.id === 'freshness-write-cycle:4'));
  for (const name of workloadNames) {
    const timing = first.report.timings[name];
    assert.ok(timing.memoryAfter && timing.memoryAfter.rss > 0 && timing.memoryAfter.heapUsed > 0);
    assert.ok(timing.memoryAfter.heapTotal >= timing.memoryAfter.heapUsed);
    assert.equal(timing.samplesMs.length, 30);
    assert.equal(timing.observations.length, 30);
    assert.equal(timing.failures, 0);
    assert.deepEqual(timing.observations, second.report.timings[name].observations);
    assert.ok(first.report.phases[name].paddingEstimate.batches > 0);
  }
  for (const id of ['dated-strict', 'dated-single-fallback', 'winter-relay-default-budget', 'explicit-single', 'project-nearest-wins', 'disagreement:1']) {
    assert.ok(first.report.correctness.cases.find((c) => c.id === id)?.checks.every((check) => check.ok), id);
  }
  const bytes = readFileSync(first.path, 'utf8');
  assert.deepEqual(JSON.parse(bytes), first.report);
  assert.deepEqual(readReport(JSON.parse(bytes)), first.report);
  for (const marker of [...Object.values(RESTRICTED_MARKERS), makeFixture({ facts: 80 }).facts[0].content, 'Which ledger does INV-20417 identify?']) {
    assert.ok(!bytes.includes(marker));
  }
});

test('priming builds the passage cache without writing a timed report', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-prime-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { app: testRevision, models: 'fake' as const, facts: 80, quick: true, resultsDir: dir };
  await primeBenchmark({ ...options, label: 'prime' });
  assert.equal(existsSync(join(dir, 'prime.json')), false);
  const run = await runBenchmark({ ...options, label: 'timed' });
  assert.equal(run.report.build.cacheMisses, 0);
});

test('overlapping full and limited visibility requests are checked for timed leaks and parity', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-concurrent-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { app: testRevision, models: 'fake' as const, facts: 80, quick: true, resultsDir: dir };
  const query = makeCases(makeFixture({ facts: 80 })).find((c) => c.id === 'visibility-limited')!.args.query;
  const base = await runBenchmark({ ...options, label: 'base' });
  const active = new Set<string>();
  const overlaps: string[][] = [];
  const candidate = await runBenchmark({
    ...options, label: 'leak',
    wrapAppForTest: (app) => ({
      ...app,
      async connect(grant) {
        const client = await app.connect(grant);
        const recall = client.recall;
        client.recall = async (args, opts) => {
          if (args.query !== query) return recall(args, opts);
          const access = grant?.access ?? 'full';
          active.add(access);
          overlaps.push([...active]);
          try {
            const text = await recall(args, opts);
            return access === 'projects' ? text + RESTRICTED_MARKERS.section : text;
          } finally {
            active.delete(access);
          }
        };
        return client;
      },
    }),
  });
  assert.deepEqual(overlaps, [['full'], ['full', 'projects']]);
  assert.equal(candidate.exitCode, 1);
  assert.deepEqual(compare(base.report, candidate.report).failures.filter((f) =>
    f.id === 'concurrent:2').map((f) => f.code).sort(), ['forbidden-leak', 'text-changed', 'tracing-changed-reply']);
  assert.ok(!JSON.stringify(candidate.report).includes(RESTRICTED_MARKERS.section));
});

test('traced concurrency overlaps and repeated writes and non-winning scores are checked', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-review-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { app: testRevision, models: 'fake', quick: true, facts: 80, resultsDir: dir } as const;
  const { report: base } = await runBenchmark({ ...options, label: 'base' });
  let active = 0, peak = 0, skipped = 0, perturbed = 0;
  const { report: candidate } = await runBenchmark({
    ...options, label: 'candidate',
    wrapRerankerForTest: (reranker) => ({
      async score(query, passages) {
        const scores = await reranker.score(query, passages);
        const index = scores.findIndex((x) => x < Math.max(...scores));
        if (index >= 0) { scores[index] += 1e-8; perturbed++; }
        return scores;
      },
    }),
    wrapAppForTest(app) {
      const seen = new Set<string>();
      const recall = app.service.recall.bind(app.service);
      app.service.recall = (args) => {
        if (seen.has(args.query) && !args.projects) { skipped++; return recall({ ...args, touch: false }); }
        seen.add(args.query);
        return recall(args);
      };
      return {
        ...app,
        async cleanCopy(opts) {
          const pass = await app.cleanCopy(opts);
          if (!opts?.trace) return pass;
          return {
            ...pass,
            async connect(grant) {
              const client = await pass.connect(grant);
              const trace = client.traceRecall;
              client.traceRecall = async (...args) => {
                peak = Math.max(peak, ++active);
                try { return await trace(...args); } finally { active--; }
              };
              return client;
            },
          };
        },
      };
    },
  });
  assert.equal(skipped, 10);
  assert.ok(perturbed > 0);
  const result = compare(base, candidate);
  assert.deepEqual(result.failures.map((f) => f.code), ['side-effect-changed']);
  assert.ok(result.warnings.some((w) => w.code === 'score-drift' && w.difference! > 0));
  assert.equal(peak, 4);
});

test('each timed workload and trace starts cold and counts only its own reranker batches', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-cache-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cache = scoreCache(2048);
  const { report } = await runBenchmark({
    app: testRevision, models: 'fake', quick: true, facts: 80, resultsDir: dir,
    wrapRerankerForTest: (inner) => oneAtATime(inner, 5, cache),
  });
  const parsed = readReport(JSON.parse(JSON.stringify(report)));
  for (const name of workloadNames) {
    const timed = parsed.timings[name].rerankCache;
    assert.ok(timed && timed.misses > 0, name);
    assert.deepEqual(parsed.phases[name].rerankCache, timed, name);
  }
  assert.equal(parsed.timings.unique.rerankCache?.hits, 0);
  assert.ok(parsed.timings.repeat.rerankCache!.hits > 0);
  assert.match(formatRun(parsed), /reranker batches.*hits.*misses/);
});
