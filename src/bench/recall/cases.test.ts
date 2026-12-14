import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkExpected, makeCases, makePreparation, makeWorkloads, validateCases } from './cases.js';
import { fixtureIds, makeFixture } from './fixture.js';

test('cases reference existing records, with unique IDs and restricted-only markers', () => {
  const spec = makeFixture({ facts: 80 });
  const cases = makeCases(spec);
  assert.doesNotThrow(() => validateCases(spec, cases));
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  const known = fixtureIds(spec);
  const restricted = new Set(spec.projects.filter((p) => p.restricted).map((p) => p.id));
  const allText = [
    ...spec.facts.map((f) => [f.project, f.content] as const),
    ...spec.pages.map((p) => [p.project, [p.title, ...p.sections.map((s) => s.content)].join('\n')] as const),
  ];
  for (const c of cases) {
    for (const id of [...(c.expect ?? []), ...(c.expectAll ?? []), ...(c.forbid?.ids ?? [])]) assert.ok(known.has(id), id);
    for (const marker of c.forbid?.markers ?? []) {
      assert.ok(allText.some(([project, text]) => restricted.has(project) && text.includes(marker)), marker);
      assert.ok(allText.every(([project, text]) => restricted.has(project) || !text.includes(marker)), marker);
    }
  }
  assert.throws(() => validateCases(spec, [{ ...cases[0], expect: ['f:unknown'] }]), /unknown-id/);
  assert.throws(() => validateCases(spec, [cases[0], cases[0]]), /duplicate case/);
});

test('timing workloads fix client assignment and work at both requested sizes', () => {
  const spec = makeFixture({ facts: 80 });
  for (const count of [30, 200]) {
    const work = makeWorkloads(spec, count);
    assert.ok(Object.values(work).every((requests) => requests.length === count));
    assert.deepEqual(makeWorkloads(spec, count), work);
    assert.equal(new Set(work.unique.map((r) => r.args.query)).size, count);
    assert.equal(new Set(work.repeat.map((r) => r.args.query)).size, 20);
    assert.equal(new Set(work.concurrent.map((r) => r.client)).size, 4);
    for (const { args } of work['mixed-length']) {
      const bands = spec.facts.filter((f) => f.project === args.project).map((f) => f.band);
      assert.deepEqual(new Set(bands), new Set(['short', 'medium', 'long']));
    }
    assert.ok(work.unique.some((r) => r.args.alt_queries?.length && r.args.project && r.args.limit));
  }
});

test('any-answer rank and all-required coverage are separate', () => {
  assert.deepEqual(checkExpected(['f:02', 'f:04'], { expect: ['f:04', 'f:05'], expectAll: ['f:04', 'f:05'] }), {
    rank: 2, coverage: 0.5, missing: ['f:05'],
  });
});

test('workloads use diverse natural questions and a full interleaved candidate pool', () => {
  const spec = makeFixture({ facts: 120 });
  const work = makeWorkloads(spec);
  assert.ok(work.unique.filter((r) => /\b(?:INV|BX)-\d+/.test(r.args.query!)).length <= 100);
  const mixed = spec.facts.filter((f) => f.project === 'proj:delta/stratocast');
  assert.equal(mixed.length, 24);
  for (let i = 0; i < mixed.length; i += 3) {
    assert.equal(new Set(mixed.slice(i, i + 3).map((f) => f.band)).size, 3);
  }
  assert.ok(new Set(work['mixed-length'].map((r) => r.args.query)).size >= 40);
  assert.ok(makeCases(spec).length >= 40);
});

test('cold, warm-up and timed query sets are disjoint apart from the visibility pair', () => {
  const spec = makeFixture({ facts: 80 });
  const visibility = makeCases(spec).find((c) => c.id === 'visibility-limited')!;
  const prep = makePreparation(spec);
  assert.equal(prep.warmup.length, 20);
  assert.equal(new Set(prep.warmup.map((args) => args.query)).size, 20);
  const seen = new Set([prep.cold.query, ...prep.warmup.map((args) => args.query)]);
  const work = makeWorkloads(spec, 200);
  assert.deepEqual(work.concurrent.slice(0, 2).map((r) => [r.client, r.args]), [[0, visibility.args], [1, visibility.args]]);
  assert.ok(work.concurrent.filter((r) => r.client === 1).every((r) => r.forbid));
  for (const [name, requests] of Object.entries(work)) {
    const queries = requests.flatMap(({ args }) => [args.query, ...(args.alt_queries ?? [])]);
    const distinct = new Set(queries);
    if (name !== 'repeat') assert.equal(distinct.size, queries.length - Number(name === 'concurrent'), name);
    for (const query of distinct) {
      assert.ok(!seen.has(query), query);
      seen.add(query);
    }
  }
});
