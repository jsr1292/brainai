import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePages, makeService, makeTidy } from '../testing/helpers.js';
import { ProjectStore } from '../projects/store.js';
import { MAX_PENDING_TIDY } from './tidyService.js';
import { MAX_DECISION_IDS, MAX_LISTED_IDS, Upkeep } from './upkeep.js';
import type { Memory, Kind } from './types.js';

const owner = { type: 'owner' as const };
const DAY = 86_400_000;

/** A brain on a clock that moves on by a second per save, and by days on request. */
function world() {
  let t = Date.parse('2026-11-01T10:00:00Z');
  const now = () => new Date(t);
  const given = makeService({ now });
  const pages = makePages(given, now);
  const registry = new ProjectStore(given.db, now);
  const tidy = makeTidy({ ...given, pages }, now);
  const upkeep = new Upkeep({ store: given.store, service: given.service, pages, registry, tidy, now });
  const wait = (days: number) => { t += days * DAY; };
  let n = 0;
  const save = async (over: { kind?: Kind; content?: string; project?: string; keys?: string; tags?: string[] } = {}): Promise<Memory> => {
    t += 1000;
    n++;
    const r = await given.service.remember({ kind: over.kind ?? 'decision', content: over.content ?? `fact${n} alpha${n} beta${n}`, project: over.project ?? 'homelab', keys: over.keys, tags: over.tags, allowDuplicate: true, separateWork: true }, owner) as { memory: Memory };
    return r.memory;
  };
  const many = async (count: number, over: Parameters<typeof save>[0] = {}) => { const out: Memory[] = []; for (let i = 0; i < count; i++) out.push(await save(over)); return out; };
  const change = async (id: string, content: string) => { t += 1000; await given.service.update(id, { content }, owner); };
  const page = async (body = 'Lead.\n\n## Key decisions\n- none yet\n\n## Stack\nSQLite.', project = 'homelab') => { t += 1000; if (!registry.get(project)) registry.create(project, { state: 'open' }, 'owner'); return pages.create({ title: `${project} — notes`, project, body }, 'owner'); };
  return { ...given, pages, registry, tidy, upkeep, save, many, change, page, wait };
}

test('a page the freshness rule flags is listed with its count, caught-up time and all its newer decision ids', async () => {
  const w = world();
  const p = await w.page();
  const five = await w.many(5);
  assert.deepEqual(w.upkeep.list().pages, { items: [], total: 0 }, 'under the freshness threshold');
  const sixth = await w.save();
  const { items, total } = w.upkeep.list().pages;
  assert.equal(total, 1);
  assert.deepEqual(items[0], {
    id: p.id, title: 'homelab — notes', project: 'homelab', version: 1, caught_up: p.caughtUp.at, count: 6,
    decisions: [...five, sixth].map((m) => m.id), linked: [],
  });
});

test('pages are listed worst first, at most 10 with the total, and a page flagged only by a linked fact counts', async () => {
  const w = world();
  for (let i = 0; i < 11; i++) {
    const old = await w.save({ project: `p${i}`, content: `engine${i} chosen` });
    await w.page(`Lead [[fact:${old.id}]].`, `p${i}`);
    await w.change(old.id, `engine${i} replaced now`);
  }
  await w.many(7, { project: 'p3' });
  const { items, total } = w.upkeep.list().pages;
  assert.equal(total, 11);
  assert.equal(items.length, 10);
  assert.equal(items[0]!.project, 'p3');
  assert.equal(items[0]!.count, 8);
  assert.equal(items[1]!.count, 1);
  assert.deepEqual(items[1]!.decisions, []);
  assert.deepEqual(items[1]!.linked.map((l) => l.why), ['changed']);
});

test('a page with more than 150 newer decisions shows only how many, so it takes no room from pages that can be done', async () => {
  const w = world();
  await w.page();
  const all = await w.many(MAX_DECISION_IDS + 3);
  const item = w.upkeep.list().pages.items[0]!;
  assert.equal(item.count, MAX_DECISION_IDS + 3);
  assert.deepEqual(item.decisions, []);
  assert.equal(item.more, all.length);
});

