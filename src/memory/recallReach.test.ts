import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProjectStore } from '../projects/store.js';
import { makeService } from '../testing/helpers.js';
import { EMBEDDING_DIM, type Embedder } from './embedder.js';
import type { Reranker } from './reranker.js';
import type { Kind, Memory } from './types.js';

const owner = { type: 'owner' } as const;

function brain(opts: Parameters<typeof makeService>[0] = {}) {
  const ctx = makeService(opts);
  const save = async (content: string, kind: Kind = 'decision', project?: string): Promise<Memory> => {
    const r = await ctx.service.remember({ kind, content, project, allowDuplicate: true, newProject: true }, owner);
    assert.equal(r.status, 'saved');
    return (r as { memory: Memory }).memory;
  };
  const recalled = () => ctx.store.list({}).filter((m) => m.lastRecalledAt !== null).map((m) => m.id).sort();
  return { ...ctx, save, recalled };
}
const idsOf = (rows: { memory: { id: string } }[]) => rows.map((r) => r.memory.id);

async function heating() {
  const b = brain();
  for (let i = 0; i < 3; i++) await b.save(`greenhouse heating schedule rule ${i}`, 'decision', 'glasshouse');
  await b.save('glasshouse state: heating parts ordered from the supplier', 'summary', 'glasshouse');
  await b.save('orangery state: heating pipes lagged last week by two people', 'summary', 'orangery');
  return b;
}

test('prefer summary puts the matching statuses first and keeps the other facts after them', async () => {
  const { service } = await heating();
  const q = { query: 'greenhouse heating schedule', touch: false };
  const plain = await service.recall(q);
  assert.notEqual(plain[0]!.memory.kind, 'summary');
  const preferred = await service.recall({ ...q, prefer: 'summary' });
  assert.deepEqual(idsOf(preferred), idsOf([...plain.filter((r) => r.memory.kind === 'summary'), ...plain.filter((r) => r.memory.kind !== 'summary')]));
});

test('prefer has no effect when a kind is given', async () => {
  const { service } = await heating();
  const q = { query: 'greenhouse heating schedule', kind: 'decision' as const, touch: false };
  const preferred = await service.recall({ ...q, prefer: 'summary' });
  assert.deepEqual(idsOf(preferred), idsOf(await service.recall(q)));
  assert.ok(preferred.every((r) => r.memory.kind === 'decision'));
});

async function ladders(n = 10) {
  const b = brain();
  for (let i = 0; i < n; i++) await b.save(`ladder storage rule ${i}`);
  return b;
}

test('with reach, the facts past the limit follow flagged more, up to reach in all', async () => {
  const { service } = await ladders();
  const rows = await service.recall({ query: 'ladder storage rule', limit: 3, reach: 6, touch: false });
  assert.deepEqual(rows.map((r) => r.more), [undefined, undefined, undefined, true, true, true]);
  assert.equal(new Set(idsOf(rows)).size, 6);
});

test('with reach, only the facts within the limit are marked recalled', async () => {
  const { service, recalled } = await ladders();
  const rows = await service.recall({ query: 'ladder storage rule', limit: 3, reach: 6 });
  assert.deepEqual(recalled(), idsOf(rows.slice(0, 3)).sort());
});

test('a roadmap and status pinned on top are not listed again among the further facts', async () => {
  const { service, save } = brain();
  for (let i = 0; i < 10; i++) await save(`wildlog latest note ${i}`, 'decision', 'wildlog');
  const roadmap = await save('Now: wildlog icons\nNext: the release', 'roadmap', 'wildlog');
  const status = await save('wildlog state: beta is out', 'summary', 'wildlog');
  const rows = await service.recall({ query: "what's the latest on wildlog", limit: 4, reach: 20, touch: false });
  assert.deepEqual(idsOf(rows.slice(0, 2)), [roadmap.id, status.id]);
  assert.equal(rows.length, 12);
  assert.equal(new Set(idsOf(rows)).size, 12);
});

function at(c: number): Float32Array {
  const v = new Float32Array(EMBEDDING_DIM);
  v[0] = c; v[1] = Math.sqrt(1 - c * c);
  return v;
}
/** Every question is the same direction: "zebra" facts are far from it (only their words find them), "state" facts less close than the rest. */
const byWord: Embedder = { async embed(text, purpose) { return at(purpose === 'query' ? 1 : text.includes('zebra') ? 0 : text.includes('state') ? 0.5 : 0.9); } };

async function withReranker(online: boolean, keywordPlaces?: number) {
  const sent: string[] = [];
  const reranker: Reranker = { ...(online && { online: true }), async score(_q, texts) { sent.push(...texts); return texts.map(() => 1); } };
  const b = brain({ embedder: byWord, serviceOpts: { duplicateThreshold: 0.9, minRecallSimilarity: 0.2, recallConfidentSimilarity: 0.2, reranker, keywordPlaces } });
  return { ...b, sent };
}

async function paddock(online: boolean) {
  const b = await withReranker(online, 3);
  // 50 facts closer in meaning: only its word can find the zebra one, far below the pool.
  for (let i = 0; i < 50; i++) await b.save(`paddock fence note ${i}`);
  const zebra = await b.save('zebra crossing sign by the gate');
  const rows = await b.service.recall({ query: 'zebra', limit: 12, reach: 60, touch: false });
  return { ...b, rows, zebra };
}

