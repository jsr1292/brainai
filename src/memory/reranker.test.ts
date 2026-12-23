import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkRerankerFiles, createLocalReranker, oneAtATime, RERANK_FILES, batchKey, rerankerDir, scoreCache, startReranker, onDevice } from './reranker.js';

test('checkRerankerFiles accepts the pinned bytes and refuses any others, naming both hashes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rerank-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(rerankerDir(dir), 'onnx'), { recursive: true });
  writeFileSync(join(rerankerDir(dir), 'onnx', 'm.onnx'), 'pinned bytes');
  const good = createHash('sha256').update('pinned bytes').digest('hex');
  assert.doesNotThrow(() => checkRerankerFiles(dir, { 'onnx/m.onnx': good }));
  const other = RERANK_FILES['tokenizer.json']!;
  assert.throws(() => checkRerankerFiles(dir, { 'onnx/m.onnx': other }), (e: Error) => e.message.includes(good) && e.message.includes(other));
});

test('checkRerankerFiles says the reranker is missing when a pinned file is not there', () => {
  assert.throws(() => checkRerankerFiles(join(tmpdir(), 'no-such-dir-rerank')), /missing/i);
});

test('the pins cover the model file and the three files the tokenizer and model read', () => {
  assert.deepEqual(Object.keys(RERANK_FILES).sort(), ['config.json', 'onnx/model_qint8_arm64.onnx', 'tokenizer.json', 'tokenizer_config.json']);
  assert.equal(rerankerDir('/m'), '/m/cross-encoder/mmarco-mMiniLMv2-L12-H384-v1');
});

test('onDevice: a reranker on this computer is its own, an online one alone gives none, and none gives none', () => {
  const local = { async score(_q: string, texts: string[]) { return texts.map(() => 0); } };
  assert.equal(onDevice(local), local);
  assert.equal(onDevice({ ...local, online: true }), undefined);
  assert.equal(onDevice(undefined), undefined);
});

test('startReranker: off loads nothing; a load failure is logged and recall goes on without it', async (t) => {
  let loads = 0;
  const fine = { async score(_q: string, texts: string[]) { return texts.map(() => 0); } };
  const ok = async () => { loads++; return fine; };
  assert.equal(await startReranker({ rerank: false, modelDir: '/m' }, ok), undefined);
  assert.equal(loads, 0);
  assert.equal(await startReranker({ rerank: true, modelDir: '/m' }, ok), fine);
  const errors: string[] = [];
  t.mock.method(console, 'error', (m: string) => { errors.push(String(m)); });
  assert.equal(await startReranker({ rerank: true, modelDir: '/m' }, async () => { throw new Error('no file'); }), undefined);
  assert.deepEqual(errors, ['reranker unavailable (no file): recall keeps its plain order']);
});

test('loading the reranker offline from a model folder without it says it is missing, plainly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rerank-none-'));
  try {
    await assert.rejects(createLocalReranker({ modelDir: dir, allowRemote: false }), /The reranker model is missing .*npm run model/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('oneAtATime scores in batches of at most `size`, never two at once, scores in the texts\' order', async () => {
  let running = 0; let most = 0; const sizes: number[] = [];
  const inner = {
    async score(_q: string, texts: string[]) {
      running++; most = Math.max(most, running); sizes.push(texts.length);
      await new Promise((r) => setTimeout(r, 2));
      running--;
      return texts.map((t) => Number(t));
    },
  };
  const r = oneAtATime(inner, 5);
  const texts = Array.from({ length: 12 }, (_, i) => String(i));
  const [a, b, c] = await Promise.all([r.score('q', texts), r.score('q', texts.slice(0, 3)), r.score('q', [])]);
  assert.deepEqual(a, texts.map(Number));
  assert.deepEqual(b, [0, 1, 2]);
  assert.deepEqual(c, []);
  assert.equal(most, 1, 'never two batches at once');
  assert.ok(sizes.every((n) => n >= 1 && n <= 5), sizes.join(','));
});

test('oneAtATime: a failing batch fails that call only; the next call still runs', async () => {
  let calls = 0;
  const r = oneAtATime({ async score(_q: string, texts: string[]) { if (calls++ === 0) throw new Error('boom'); return texts.map(() => 1); } }, 5);
  await assert.rejects(r.score('q', ['a']), /boom/);
  assert.deepEqual(await r.score('q', ['a', 'b']), [1, 1]);
});

test('a caller that has just checked the reranker\'s files can skip the second, blocking check', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rerank-verified-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of Object.keys(RERANK_FILES)) {
    mkdirSync(dirname(join(rerankerDir(dir), f)), { recursive: true });
    writeFileSync(join(rerankerDir(dir), f), 'damaged');
  }
  await assert.rejects(createLocalReranker({ modelDir: dir, allowRemote: false }), /does not match the pinned version/);
  await assert.rejects(createLocalReranker({ modelDir: dir, allowRemote: false, verified: true }),
    (e: Error) => !/does not match the pinned version|The reranker model is missing/.test(e.message), 'no hash check: it went on to load the files');
});

