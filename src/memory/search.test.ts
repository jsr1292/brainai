import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.js';
import { createFakeEmbedder } from './fakeEmbedder.js';
import { EMBEDDING_DIM } from './embedder.js';
import { MemoryStore } from './store.js';
import { findSimilar, hybridSearch, toFtsQuery } from './search.js';

test('toFtsQuery neutralises FTS5 syntax', () => {
  assert.equal(toFtsQuery('mini "pc" NEAR( -docker*'), '"mini" OR "pc" OR "near" OR "docker"');
  assert.equal(toFtsQuery('  *** '), null);
});

test('toFtsQuery drops English and Spanish filler words', () => {
  assert.equal(toFtsQuery("What's the status of the energy optimiser?"), '"status" OR "energy" OR "optimiser"');
  assert.equal(toFtsQuery('¿Dónde está la copia de seguridad del NAS?'), '"copia" OR "seguridad" OR "nas"');
  assert.equal(toFtsQuery('what is the'), null);
  assert.equal(toFtsQuery('de la que'), null);
});

test('hybridSearch finds by keyword (accent-insensitive) and by vector, and never throws on odd input', async () => {
  const e = createFakeEmbedder(); const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const add = async (content: string, project: string | null = null) =>
    store.insert({ kind: 'decision', content, project, tags: [], embedding: await e.embed(content, 'passage'), by: 'x' });
  await add('La contraseña del router está en el gestor'); const ip = await add('Mini PC IP is 192.0.2.20');
  await add('casa uses SQLite', 'casa');
  const r1 = hybridSearch(store, { vector: await e.embed('contrasena', 'query'), text: 'contrasena', limit: 5, minSimilarity: 0.2, confidentSimilarity: 0.2 });
  assert.match(r1[0].memory.content, /contraseña/);
  const r2 = hybridSearch(store, { vector: await e.embed('192.0.2.20', 'query'), text: '192.0.2.20', limit: 5, minSimilarity: 0.2, confidentSimilarity: 0.2 });
  assert.equal(r2[0].memory.id, ip.id);
  const r3 = hybridSearch(store, { vector: await e.embed('sqlite', 'query'), text: 'sqlite', project: 'casa', limit: 5, minSimilarity: 0.2, confidentSimilarity: 0.2 });
  assert.equal(r3.length, 1);
  for (const odd of ['"', 'NEAR(', 'a AND', '-', '*', '']) {
    assert.doesNotThrow(() => hybridSearch(store, { vector: new Float32Array(384), text: odd, limit: 5, minSimilarity: 0.2, confidentSimilarity: 0.2 }));
  }
});

test('hybridSearch: the keyword weight comes from the caller; 0 orders by meaning alone', () => {
  const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const v = (...xs: number[]) => { const a = Float32Array.from(xs); const n = Math.hypot(...xs); return a.map((x) => x / n); };
  // "alpha" is the closest by meaning but shares no word with the query; "zebra" is second by meaning and a keyword hit.
  const alpha = store.insert({ kind: 'decision', content: 'alpha note', project: null, tags: [], embedding: v(1, 0, 0), by: 'x' });
  const zebra = store.insert({ kind: 'decision', content: 'zebra note', project: null, tags: [], embedding: v(0.9, 0.43, 0), by: 'x' });
  const q = { vector: v(1, 0, 0), text: 'zebra', limit: 5, minSimilarity: 0.5, confidentSimilarity: 0.5 };
  assert.deepEqual(hybridSearch(store, { ...q, keywordWeight: 0.5 }).map((h) => h.memory.id), [zebra.id, alpha.id]);
  assert.deepEqual(hybridSearch(store, q).map((h) => h.memory.id), [zebra.id, alpha.id], 'default stays 0.5');
  assert.deepEqual(hybridSearch(store, { ...q, keywordWeight: 0 }).map((h) => h.memory.id), [alpha.id, zebra.id]);
});

test('findSimilar returns only matches at or above threshold, same kind', async () => {
  const e = createFakeEmbedder(); const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const embedding = await e.embed('Has a NAS', 'passage');
  store.insert({ kind: 'profile', content: 'Has a NAS', project: null, tags: [], embedding, by: 'x' });
  store.insert({ kind: 'decision', content: 'Has a NAS', project: null, tags: [], embedding, by: 'x' });
  const r = findSimilar(store, await e.embed('has a nas', 'query'), { kind: 'profile' }, 0.9);
  assert.equal(r.length, 1);
  assert.equal(r[0].memory.kind, 'profile');
  assert.ok(Math.abs(r[0].similarity - 1) < 1e-4);
});

