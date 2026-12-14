import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, compareRounds } from './compare.js';
import { formatComparison } from './format.js';
import { sampleReport } from './reportSample.js';
import type { FailureCode, RecallBenchmarkReport } from './types.js';

test('compatibility rejects truncation, duplicate or stale cases, and changed configuration', () => {
  const base = sampleReport();
  const changes: ((r: RecallBenchmarkReport) => void)[] = [
    (r) => { r.timings.unique.samplesMs.pop(); },
    (r) => { r.timings.unique.observations.pop(); },
    (r) => { r.correctness.cases.pop(); },
    (r) => { r.correctness.cases.push(r.correctness.cases[0]); },
    (r) => { r.correctness.cases[0].id = 'stale'; },
    (r) => { r.fixture.hash = '1'.repeat(64); },
    (r) => { r.host.cores++; },
    (r) => { r.threads.modelThreads = 1; },
    (r) => { r.models.embedder.files.model = '1'.repeat(64); },
    (r) => { r.quick = true; },
  ];
  for (const change of changes) {
    const candidate = structuredClone(base);
    change(candidate);
    assert.equal(compare(base, candidate).exitCode, 2);
  }
  assert.equal(compare(base, { ...base, schema: 'unknown' }).failures[0].code, 'incompatible');
  assert.equal(compare(base, {}).exitCode, 2);
});

test('parity reports case and timed reply regressions and keeps score drift a warning', () => {
  const base = sampleReport();
  const regressions: [FailureCode, (r: RecallBenchmarkReport) => void][] = [
    ['lost-item', (r) => { r.correctness.cases[0].observation!.factIds.pop(); }],
    ['order-changed', (r) => {
      const row = r.timings.unique.observations[0];
      if ('factIds' in row) row.factIds.reverse();
    }],
    ['page-order-changed', (r) => { r.correctness.cases[0].observation!.pageHits.reverse(); }],
    ['flag-changed', (r) => { r.correctness.cases[0].observation!.flags.weak = true; }],
    ['text-changed', (r) => { r.correctness.cases[0].observation!.textHash = '1'.repeat(64); }],
    ['side-effect-changed', (r) => { r.correctness.sideEffects.recalledHash = '1'.repeat(64); }],
    ['tracing-changed-reply', (r) => { r.correctness.tracingChangedReplies.push('unique:1'); }],
    ['request-failed', (r) => { r.correctness.tracingFailedRequests.push('unique:1'); }],
    ...(['missing-required', 'forbidden-leak', 'stale-answer', 'unknown-id'] as const).map((code): [FailureCode, (r: RecallBenchmarkReport) => void] =>
      [code, (r) => { r.correctness.cases[0].checks[0] = { code, detail: 'required=f:0001', ok: false }; }]),
  ];
  for (const [code, change] of regressions) {
    const candidate = structuredClone(base);
    change(candidate);
    const result = compare(base, candidate);
    assert.equal(result.exitCode, 1, code);
    assert.ok(result.failures.some((failure) => failure.code === code), code);
  }
  const candidate = structuredClone(base);
  candidate.correctness.cases[0].score!.scores[1] = 0.8;
  const drift = compare(base, candidate);
  assert.equal(drift.exitCode, 4);
  assert.equal(drift.warnings[0].code, 'score-drift');
  assert.ok(drift.warnings[0].difference! > 0);
  base.correctness.cases[0].checks[0].ok = false;
  candidate.correctness.cases[0].checks[0].ok = false;
  assert.equal(compare(base, candidate).baselineMisses.length, 1);
  assert.equal(compare(base, candidate).exitCode, 4);
});

