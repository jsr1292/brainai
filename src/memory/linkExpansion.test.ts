import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../config.js';
import { activeCutOffs, memoryCutOffs } from '../models/cutOffs.js';
import { SwitchableReranker } from '../models/switchable.js';
import { makeService } from '../testing/helpers.js';
import { EMBEDDING_DIM, type Embedder } from './embedder.js';
import { withFallback } from './remoteReranker.js';
import type { Reranker } from './reranker.js';
import { LINK_EXPANSION_MAX, LINK_EXPANSION_SEEDS, MemoryService } from './service.js';
import type { Kind, Memory } from './types.js';

const owner = { type: 'owner' } as const;

function at(c: number): Float32Array {
  const v = new Float32Array(EMBEDDING_DIM);
  v[0] = c; v[1] = Math.sqrt(1 - c * c);
  return v;
}
/**
 * The search finds "ladder" facts (the lower their number, the closer) and never "zebra" ones: no shared word, nothing
 * in common by meaning. So a zebra fact reaches the reranker only through a link.
 */
const embedder: Embedder = {
  async embed(text, purpose) {
    if (purpose === 'query') return at(1);
    return at(text.includes('zebra') ? 0 : 0.95 - 0.01 * Number(/ladder \D*(\d+)/.exec(text)?.[1] ?? 20));
  },
};

/** Scores a text with `score`; by default every zebra fact beats every ladder fact. */
function fakeReranker(o: { online?: boolean; score?: (text: string) => number } = {}) {
  const sent: string[] = [];
  const score = o.score ?? ((text: string) => (text.includes('zebra') ? 5 : 1));
  const reranker: Reranker = { ...(o.online && { online: true }), async score(_q, texts) { sent.push(...texts); return texts.map(score); } };
  return { reranker, sent };
}

const cuts = { duplicateThreshold: 0.99, minRecallSimilarity: 0.2, recallConfidentSimilarity: 0.2 };

function world() {
  const { db, store, service: saver } = makeService({ embedder, serviceOpts: cuts });
  const save = async (content: string, kind: Kind = 'decision', project: string | null = 'shed'): Promise<Memory> => {
    const r = await saver.remember({ kind, content, project: project ?? undefined, allowDuplicate: true, newProject: true }, owner);
    assert.equal(r.status, 'saved', content);
    return (r as { memory: Memory }).memory;
  };
  const ladders = async (n: number, project = 'shed'): Promise<Memory[]> => {
    const out: Memory[] = [];
    for (let i = 0; i < n; i++) out.push(await save(`ladder rule ${i}`, 'decision', project));
    return out;
  };
  const link = (a: Memory, b: Memory) => store.edges.add({ srcId: a.id, relation: 'relates_to', dstId: b.id }, owner);
  /** A service over the same brain; `linkExpansion` left out means the default. */
  const recaller = (o: { reranker?: Reranker; linkExpansion?: boolean; rerankPrior?: number } = {}) => new MemoryService(store, embedder, { ...cuts, ...o });
  return { db, store, saver, save, ladders, link, recaller };
}

const q = { query: 'ladder storage', touch: false };
const idsOf = (rows: { memory: { id: string } }[]) => rows.map((r) => r.memory.id);

/** A brain with several kinds of link, not yet made. */
async function mixed() {
  const w = world();
  const own = await w.ladders(12);
  const status = await w.save('ladder state 13: two are bent', 'summary');
  const near = await w.save('zebra hooks are by the door');
  const far = await w.save('zebra paint dries overnight', 'summary', 'attic');
  const linkAll = () => { w.link(own[0]!, near); w.link(far, own[1]!); w.link(status, near); w.link(own[2]!, own[3]!); };
  return { ...w, own, status, near, far, linkAll };
}

const QUERIES = [
  q,
  { ...q, limit: 3, reach: 6 },
  { ...q, project: 'shed' },
  { ...q, prefer: 'summary' as const },
  { ...q, kind: 'decision' as const, limit: 20 },
  { ...q, alt: ['ladder shelf'] },
  { ...q, projects: ['shed', 'attic'] },
];

