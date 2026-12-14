import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Embedder } from '../memory/embedder.js';
import { createFakeEmbedder } from '../memory/fakeEmbedder.js';
import { oneAtATime, type Reranker } from '../memory/reranker.js';
import { SwitchableReranker } from '../models/switchable.js';
import { loggedIn, startTestApp } from '../testing/helpers.js';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Polls until `ready()` holds; fails the test after `ms` instead of passing without having exercised the code. */
async function until(what: string, ready: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await pause(5);
  }
}

/** An app whose query embedding resolves only when the test lets it, and a reranker that counts its calls. */
async function app(t: TestContext, o: { reranker?: Reranker; more?: string[] } = {}) {
  const fake = createFakeEmbedder();
  let hold = false;
  const held: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  const embedder: Embedder = {
    embed: (text, purpose) => (hold && purpose === 'query'
      ? new Promise((resolve, reject) => { held.push({ resolve: () => resolve(fake.embed(text, purpose)), reject }); })
      : fake.embed(text, purpose)),
  };
  const state = { rerankCalls: 0 };
  const reranker = o.reranker ?? { async score(_q: string, texts: string[]) { state.rerankCalls++; return texts.map(() => 1); } };
  const a = await startTestApp({ embedder, serviceOpts: { duplicateThreshold: 0.9, minRecallSimilarity: 0.2, recallConfidentSimilarity: 0.2, reranker } });
  t.after(() => a.close());
  const f = await loggedIn(a);
  await a.deps.service.remember({ kind: 'decision', content: 'casa uses SQLite for storage' }, { type: 'owner' });
  for (const content of o.more ?? []) await a.deps.service.remember({ kind: 'decision', content }, { type: 'owner' });
  return {
    a, f, state,
    hold: () => { hold = true; },
    /** How many query embeddings the handler has started and the test has not yet released. */
    pending: () => held.length,
    release: () => { hold = false; held.splice(0).forEach((h) => h.resolve()); },
    fail: (e: Error) => { hold = false; held.splice(0).forEach((h) => h.reject(e)); },
  };
}

test('GET /search stops before reranking when the client disconnects during the embedding', async (t) => {
  const b = await app(t);
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  b.hold();
  const ctrl = new AbortController();
  const pending = b.f('/search?q=casa%20SQLite%20storage', { signal: ctrl.signal }).catch(() => undefined);
  await until('the handler to reach the held embedding', () => b.pending() === 1);
  ctrl.abort();
  await pending;
  // Nothing observable says the server has seen the socket close; give it a moment before the embedding is released.
  await pause(100);
  b.release();
  // And nothing observable says a call did NOT happen: let the handler run on past where the reranker would be reached.
  await pause(100);
  assert.equal(b.state.rerankCalls, 0);
  assert.deepEqual(unhandled, []);
});

test('GET /search still reports a real failure when the client has also disconnected', async (t) => {
  const b = await app(t);
  const logged: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args); });
  b.hold();
  const ctrl = new AbortController();
  const pending = b.f('/search?q=casa%20SQLite%20storage', { signal: ctrl.signal }).catch(() => undefined);
  await until('the handler to reach the held embedding', () => b.pending() === 1);
  ctrl.abort();
  await pending;
  await pause(100); // nothing observable says the server has seen the socket close
  const failure = new Error('the embedder broke');
  b.fail(failure);
  await until('Express to log the failure', () => logged.some((args) => args.includes(failure)));
  assert.equal(b.state.rerankCalls, 0);
});

test('GET /search answers as before when the client stays', async (t) => {
  const b = await app(t);
  const res = await b.f('/search?q=casa%20SQLite%20storage');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /casa uses SQLite/);
  assert.ok(b.state.rerankCalls > 0);
});

test('GET /search abandoned during reranking runs no further reranker batch', async (t) => {
  // The real chain the server uses: recall -> SwitchableReranker -> oneAtATime (one fact per batch) -> a gated model.
  const calls: string[][] = [];
  let open = false;
  const gate: Array<() => void> = [];
  const model: Reranker = {
    async score(_q, texts) {
      calls.push(texts);
      if (!open) await new Promise<void>((resolve) => gate.push(resolve));
      return texts.map(() => 1);
    },
  };
  const b = await app(t, { reranker: new SwitchableReranker(oneAtATime(model, 1)), more: ['casa keeps its SQLite storage on disk'] });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const ctrl = new AbortController();
  const pending = b.f('/search?q=casa%20SQLite%20storage', { signal: ctrl.signal }).catch(() => undefined);
  await until('the first reranker batch to be held', () => calls.length === 1);
  ctrl.abort();
  await pending;
  await pause(100); // nothing observable says the server has seen the socket close
  open = true;
  gate.splice(0).forEach((r) => r());
  await pause(100); // nothing observable says a batch did NOT start
  assert.equal(calls.length, 1);
  assert.deepEqual(unhandled, []);
});
