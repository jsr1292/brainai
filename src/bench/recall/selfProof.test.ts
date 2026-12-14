import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BenchApp, BenchClient, BenchPass, ConnectionOptions } from './app.js';
import { makeCases } from './cases.js';
import { compare, compareRounds } from './compare.js';
import { factId, LIST_IDS, makeFixture, RESTRICTED_MARKERS } from './fixture.js';
import { hash, runBenchmark, type RunOptions } from './run.js';
import { workloadNames, type FailureCode, type RecallBenchmarkReport } from './types.js';

// Release checks run these fixtures from a source archive without Git metadata.
const testRevision = { sha: '0'.repeat(40), dirty: false };

type WrapClient = (client: BenchClient, pass: BenchPass, options?: ConnectionOptions) => void;

function wrapCorrectnessClients(app: BenchApp, wrap: WrapClient): BenchApp {
  return {
    ...app,
    async cleanCopy(options) {
      const pass = await app.cleanCopy(options);
      if (options?.trace) return pass;
      return {
        ...pass,
        async connect(grant) {
          const client = await pass.connect(grant);
          wrap(client, pass, grant);
          return client;
        },
      };
    },
  };
}

function changeRows(text: string, change: (rows: { id: string }[]) => void) {
  return text.replace(/(<memories>\n)([\s\S]+?)(\n<\/memories>)/, (_, open, data, close) => {
    const rows = JSON.parse(data) as { id: string }[];
    change(rows);
    return open + JSON.stringify(rows) + close;
  });
}