test('flag OFF (the default) with links in the brain: recall is exactly what it is with no links', async () => {
  const w = await mixed();
  const variants = [
    { name: 'default, reranker', linkExpansion: undefined, rerank: true },
    { name: 'false, reranker', linkExpansion: false, rerank: true },
    { name: 'default, no reranker', linkExpansion: undefined, rerank: false },
  ];
  const run = async () => {
    const out: { name: string; rows: Awaited<ReturnType<MemoryService['recall']>>; sent: string[] }[] = [];
    for (const v of variants) {
      const r = fakeReranker();
      const service = w.recaller({ reranker: v.rerank ? r.reranker : undefined, linkExpansion: v.linkExpansion });
      for (const query of QUERIES) out.push({ name: v.name, rows: await service.recall(query), sent: r.sent.splice(0) });
    }
    return out;
  };
  const unlinked = await run();
  w.linkAll();
  // With the flag off the links are never even read.
  const traverse = w.store.edges.traverse;
  w.store.edges.traverse = () => { throw new Error('the links were read with the flag off'); };
  const linked = await run();
  w.store.edges.traverse = traverse;
  assert.deepEqual(linked.map((r) => idsOf(r.rows)), unlinked.map((r) => idsOf(r.rows)));
  assert.deepEqual(linked, unlinked);
  // Not vacuous: the same brain answers differently with the flag on.
  const on = await w.recaller({ reranker: fakeReranker().reranker, linkExpansion: true }).recall(q);
  assert.notDeepEqual(idsOf(on), idsOf(linked[0]!.rows));
});

test('flag ON with no links: recall and the reranker\'s input are as with the flag OFF', async () => {
  const w = await mixed();
  for (const query of QUERIES) {
    const off = fakeReranker();
    const on = fakeReranker();
    const was = await w.recaller({ reranker: off.reranker }).recall(query);
    const is = await w.recaller({ reranker: on.reranker, linkExpansion: true }).recall(query);
    assert.deepEqual(is, was);
    assert.deepEqual(on.sent, off.sent);
  }
});

test('flag ON: facts linked either way are scored and can come back, one step only, and are not marked recalled', async () => {
  const w = world();
  const own = await w.ladders(12);
  const out = await w.save('zebra hooks are by the door');
  const into = await w.save('zebra paint dries overnight');
  const twoSteps = await w.save('zebra varnish is in the cellar');
  w.link(own[0]!, out);
  w.link(into, own[1]!);
  w.link(out, twoSteps);
  w.link(own[2]!, own[3]!);
  const r = fakeReranker();
  const rows = await w.recaller({ reranker: r.reranker, linkExpansion: true }).recall({ query: q.query });
  assert.deepEqual(idsOf(rows.slice(0, 2)).sort(), [out.id, into.id].sort());
  assert.equal(rows.length, 8);
  assert.ok(!idsOf(rows).includes(twoSteps.id));
  assert.equal(r.sent.length, 14);
  assert.equal(new Set(r.sent).size, 14, 'a linked fact already in the pool is not added again');
  assert.equal(w.store.get(out.id)!.lastRecalledAt, null);
  assert.equal(w.store.get(into.id)!.lastRecalledAt, null);
  assert.notEqual(w.store.get(own[0]!.id)!.lastRecalledAt, null);
});

test('flag ON: at most LINK_EXPANSION_MAX linked facts are added, from the first LINK_EXPANSION_SEEDS only', async () => {
  const w = world();
  const own = await w.ladders(LINK_EXPANSION_SEEDS + 2);
  const unseeded = await w.save('zebra beyond the seeds');
  w.link(own[LINK_EXPANSION_SEEDS]!, unseeded);
  const r = fakeReranker();
  const service = w.recaller({ reranker: r.reranker, linkExpansion: true });
  assert.ok(!idsOf(await service.recall({ ...q, limit: 20 })).includes(unseeded.id));
  assert.equal(r.sent.splice(0).length, own.length);
  for (let i = 0; i < LINK_EXPANSION_MAX + 4; i++) w.link(own[0]!, await w.save(`zebra spare part ${i}`));
  const rows = await service.recall({ ...q, limit: 20 });
  assert.equal(rows.filter((x) => x.memory.content.startsWith('zebra')).length, LINK_EXPANSION_MAX);
  assert.equal(r.sent.length, own.length + LINK_EXPANSION_MAX);
});