test('a local reranker gets the keyword places', async () => {
  const { sent, zebra } = await paddock(false);
  assert.equal(sent.length, 21);
  assert.ok(sent.includes(zebra.content));
});

test('an online reranker is sent no fact that only a keyword place would add, and it can still follow as more', async () => {
  const { sent, rows, zebra } = await paddock(true);
  assert.equal(sent.length, 20);
  assert.ok(!sent.includes(zebra.content));
  assert.equal(rows.find((r) => r.memory.id === zebra.id)?.more, true);
});

async function herd(online: boolean) {
  const b = await withReranker(online);
  for (let i = 0; i < 25; i++) await b.save(`paddock fence note ${i}`);
  for (let i = 0; i < 15; i++) await b.save(`herd state ${i}`, 'summary', `herd${i}`);
  const rows = await b.service.recall({ query: 'paddock', prefer: 'summary', limit: 12, reach: 25, touch: false });
  return { ...b, rows };
}

test('a local reranker is sent the preferred kind\'s places on top of its pool', async () => {
  const { sent } = await herd(false);
  assert.equal(sent.length, 32);
});

test('an online reranker is sent at most 20 facts with a preferred kind, and the rest can still follow as more', async () => {
  const { sent, rows } = await herd(true);
  assert.equal(sent.length, 20);
  assert.equal(sent.filter((t) => t.includes('state')).length, 12);
  assert.equal(rows.length, 25);
  assert.ok(rows.filter((r) => r.more).some((r) => !sent.includes(r.memory.content)));
});

test('with a reranker too, only the facts within the limit are marked recalled', async () => {
  const { service, save, recalled } = await withReranker(false);
  for (let i = 0; i < 10; i++) await save(`paddock fence note ${i}`);
  const rows = await service.recall({ query: 'paddock', limit: 3, reach: 6 });
  assert.equal(rows.length, 6);
  assert.deepEqual(recalled(), idsOf(rows.slice(0, 3)).sort());
});

async function phrasingsOf(q: { query: string; alt?: string[] }) {
  const { service, db, save } = brain();
  await save('vino-db: bottle labels come out in two sizes', 'decision', 'vino-db');
  new ProjectStore(db, () => new Date()).setInfo('vino-db', { nicknames: ['cellar app'] }, 'owner');
  let got: { text: string; extra: boolean; vector: Float32Array }[] | undefined;
  await service.recall({ ...q, touch: false, report: (r) => { got = r.phrasings; } });
  return got!;
}

test('report gives the phrasings searched beside the question: the real project name, then the ones passed in alt', async () => {
  const got = await phrasingsOf({ query: 'is the cellar app done?', alt: ['how many sizes of bottle label'] });
  assert.deepEqual(got.map(({ text, extra }) => ({ text, extra })), [
    { text: 'is the cellar app done? (vino-db)', extra: false },
    { text: 'how many sizes of bottle label', extra: true },
  ]);
  assert.ok(got.every((p) => p.vector.length === EMBEDDING_DIM));
});

test('report gives no phrasing when only the question was searched', async () => {
  assert.deepEqual(await phrasingsOf({ query: 'bottle labels' }), []);
});

test('byIdOrShort takes a whole id or its first 8 characters, with or without an ellipsis', async () => {
  const { service, save } = brain();
  const m = await save('the shed key hangs behind the door');
  const short = m.id.slice(0, 8);
  for (const asked of [m.id, short, `${short}…`, `${short}...`]) assert.deepEqual(service.byIdOrShort(asked).map((x) => x.id), [m.id], asked);
});

test('byIdOrShort finds nothing for an unknown id', async () => {
  const { service, save } = brain();
  const m = await save('the shed key hangs behind the door');
  const other = m.id.startsWith('0') ? '1' : '0';
  for (const asked of [other.repeat(8), `${other.repeat(8)}…`, 'no-such-id']) assert.deepEqual(service.byIdOrShort(asked), [], asked);
});

test('byIdOrShort does not find a deleted fact by its short id', async () => {
  const { service, save } = brain();
  const m = await save('the shed key hangs behind the door');
  service.forget(m.id, owner);
  assert.deepEqual(service.byIdOrShort(m.id.slice(0, 8)), []);
});

const hint = { code: 'not_found', message: /Read the fact with recall and ids first, and use its whole id/ };

test('update with a short id is refused and says to read the fact first and use its whole id', async () => {
  const { service, save } = brain();
  const m = await save('the shed key hangs behind the door');
  await assert.rejects(service.update(`${m.id.slice(0, 8)}…`, { content: 'the shed key is in the drawer' }, owner), hint);
  assert.equal(service.get(m.id)!.content, m.content);
});

test('forget with a short id is refused with the same hint', async () => {
  const { service, save } = brain();
  const m = await save('the shed key hangs behind the door');
  assert.throws(() => service.forget(m.id.slice(0, 8), owner), hint);
  assert.equal(service.get(m.id)!.deletedAt, null);
});
