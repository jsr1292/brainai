import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.js';
import { EdgeError, MAX_HOPS, type Relation } from './edges.js';
import { createFakeEmbedder } from './fakeEmbedder.js';
import { MemoryError, MemoryService } from './service.js';
import { MemoryStore } from './store.js';
import { MAX_CHAIN } from './supersessions.js';
import type { Kind } from './types.js';

const owner = { type: 'owner' } as const;
const claude = { type: 'ai', name: 'Claude' } as const;

function world() {
  let t = Date.parse('2026-12-01T10:00:00Z');
  const db = openDb(':memory:');
  const store = new MemoryStore(db, () => new Date(t));
  const service = new MemoryService(store, createFakeEmbedder(), { duplicateThreshold: 0.99, minRecallSimilarity: 0.2, recallConfidentSimilarity: 0.2 });
  const advance = () => { t += 60_000; };
  const texts = [
    'Labels are printed on a Brother printer', 'Orders ship on Tuesdays', 'The website runs on Hetzner', 'Invoices are numbered by year',
    'Photos are stored as JPEG', 'The newsletter goes out monthly', 'Stock is counted in January', 'Refunds take five days',
  ];
  let next = 0;
  const save = async (project: string | null = 'wildlog', kind: Kind = 'decision') => {
    advance();
    const r = await service.remember({ kind, content: texts[next] ?? `Fact number ${next}`, project: project ?? undefined, allowDuplicate: true }, owner);
    next++;
    assert.equal(r.status, 'saved');
    return (r as { memory: { id: string } }).memory.id;
  };
  const link = (a: string, relation: Relation, b: string) => { advance(); return store.edges.add({ srcId: a, relation, dstId: b }, owner); };
  const reach = (id: string, opts: Parameters<typeof store.edges.traverse>[1] = {}) => store.edges.traverse(id, opts).map((r) => [r.id, r.hop]);
  return { db, store, service, save, link, reach, advance };
}

const code = (c: string) => (e: unknown) => (e instanceof EdgeError || e instanceof MemoryError) && e.code === c;

test('an edge is added with who and when, read from both ends, and undone without losing the row', async () => {
  const { store, save } = world();
  const a = await save();
  const b = await save();
  const edge = store.edges.add({ srcId: a, relation: 'blocks', dstId: b, note: 'labels first' }, claude);
  assert.match(edge.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...edge, id: '', createdAt: '' }, { id: '', srcId: a, relation: 'blocks', dstId: b, note: 'labels first', createdAt: '', createdBy: 'Claude', undoneAt: null, undoneBy: null });
  assert.deepEqual(store.edges.from(a), [edge]);
  assert.deepEqual(store.edges.to(b), [edge]);
  assert.deepEqual(store.edges.from(b), []);
  assert.deepEqual(store.edges.to(a), []);
  store.edges.undo(edge.id, owner);
  assert.deepEqual(store.edges.from(a), []);
  assert.deepEqual(store.edges.traverse(a), []);
  const undone = store.edges.get(edge.id)!;
  assert.equal(undone.undoneBy, 'owner');
  assert.ok(undone.undoneAt);
  store.edges.undo(edge.id, claude);
  assert.deepEqual(store.edges.get(edge.id), undone);
  const again = store.edges.add({ srcId: a, relation: 'blocks', dstId: b }, owner);
  assert.notEqual(again.id, edge.id);
  store.edges.undo(edge.id, owner);
  assert.equal(store.edges.get(again.id)!.undoneAt, null, 'undoing the old one again leaves the new one');
});

test('the same live edge is returned as it is; same_as and relates_to either way round, the other relations only one way', async () => {
  const { db, store, save, link } = world();
  const a = await save();
  const b = await save();
  const first = link(a, 'part_of', b);
  assert.deepEqual(store.edges.add({ srcId: a, relation: 'part_of', dstId: b, note: 'again' }, claude), first);
  assert.notEqual(link(b, 'part_of', a).id, first.id);
  const same = link(a, 'same_as', b);
  assert.deepEqual(link(b, 'same_as', a), same);
  const related = link(a, 'relates_to', b);
  assert.deepEqual(store.edges.add({ srcId: b, relation: 'relates_to', dstId: a, note: 'the other way' }, claude), related);
  assert.equal((db.prepare('SELECT count(*) c FROM edges').get() as { c: number }).c, 4);
});