test('flag ON: a linked fact outside the project, a profile one, a deleted one or an inherited status stays out; one that replaced a linked fact stands for it', async () => {
  const w = world();
  // The parent exists before its sub-project.
  const inherited = await w.save('zebra decision of the parent', 'decision', 'house');
  await w.ladders(6, 'house/shed');
  const seed = await w.save('ladder rule 0 for the hooks', 'decision', 'house/shed');
  const good = await w.save('zebra good one', 'decision', 'house/shed');
  const elsewhere = await w.save('zebra of another project', 'decision', 'attic');
  const profile = await w.save('zebra profile of the owner', 'profile', null);
  const gone = await w.save('zebra forgotten one', 'decision', 'house/shed');
  const old = await w.save('zebra replaced one', 'decision', 'house/shed');
  const next = await w.save('zebra replacement', 'decision', 'house/shed');
  const parentStatus = await w.save('zebra state of the whole house', 'summary', 'house');
  for (const other of [good, inherited, elsewhere, profile, gone, old, parentStatus]) w.link(seed, other);
  w.saver.forget(gone.id, owner);
  w.store.supersessions.add(old.id, next.id, 'owner');

  const r = fakeReranker();
  const service = w.recaller({ reranker: r.reranker, linkExpansion: true });
  const zebras = async (query: Parameters<MemoryService['recall']>[0]) => {
    r.sent.length = 0;
    const rows = await service.recall(query);
    const found = rows.map((x) => x.memory.content).filter((c) => c.startsWith('zebra')).sort();
    assert.deepEqual(r.sent.filter((t) => t.startsWith('zebra')).sort(), found, 'what is filtered out is never scored either');
    return found;
  };
  assert.deepEqual(await zebras({ ...q, limit: 20, project: 'house/shed' }), ['zebra decision of the parent', 'zebra good one', 'zebra replacement']);
  // A read-only grant: the parent and other projects are outside it.
  assert.deepEqual(await zebras({ ...q, limit: 20, projects: ['house/shed'] }), ['zebra good one', 'zebra replacement']);
  // A kind: nothing of another kind.
  assert.deepEqual(await zebras({ ...q, limit: 20, project: 'house/shed', kind: 'decision' }), ['zebra decision of the parent', 'zebra good one', 'zebra replacement']);
  // With no filter at all, a profile, deleted or replaced fact still stays out.
  assert.deepEqual(await zebras({ ...q, limit: 20 }),
    ['zebra decision of the parent', 'zebra good one', 'zebra of another project', 'zebra replacement', 'zebra state of the whole house']);
});

