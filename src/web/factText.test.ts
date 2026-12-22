import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { loggedIn, startTestApp } from '../testing/helpers.js';
import { createFakeEmbedder } from '../memory/fakeEmbedder.js';

const owner = { type: 'owner' } as const;
const claude = { type: 'ai', name: 'Claude' } as const;
const DAY = 86_400_000;

async function start(t: TestContext) {
  const app = await startTestApp({ startAt: new Date('2026-12-01T09:00:00Z') });
  t.after(() => app.close());
  return app;
}
type App = Awaited<ReturnType<typeof start>>;
const post = (f: Awaited<ReturnType<typeof loggedIn>>, id: string, fields: Record<string, string>) =>
  f(`/memories/${id}/text`, { method: 'POST', body: new URLSearchParams(fields) });
const make = async (app: App, content: string, extra: Record<string, unknown> = {}) =>
  ((await app.deps.service.remember({ kind: 'decision', content, project: 'wildlog', newProject: true, allowDuplicate: true, ...extra } as any, owner)) as any).memory as { id: string; updatedAt: string };

test('a save returns the fresh row with the new text and a new base, and the history gains one entry by the owner', async (t) => {
  const app = await start(t);
  const m = await make(app, 'Use SQLite for the cellar.');
  const f = await loggedIn(app);
  app.advance(60_000);
  const res = await post(f, m.id, { content: 'Use Postgres for the cellar.', base: m.updatedAt, from: '/facts?project=wildlog', showProject: '1' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  const { row } = await res.json() as { row: string };
  const now = app.deps.store.get(m.id)!;
  assert.equal(now.content, 'Use Postgres for the cellar.');
  assert.notEqual(now.updatedAt, m.updatedAt);
  assert.ok(row.startsWith(`<li class="frow" id="f-${m.id}"`));
  assert.ok(row.includes('<p class="ftext">Use Postgres for the cellar.</p>'));
  assert.ok(row.includes(`data-base="${now.updatedAt}"`));
  assert.ok(row.includes(' data-show-project="1"') && row.includes('class="project"'), 'drawn as its list draws it');
  assert.ok(row.includes(`href="/memories/${m.id}?from=%2Ffacts%3Fproject%3Dwildlog"`));
  const history = app.deps.store.history(m.id);
  assert.equal(history.length, 1);
  assert.equal(history[0]!.changedBy, 'owner');
});

test('a row for a list that does not show the project leaves it out', async (t) => {
  const app = await start(t);
  const m = await make(app, 'Alpha');
  const { row } = await (await post(await loggedIn(app), m.id, { content: 'Beta', base: m.updatedAt })).json() as { row: string };
  assert.ok(!row.includes('data-show-project') && !row.includes('class="project"'));
});

test('a stale base is refused with 409, what the fact says now and its base; nothing is saved, and a second save with that base goes through', async (t) => {
  const app = await start(t);
  const m = await make(app, 'Initial cellar fact');
  const f = await loggedIn(app);
  app.advance(60_000);
  await app.deps.service.update(m.id, { content: 'Current cellar fact' }, claude);
  const now = app.deps.store.get(m.id)!;
  const stale = await post(f, m.id, { content: 'My draft', base: m.updatedAt });
  assert.equal(stale.status, 409);
  const body = await stale.json() as { error: string; base: string; current: string };
  assert.equal(body.current, 'Current cellar fact');
  assert.equal(body.base, now.updatedAt);
  assert.match(body.error, /changed since you opened it/);
  assert.match(body.error, /Current cellar fact/);
  assert.equal(app.deps.store.get(m.id)!.content, 'Current cellar fact');
  const again = await post(f, m.id, { content: 'My draft', base: body.base });
  assert.equal(again.status, 200);
  assert.equal(app.deps.store.get(m.id)!.content, 'My draft');
});

test('1,201 characters are refused with 400 and a message that names 1,000, nothing is saved, and 1,200 are accepted', async (t) => {
  const app = await start(t);
  const m = await make(app, 'Short');
  const res = await post(await loggedIn(app), m.id, { content: 'x'.repeat(1201), base: m.updatedAt });
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /1,?000/);
  assert.equal(app.deps.store.get(m.id)!.content, 'Short');
  assert.equal((await post(await loggedIn(app), m.id, { content: 'x'.repeat(1200), base: m.updatedAt })).status, 200);
});

test('empty text is refused with 400 and nothing is saved', async (t) => {
  const app = await start(t);
  const m = await make(app, 'Keep me');
  for (const content of ['', '   ']) {
    const res = await post(await loggedIn(app), m.id, { content, base: m.updatedAt });
    assert.equal(res.status, 400, JSON.stringify(content));
    assert.ok(typeof (await res.json() as { error: string }).error === 'string');
  }
  assert.equal(app.deps.store.get(m.id)!.content, 'Keep me');
});

test('a fact that is gone answers 404 as JSON', async (t) => {
  const app = await start(t);
  const m = await make(app, 'Doomed');
  await app.deps.service.forget(m.id, owner);
  const f = await loggedIn(app);
  assert.equal((await post(f, m.id, { content: 'x' })).status, 404);
  const res = await post(f, 'no-such-id', { content: 'x' });
  assert.equal(res.status, 404);
  assert.ok(typeof (await res.json() as { error: string }).error === 'string');
});

test('a roadmap is refused with 400: it is changed on its own page', async (t) => {
  const app = await start(t);
  const r = (await app.deps.service.remember({ kind: 'roadmap', content: 'Now: design\nNext: review', project: 'wildlog', newProject: true } as any, owner) as any).memory;
  const res = await post(await loggedIn(app), r.id, { content: 'Now: other', base: r.updatedAt });
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /own page/);
  assert.equal(app.deps.store.get(r.id)!.content, 'Now: design\nNext: review');
});

