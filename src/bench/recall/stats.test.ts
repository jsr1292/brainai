import assert from 'node:assert/strict';
import { test } from 'node:test';
import { median, p95, pairedVerdict, spread } from './stats.js';

test('latency summaries sort a copy and use nearest rank for p95', () => {
  const values = [10, 4, 2, 8];
  assert.equal(median(values), 6);
  assert.equal(median([10, 4, 2]), 4);
  assert.equal(p95(Array.from({ length: 20 }, (_, i) => 20 - i)), 19);
  assert.equal(spread([90, 100, 110]), 0.2);
  assert.equal(spread([0]), 0);
  assert.deepEqual(values, [10, 4, 2, 8]);
});

test('paired verdicts require agreement and improvement beyond noise', () => {
  assert.equal(pairedVerdict([100], [90]).verdict, 'inconclusive');
  assert.equal(pairedVerdict([100], [105]).verdict, 'inconclusive');
  assert.equal(pairedVerdict([100, 100], [85, 101]).verdict, 'inconclusive');
  assert.equal(pairedVerdict([90, 100, 110], [81, 90, 99]).verdict, 'inconclusive');
  assert.equal(pairedVerdict([100, 100, 100], [99, 101, 100]).verdict, 'same');
  assert.equal(pairedVerdict([100, 100, 100], [90, 90, 90]).verdict, 'faster');
  assert.equal(pairedVerdict([100, 100, 100], [105, 105, 105]).verdict, 'slower');
  assert.equal(pairedVerdict([100, 100, 100], [95, 95, 95]).verdict, 'inconclusive');
  assert.throws(() => pairedVerdict([100], [100, 100]), /rounds/);
});
