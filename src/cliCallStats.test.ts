import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from './cli.js';
import { openDb, type DB } from './db.js';
import { callStats, formatCallStats } from './memory/callStats.js';

const NOW = new Date('2026-11-18T10:00:00.000Z');
const add = (db: DB, tool: string, result: string | null, code: string | null, ms: number | null, chars: number | null, daysAgo = 1) =>
  db.prepare('INSERT INTO tool_calls(at, client, tool, result, code, ms, chars) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString(), 'Codex', tool, result, code, ms, chars);

function sample(db: DB): void {
  for (let i = 1; i <= 20; i++) add(db, 'recall', 'ok', null, i, 100);
  add(db, 'remember', 'ok', null, 10, 200);
  add(db, 'remember', 'ok', 'similar_exists', 20, 400);
  add(db, 'remember', 'refused', 'too_long', 30, 300);
  add(db, 'remember', 'refused', 'too_long', 40, 300);
  add(db, 'update_memory', 'error', 'other', 50, null);
  add(db, 'remember', null, null, null, null);
  add(db, 'recall', 'ok', null, 999, 999, 30);
}

test('call-stats counts calls, refusals, errors, median and 95th percentile ms and average reply size per tool, most calls first', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  sample(db);
  const s = callStats(db, 7, () => NOW);
  assert.deepEqual(s.tools, [
    { tool: 'recall', calls: 20, refused: 0, errors: 0, medianMs: 10, p95Ms: 19, avgChars: 100 },
    { tool: 'remember', calls: 5, refused: 2, errors: 0, medianMs: 20, p95Ms: 40, avgChars: 300 },
    { tool: 'update_memory', calls: 1, refused: 0, errors: 1, medianMs: 50, p95Ms: 50, avgChars: null },
  ]);
  assert.deepEqual(s.refusals, [{ tool: 'remember', code: 'too_long', count: 2 }]);
  assert.deepEqual(s.outcomes, [{ tool: 'remember', code: 'similar_exists', count: 1 }]);
  assert.deepEqual(s.saves, { refused: 2, known: 5 });
  assert.equal(s.unknown, 1);
  const text = formatCallStats(s);
  assert.match(text, /^Tool calls in the last 7 days: 26$/m);
  assert.match(text, /^recall +20 +0 +0 +10 +19 +100$/m);
  assert.match(text, /^update_memory +1 +0 +1 +50 +50 +-$/m);
  assert.match(text, /remember +too_long +2/);
  assert.match(text, /^Saves refused: 2 of 5 remember and update_memory calls \(40%\)$/m);
  assert.match(text, /^1 call was made before results were recorded, so its result is unknown\.$/m);
});

test('call-stats with no calls says so, without a share of nothing', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const text = formatCallStats(callStats(db, 1, () => NOW));
  assert.match(text, /^Tool calls in the last 1 day: 0$/m);
  assert.doesNotMatch(text, /NaN|Saves refused/);
});

test('cli call-stats takes 1 to 365 days, 7 when not given, and writes nothing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'call-stats-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const printed: string[] = [];
  t.mock.method(console, 'log', (line: string) => printed.push(line));
  const path = join(dir, 'memory.db');
  const db = openDb(path);
  sample(db);
  const rows = () => JSON.stringify(db.prepare('SELECT * FROM tool_calls').all());
  const before = { rows: rows(), version: db.pragma('data_version', { simple: true }) };
  const env = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  t.after(() => { if (env === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = env; });
  assert.equal(await main(['call-stats']), 0);
  assert.equal(await main(['call-stats', '365']), 0);
  assert.match(printed[0]!, /last 7 days/);
  assert.match(printed[1]!, /last 365 days/);
  for (const bad of ['0', '366', '1.5', 'week']) assert.equal(await main(['call-stats', bad]), 1, bad);
  assert.equal(rows(), before.rows);
  assert.equal(db.pragma('data_version', { simple: true }), before.version, 'no other connection committed anything');
  db.close();
});

/** A recall with what it found: `listed` null for a read by ids, `best` null when no reranker ran. */
const found = (db: DB, facts: number, listed: number | null, best: number | null) => {
  add(db, 'recall', 'ok', null, 5, 100);
  db.prepare('UPDATE tool_calls SET facts = ?, listed = ?, best = ? WHERE rowid = last_insert_rowid()').run(facts, listed, best);
};

test('call-stats says what searches found and how many facts were read by id, leaving out calls logged before those numbers', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  found(db, 12, 13, 2.5);
  found(db, 8, 0, -6);
  // Exactly the weak-match score is not below it.
  found(db, 4, 1, -4);
  found(db, 0, 0, null);
  found(db, 2, null, null);
  found(db, 1, null, null);
  add(db, 'recall', 'ok', null, 5, 100);
  add(db, 'remember', 'ok', null, 5, 100);
  const s = callStats(db, 7, () => NOW);
  assert.deepEqual(s.search, { searches: 4, empty: 1, inFull: 6, listed: 3.5, scored: 3, medianBest: -4, weak: 1, reads: 2, factsRead: 3 });
  const text = formatCallStats(s);
  assert.match(text, /^Searches: 4, each giving 6 facts in full and 3\.5 more in one line on average; 1 found nothing$/m);
  assert.match(text, /^Best match: median score -4; 1 of 3 searches had nothing that matched closely \(below -4\)$/m);
  assert.match(text, /^Facts read by id: 3, in 2 calls$/m);
});

test('call-stats says nothing about searches when no call left those numbers', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  sample(db);
  const s = callStats(db, 7, () => NOW);
  assert.equal(s.search, null);
  assert.doesNotMatch(formatCallStats(s), /Searches:|Best match|Facts read by id/);
});