test('comparison applies paired thresholds, suppresses fake and quick verdicts, and guards other metrics', () => {
  const rounds = (...candidates: number[]) => candidates.map((ms) => ({ base: sampleReport(), candidate: sampleReport(ms) }));
  assert.equal(compareRounds(rounds(90, 90, 90)).decision, 'accept');
  assert.equal(compareRounds(rounds(106, 106, 106)).speed!.unique.latency.verdict, 'slower');
  assert.equal(compareRounds(rounds(99, 101, 100)).decision, 'no-change');
  assert.equal(compareRounds(rounds(88, 88)).speed!.unique.latency.verdict, 'inconclusive');
  assert.equal(compareRounds(rounds(85, 100, 110)).decision, 'inconclusive');
  const pairsWithRss = rounds(85, 85, 85);
  for (const { candidate } of pairsWithRss) candidate.memory.peakRssBytes *= 4;
  const lifetime = compareRounds(pairsWithRss);
  assert.equal(lifetime.decision, 'accept');
  assert.deepEqual(lifetime.regressions, []);
  assert.deepEqual(lifetime.warnings, []);
  for (const { candidate } of pairsWithRss) candidate.memory.timedPeakRssBytes *= 3;
  assert.deepEqual(compareRounds(pairsWithRss).warnings, [], 'no RSS warning unless a limit is given');
  const rss = compareRounds(pairsWithRss, { rssLimitMb: 1 });
  assert.equal(rss.decision, 'reject');
  assert.ok(rss.regressions.includes('peak-rss'));
  assert.ok(rss.warnings.some((w) => w.code === 'rss-limit'));
  for (const flag of ['quick', 'fake'] as const) {
    const pairs = rounds(85, 85, 85);
    for (const { base, candidate } of pairs) for (const r of [base, candidate]) {
      if (flag === 'quick') r.quick = true;
      else r.models.kind = 'fake';
    }
    assert.equal(compareRounds(pairs).speed, null);
    assert.equal(compareRounds(pairs).exitCode, flag === 'quick' ? 4 : 0);
  }
});

test('comparison summary describes measurements, baseline misses, failures and warnings', () => {
  const pairs = Array.from({ length: 3 }, () => {
    const base = sampleReport();
    const candidate = sampleReport(90);
    base.correctness.cases[0].checks[0].ok = false;
    candidate.correctness.cases[0].checks[0].ok = false;
    candidate.correctness.cases[0].observation!.flags.weak = true;
    candidate.correctness.cases[0].score!.scores[1] = 0.8;
    candidate.phases.unique.paddingEstimate = { batches: 1, realTokens: 25, paddedTokens: 50, wastePct: 50 };
    return { base, candidate };
  });
  const summary = formatComparison(compareRounds(pairs, { rssLimitMb: 1 }));
  assert.match(summary, /Recall comparison reject \(target unique\)/);
  for (const name of ['unique', 'repeat', 'mixed-length', 'concurrent']) {
    assert.match(summary, new RegExp(`${name} faster, median 100\\.00 → 90\\.00 ms, improvement 10\\.0%.*p95 100\\.00 → 90\\.00 ms.*CPU 100\\.00 → 90\\.00 ms/request`));
  }
  assert.match(summary, /Timed peak RSS 448\.0 → 448\.0 MiB/);
  assert.match(summary, /unique candidate phase medians \(ms\) embed 1\.00, retrieve 1\.00, rerank 1\.00, pages 1\.00, respond 1\.00\. Estimated padding waste 50\.0%/);
  assert.match(summary, /baseline miss round 1 missing-required check-1 required=f:0001/);
  assert.match(summary, /round 3 flag-changed check-1 reply flags/);
  assert.match(summary, /warning score-drift check-1/);
  assert.match(summary, /warning rss-limit/);
});