test('flag ON with strict dates: a linked fact of another time stays out', async () => {
  const w = world();
  const own = await w.ladders(4);
  const other = await w.save('zebra of another time');
  w.link(own[0]!, other);
  w.db.prepare("UPDATE memories SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(other.id);
  const r = fakeReranker();
  const service = w.recaller({ reranker: r.reranker, linkExpansion: true });
  const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
  const range = { from: day(7), to: day(-1) };
  assert.ok(!idsOf(await service.recall({ ...q, range: { ...range, strict: true } })).includes(other.id));
  assert.ok(!r.sent.includes(other.content));
  assert.ok(idsOf(await service.recall({ ...q, range: { ...range, strict: false } })).includes(other.id));
});

test('flag ON: a linked fact the reranker ranks low is not returned, among the further ones either', async () => {
  const w = world();
  const own = await w.ladders(6);
  const other = await w.save('zebra of little use');
  w.link(own[0]!, other);
  const service = w.recaller({ reranker: fakeReranker({ score: (t) => (t.includes('zebra') ? -5 : 1) }).reranker, linkExpansion: true });
  const off = w.recaller({ reranker: fakeReranker().reranker });
  const query = { ...q, limit: 3, reach: 20 };
  assert.deepEqual(idsOf(await service.recall(query)), idsOf(await off.recall(query)));
  // Room to spare does not take it in either: it ranks below every fact the search found itself.
  assert.ok(!idsOf(await service.recall({ ...q, limit: 20 })).includes(other.id));
  // Pushed past the limit by a preferred kind, it is dropped as well.
  const status = await w.save('ladder state 8: all fine', 'summary');
  const high = w.recaller({ reranker: fakeReranker({ score: (t) => (t.includes('zebra') ? 5 : t.includes('state') ? 0 : 1) }).reranker, linkExpansion: true });
  const rows = await high.recall({ ...q, limit: 1, reach: 20, prefer: 'summary' });
  assert.equal(rows[0]!.memory.id, status.id);
  assert.ok(!idsOf(rows).includes(other.id));
});

test('flag ON: the best score is that of the facts returned, not of a linked one that was dropped', async () => {
  const w = world();
  const [own] = await w.ladders(1);
  w.link(own!, await w.save('zebra hooks are by the door'));
  const best = async (linkExpansion: boolean) => {
    let score: number | null | undefined;
    const r = fakeReranker({ score: (text) => (text.includes('zebra') ? -1 : -3) });
    // The search's own order weighs this much, so the linked fact ends last and is dropped.
    const rows = await w.recaller({ reranker: r.reranker, linkExpansion, rerankPrior: 4 }).recall({ ...q, report: (x) => { score = x.bestScore; } });
    assert.deepEqual(idsOf(rows), [own!.id]);
    assert.equal(r.sent.length, linkExpansion ? 2 : 1, 'it was scored');
    return score;
  };
  assert.deepEqual([await best(false), await best(true)], [-3, -3]);
});

test('flag ON, the reranker fails: no linked fact comes back', async () => {
  const w = world();
  const own = await w.ladders(3);
  w.link(own[0]!, await w.save('zebra hooks are by the door'));
  const failing: Reranker = { async score() { throw new Error('boom'); } };
  const query = { ...q, limit: 20, reach: 20 };
  const off = await w.recaller({ reranker: failing }).recall(query);
  const on = await w.recaller({ reranker: failing, linkExpansion: true }).recall(query);
  assert.deepEqual(on, off);
  assert.equal(on.length, 3);
});

test('flag ON with an online reranker: nothing linked is read or sent', async () => {
  const w = await mixed();
  w.linkAll();
  w.store.edges.traverse = () => { throw new Error('the links were read for an online reranker'); };
  const wraps: [string, (r: Reranker) => Reranker][] = [
    ['plain', (r) => r],
    ['with a local fallback', (r) => withFallback(r, fakeReranker().reranker)],
    ['switchable', (r) => new SwitchableReranker(withFallback(r, fakeReranker().reranker))],
  ];
  for (const [name, wrap] of wraps) {
    for (const query of QUERIES) {
      const off = fakeReranker({ online: true });
      const on = fakeReranker({ online: true });
      const was = await w.recaller({ reranker: wrap(off.reranker) }).recall(query);
      const is = await w.recaller({ reranker: wrap(on.reranker), linkExpansion: true }).recall(query);
      assert.deepEqual(is, was, name);
      assert.equal(on.sent.length, off.sent.length, name);
      assert.deepEqual(on.sent, off.sent, name);
      assert.ok(on.sent.length > 0, name);
    }
  }
});

test('LINK_EXPANSION is off unless set to true, and reaches the service\'s options', () => {
  const load = (LINK_EXPANSION?: string) => loadConfig({ PUBLIC_URL: 'http://localhost', LINK_EXPANSION });
  assert.equal(load().linkExpansion, false);
  assert.equal(load('').linkExpansion, false);
  assert.equal(load('false').linkExpansion, false);
  assert.equal(load('true').linkExpansion, true);
  assert.throws(() => load('yes'), /LINK_EXPANSION must be true or false/);
  const cut = activeCutOffs(load(), () => null);
  assert.equal(memoryCutOffs(cut, {}).linkExpansion, undefined);
  assert.equal(memoryCutOffs(cut, { linkExpansion: true }).linkExpansion, true);
});