/** Unit vector with cosine `c` to axis 0. */
function at(c: number): Float32Array {
  const v = new Float32Array(EMBEDDING_DIM);
  v[0] = c; v[1] = Math.sqrt(1 - c * c);
  return v;
}

test('hybridSearch returns only keyword hits or vectors at or above the floor', () => {
  const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const add = (content: string, embedding: Float32Array) =>
    store.insert({ kind: 'decision', content, project: null, tags: [], embedding, by: 'x' });
  const axis = at(1);
  const close = add('close match', at(0.9));
  add('filler entry', at(0.7));
  const keyword = add('zebra keyword only', at(0));
  const r = hybridSearch(store, { vector: axis, text: 'zebra', limit: 8, minSimilarity: 0.8, confidentSimilarity: 0.85 });
  assert.deepEqual(r.map((x) => x.memory.id).sort(), [close.id, keyword.id].sort());
  assert.deepEqual(hybridSearch(store, { vector: axis, text: 'nothing', limit: 8, minSimilarity: 0.95, confidentSimilarity: 0.95 }), []);
});

test('hybridSearch marks recalled only keyword hits and vectors at or above the confident level', () => {
  const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const add = (content: string, embedding: Float32Array) =>
    store.insert({ kind: 'decision', content, project: null, tags: [], embedding, by: 'x' });
  const confident = add('confident match', at(0.9));
  const between = add('plausible match', at(0.82));
  const filler = add('filler entry', at(0.7));
  const keyword = add('zebra keyword only', at(0));
  const r = hybridSearch(store, { vector: at(1), text: 'zebra', limit: 8, minSimilarity: 0.8, confidentSimilarity: 0.86 });
  assert.deepEqual(r.map((x) => x.memory.id).sort(), [confident.id, between.id, keyword.id].sort());
  assert.ok(store.get(confident.id)!.lastRecalledAt, 'confident match marked');
  assert.ok(store.get(keyword.id)!.lastRecalledAt, 'keyword hit marked');
  assert.equal(store.get(between.id)!.lastRecalledAt, null, 'returned but below the confident level: not marked');
  assert.equal(store.get(filler.id)!.lastRecalledAt, null);
});

test('hybridSearch neither returns nor marks recalled a memory that shares only filler words with the query', () => {
  const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const old = store.insert({ kind: 'decision', content: 'The mini PC runs the arr stack', project: null, tags: [], embedding: at(0), by: 'x' });
  const r = hybridSearch(store, { vector: at(1), text: 'what is the weather', limit: 8, minSimilarity: 0.8, confidentSimilarity: 0.86 });
  assert.deepEqual(r, []);
  assert.equal(store.get(old.id)!.lastRecalledAt, null);
});

test('hybridSearch keeps vector matches within the window of the best one, never below the absolute floor', () => {
  const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const add = (content: string, embedding: Float32Array) =>
    store.insert({ kind: 'decision', content, project: null, tags: [], embedding, by: 'x' });
  // Like a Spanish question against English memories: every similarity is low, the right one is still the best.
  const best = add('best match', at(0.79));
  const near = add('near the best', at(0.78));
  add('too far from the best', at(0.76));
  const q = { vector: at(1), text: 'nada', limit: 8, minSimilarity: 0.75, confidentSimilarity: 0.86 };
  assert.deepEqual(hybridSearch(store, { ...q, window: 0.015 }).map((x) => x.memory.id), [best.id, near.id]);
  assert.deepEqual(hybridSearch(store, { ...q, window: 0.015, minSimilarity: 0.8 }), []);
});

test('keyword search matches other forms of a word', () => {
  const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const m = store.insert({ kind: 'decision', content: 'Two more battery packs are due', project: null, tags: [], embedding: at(0), by: 'x' });
  for (const q of ['batteries', 'pack', 'battery']) {
    assert.deepEqual(hybridSearch(store, { vector: at(1), text: q, limit: 8, minSimilarity: 0.9, confidentSimilarity: 0.9 }).map((x) => x.memory.id), [m.id], q);
  }
});

test('a keyword-only match ranks below the best match by meaning', () => {
  const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const add = (content: string, embedding: Float32Array) =>
    store.insert({ kind: 'decision', content, project: null, tags: [], embedding, by: 'x' });
  const keyword = add('zebra keyword only', at(0));
  const meaning = add('close in meaning', at(0.95));
  // Enough weaker memories that the keyword match is not among the vector candidates at all.
  for (let i = 0; i < 60; i++) add(`filler ${i}`, at(0.5));
  const r = hybridSearch(store, { vector: at(1), text: 'zebra', limit: 8, minSimilarity: 0.9, confidentSimilarity: 0.9 });
  assert.deepEqual(r.map((x) => x.memory.id), [meaning.id, keyword.id]);
});