test('the next part of the list holds what did not fit in the first, and the last part has no cursor', async () => {
  const w = world();
  for (let i = 0; i < 12; i++) {
    const project = `p${String(i).padStart(2, '0')}`;
    await w.page(undefined, project);
    await w.save({ kind: 'summary', content: `${project} status words${i}`, project, keys: 'k' });
    await w.many(6, { project });
  }
  const first = w.upkeep.list();
  const second = w.upkeep.list(1);
  assert.equal(first.cursor, '1');
  assert.equal(second.cursor, undefined);
  assert.equal(first.pages.total, 12);
  assert.equal(new Set([...first.pages.items, ...second.pages.items].map((p) => p.id)).size, 12);
  assert.deepEqual([first.pages.items.length, second.pages.items.length], [10, 2]);
  assert.deepEqual([first.statuses.items.length, second.statuses.items.length], [12, 0]);
  assert.equal(new Set([...first.missing_keys.ids, ...second.missing_keys.ids]).size, 72);
});

test('when all pages together have more than 400 newer decisions, a page that no longer fits shows only how many, and a smaller one after it still shows its ids', async () => {
  const w = world();
  for (const [project, count] of [['big', 149], ['bigger', 150], ['third', 148], ['small', 6]] as const) {
    await w.page(undefined, project);
    await w.many(count, { project });
  }
  const { items } = w.upkeep.list().pages;
  assert.deepEqual(items.map((p) => [p.project, p.count, p.decisions.length, p.more]), [
    ['bigger', 150, 150, undefined], ['big', 149, 149, undefined], ['third', 148, 0, 148], ['small', 6, 6, undefined],
  ]);
  assert.ok(items.reduce((n, p) => n + p.decisions.length, 0) <= MAX_LISTED_IDS);
});

test('replaced and deleted facts, archived projects and profile facts never appear', async () => {
  const w = world();
  const profile = await w.service.remember({ kind: 'profile', content: 'likes short answers' }, owner) as { memory: Memory };
  await w.page(`Lead [[fact:${profile.memory.id}]].\n\n## Key decisions\n- none`);
  await w.change(profile.memory.id, 'likes long answers');
  const status = await w.save({ kind: 'summary', content: 'homelab status start' });
  const gone = await w.save();
  const replaced = await w.save();
  await w.service.forget(gone.id, owner);
  const winner = await w.service.remember({ kind: 'decision', content: 'zeta replaces it', project: 'homelab', supersedes: [replaced.id], allowDuplicate: true }, owner) as { memory: Memory };
  await w.many(6);
  const old = await w.save({ project: 'attic', content: 'attic status', kind: 'summary' });
  await w.page(undefined, 'attic');
  const attic = await w.many(6, { project: 'attic' });
  w.registry.setState('attic', 'archived', 'owner');
  w.wait(1);
  const list = w.upkeep.list();
  const text = JSON.stringify(list);
  for (const id of [profile.memory.id, gone.id, replaced.id, old.id, ...attic.map((m) => m.id)]) assert.ok(!text.includes(id), `${id} must not be listed`);
  assert.ok(text.includes(winner.memory.id) && text.includes(status.id));
  assert.ok(!text.includes('attic'));
});

test('a status lags after 3 newer decisions, and is listed with their ids, newest first', async () => {
  const w = world();
  const status = await w.save({ kind: 'summary', content: 'homelab status one' });
  const two = await w.many(2);
  assert.equal(w.upkeep.list().statuses.total, 0);
  const third = await w.save();
  assert.deepEqual(w.upkeep.list().statuses, { total: 1, items: [{ id: status.id, project: 'homelab', updatedAt: status.updatedAt, count: 3, decisions: [third.id, two[1]!.id, two[0]!.id] }] });
});

test('one newer decision is enough once the status is over 14 days old; changed text counts, a "Page:" pointer does not', async () => {
  const w = world();
  const decision = await w.save();
  await w.save({ kind: 'summary', content: 'homelab status one' });
  w.wait(15);
  await w.save({ content: 'Page: the homelab notes page has the details' });
  assert.equal(w.upkeep.list().statuses.total, 0, 'a pointer to a page is not news');
  await w.change(decision.id, 'the engine is now sqlite');
  const items = w.upkeep.list().statuses.items;
  assert.equal(items.length, 1);
  assert.deepEqual(items[0]!.decisions, [decision.id]);
});