/** A fake inner reranker that counts its calls; a text's score is its number plus the query's length, so scores differ per query. */
function counting(score: (q: string, texts: string[], call: number) => number[] | Promise<number[]> = (q, texts) => texts.map((t) => t.length * 10 + q.length)) {
  const calls: Array<{ q: string; texts: string[] }> = [];
  return { calls, inner: { async score(q: string, texts: string[]) { calls.push({ q, texts }); return score(q, texts, calls.length); } } };
}

test('score cache: a second identical call returns equal scores without calling the inner reranker', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 2, scoreCache(10));
  const first = await r.score('q', ['a', 'bb', 'ccc']);
  const n = calls.length;
  assert.equal(n, 2);
  assert.deepEqual(await r.score('q', ['a', 'bb', 'ccc']), first);
  assert.equal(calls.length, n);
});

test('score cache: a different query is a miss', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 5, scoreCache(10));
  await r.score('q', ['a']);
  assert.deepEqual(await r.score('qq', ['a']), [12]);
  assert.equal(calls.length, 2);
});

test('score cache: a different text is a miss', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 5, scoreCache(10));
  await r.score('q', ['a', 'b']);
  await r.score('q', ['a', 'c']);
  assert.equal(calls.length, 2);
});

test('score cache: the same texts in another order are a miss', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 5, scoreCache(10));
  await r.score('q', ['a', 'bb']);
  assert.deepEqual(await r.score('q', ['bb', 'a']), [21, 11]);
  assert.equal(calls.length, 2);
});

test('score cache: the same texts shifted into different batches are a miss, never reusing another batch\'s scores', async () => {
  const { calls, inner } = counting((_q, texts) => texts.map((_t, i) => texts.length * 100 + i));
  const r = oneAtATime(inner, 2, scoreCache(10));
  assert.deepEqual(await r.score('q', ['a', 'b', 'c', 'd']), [200, 201, 200, 201]);
  assert.equal(calls.length, 2);
  assert.deepEqual(await r.score('q', ['x', 'a', 'b', 'c', 'd']), [200, 201, 200, 201, 100]);
  assert.equal(calls.length, 5, 'batches [x,a] [b,c] [d] are all new');
});

test('score cache: a query/text boundary moved ("ab",["c"] vs "a",["bc"]) gives a different key', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 5, scoreCache(10));
  await r.score('ab', ['c']);
  await r.score('a', ['bc']);
  assert.equal(calls.length, 2);
});

test('score cache: a text boundary moved (["a","bc"] vs ["ab","c"]) gives a different key', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 5, scoreCache(10));
  await r.score('q', ['a', 'bc']);
  await r.score('q', ['ab', 'c']);
  assert.equal(calls.length, 2);
});

test('score cache: texts that contain separator-like characters cannot collide with a split batch', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 5, scoreCache(10));
  await r.score('q', ['a\0b']);
  await r.score('q', ['a', 'b']);
  await r.score('q', ['1:a']);
  await r.score('q', ['1', ':a']);
  assert.equal(calls.length, 4);
});

test('score cache: the least recently used batch is evicted at the bound', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 1, scoreCache(2));
  await r.score('q', ['a']); await r.score('q', ['b']); await r.score('q', ['c']);
  assert.equal(calls.length, 3);
  await r.score('q', ['c']); await r.score('q', ['b']);
  assert.equal(calls.length, 3, 'b and c are still cached');
  await r.score('q', ['a']);
  assert.equal(calls.length, 4, 'a was evicted');
});

test('score cache: a hit refreshes recency, so the other batch is evicted first', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 1, scoreCache(2));
  await r.score('q', ['a']); await r.score('q', ['b']);
  await r.score('q', ['a']);
  await r.score('q', ['c']);
  assert.equal(calls.length, 3);
  await r.score('q', ['a']);
  assert.equal(calls.length, 3, 'a survived');
  await r.score('q', ['b']);
  assert.equal(calls.length, 4, 'b was evicted');
});