test('compatibility uses source and lock hashes, and detects application drift between rounds', () => {
  const base = sampleReport();
  const candidate = structuredClone(base);
  candidate.harness = { ...base.harness, sha: 'b'.repeat(40), dirty: true };
  candidate.app = { ...base.app, sha: 'c'.repeat(40) };
  assert.notEqual(compare(base, candidate).exitCode, 2);
  Object.assign(candidate.harness, { sourceHash: '1'.repeat(64) });
  assert.equal(compare(base, candidate).failures[0].detail, 'Mismatched harness');
  candidate.harness = { ...base.harness };
  Object.assign(candidate, { deps: { lockHash: '2'.repeat(64) } });
  assert.equal(compare(base, candidate).failures[0].detail, 'Mismatched deps');
  const changed = structuredClone(base);
  Object.assign(changed.app, { sourceHash: '3'.repeat(64) });
  assert.equal(compareRounds([{ base, candidate: base }, { base, candidate: changed }]).failures[0].detail,
    'App source changed between rounds');
});

test('short real comparisons are inconclusive even with apparent regressions', () => {
  for (const ms of [100, 150]) {
    const rounds = Array.from({ length: 2 }, () => ({ base: sampleReport(), candidate: sampleReport(ms) }));
    for (const { candidate } of rounds) candidate.memory.timedPeakRssBytes *= 2;
    const result = compareRounds(rounds);
    assert.equal(result.exitCode, 4);
    assert.equal(result.decision, 'inconclusive');
    assert.deepEqual(result.regressions, []);
    for (const speed of Object.values(result.speed!)) {
      assert.equal(speed.latency.verdict, 'inconclusive');
      assert.equal(speed.p95Regressed, false);
      assert.equal(speed.cpuRegressed, false);
    }
    rounds[0].candidate.correctness.cases[0].checks[0].ok = false;
    assert.equal(compareRounds(rounds).exitCode, 1);
  }
});

test('a short fake comparison checks parity with an inconclusive decision and no speed results', () => {
  const base = sampleReport();
  const candidate = sampleReport();
  base.models.kind = candidate.models.kind = 'fake';
  const result = compare(base, candidate);
  assert.equal(result.exitCode, 4);
  assert.equal(result.decision, 'inconclusive');
  assert.equal(result.speed, null);
  assert.deepEqual(result.failures, []);
});

test('confirmed timing and memory regressions exit 3, with parity failures taking precedence', () => {
  const rounds = Array.from({ length: 3 }, () => ({ base: sampleReport(), candidate: sampleReport(115) }));
  for (const { candidate } of rounds) candidate.memory.timedPeakRssBytes *= 2;
  const result = compareRounds(rounds);
  assert.equal(result.exitCode, 3);
  assert.equal(result.decision, 'reject');
  assert.deepEqual(result.regressions,
    ['unique', 'repeat', 'mixed-length', 'concurrent'].flatMap((name) =>
      ['median', 'p95', 'cpu'].map((metric) => `${name}:${metric}`)).concat('peak-rss'));
  rounds[0].candidate.correctness.cases[0].checks[0].ok = false;
  assert.equal(compareRounds(rounds).exitCode, 1);
});

test('thread tuning can allow a cross-side mismatch while preserving model and round identity', () => {
  const base = sampleReport();
  const candidate = structuredClone(base);
  candidate.threads.modelThreads = 1;
  assert.equal(compare(base, candidate).exitCode, 2);
  const allow = { allowThreadsDiffer: true };
  const allowed = compare(base, candidate, allow);
  assert.equal(allowed.exitCode, 4);
  assert.deepEqual(allowed.warnings.map((w) => w.code), ['threads-differ']);
  const later = structuredClone(candidate);
  later.threads.modelThreads = 3;
  assert.equal(compareRounds([{ base, candidate }, { base, candidate: later }], allow).exitCode, 2);
  candidate.models.embedder.files.model = '1'.repeat(64);
  assert.equal(compare(base, candidate, allow).failures[0].detail, 'Mismatched models');
});

