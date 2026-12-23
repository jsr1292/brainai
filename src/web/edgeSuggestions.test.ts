/** Suggested links in the Inbox: the group and its counts, the card, Approve and Reject with Undo, and who may answer. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { loggedIn, startTestApp, TEST_PASSWORD } from '../testing/helpers.js';
import { inboxModel, needsYouCounts } from './inboxModel.js';
import type { Relation } from '../memory/edges.js';
import type { Memory } from '../memory/types.js';

const owner = { type: 'owner' } as const;
const claude = { type: 'ai', name: 'Claude Code' } as const;
const A = 'Tests pass before any release';
const B = 'Each release is announced on the blog';
const form = (body: Record<string, string> = {}): RequestInit => ({ method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
const line = (html: string) => html.match(/<div class="notice undo-line" role="status">[\s\S]*?<\/div>/)?.[0];
const card = (html: string) => /<article class="card suggestion approval-card edge-suggestion">[\s\S]*?<\/article>/.exec(html)?.[0];

async function start(t: TestContext) {
  const app = await startTestApp();
  t.after(() => app.close());
  const f = await loggedIn(app);
  const d = app.deps;
  const save = async (content: string) => ((await d.service.remember({ kind: 'decision', content, project: 'wildlog', newProject: true, allowDuplicate: true }, owner)) as { memory: Memory }).memory.id;
  const a = await save(A);
  const b = await save(B);
  const suggest = (src = a, relation: Relation = 'blocks', dst = b) => d.service.suggestLink(src, relation, dst, claude, { reason: 'the announcement waits for the release', note: 'only public releases' });
  const open = async (id: string, query = '') => card(await (await f(`/approvals?edgesuggestion=${id}${query}`)).text())!;
  return { app, f, d, a, b, save, suggest, open };
}

test('a waiting suggested link is its own Inbox group and counts as needing the owner: the badge, the header and Home', async (t) => {
  const { f, d, suggest } = await start(t);
  assert.equal(inboxModel(d).total, 0);
  const s = suggest();
  const m = inboxModel(d);
  assert.deepEqual(m.groups.map((g) => [g.kind, g.title, g.items.length]), [['edgeSuggestions', 'Suggested links', 1]]);
  const item = m.items[0]!;
  assert.deepEqual([item.key, item.kind, item.href, item.title], [`edgeSuggestion:${s.id}`, 'edgeSuggestion', `/approvals?edgesuggestion=${s.id}`, `“${A}” blocks “${B}”`]);
  assert.match(String((item.sub as { value: string }).value), /^Claude Code · /);
  assert.equal(m.total, 1);
  assert.deepEqual(needsYouCounts(d), { approvals: 1, disagreements: 0, discussions: 0, total: 1 });
  const page = await (await f('/approvals')).text();
  assert.match(page, /Suggested links · 1/);
  assert.match(page, /1 thing waits for you/);
  assert.ok(card(page), 'the only item opens by itself');
  assert.match(await (await f('/')).text(), /<a class="row" href="\/approvals">[\s\S]*?1 change waits for your approval/);
});

test('a long fact is cut in the row title, and each fact of the pair has its own share', async (t) => {
  const { d, save, suggest } = await start(t);
  const long = await save(`Ship ${'all the orders '.repeat(20)}`);
  suggest(long, 'reuses');
  const title = inboxModel(d).items[0]!.title;
  assert.ok(title.length < 180, title);
  assert.match(title, /^“Ship all the orders [^”]*…” reuses “Each release/);
});

test('the card shows both facts, each linked to its page, the relation, the reason and the note, with Approve and Reject', async (t) => {
  const { a, b, suggest, open } = await start(t);
  const s = suggest();
  const html = await open(s.id);
  assert.match(html, /Claude Code<\/span> suggests a link/);
  assert.match(html, new RegExp(`<a href="/memories/${a}\\?from=%2Fapprovals">${A}</a>`));
  assert.match(html, new RegExp(`<a href="/memories/${b}\\?from=%2Fapprovals">${B}</a>`));
  assert.ok(html.indexOf(A) < html.indexOf('<p class="label">Blocks</p>') && html.indexOf('<p class="label">Blocks</p>') < html.indexOf(B), 'read as A, Blocks, B');
  assert.match(html, /Why:<\/p><blockquote class="proposed">the announcement waits for the release</);
  assert.match(html, /Note on the link:<\/p><blockquote class="proposed">only public releases</);
  assert.match(html, new RegExp(`<form method="post" action="/edge-suggestions/${s.id}/approve">\\s*<div class="actions"><button type="submit" class="primary">Approve</button>`));
  assert.match(html, new RegExp(`<button type="submit" formaction="/edge-suggestions/${s.id}/reject" formnovalidate class="ghost push-right">Reject</button>`));
  assert.match(html, /Nothing is linked until you approve/);
  assert.doesNotMatch(html, /name="(next|from)"/);
});

test('text from the assistant is shown as text', async (t) => {
  const { d, a, b, open } = await start(t);
  const s = d.service.suggestLink(a, 'relates_to', b, claude, { reason: 'they share <b>one</b> "release"', note: '<i>x</i> & y' });
  const html = await open(s.id);
  assert.match(html, /they share &lt;b&gt;one&lt;\/b&gt; &quot;release&quot;/);
  assert.match(html, /&lt;i&gt;x&lt;\/i&gt; &amp; y/);
  assert.doesNotMatch(html, /<b>one<\/b>|<i>x<\/i>/);
});

test('Approve links the two as the owner, says so with Undo; Undo takes the link back and the suggestion waits again', async (t) => {
  const { f, d, a, b, suggest } = await start(t);
  const s = suggest();
  const r = await f(`/edge-suggestions/${s.id}/approve`, form());
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/approvals');
  const done = d.service.edgeSuggestion(s.id)!;
  assert.deepEqual([done.status, done.decidedBy], ['approved', 'owner']);
  const edge = d.store.edges.get(done.result!.edgeId)!;
  assert.deepEqual([edge.srcId, edge.relation, edge.dstId, edge.note, edge.createdBy, edge.undoneAt], [a, 'blocks', b, 'only public releases', 'owner', null]);
  const page = await (await f('/approvals')).text();
  assert.match(line(page)!, /Linked\. Each fact’s page shows it under Related\.[\s\S]*>Undo</);
  assert.equal(inboxModel(d).total, 0);
  assert.match(await (await f(`/memories/${a}`)).text(), new RegExp(`related-box[\\s\\S]*<h4>Blocks</h4>[\\s\\S]*${B}`));

  assert.equal((await f('/inbox/undo', form({ id: s.id }))).status, 303);
  assert.equal(d.store.edges.get(edge.id)!.undoneBy, 'owner');
  assert.deepEqual(d.service.connections(a), []);
  assert.deepEqual(d.service.pendingEdgeSuggestions().map((x) => [x.id, x.result]), [[s.id, null]]);
  assert.match(line(await (await f('/approvals')).text())!, /Undone\. It waits for you again\./);
});

test('Reject links nothing and says so with Undo; Undo puts it back', async (t) => {
  const { f, d, a, suggest } = await start(t);
  const s = suggest();
  const r = await f(`/edge-suggestions/${s.id}/reject`, form());
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/approvals');
  assert.equal(d.service.edgeSuggestion(s.id)!.status, 'rejected');
  assert.deepEqual(d.service.connections(a), []);
  assert.match(line(await (await f('/approvals')).text())!, /Rejected\.[\s\S]*>Undo</);
  assert.equal(inboxModel(d).total, 0);
  assert.equal((await f('/inbox/undo', form({ id: s.id }))).status, 303);
  assert.equal(d.service.edgeSuggestion(s.id)!.status, 'pending');
  assert.equal(inboxModel(d).total, 1);
});

test('approving a link made meanwhile answers it without an Undo and keeps that link', async (t) => {
  const { f, d, a, b, suggest } = await start(t);
  const s = suggest();
  const mine = d.service.link(a, 'blocks', b, owner);
  assert.equal((await f(`/edge-suggestions/${s.id}/approve`, form())).status, 303);
  assert.equal(d.service.edgeSuggestion(s.id)!.result, null);
  const said = line(await (await f('/approvals')).text())!;
  assert.match(said, /These two facts were already linked this way\./);
  assert.doesNotMatch(said, /Undo/);
  assert.equal((await f('/inbox/undo', form({ id: s.id }))).status, 400);
  assert.equal(d.store.edges.get(mine.id)!.undoneAt, null);
});

test('a fact deleted since: only Dismiss, and a direct approve is refused with nothing linked', async (t) => {
  const { f, d, a, b, save, suggest, open } = await start(t);
  const deleted = suggest();
  d.service.forget(b, owner);
  const html = await open(deleted.id);
  assert.match(html, /Deleted since\./);
  assert.match(html, /One of these facts was deleted, so they cannot be linked\./);
  assert.doesNotMatch(html, /\/approve"/);
  assert.match(html, new RegExp(`action="/edge-suggestions/${deleted.id}/reject"`));
  assert.match(html, />Dismiss</);
  const refusedApprove = await f(`/edge-suggestions/${deleted.id}/approve`, form());
  assert.equal(refusedApprove.status, 409);
  assert.match(await refusedApprove.text(), /<p class="error" role="alert">One of these facts was deleted/);
  assert.equal(d.service.edgeSuggestion(deleted.id)!.status, 'pending');
  assert.deepEqual(d.service.connections(a), []);
  assert.equal((await f(`/edge-suggestions/${deleted.id}/reject`, form())).status, 303);
  assert.match(line(await (await f('/approvals')).text())!, /Dismissed\./);
});

test('a fact replaced since: the card shows the one that replaced it, and approving links that one', async (t) => {
  const { f, d, a, b, save, suggest, open } = await start(t);
  const s = suggest();
  const next = await save('Releases are announced by mail');
  d.service.supersede([b], next, owner);
  assert.match(inboxModel(d).items[0]!.title, /blocks “Releases are announced by mail”$/);
  const html = await open(s.id);
  assert.ok(html.includes('Releases are announced by mail') && html.includes(`/memories/${next}?`) && !html.includes(B), html);
  assert.match(html, /\/approve"/);
  assert.equal((await f(`/edge-suggestions/${s.id}/approve`, form())).status, 303);
  assert.deepEqual(d.service.connections(a).map((c) => c.id), [next]);
});

test('two facts that became one: only Dismiss, and it says why', async (t) => {
  const { f, d, a, b, suggest, open } = await start(t);
  const s = suggest(a, 'same_as', b);
  d.service.supersede([a], b, owner);
  const html = await open(s.id);
  assert.match(html, /These two facts are one now, so there is nothing to link\./);
  assert.doesNotMatch(html, /\/approve"/);
  const refused = await f(`/edge-suggestions/${s.id}/approve`, form());
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /<p class="error" role="alert">These two facts are one now/);
  assert.equal((await f(`/edge-suggestions/${s.id}/reject`, form())).status, 303);
  assert.match(line(await (await f('/approvals')).text())!, /Dismissed\./);
});

test('an unknown or already answered one is refused, and its address shows the Inbox as it is now', async (t) => {
  const { f, suggest, save, d } = await start(t);
  const unknown = await f('/edge-suggestions/nothing/approve', form());
  assert.equal(unknown.status, 404);
  assert.match(await unknown.text(), /No such suggested link\./);
  assert.equal((await f('/edge-suggestions/nothing/reject', form())).status, 404);

  const s = suggest();
  const other = suggest(await save('Releases go out on Fridays'), 'part_of');
  assert.equal((await f(`/edge-suggestions/${s.id}/approve`, form())).status, 303);
  const again = await f(`/edge-suggestions/${s.id}/reject`, form());
  assert.equal(again.status, 400);
  assert.match(await again.text(), /That suggested link was already answered\./);
  assert.equal(d.service.edgeSuggestion(s.id)!.status, 'approved');
  // Like a tidy proposal's address: what still waits shows.
  assert.match(card(await (await f(`/approvals?edgesuggestion=${s.id}`)).text())!, new RegExp(`/edge-suggestions/${other.id}/approve`));
});

test('answering opens the next item, and keeps where the Inbox was opened from when that is one of ours', async (t) => {
  const { f, d, a, b, suggest, open } = await start(t);
  const first = suggest();
  const second = suggest(b, 'relates_to', a);
  const third = suggest(a, 'reuses', b);
  assert.match(await open(first.id), new RegExp(`<input type="hidden" name="next" value="edgeSuggestion:${second.id}">`));
  const toNext = await f(`/edge-suggestions/${first.id}/approve`, form({ next: `edgeSuggestion:${second.id}` }));
  assert.equal(toNext.headers.get('location'), `/approvals?edgesuggestion=${second.id}`);
  assert.match(await open(second.id, '&from=%2Ffacts'), /<input type="hidden" name="from" value="\/facts">/);
  assert.doesNotMatch(await open(second.id, '&from=https%3A%2F%2Fevil.example'), /name="from"/);
  const kept = await f(`/edge-suggestions/${second.id}/reject`, form({ from: '/facts' }));
  assert.equal(kept.headers.get('location'), '/approvals?from=%2Ffacts');
  const dropped = await f(`/edge-suggestions/${third.id}/reject`, form({ from: '//evil.example', next: 'https://evil.example' }));
  assert.equal(dropped.headers.get('location'), '/approvals');
  assert.equal(d.service.pendingEdgeSuggestions().length, 0);
});

test('only the signed-in owner answers, and only from our own pages', async (t) => {
  const { app, d, a, suggest } = await start(t);
  const s = suggest();
  const login = await fetch(app.baseUrl + '/login', { ...form({ password: TEST_PASSWORD, code: app.nextTotp() }), headers: { Origin: app.baseUrl } });
  const cookie = login.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
  assert.ok(cookie);
  for (const path of [`/edge-suggestions/${s.id}/approve`, `/edge-suggestions/${s.id}/reject`]) {
    const anon = await fetch(app.baseUrl + path, { ...form(), headers: { Origin: app.baseUrl } });
    assert.equal(anon.status, 302, path);
    assert.match(anon.headers.get('location')!, /^\/login\?next=/);
    const origins: Record<string, string>[] = [{ Origin: 'https://evil.example' }, { Origin: 'null' }, {}];
    for (const origin of origins) {
      const res = await fetch(app.baseUrl + path, { ...form(), headers: { Cookie: cookie, ...origin } });
      assert.equal(res.status, 403, `${path} ${JSON.stringify(origin)}`);
    }
  }
  assert.equal(d.service.edgeSuggestion(s.id)!.status, 'pending');
  assert.deepEqual(d.service.connections(a), []);
});