test('score cache: a batch that throws is not stored; the next identical call reaches the inner reranker', async () => {
  const { calls, inner } = counting((_q, texts, call) => { if (call === 1) throw new Error('boom'); return texts.map(() => 1); });
  const r = oneAtATime(inner, 5, scoreCache(10));
  await assert.rejects(r.score('q', ['a']), /boom/);
  assert.deepEqual(await r.score('q', ['a']), [1]);
  assert.equal(calls.length, 2);
});

test('score cache: a wrong-length result is passed through and not stored', async () => {
  const { calls, inner } = counting((_q, _texts, call) => (call === 1 ? [1] : [1, 2]));
  const r = oneAtATime(inner, 5, scoreCache(10));
  assert.deepEqual(await r.score('q', ['a', 'b']), [1]);
  assert.deepEqual(await r.score('q', ['a', 'b']), [1, 2]);
  assert.equal(calls.length, 2);
});

test('score cache: a non-finite score is passed through and not stored', async () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const { calls, inner } = counting((_q, _t, call) => (call === 1 ? [1, bad] : [1, 2]));
    const r = oneAtATime(inner, 5, scoreCache(10));
    assert.deepEqual(await r.score('q', ['a', 'b']), [1, bad]);
    assert.deepEqual(await r.score('q', ['a', 'b']), [1, 2]);
    assert.equal(calls.length, 2, String(bad));
  }
});

test('score cache: changing a returned array does not change what a later hit returns', async () => {
  const { inner } = counting();
  const r = oneAtATime(inner, 5, scoreCache(10));
  const first = await r.score('q', ['a', 'bb']);
  first[0] = -999; first.push(7);
  const second = await r.score('q', ['a', 'bb']);
  assert.deepEqual(second, [11, 21]);
  second[1] = -5;
  assert.deepEqual(await r.score('q', ['a', 'bb']), [11, 21]);
});

test('score cache: a cached call resolves while an unrelated slow batch is still running', async () => {
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const { inner } = counting(async (_q, texts) => { if (texts[0] === 'slow') await gate; return texts.map(() => 3); });
  const r = oneAtATime(inner, 5, scoreCache(10));
  await r.score('q', ['fast']);
  const slow = r.score('q', ['slow']);
  const timeout = new Promise<string>((res) => setTimeout(() => res('still waiting in the queue'), 200));
  const hit = await Promise.race([r.score('q', ['fast']), timeout]);
  release();
  assert.deepEqual(hit, [3], 'resolved without waiting for the slow batch');
  assert.deepEqual(await slow, [3]);
});

test('score cache: without a cache oneAtATime calls the inner reranker every time', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 5);
  await r.score('q', ['a']); await r.score('q', ['a']);
  assert.equal(calls.length, 2);
});

test('score cache: a lone surrogate and U+FFFD give different keys, as a query and as a text', () => {
  assert.notEqual(batchKey('a\ud83d', ['x']), batchKey('a\ufffd', ['x']));
  assert.notEqual(batchKey('q', ['a\ud83d']), batchKey('q', ['a\ufffd']));
  assert.equal(batchKey('q', ['a\ud83d']), batchKey('q', ['a\ud83d']));
});

test('score cache: in one call with the middle batch cached, scores come back in order and only two batches run', async () => {
  const { calls, inner } = counting((_q, texts) => texts.map((t) => t.charCodeAt(0)));
  const r = oneAtATime(inner, 2, scoreCache(10));
  await r.score('q', ['c', 'd']);
  assert.equal(calls.length, 1);
  assert.deepEqual(await r.score('q', ['a', 'b', 'c', 'd', 'e', 'f']), [97, 98, 99, 100, 101, 102]);
  assert.equal(calls.length, 3, 'one for the first call and two more, not three');
});

test('score cache: a later batch identical to an earlier one in the same call runs the model once for both', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 2, scoreCache(10));
  assert.deepEqual(await r.score('q', ['a', 'b', 'a', 'b']), [11, 11, 11, 11]);
  assert.equal(calls.length, 1);
});

test('score cache: two identical batches that miss at the same time both reach the inner reranker', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 5, scoreCache(10));
  const [a, b] = await Promise.all([r.score('q', ['a']), r.score('q', ['a'])]);
  assert.deepEqual(a, b);
  assert.equal(calls.length, 2);
});

test('score cache rejects invalid capacities before any eviction can run', () => {
  for (const n of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => scoreCache(n), RangeError);
  }
  const disabled = scoreCache(0);
  disabled.set('x', [1]);
  assert.equal(disabled.get('x'), undefined);
});