test('noisy but consistently excessive resource costs still reject a faster candidate', () => {
  const pairs = [120, 160, 120, 160].map((cost) => {
    const base = sampleReport();
    const candidate = sampleReport(75);
    candidate.memory.timedPeakRssBytes = Math.round(base.memory.timedPeakRssBytes * cost / 100);
    candidate.memory.peakRssBytes = candidate.memory.timedPeakRssBytes;
    candidate.timings.repeat.cpuMsPerRequest = cost;
    return { base, candidate };
  });
  const result = compareRounds(pairs);
  assert.equal(result.exitCode, 3);
  assert.deepEqual(result.regressions, ['repeat:cpu', 'peak-rss']);
  assert.equal(compareRounds(pairs.slice(0, 2)).exitCode, 4);
  pairs[0].candidate.memory.timedPeakRssBytes = pairs[0].base.memory.timedPeakRssBytes;
  for (const pair of pairs) pair.candidate.timings.repeat.cpuMsPerRequest = 100;
  assert.equal(compareRounds(pairs).decision, 'inconclusive');
});

test('replaying a run on either side cannot manufacture three independent rounds', () => {
  const pairs = Array.from({ length: 3 }, () => ({ base: sampleReport(), candidate: sampleReport(75) }));
  assert.equal(compareRounds(pairs).decision, 'accept');
  const copied = JSON.parse(JSON.stringify(pairs[0]));
  for (const pair of [copied, { ...pairs[2], candidate: copied.candidate }, { ...pairs[2], candidate: copied.base }]) {
    const result = compareRounds([pairs[0], pairs[1], pair]);
    assert.equal(result.exitCode, 2);
    assert.match(result.failures[0].detail, /duplicate run/i);
  }
});

test('comparison prints phase medians for the correct side', () => {
  const summary = formatComparison(compare(sampleReport(100, 17), sampleReport(90, 12)));
  assert.match(summary, /unique base phase medians .*rerank 17.00/);
  assert.match(summary, /unique candidate phase medians .*rerank 12.00/);
});

test('raw scores include timed alternates, even when the winning score stays fixed', () => {
  const pairs = Array.from({ length: 3 }, () => ({ base: sampleReport(), candidate: sampleReport(75) }));
  for (const { base, candidate } of pairs) {
    for (const report of [base, candidate]) {
      const row = report.timings.unique.observations[0];
      assert.ok('rawScores' in row);
      row.rawScores!.push([0.75, report === base ? 0.5 : 0.25]);
    }
  }
  const drift = compareRounds(pairs);
  assert.equal(drift.decision, 'inconclusive');
  assert.equal(drift.warnings[0].id, 'unique:1');
  assert.equal(drift.warnings[0].difference, 0.25);
  pairs[0].candidate.correctness.cases[0].observation!.rawScores!.pop();
  assert.equal(compareRounds(pairs).failures[0].code, 'score-shape-changed');
  delete pairs[0].candidate.correctness.cases[0].observation!.rawScores;
  assert.equal(compareRounds(pairs).exitCode, 2);
});

test('legacy reports replay separately with a warning and cannot supply duplicate rounds', () => {
  const legacy = () => {
    const report = sampleReport();
    report.schema = 'brainai.bench.recall/1';
    delete report.runId;
    delete report.correctness.cases[0].observation!.rawScores;
    for (const timing of Object.values(report.timings)) {
      for (const row of timing.observations) if ('rawScores' in row) delete row.rawScores;
    }
    return report;
  };
  const pair = { base: legacy(), candidate: legacy() };
  pair.candidate.createdAt = '2026-01-01T00:01:00Z';
  const single = compare(pair.base, pair.candidate);
  assert.equal(single.exitCode, 4);
  assert.equal(single.warnings[0].code, 'legacy-report');
  assert.equal(compareRounds([pair, pair, pair]).exitCode, 2);
  assert.equal(compare(pair.base, sampleReport()).exitCode, 2);
  const broken = sampleReport();
  delete broken.runId;
  assert.equal(compare(sampleReport(), broken).exitCode, 2);
});
