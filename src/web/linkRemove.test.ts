/** Remove on the fact page's Related cards: POST /memories/:id/links/:edgeId/remove. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { loggedIn, startTestApp, TEST_PASSWORD } from '../testing/helpers.js';
import type { Memory } from '../memory/types.js';

const owner = { type: 'owner' } as const;
const claude = { type: 'ai', name: 'Claude' } as const;
const form = (fields: Record<string, string> = {}): RequestInit => ({ method: 'POST', body: new URLSearchParams(fields) });

async function setup(t: TestContext) {
  const app = await startTestApp();
  t.after(() => app.close());
  const save = async (content: string) => (await app.deps.service.remember({ kind: 'decision', content, project: 'wildlog', newProject: true, allowDuplicate: true }, owner) as { memory: Memory }).memory.id;
  const a = await save('Bottle labels');
  const b = await save('Bottling in April');
  const c = await save('Deliver to the shop');
  const ab = app.deps.service.link(a, 'blocks', b, owner).id;
  const bc = app.deps.service.link(b, 'blocks', c, owner).id;
  const edge = (id: string) => app.deps.store.edges.get(id)!;
  return { app, a, b, c, ab, bc, edge, path: `/memories/${a}/links/${ab}/remove` };
}

test('each Related card has a Remove form for its own link, which keeps where the page was opened from', async (t) => {
  const { app, a, b, c, ab, bc } = await setup(t);
  const f = await loggedIn(app);
  const related = async (path: string) => /<section class="replaces-box related-box">[\s\S]*?<\/section>/.exec(await (await f(path)).text())![0];
  const plain = await related(`/memories/${a}`);
  assert.match(plain, new RegExp(`<form method="post" action="/memories/${a}/links/${ab}/remove"><button type="submit" class="secondary">Remove</button></form>`));
  assert.doesNotMatch(plain, new RegExp(bc));
  const from = await related(`/memories/${b}?from=%2Ffacts`);
  assert.match(from, new RegExp(`action="/memories/${b}/links/${ab}/remove"><input type="hidden" name="from" value="/facts">`));
  assert.match(from, new RegExp(`action="/memories/${b}/links/${bc}/remove"><input type="hidden" name="from" value="/facts">`));
  assert.match(from, new RegExp(`href="/memories/${c}\\?from=%2Fmemories%2F${b}"`));
});

test('Remove unlinks as the owner and goes back to the fact page; the facts stay, and a second press is harmless', async (t) => {
  const { app, a, b, ab, bc, edge, path } = await setup(t);
  const f = await loggedIn(app);
  const res = await f(path, form());
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `/memories/${a}`);
  assert.equal(edge(ab).undoneBy, 'owner');
  assert.equal(edge(bc).undoneAt, null);
  assert.equal(app.deps.store.get(a)!.deletedAt, null);
  assert.equal(app.deps.store.get(b)!.deletedAt, null);
  assert.doesNotMatch(await (await f(`/memories/${a}`)).text(), /related-box/);
  assert.equal((await f(path, form())).status, 303);
  // From the other end of a link, keeping the origin; one that is not ours is dropped.
  const kept = await f(`/memories/${b}/links/${bc}/remove`, form({ from: '/facts?kind=decision' }));
  assert.equal(kept.headers.get('location'), `/memories/${b}?from=%2Ffacts%3Fkind%3Ddecision`);
  assert.equal(edge(bc).undoneBy, 'owner');
  const hostile = await f(path, form({ from: 'https://evil.example' }));
  assert.equal(hostile.headers.get('location'), `/memories/${a}`);
});

test('Remove only takes a link of the fact in its address', async (t) => {
  const { app, a, c, ab, bc, edge } = await setup(t);
  const f = await loggedIn(app);
  for (const path of [`/memories/${a}/links/${bc}/remove`, `/memories/${c}/links/${ab}/remove`, `/memories/${a}/links/nothing/remove`, `/memories/nothing/links/${ab}/remove`]) {
    assert.equal((await f(path, form())).status, 404, path);
  }
  app.deps.service.forget(a, owner);
  assert.equal((await f(`/memories/${a}/links/${ab}/remove`, form())).status, 404);
  assert.equal(edge(ab).undoneAt, null);
  assert.equal(edge(bc).undoneAt, null);
});

test('Remove is the owner\'s alone, and only from our own pages', async (t) => {
  const { app, ab, edge, path } = await setup(t);
  const anon = await fetch(app.baseUrl + path, { ...form(), redirect: 'manual', headers: { Origin: app.baseUrl } });
  assert.equal(anon.status, 302);
  assert.match(anon.headers.get('location')!, /^\/login\?next=/);
  // A signed-in session, but the request comes from elsewhere or says nothing of where it comes from.
  const login = await fetch(app.baseUrl + '/login', { ...form({ password: TEST_PASSWORD, code: app.nextTotp() }), redirect: 'manual', headers: { Origin: app.baseUrl } });
  const cookie = login.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
  assert.ok(cookie);
  const origins: Record<string, string>[] = [{ Origin: 'https://evil.example' }, { Origin: 'null' }, {}];
  for (const origin of origins) {
    const res = await fetch(app.baseUrl + path, { ...form(), redirect: 'manual', headers: { Cookie: cookie, ...origin } });
    assert.equal(res.status, 403, JSON.stringify(origin));
  }
  assert.equal(edge(ab).undoneAt, null);
});

const relatedOf = async (f: Awaited<ReturnType<typeof loggedIn>>, id: string): Promise<string> =>
  /<section class="replaces-box related-box">[\s\S]*?<\/section>/.exec(await (await f(`/memories/${id}`)).text())?.[0] ?? '';

test('two links between the same two facts both show, each with its note and its own Remove', async (t) => {
  const { app, a, b, ab, edge } = await setup(t);
  const also = app.deps.service.link(a, 'relates_to', b, claude, { note: 'both wait on the <printer>' }).id;
  const f = await loggedIn(app);
  const both = await relatedOf(f, a);
  assert.match(both, /<h4>Blocks<\/h4>[\s\S]*<h4>Relates to<\/h4>/);
  assert.equal(both.match(/Bottling in April/g)?.length, 2);
  for (const id of [ab, also]) assert.ok(both.includes(`<form method="post" action="/memories/${a}/links/${id}/remove">`), id);
  // The note sits on its own link's row only, as text.
  assert.equal(both.match(/<p>Note: /g)?.length, 1);
  assert.match(both, /<h4>Relates to<\/h4>[\s\S]*<p>Note: both wait on the &lt;printer&gt;<\/p>/);

  assert.equal((await f(`/memories/${a}/links/${also}/remove`, form())).status, 303);
  const left = await relatedOf(f, a);
  assert.ok(left.includes(`/links/${ab}/remove`) && !left.includes(also), left);
  assert.doesNotMatch(left, /Relates to|Note:/);
  assert.equal(edge(ab).undoneAt, null);
});

test('a link to a deleted fact is not listed; one to a replaced fact is on the page of the fact that replaced it, and goes from there', async (t) => {
  const { app, a, b, c, ab, bc, edge } = await setup(t);
  const f = await loggedIn(app);
  const d = app.deps.service.link(a, 'reuses', c, owner).id;
  app.deps.service.forget(b, owner);
  const withoutDeleted = await relatedOf(f, a);
  assert.ok(withoutDeleted.includes(d) && !withoutDeleted.includes(ab), withoutDeleted);
  assert.equal(await relatedOf(f, b), '');
  const next = (await app.deps.service.remember({ kind: 'decision', content: 'Deliver to the market', project: 'wildlog', allowDuplicate: true }, owner) as { memory: Memory }).memory.id;
  app.deps.service.supersede([c], next, owner);
  assert.match(await relatedOf(f, a), /<h4>Reuses<\/h4>[\s\S]*Deliver to the market/);
  assert.equal(await relatedOf(f, c), '', 'the replaced fact lists none');
  assert.match(await relatedOf(f, next), /Bottle labels/);
  assert.equal((await f(`/memories/${c}/links/${d}/remove`, form())).status, 404);
  assert.equal((await f(`/memories/${next}/links/${d}/remove`, form())).status, 303);
  assert.equal(edge(d).undoneBy, 'owner');
  assert.equal(await relatedOf(f, a), '');
  assert.equal(edge(bc).undoneAt, null, 'the row of a deleted fact stays');
});