test('batch counters count lookups, retain no text and reset with the entries', async () => {
  const cache = scoreCache(10);
  const r = oneAtATime({ async score(_q, texts) { return texts.map(() => 1); } }, 2, cache);
  await r.score('secret', ['a', 'b', 'c']);
  await r.score('secret', ['a', 'b', 'd']);
  const snapshot = cache.stats();
  assert.deepEqual(snapshot, { hits: 1, misses: 3 });
  cache.reset();
  assert.deepEqual(cache.stats(), { hits: 0, misses: 0 });
  await r.score('secret', ['a', 'b']);
  assert.deepEqual(cache.stats(), { hits: 0, misses: 1 });
  assert.deepEqual(snapshot, { hits: 1, misses: 3 });
});

test('batch key preserves length-prefixed UTF-16 bytes including unpaired surrogates', () => {
  assert.equal(batchKey('🧠\ud800', ['alpha', 'β', '\udfff']),
    '55a52c07da1ff58c7944ceb88c26ee9dca166f159793a82048f6ec20a87e96d2');
});

/** An inner reranker whose every call waits until the test releases it; `entered` resolves when the n-th call starts. */
function gated() {
  const calls: string[][] = [];
  const waiting: Array<() => void> = [];
  const waiters: Array<() => void> = [];
  let open = false;
  return {
    calls,
    /** Frees the running call, and every later one at once (so a missing abort fails the test instead of hanging it). */
    release: () => { open = true; waiting.splice(0).forEach((w) => w()); },
    entered: (n: number) => new Promise<void>((resolve) => { const check = () => (calls.length >= n ? resolve() : void waiters.push(check)); check(); }),
    inner: {
      async score(_q: string, texts: string[]) {
        calls.push(texts);
        waiters.splice(0).forEach((w) => w());
        if (!open) await new Promise<void>((resolve) => waiting.push(resolve));
        return texts.map(() => 1);
      },
    },
  };
}

test('oneAtATime: a batch whose signal is already aborted never reaches the model and rejects with the abort reason', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 5, scoreCache(10));
  const reason = new Error('gone');
  const ctrl = new AbortController();
  ctrl.abort(reason);
  await assert.rejects(r.score('q', ['a', 'b'], { signal: ctrl.signal }), (e) => e === reason);
  assert.equal(calls.length, 0);
});

test('oneAtATime: a call aborted while it waits behind another call\'s batch runs none of its own batches', async () => {
  const g = gated();
  const r = oneAtATime(g.inner, 1);
  const ctrl = new AbortController();
  const a = r.score('q', ['a']);
  await g.entered(1);
  const b = r.score('q', ['x', 'y'], { signal: ctrl.signal });
  const bResult = assert.rejects(b, (e) => e === ctrl.signal.reason);
  ctrl.abort();
  g.release();
  await a;
  await bResult;
  assert.equal(g.calls.length, 1);
});

test('oneAtATime: aborting after the first of three batches stops before the second', async () => {
  const g = gated();
  const r = oneAtATime(g.inner, 1);
  const ctrl = new AbortController();
  const p = assert.rejects(r.score('q', ['a', 'b', 'c'], { signal: ctrl.signal }), (e) => e === ctrl.signal.reason);
  await g.entered(1);
  ctrl.abort();
  g.release();
  await p;
  assert.equal(g.calls.length, 1);
});

test('oneAtATime: a batch that was running when the signal aborted still stores its scores', async () => {
  const g = gated();
  const r = oneAtATime(g.inner, 5, scoreCache(10));
  const ctrl = new AbortController();
  const p = assert.rejects(r.score('q', ['a', 'b'], { signal: ctrl.signal }), (e) => e === ctrl.signal.reason);
  await g.entered(1);
  ctrl.abort();
  g.release();
  await p;
  assert.deepEqual(await r.score('q', ['a', 'b']), [1, 1]);
  assert.equal(g.calls.length, 1, 'the second ask was a cache hit');
});

test('oneAtATime: an aborted signal rejects even when the batch is already cached', async () => {
  const { calls, inner } = counting();
  const r = oneAtATime(inner, 5, scoreCache(10));
  await r.score('q', ['a', 'b']);
  const ctrl = new AbortController();
  ctrl.abort(new Error('gone'));
  await assert.rejects(r.score('q', ['a', 'b'], { signal: ctrl.signal }), (e) => e === ctrl.signal.reason);
  assert.equal(calls.length, 1);
});