test('an unknown relation, a fact linked to itself and a fact that is not there or not current are refused', async () => {
  const { store, service, save, link } = world();
  const a = await save();
  const b = await save();
  const gone = await save();
  const old = await save();
  service.forget(gone, owner);
  store.supersessions.add(old, b, 'owner');
  assert.throws(() => link(a, 'supersedes' as Relation, b), code('invalid'));
  assert.throws(() => link(a, 'blocks', a), code('invalid'));
  assert.throws(() => link(a, 'blocks', 'nobody'), code('not_found'));
  assert.throws(() => link(gone, 'blocks', a), code('not_found'));
  assert.throws(() => link(a, 'blocks', old), code('invalid'));
  assert.deepEqual(store.edges.from(a), []);
});

test('a deleted fact never surfaces, and nothing is reached through it', async () => {
  const { store, service, save, link, reach } = world();
  const a = await save();
  const gone = await save();
  const behind = await save();
  const edge = link(a, 'relates_to', gone);
  link(gone, 'relates_to', behind);
  assert.deepEqual(reach(a), [[gone, 1], [behind, 2]]);
  service.forget(gone, owner);
  assert.deepEqual([reach(a), reach(gone), reach(behind)], [[], [], []]);
  assert.deepEqual([...store.edges.from(a), ...store.edges.to(gone), ...store.edges.from(gone), ...store.edges.to(behind)], []);
  assert.equal(store.edges.get(edge.id)!.undoneAt, null, 'the row stays');
});

test('a link follows a fact to the one that replaced it, however many times, and goes back when that is undone', async () => {
  const { store, save, link, reach } = world();
  const a = await save();
  const old = await save();
  const beyond = await save();
  const edge = link(a, 'blocks', old);
  link(old, 'part_of', beyond);
  const newer = await save();
  const newest = await save();
  const first = store.supersessions.add(old, newer, 'owner');
  store.supersessions.add(newer, newest, 'owner');
  const moved = { ...edge, dstId: newest };
  assert.deepEqual([store.edges.from(a), store.edges.to(newest), store.edges.get(edge.id)], [[moved], [moved], moved]);
  assert.deepEqual(reach(a), [[newest, 1], [beyond, 2]]);
  assert.deepEqual(store.edges.traverse(beyond).map((r) => [r.id, r.relation, r.path.length]), [[newest, 'part_of', 1], [a, 'blocks', 2]]);
  assert.deepEqual([[newer], []].map((replaced) => store.edges.broughtBy(replaced, newest)), [2, 0]);
  for (const id of [old, newer]) assert.deepEqual([reach(id), store.edges.from(id), store.edges.to(id)], [[], [], []], 'a replaced fact has none of its own');
  // The row never changed, so undoing the replacement is enough.
  store.supersessions.undo(first.id, 'owner');
  assert.deepEqual(store.edges.from(a), [edge]);
  assert.deepEqual(reach(a), [[old, 1], [beyond, 2]]);
  assert.deepEqual(reach(newest), []);
});

test('a link made where one came along reads as one with it, and stays when the replacement is undone', async () => {
  const { db, store, save, link } = world();
  const a = await save();
  const b = await save();
  const old = await save();
  const came = link(a, 'relates_to', old);
  link(b, 'blocks', old);
  const next = await save();
  const row = store.supersessions.add(old, next, 'owner');
  const moved = { ...came, dstId: next };
  // Made for these two once, whichever way round it is said. The older one stands for both.
  assert.deepEqual([link(next, 'relates_to', a), link(a, 'relates_to', next), store.edges.from(a)], [moved, moved, [moved]]);
  // Unless only the new one says more.
  assert.equal(store.edges.add({ srcId: b, relation: 'blocks', dstId: next, note: 'labels first' }, claude).note, 'labels first');
  assert.equal((db.prepare('SELECT count(*) c FROM edges').get() as { c: number }).c, 4);
  store.supersessions.undo(row.id, 'owner');
  assert.deepEqual([store.edges.from(a), store.edges.to(a).map((e) => e.srcId)], [[came], [next]]);
  assert.deepEqual(store.edges.from(b).map((e) => [e.dstId, e.note]), [[old, null], [next, 'labels first']]);
});

test('the links a replacement brings are counted without those the fact had already', async () => {
  const { store, save, link } = world();
  const a = await save();
  const b = await save();
  const x = await save();
  const y = await save();
  const kept = await save();
  link(kept, 'relates_to', b);
  link(x, 'blocks', a);
  store.supersessions.add(x, kept, 'owner');
  assert.equal(store.edges.broughtBy([x], kept), 1);
  // The first of y's links says what the fact's own link says, the other one is new to it.
  link(b, 'relates_to', y);
  link(y, 'part_of', a);
  store.supersessions.add(y, kept, 'owner');
  assert.equal(store.edges.broughtBy([y], kept), 1);
  assert.equal(store.edges.broughtBy([x, y], kept), 2);
});