test('findSimilar skips excluded ids', async () => {
  const e = createFakeEmbedder(); const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const text = 'wildlog listens on port 8080 behind the caddy proxy on the mini pc';
  const a = store.insert({ kind: 'decision', content: text, project: 'wildlog', tags: [], embedding: await e.embed(text, 'passage'), by: 'x' });
  const v = await e.embed(text, 'passage');
  assert.deepEqual(findSimilar(store, v, { kind: 'decision', project: 'wildlog' }, 0.9).map((s) => s.memory.id), [a.id]);
  assert.deepEqual(findSimilar(store, v, { kind: 'decision', project: 'wildlog', exclude: new Set([a.id]) }, 0.9), []);
});

// ---- Replaced facts (section 16) ----

/** A unit vector at cosine `c` to e0, on its own axis `axis` otherwise. */
const unitAt = (c: number, axis: number) => { const v = new Float32Array(EMBEDDING_DIM); v[0] = c; v[axis] = Math.sqrt(1 - c * c); return v; };
const Q = unitAt(1, 1);
function replacedWorld() {
  const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date('2026-11-04T10:00:00Z'));
  let axis = 2;
  const add = (c: number, content = `fact ${axis}`) => store.insert({ kind: 'decision', content, project: 'wildlog', tags: [], embedding: unitAt(c, axis++), by: 'x' }).id;
  const newest = add(0.1, 'the newest fact replaces the others');
  const replaced = (c: number, content?: string) => { const id = add(c, content); store.supersessions.add(id, newest, 'owner'); return id; };
  return { db, store, add, replaced };
}
const search = (store: MemoryStore, extra: Record<string, unknown>) => hybridSearch(store, { vector: Q, text: 'zzzz', limit: 8, minSimilarity: 0.2, confidentSimilarity: 0.2, touch: false, ...extra } as any);
const strip = (rs: { memory: { id: string }; score: number; replaced?: true }[]) => rs.map((r) => ({ id: r.memory.id, score: r.score, replaced: r.replaced }));

test('keyword-only search skips embeddings and still separates replaced results', (t) => {
  const { store, add, replaced } = replacedWorld();
  const old = replaced(0.9, 'orchards past');
  const current = add(0.7, 'orchards now');
  const vectors = t.mock.method(store, 'activeEmbeddings');
  const hits = search(store, { text: 'orchards', vector: new Float32Array(EMBEDDING_DIM), replaced: 'include' });
  assert.deepEqual(hits.map((h) => [h.memory.id, h.sure]), [[current, true], [old, false]]);
  assert.equal(vectors.mock.callCount(), 0);
});

test('joint ranking reads the vectors once and fetches the chosen facts in batches', (t) => {
  const { store, add, replaced } = replacedWorld();
  const first = add(0.93), second = add(0.77), old = replaced(0.84);
  const vectors = t.mock.method(store, 'activeEmbeddings');
  const get = t.mock.method(store, 'get');
  const hits = search(store, { replaced: 'include' });
  assert.deepEqual(hits.map((h) => h.memory.id), [first, second, old]);
  assert.equal(vectors.mock.callCount(), 1);
  assert.equal(get.mock.callCount(), 0);
});

test('with include, the current hits are exactly the hide result and replaced hits follow', () => {
  const { store, add, replaced } = replacedWorld();
  add(0.9); add(0.85); add(0.8);
  const r1 = replaced(0.95); const r2 = replaced(0.88);
  const hide = strip(search(store, {}));
  const include = strip(search(store, { replaced: 'include', replacedLimit: 5 }));
  assert.deepEqual(include.slice(0, hide.length), hide);
  assert.deepEqual(include.slice(hide.length).map((r) => [r.id, r.replaced]), [[r1, true], [r2, true]]);
});

test('a replaced fact can\'t set the floor', () => {
  const { store, add, replaced } = replacedWorld();
  add(0.5); add(0.5);
  const top = replaced(1);
  // The floor is 0.5 - 0.015 = 0.485 from the best current fact; from the replaced one at 1.0 it would be 0.985.
  const near = replaced(0.49);
  const hide = strip(search(store, { window: 0.015 }));
  assert.ok(hide.length >= 2);
  const include = strip(search(store, { window: 0.015, replaced: 'include' }));
  assert.deepEqual(include.slice(0, hide.length), hide);
  assert.deepEqual(include.slice(hide.length).map((r) => r.id), [top, near]);
});