test('only the latest status counts, only open projects, and at most 20 ids, 15 projects with the total', async () => {
  const w = world();
  for (let i = 0; i < 16; i++) {
    await w.save({ kind: 'summary', project: `p${i}`, content: `p${i} status` });
    await w.many(3, { project: `p${i}` });
  }
  await w.many(19, { project: 'p7' });
  await w.save({ kind: 'summary', project: 'parked', content: 'parked status' });
  await w.many(3, { project: 'parked' });
  w.registry.setState('parked', 'parked', 'owner');
  await w.save({ kind: 'summary', project: 'fresh', content: 'fresh status old' });
  await w.many(3, { project: 'fresh' });
  await w.save({ kind: 'summary', project: 'fresh', content: 'fresh status new' });
  const { items, total } = w.upkeep.list().statuses;
  assert.equal(total, 16, 'parked and caught-up projects are not counted');
  assert.equal(items.length, 15);
  assert.equal(items[0]!.project, 'p7');
  assert.equal(items[0]!.count, 22);
  assert.equal(items[0]!.decisions.length, 20);
});

test('decisions and statuses without search words are listed newest first, at most 60 with the total', async () => {
  const w = world();
  await w.save({ keys: 'lisbon server' });
  await w.save({ kind: 'roadmap', content: 'Done: one\nNow: two\nNext: three' });
  const all = await w.many(61);
  const status = await w.save({ kind: 'summary', content: 'homelab status one' });
  const { ids, total } = w.upkeep.list().missing_keys;
  assert.equal(total, 62);
  assert.equal(ids.length, 60);
  assert.deepEqual(ids.slice(0, 2), [status.id, all[60]!.id]);
});

test('projects with tidy groups are listed with their number, most first, and the waiting proposals against the limit', async () => {
  const w = world();
  for (const content of ['router port open lisbon', 'router port closed lisbon']) await w.save({ content, project: 'one' });
  for (const content of ['database postgres storage engine chosen', 'database postgres storage engine dropped', 'camera alerts night motion', 'camera alerts night sound']) await w.save({ content, project: 'two' });
  await w.save({ project: 'quiet' });
  const list = w.upkeep.list();
  assert.deepEqual(list.groups, { items: [{ project: 'two', groups: 2 }, { project: 'one', groups: 1 }], total: 2 });
  assert.deepEqual(list.waiting, { count: 0, limit: MAX_PENDING_TIDY });
  const step = w.tidy.session('one')!;
  w.tidy.propose({ clusterId: step.cluster.id, proposal: { keep: { ids: [step.cluster.facts[0]!.id] } }, reason: 'r' }, 'Claude');
  assert.equal(w.upkeep.list().waiting.count, 1);
});

test('adding only search words does not make a page or a status count the decision, and keeps its date', async () => {
  const w = world();
  const decisions = await w.many(6);
  await w.page();
  await w.save({ kind: 'summary', content: 'homelab status one' });
  w.wait(20);
  for (const d of decisions) await w.service.update(d.id, { keys: 'lisbon rack' }, { type: 'ai', name: 'Claude' });
  assert.equal(w.store.get(decisions[0]!.id)!.updatedAt, decisions[0]!.updatedAt);
  const list = w.upkeep.list();
  assert.equal(list.pages.total, 0);
  assert.equal(list.statuses.total, 0);
  await w.change(decisions[0]!.id, 'the engine is now sqlite');
  assert.equal(w.upkeep.list().statuses.total, 1, 'the same decision with new text does count');
});

test('editing the Key decisions section takes a page off the list; editing another section does not', async () => {
  const w = world();
  const p = await w.page();
  await w.many(6);
  await w.pages.saveSection(p.id, { base: 1, anchor: 'stack', text: '## Stack\nSQLite in Lisbon.' }, 'Claude');
  assert.equal(w.upkeep.list().pages.total, 1);
  await w.pages.saveSection(p.id, { base: 2, anchor: 'key-decisions', text: '## Key decisions\n- 2026-11-01 sqlite' }, 'Claude');
  assert.equal(w.upkeep.list().pages.total, 0);
});

test('updating the status takes the project off the list', async () => {
  const w = world();
  const status = await w.save({ kind: 'summary', content: 'homelab status one' });
  await w.many(3);
  assert.equal(w.upkeep.list().statuses.total, 1);
  await w.change(status.id, 'homelab status two: sqlite in place');
  assert.equal(w.upkeep.list().statuses.total, 0);
});