test('undoing a replacement puts back the links an assistant took off the newer fact since, not the ones the owner did', async () => {
  const { store, service, save, link, advance } = world();
  const a = await save();
  const b = await save();
  const c = await save();
  const old = await save();
  const before = link(c, 'blocks', old);
  service.unlink(before.id, claude);
  const dropped = link(a, 'blocks', old);
  const owners = link(b, 'blocks', old);
  const next = await save();
  const [row] = service.supersede([old], next, owner);
  advance();
  service.unlink(dropped.id, claude);
  service.unlink(owners.id, owner);
  assert.deepEqual(store.edges.to(next), []);
  service.undoSupersession(row!.id, owner);
  assert.deepEqual([store.edges.to(old), store.edges.to(next)], [[dropped], []]);
  assert.deepEqual([before, owners].map((e) => store.edges.get(e.id)!.undoneBy), ['Claude', 'owner']);
});

test('a link an assistant took off once the fact at its other end was replaced too comes back only with that one', async () => {
  const { store, service, save, link, advance } = world();
  const replace = async (old: string) => { const next = await save(); return { next, row: service.supersede([old], next, owner)[0]!.id }; };
  const permit = await save();
  const launch = await save();
  const edge = link(permit, 'blocks', launch);
  const filed = await replace(permit);
  const moved = await replace(launch);
  const arrived = await replace(filed.next);
  advance();
  service.unlink(edge.id, claude);
  // Nobody ever said that the permit that arrived blocks the first launch date.
  service.undoSupersession(moved.row, owner);
  assert.deepEqual(store.edges.to(launch), []);
  service.undoSupersession(arrived.row, owner);
  assert.deepEqual(store.edges.to(launch).map((e) => e.srcId), [filed.next]);
  service.undoSupersession(filed.row, owner);
  assert.deepEqual(store.edges.to(launch), [edge]);
  // The later of the two undone first: as it was before that one, then before the other.
  const again = { launch: await replace(launch), permit: await replace(permit) };
  advance();
  service.unlink(edge.id, claude);
  service.undoSupersession(again.permit.row, owner);
  assert.deepEqual(store.edges.from(permit).map((e) => e.dstId), [again.launch.next]);
  service.undoSupersession(again.launch.row, owner);
  assert.deepEqual(store.edges.from(permit), [edge]);
});

test('a link the owner took off stays off, with the one an assistant had taken off before to make it again', async () => {
  const { store, service, save, advance } = world();
  const old = await save();
  const other = await save();
  const first = service.link(old, 'blocks', other, claude, { note: 'labels first' });
  const next = await save();
  const [row] = service.supersede([old], next, owner);
  advance();
  // How an assistant changes a note: unlink and link again.
  service.unlink(first.id, claude);
  const again = service.link(next, 'blocks', other, claude, { note: 'labels before Tuesday' });
  advance();
  service.unlink(again.id, owner);
  // Nor does an assistant that makes it once more and takes it off undo what the owner said.
  service.unlink(service.link(next, 'blocks', other, claude).id, claude);
  service.undoSupersession(row!.id, owner);
  assert.deepEqual([store.edges.from(old), store.edges.from(next)], [[], []]);
  const [was, now] = [first, again].map((e) => store.edges.get(e.id)!);
  assert.deepEqual([was!.undoneBy, now!.undoneBy], ['owner', 'owner']);
  assert.ok(was!.undoneAt! < now!.undoneAt!, 'when each was taken off is kept');
});

test('a link taken off in the same millisecond as its other end was replaced is back once both replacements are undone', async () => {
  const { store, service, save, link } = world();
  const permit = await save();
  const launch = await save();
  const edge = link(permit, 'blocks', launch);
  const [moved] = service.supersede([launch], await save(), owner);
  const [arrived] = service.supersede([permit], await save(), owner);
  service.unlink(edge.id, claude);
  assert.equal(store.edges.get(edge.id)!.undoneAt, arrived!.createdAt);
  service.undoSupersession(moved!.id, owner);
  service.undoSupersession(arrived!.id, owner);
  assert.deepEqual(store.edges.from(permit), [edge]);
});