test('recall\'s replaced hits follow even when they rank below the limit', () => {
  const { store, add, replaced } = replacedWorld();
  const c1 = add(0.9); const c2 = add(0.85); add(0.8);
  const r = replaced(0.75);
  assert.deepEqual(strip(search(store, { limit: 2, replaced: 'include' })).map((x) => x.id), [c1, c2, r]);
  const { store: s2, add: add2, replaced: rep2 } = replacedWorld();
  add2(0.9); add2(0.85);
  const seven = [0.7, 0.69, 0.68, 0.67, 0.66, 0.65, 0.64].map((c) => rep2(c));
  const out = strip(search(s2, { limit: 2, replaced: 'include' })).filter((x) => x.replaced);
  assert.deepEqual(out.map((x) => x.id), seven.slice(0, 5));
  const { store: s3, add: add3, replaced: rep3 } = replacedWorld();
  add3(0.9);
  const low = rep3(0.5);
  assert.ok(!search(s3, { window: 0.3, replaced: 'include' }).some((x) => x.memory.id === low));
  const kw = rep3(0.5, 'zzzz is in this replaced fact');
  assert.ok(search(s3, { window: 0.3, replaced: 'include' }).some((x) => x.memory.id === kw));
});

test('with joint-top, replaced facts outside the joint top limit are not counted', () => {
  const { store, add, replaced } = replacedWorld();
  add(0.9); add(0.85); add(0.8);
  const r = replaced(0.75);
  assert.equal(search(store, { limit: 2, replaced: 'include', replacedCut: 'joint-top', replacedLimit: 20 }).filter((x) => x.replaced).length, 0);
  assert.deepEqual(search(store, { limit: 4, replaced: 'include', replacedCut: 'joint-top', replacedLimit: 20 }).filter((x) => x.replaced).map((x) => x.memory.id), [r]);
});

test('replaced facts are never marked recalled', () => {
  const { store, add, replaced } = replacedWorld();
  const c = add(0.9);
  const r = replaced(0.95, 'zzzz keyword hit too');
  const out = search(store, { replaced: 'include', touch: true });
  assert.ok(out.some((x) => x.memory.id === r));
  assert.equal(store.get(r)!.lastRecalledAt, null);
  assert.notEqual(store.get(c)!.lastRecalledAt, null);
});

test('hybridSearch: pool returns more current results than limit, and sure says which would be marked recalled', () => {
  const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const add = (content: string, embedding: Float32Array) =>
    store.insert({ kind: 'decision', content, project: null, tags: [], embedding, by: 'x' });
  const confident = add('confident match', at(0.9));
  const between = add('plausible match', at(0.82));
  const keyword = add('zebra keyword only', at(0));
  const q = { vector: at(1), text: 'zebra', limit: 1, minSimilarity: 0.8, confidentSimilarity: 0.86, touch: false };
  assert.equal(hybridSearch(store, q).length, 1);
  const r = hybridSearch(store, { ...q, pool: 3 });
  assert.equal(r.length, 3);
  const sure = new Map(r.map((x) => [x.memory.id, x.sure]));
  assert.deepEqual([sure.get(confident.id), sure.get(keyword.id), sure.get(between.id)], [true, true, false]);
});

// ---- Places kept beside the pool, and results beyond it ----

/** Adds facts and searches for "zebra" with a vector on axis 0; `ids` gives the ids found, in order. */
function placesWorld() {
  const db = openDb(':memory:'); const store = new MemoryStore(db, () => new Date());
  const add = (content: string, embedding: Float32Array, kind: 'decision' | 'summary' = 'decision') =>
    store.insert({ kind, content, project: null, tags: [], embedding, by: 'x' }).id;
  const find = (extra: Partial<Parameters<typeof hybridSearch>[1]>) =>
    hybridSearch(store, { vector: at(1), text: 'zebra', limit: 2, minSimilarity: 0.8, confidentSimilarity: 0.8, touch: false, ...extra });
  const ids = (extra: Partial<Parameters<typeof hybridSearch>[1]>) => find(extra).map((h) => h.memory.id);
  const recalled = () => store.list({}).filter((m) => m.lastRecalledAt !== null).map((m) => m.id).sort();
  return { store, add, find, ids, recalled };
}
/** `n` weaker facts: with 50 closer ones, a fact far in meaning is no candidate by meaning at all. */
function crowd(world: ReturnType<typeof placesWorld>, n: number): void {
  for (let i = 0; i < n; i++) world.add(`filler ${i}`, at(0.85));
}
function keywordWorld() {
  const world = placesWorld();
  const near = [0.95, 0.94, 0.93].map((c) => world.add(`close in meaning ${c}`, at(c)));
  crowd(world, 47);
  const best = world.add('zebra zebra zebra', at(0));
  const worse = world.add('a long note about the paddock fence that names one zebra near its end', at(0));
  return { ...world, near, best, worse };
}