test('without the owner\'s session it is refused as POST /memories/:id is', async (t) => {
  const app = await start(t);
  const m = await make(app, 'Private');
  const bare = (path: string) => fetch(app.baseUrl + path, { method: 'POST', redirect: 'manual', headers: { Origin: app.baseUrl }, body: new URLSearchParams({ content: 'Hacked' }) });
  const reference = await bare(`/memories/${m.id}`);
  const mine = await bare(`/memories/${m.id}/text`);
  assert.equal(mine.status, reference.status);
  assert.notEqual(mine.status, 200);
  assert.equal(app.deps.store.get(m.id)!.content, 'Private');
});

test('only the words change: project, tags, search words, date and source stay', async (t) => {
  const app = await start(t);
  const m = await make(app, 'Original', { tags: ['status'], keys: 'cellar wine', meta: { validUntil: '2027-01-01', source: 'owner_said', sourceNote: 'said at lunch' } });
  const before = app.deps.store.get(m.id)!;
  app.advance(1000);
  assert.equal((await post(await loggedIn(app), m.id, { content: 'Reworded', base: m.updatedAt, project: 'other', tags: 'x', keys: 'nope', valid_until: '2030-01-01' })).status, 200);
  const after = app.deps.store.get(m.id)!;
  assert.equal(after.content, 'Reworded');
  for (const k of ['project', 'tags', 'keys', 'validUntil', 'source', 'sourceNote', 'sourceBy', 'kind'] as const) assert.deepEqual(after[k], before[k], k);
  assert.ok(before.validUntil === '2027-01-01' && before.source === 'owner_said', 'the fixture really had a date and a source');
});

test('an owner\'s edit of a profile entry added without them saves at once, makes no suggestion and confirms the entry', async (t) => {
  const app = await start(t);
  const r = await app.deps.service.remember({ kind: 'profile', content: 'Lives in Valencia' } as any, claude) as any;
  assert.equal(r.status, 'suggested');
  app.advance(3 * DAY);
  assert.deepEqual(await app.deps.service.settleWaiting(app.deps.now()), { applied: 1, expired: 0 });
  const id = r.suggestion.resultMemoryId ?? app.deps.service.loadProfile()[0]!.id;
  assert.ok(app.deps.service.unconfirmedProfileIds().has(id), 'the fixture: added by the timer, not yet confirmed');
  const f = await loggedIn(app);
  const m = app.deps.store.get(id)!;
  const suggestionsBefore = app.deps.store.listSuggestions('pending').length;
  const res = await post(f, id, { content: 'Lives in Lisbon', base: m.updatedAt });
  assert.equal(res.status, 200);
  assert.equal(app.deps.store.get(id)!.content, 'Lives in Lisbon');
  assert.equal(app.deps.store.listSuggestions('pending').length, suggestionsBefore, 'no suggestion was made');
  assert.ok(!app.deps.service.unconfirmedProfileIds().has(id), 'the owner\'s edit confirms it');
});

test('another writer saving while the owner\'s save is being embedded gets the same 409 as a stale base, and a second save with its base goes through', async (t) => {
  let hook: null | (() => Promise<void>) = null;
  const fake = createFakeEmbedder();
  const embedder = { ...fake, embed: async (text: string, purpose: 'query' | 'passage') => { if (hook && text.includes('Owner draft')) { const h = hook; hook = null; await h(); } return fake.embed(text, purpose); } };
  const app = await startTestApp({ startAt: new Date('2026-12-01T09:00:00Z'), embedder });
  t.after(() => app.close());
  const m = await make(app, 'Initial text');
  const f = await loggedIn(app);
  app.advance(60_000);
  hook = async () => { app.advance(1000); await app.deps.service.update(m.id, { content: 'Claude got in first' }, claude); };
  const res = await post(f, m.id, { content: 'Owner draft', base: m.updatedAt });
  assert.equal(res.status, 409);
  const body = await res.json() as { error: string; base: string; current: string };
  assert.equal(body.current, 'Claude got in first');
  assert.equal(body.base, app.deps.store.get(m.id)!.updatedAt);
  assert.match(body.error, /changed since you opened it/);
  assert.match(body.error, /Your text is still here/, 'the row\'s wording, not the assistant-facing message');
  assert.equal(app.deps.store.get(m.id)!.content, 'Claude got in first');
  assert.equal((await post(f, m.id, { content: 'Owner draft', base: body.base })).status, 200);
  assert.equal(app.deps.store.get(m.id)!.content, 'Owner draft');
});