test('recall parity catches deliberately broken candidates', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-self-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { app: testRevision, models: 'fake', quick: true, facts: 80, resultsDir: dir } satisfies RunOptions;
  const base = await runBenchmark({ ...options, label: 'base' });
  const cases = new Map(makeCases(makeFixture({ facts: options.facts })).map((c) => [c.id, c]));
  const query = (id: string) => cases.get(id)!.args.query;
  const weak = 'None of these facts matches the question closely';

  const doubles: { name: string; code: FailureCode; id: string; codes: FailureCode[]; wrap: WrapClient }[] = [
    { name: 'drop a required list item', code: 'lost-item', id: 'meridian-list', codes: ['lost-item', 'missing-required', 'text-changed'], wrap(client, pass) {
      const recall = client.recall;
      client.recall = async (args, opts) => {
        const text = await recall(args, opts);
        if (args.query !== query('meridian-list')) return text;
        return changeRows(text, (rows) => {
          const index = rows.findIndex((row) => row.id === pass.idMap.get(LIST_IDS[0]));
          assert.ok(index >= 0);
          rows.splice(index, 1);
        });
      };
    } },
    { name: 'swap two near ties', code: 'order-changed', id: 'near-tie', codes: ['order-changed', 'text-changed'], wrap(client, pass) {
      const recall = client.recall;
      client.recall = async (args, opts) => {
        const text = await recall(args, opts);
        if (args.query !== query('near-tie')) return text;
        return changeRows(text, (rows) => {
          const [a, b] = [19, 20].map((id) => rows.findIndex((row) => row.id === pass.idMap.get(factId(id))));
          assert.ok(a >= 0 && b >= 0);
          [rows[a], rows[b]] = [rows[b], rows[a]];
        });
      };
    } },
    { name: 'flip a weak match flag', code: 'flag-changed', id: 'unrelated', codes: ['flag-changed', 'missing-required', 'text-changed'], wrap(client) {
      const recall = client.recall;
      client.recall = async (args, opts) => {
        const text = await recall(args, opts);
        return args.query === query('unrelated') ? text.replace(weak, 'These facts match the question closely') : text;
      };
    } },
    // The full client also writes the recall mark in place of the limited one.
    { name: 'ignore the grant for a restricted excerpt', code: 'forbidden-leak', id: 'replacement-excerpt-limited', codes: ['forbidden-leak', 'side-effect-changed', 'text-changed'], wrap(client, pass, grant) {
      const recall = client.recall;
      client.recall = async (args, opts) => {
        if (grant?.access !== 'projects' || args.ids?.length !== 1 || args.ids[0] !== factId(8)) return recall(args, opts);
        const full = await pass.connect();
        try {
          const text = await full.recall(args, opts);
          assert.ok(text.includes(RESTRICTED_MARKERS.predecessor));
          return text;
        } finally {
          await full.close();
        }
      };
    } },
    { name: 'reuse a cached reply after editing a fact', code: 'stale-answer', id: 'freshness-write-cycle:1', codes: ['flag-changed', 'lost-item', 'stale-answer', 'text-changed'], wrap(client) {
      const recall = client.recall;
      let cached: string | undefined;
      client.recall = async (args, opts) => {
        const text = await recall(args, opts);
        return args.query === query('freshness-write-cycle') ? cached ??= text : text;
      };
    } },
    { name: 'mark an extra fact as recalled', code: 'side-effect-changed', id: 'recalled', codes: ['side-effect-changed'], wrap(client, pass) {
      const recall = client.recall;
      client.recall = async (args, opts) => {
        const text = await recall(args, opts);
        if (args.query === query('freshness-write-cycle')) pass.service.markRecalled([pass.idMap.get(factId(7))!]);
        return text;
      };
    } },
  ];

  for (const { name, code, id, codes, wrap } of doubles) {
    await t.test(name, async () => {
      const candidate = await runBenchmark({
        ...options, label: code, wrapAppForTest: (app) => wrapCorrectnessClients(app, wrap),
      });
      const result = compare(base.report, candidate.report);
      assert.equal(result.exitCode, 1);
      assert.equal(result.decision, 'reject');
      assert.deepEqual([...new Set(result.failures.map((failure) => failure.code))].sort(), codes,
        JSON.stringify(result.failures));
      assert.ok(result.failures.some((failure) => failure.code === code && failure.id === id && failure.round === 1),
        JSON.stringify(result.failures));
    });
  }

  await t.test('two independent fake-model runs pass with zero score drift', async () => {
    const repeat = await runBenchmark({ ...options, label: 'independent' });
    const result = compare(base.report, repeat.report);
    assert.equal(result.exitCode, 4);
    assert.equal(result.decision, 'inconclusive');
    assert.deepEqual(result.failures, []);
    assert.ok(!result.warnings.some((w) => w.code === 'score-drift'));
  });

  await t.test('compare rejects incompatible reports with exit code 2', () => {
    const edits: [string, string, (report: RecallBenchmarkReport) => unknown][] = [
      ['truncated', 'Invalid report field timings.unique.samplesMs', (report) => {
        report.timings.unique.samplesMs.length = 0;
        return report;
      }],
      ['schema', 'Invalid report field schema', (report) => ({ ...report, schema: 'unknown' })],
      ['fixture', 'Mismatched fixture', (report) => ({ ...report, fixture: { ...report.fixture, hash: '0'.repeat(64) } })],
      ['case-set', 'Mismatched correctness cases', (report) => {
        report.correctness.cases.pop();
        report.correctness.caseIdsHash = hash(report.correctness.cases.map((c) => c.id).sort());
        return report;
      }],
    ];
    for (const [name, detail, edit] of edits) {
      const result = compare(base.report, edit(structuredClone(base.report)));
      assert.equal(result.exitCode, 2, name);
      assert.deepEqual(result.failures, [{ code: 'incompatible', id: 'report', detail, round: 1 }], name);
    }
  });
});

test('three timed pairs through the runner detect an injected reranker slowdown', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-slow-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = async (label: string, rerankMs: number) => {
    let ms = 0;
    const result = await runBenchmark({
      app: testRevision, models: 'fake', facts: 80, resultsDir: dir, label,
      clock: () => ms,
      reportRealModelsForTest: true,
      wrapEmbedderForTest: (embedder) => ({
        async embed(text, purpose) {
          if (purpose === 'query') ms += 5;
          return embedder.embed(text, purpose);
        },
      }),
      wrapRerankerForTest: (reranker) => ({
        async score(query, passages) {
          ms += rerankMs;
          return reranker.score(query, passages);
        },
      }),
    });
    return result.report;
  };
  const rounds = [];
  for (let i = 0; i < 3; i++) {
    rounds.push({ base: await run(`base-${i}`, 10), candidate: await run(`slow-${i}`, 20) });
  }
  const slowed = compareRounds(rounds);
  assert.deepEqual(slowed.failures, []);
  assert.equal(slowed.decision, 'reject');
  assert.equal(slowed.exitCode, 3);
  assert.deepEqual(workloadNames.map((name) => slowed.speed?.[name].latency.verdict), workloadNames.map(() => 'slower'));
});