test('with a pool, the best keyword hits keep a place although their meaning puts them outside it', () => {
  const { ids, near, best, worse } = keywordWorld();
  assert.deepEqual(ids({ pool: 3, keywordPlaces: 1 }), [...near, best]);
  assert.deepEqual(ids({ pool: 3, keywordPlaces: 2 }), [...near, best, worse]);
});

test('no keyword hit keeps a place when keywordPlaces is 0 or left out', () => {
  const { ids, near } = keywordWorld();
  assert.deepEqual(ids({ pool: 3, keywordPlaces: 0 }), near);
  assert.deepEqual(ids({ pool: 3 }), near);
});

test('keywordPlaces does nothing without a pool', () => {
  const { ids, near } = keywordWorld();
  assert.deepEqual(ids({ keywordPlaces: 2 }), near.slice(0, 2));
});

test('a preferred kind\'s best facts are among the results although they rank below the pool, and the others stay', () => {
  const { add, ids } = placesWorld();
  const decisions = [0.95, 0.94, 0.93].map((c) => add(`decision ${c}`, at(c)));
  const statuses = [0.86, 0.85, 0.84].map((c) => add(`state ${c}`, at(c), 'summary'));
  assert.deepEqual(ids({ pool: 3 }), decisions);
  assert.deepEqual(ids({ pool: 3, prefer: { kind: 'summary', places: 2 } }), [...decisions, ...statuses.slice(0, 2)]);
});

test('a preferred kind is ranked on its own, so the window of the best fact of another kind does not drop it', () => {
  const { add, ids } = placesWorld();
  const decision = add('a decision', at(0.99));
  const status = add('a state', at(0.82), 'summary');
  assert.deepEqual(ids({ window: 0.02 }), [decision]);
  assert.deepEqual(ids({ window: 0.02, prefer: { kind: 'summary', places: 1 } }), [decision, status]);
});

const six = (world: ReturnType<typeof placesWorld>) => [0.95, 0.94, 0.93, 0.92, 0.91, 0.9].map((c) => world.add(`note ${c}`, at(c)));

test('with reach, the next results follow in the search\'s order up to that many, flagged beyond and not sure', () => {
  const world = placesWorld(); const all = six(world);
  const hits = world.find({ pool: 2, reach: 4 });
  assert.deepEqual(hits.map((h) => [h.memory.id, h.beyond, h.sure]), [
    [all[0], undefined, true], [all[1], undefined, true], [all[2], true, false], [all[3], true, false],
  ]);
});

test('results beyond the pool are never marked recalled', () => {
  const world = placesWorld(); const all = six(world);
  assert.equal(world.find({ pool: 2, reach: 4, touch: true }).length, 4);
  assert.deepEqual(world.recalled(), all.slice(0, 2).sort());
});

test('reach counts the facts that kept a place, and none comes twice', () => {
  const world = placesWorld(); const all = six(world);
  const status = world.add('a state', at(0.925), 'summary'); // fourth by meaning: kept by prefer, and next in line otherwise
  crowd(world, 43);
  const keyword = world.add('zebra keyword only', at(0));
  assert.deepEqual(world.ids({ pool: 3, keywordPlaces: 1, prefer: { kind: 'summary', places: 1 }, reach: 7 }),
    [all[0], all[1], all[2], keyword, status, all[3], all[4]]);
});

test('without reach nothing follows the pool and nothing is flagged beyond', () => {
  const world = placesWorld(); const all = six(world);
  const hits = world.find({ pool: 2 });
  assert.deepEqual(hits.map((h) => h.memory.id), all.slice(0, 2));
  assert.ok(hits.every((h) => !('beyond' in h)));
});

test('reach counts current results only: replaced ones follow them as before', () => {
  const world = placesWorld(); const all = six(world);
  const replaced = world.add('the old note', at(0.96));
  world.store.supersessions.add(replaced, all[0]!, 'owner');
  const hits = world.find({ pool: 2, reach: 4, replaced: 'include' });
  assert.deepEqual(hits.map((h) => h.memory.id), [...all.slice(0, 4), replaced]);
  assert.equal(hits.at(-1)!.replaced, true);
});