test('the owner removing a link an assistant took off first keeps it off, and leaves one made again since', async () => {
  const { store, service, save, link, advance } = world();
  const a = await save();
  const b = await save();
  const other = await save();
  const edges = [a, b].map((id) => link(id, 'blocks', other));
  const { memory, rows } = await service.mergeFacts({ ids: [a, b], content: 'Labels are printed before orders ship', kind: 'decision', by: 'Claude', replacedBy: 'owner' });
  advance();
  service.unlink(edges[0]!.id, claude);
  const takenOff = edges.map((e) => store.edges.get(e.id)!);
  advance();
  const again = service.link(memory.id, 'blocks', other, claude);
  // Remove, on a page opened before the assistant took it off.
  service.unlink(edges[0]!.id, owner);
  assert.deepEqual(edges.map((e) => store.edges.get(e.id)), takenOff.map((e) => ({ ...e, undoneBy: 'owner' })));
  assert.deepEqual(store.edges.from(memory.id), [again]);
  service.undoMerge(memory.id, rows.map((r) => r.id));
  assert.deepEqual([a, b].map((id) => store.edges.from(id)), [[], []]);
});

test('a merge taken back gives each fact its links again, also one an assistant took off the merged fact', async () => {
  const { service, save, link, reach, advance } = world();
  const a = await save();
  const b = await save();
  const c = await save();
  link(a, 'part_of', c);
  link(b, 'part_of', c);
  const { memory, rows } = await service.mergeFacts({ ids: [a, b], content: 'Labels are printed before orders ship', kind: 'decision', by: 'Claude', replacedBy: 'owner' });
  advance();
  service.unlink(service.connections(memory.id)[0]!.edgeId, claude);
  assert.deepEqual(reach(c), []);
  service.undoMerge(memory.id, rows.map((r) => r.id));
  assert.deepEqual(reach(c), [[a, 1], [b, 1]]);
});

test('facts that became one are not linked to themselves, and a link they both had is one, taken back whole', async () => {
  const { store, save, link, reach } = world();
  const a = await save();
  const b = await save();
  const c = await save();
  const pair = link(a, 'same_as', b);
  const plain = link(a, 'part_of', c);
  const noted = store.edges.add({ srcId: b, relation: 'part_of', dstId: c, note: 'the label step' }, claude);
  const merged = await save();
  const rows = [a, b].map((id) => store.supersessions.add(id, merged, 'owner'));
  assert.deepEqual(store.edges.from(merged), [{ ...noted, srcId: merged }], 'the one with a note stands for both');
  assert.deepEqual(store.edges.to(merged), []);
  assert.deepEqual(reach(merged), [[c, 1]]);
  store.edges.undo(noted.id, owner);
  assert.deepEqual(reach(merged), []);
  assert.deepEqual([pair, plain, noted].map((e) => store.edges.get(e.id)!.undoneBy), [null, 'owner', 'owner']);
  // Two facts again: what linked them counts again, what was taken back does not.
  for (const r of rows) store.supersessions.undo(r.id, 'owner');
  assert.deepEqual(reach(a), [[b, 1]]);
});

test('traverse follows edges both ways, gives each fact once with its nearest way, and stops at hops and limit', async () => {
  const { store, save, link, reach } = world();
  const a = await save();
  const b = await save();
  const c = await save();
  const d = await save();
  const e = await save();
  const ab = link(a, 'part_of', b);
  const cb = link(c, 'blocks', b);
  const cd = link(c, 'reuses', d);
  link(d, 'relates_to', e);
  link(c, 'relates_to', a); // a loop, and a shorter way to c
  assert.deepEqual(reach(a), [[b, 1], [c, 1], [d, 2]]);
  assert.deepEqual(reach(a, { maxHops: 1 }), [[b, 1], [c, 1]]);
  assert.deepEqual(reach(a, { maxHops: 3 }), [[b, 1], [c, 1], [d, 2], [e, 3]]);
  assert.deepEqual(reach(a, { limit: 2 }), [[b, 1], [c, 1]]);
  assert.deepEqual(reach(a, { limit: 3 }), [[b, 1], [c, 1], [d, 2]]);
  const viaTypes = store.edges.traverse(a, { maxHops: 5, relations: ['part_of', 'blocks', 'reuses'] });
  assert.deepEqual(viaTypes.map((r) => [r.id, r.hop, r.relation]), [[b, 1, 'part_of'], [c, 2, 'blocks'], [d, 3, 'reuses']]);
  assert.deepEqual(viaTypes[2]!.path, [ab, cb, cd]);
  assert.deepEqual(reach(a, { relations: [] }), []);
  assert.throws(() => store.edges.traverse(a, { relations: ['supersedes' as Relation] }), code('invalid'));
});

test('the hops of a traversal are capped, whatever is asked', async () => {
  const { save, link, reach } = world();
  const ids: string[] = [];
  for (let i = 0; i < MAX_HOPS + 2; i++) ids.push(await save());
  for (let i = 1; i < ids.length; i++) link(ids[i - 1]!, 'blocks', ids[i]!);
  assert.equal(reach(ids[0]!, { maxHops: 1000 }).length, MAX_HOPS);
});

test('the service links for an assistant at once, checks the note, and unlinks', async () => {
  const { service, save } = world();
  const a = await save();
  const b = await save();
  assert.throws(() => service.link(a, 'blocks', b, claude, { note: 'x'.repeat(301) }), code('invalid'));
  assert.throws(() => service.link(a, 'blocks', b, claude, { note: `the key is sk-ant-api03-${'A1b2C3d4'.repeat(6)}` }), code('secret_detected'));
  assert.throws(() => service.link(a, 'blocks', 'nobody', claude), code('not_found'));
  const edge = service.link(a, 'blocks', b, claude, { note: '  labels first  ' });
  assert.equal(edge.note, 'labels first');
  assert.equal(edge.createdBy, 'Claude');
  assert.equal(service.unlink(edge.id, owner).undoneBy, 'owner');
  assert.equal(service.unlink(edge.id, claude).undoneBy, 'owner');
  assert.throws(() => service.unlink('nothing', owner), code('not_found'));
});

test('connections gives the facts with the way they point, and a read-only scope hides and does not pass through', async () => {
  const { service, save, link } = world();
  const a = await save('wildlog');
  const sub = await save('wildlog/app');
  const other = await save('elsewhere');
  const beyond = await save('wildlog');
  const me = await save('wildlog', 'profile');
  link(a, 'part_of', sub);
  link(other, 'blocks', a);
  link(other, 'relates_to', beyond);
  link(me, 'relates_to', a);
  const all = service.connections(a);
  assert.deepEqual(all.map((c) => [c.id, c.relation, c.direction, c.via, c.hop]), [
    [sub, 'part_of', 'out', a, 1], [other, 'blocks', 'in', a, 1], [me, 'relates_to', 'in', a, 1], [beyond, 'relates_to', 'out', other, 2],
  ]);
  assert.equal(all[0]!.project, 'wildlog/app');
  assert.equal(all[0]!.kind, 'decision');
  assert.deepEqual(service.connections(a, { projects: ['wildlog'] }).map((c) => c.id), [sub]);
  assert.deepEqual(service.connections(a, { projects: ['wildlog', 'elsewhere'] }).map((c) => c.id), [sub, other, beyond]);
  assert.throws(() => service.connections(other, { projects: ['wildlog'] }), code('not_found'));
  assert.throws(() => service.connections(me, { projects: ['wildlog'] }), code('not_found'));
  assert.throws(() => service.connections(a, { projects: [] }), code('not_found'));
  assert.throws(() => service.connections('nobody'), code('not_found'));
});

test('connections of a replaced fact are those of the one that replaced it, when the connection may read that one', async () => {
  const { store, service, save, link } = world();
  const old = await save('wildlog');
  const near = await save('wildlog');
  link(old, 'blocks', near);
  const next = await save('elsewhere');
  store.supersessions.add(old, next, 'owner');
  assert.deepEqual(service.connections(old).map((c) => [c.id, c.direction, c.via]), [[near, 'out', next]]);
  assert.deepEqual(service.connections(near).map((c) => [c.id, c.direction, c.via]), [[next, 'in', near]]);
  assert.deepEqual(service.connections(old, { projects: ['wildlog', 'elsewhere'] }).map((c) => c.id), [near]);
  // The scope is asked of the fact that stands there now.
  assert.deepEqual(service.connections(old, { projects: ['wildlog'] }), []);
  assert.deepEqual(service.connections(near, { projects: ['wildlog'] }), []);
  // However many replacements later that one came.
  let last = next;
  for (let i = 0; i < MAX_CHAIN; i++) {
    const newer = await save('wildlog');
    store.supersessions.add(last, newer, 'owner');
    last = newer;
  }
  assert.deepEqual(service.connections(old).map((c) => [c.id, c.via]), [[near, last]]);
});
