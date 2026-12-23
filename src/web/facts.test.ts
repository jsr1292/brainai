import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { loggedIn, startTestApp } from '../testing/helpers.js';
import { groupFacts, listView } from './dashboardViews.js';
import type { Memory } from '../memory/types.js';
import { decodeEntities } from '../testing/entities.js';

const owner = { type: 'owner' } as const;
const claude = { type: 'ai', name: 'Claude' } as const;
const code = { type: 'ai', name: 'Claude Code' } as const;
const DAY = 86_400_000;
const XSS = '"><img src=x onerror=alert(1)>';

test('a fact opens to read, its editor and history folded', async (t) => {
  const app = await start(t);
  const id = await save(app, 'Use SQLite for the cellar.');
  await app.deps.service.update(id, { content: 'Use Postgres for the cellar.' }, owner);
  const body = await (await (await loggedIn(app))(`/memories/${id}`)).text();
  assert.match(body, /<h1 class="fact-text">Use Postgres for the cellar\.<\/h1>/);
  assert.match(body, /<details class="pfold" id="edit"><summary>Edit or delete/);
  assert.match(body, /<details class="pfold" id="history"><summary>History <span class="n">1<\/span>/);
  assert.equal((body.match(/<textarea/g) ?? []).length, 1);
  assert.ok(body.indexOf('<textarea') > body.indexOf('id="edit"'));
  assert.equal((body.match(/class="primary"/g) ?? []).length, 1);
  assert.match(body, /action="\/history\/\d+\/undo"><input type="hidden" name="part" value="history">/);
});

test('a fact page shows no zero count, puts a dot between who and when, and heads its sections alike', async (t) => {
  const app = await start(t);
  const id = await save(app, 'Never edited.');
  await app.deps.pages.create({ title: 'wildlog — cellar', project: 'wildlog', body: 'Cellar.' }, 'owner');
  const body = await (await (await loggedIn(app))(`/memories/${id}`)).text();
  assert.match(body, /<details class="pfold" id="history"><summary>History<span class="chev"><\/span><\/summary>/, 'History without "0"');
  assert.match(body, /<li>Saved by <span class="writer w-you">You<\/span><\/li><li><time /, 'who and when are two parts of the meta line');
  assert.match(body, /<section class="where"><h3>Where it shows<\/h3>/, 'the same heading as Replaces and the timeline');
});

test('a failed save comes back with the editor open and the draft kept', async (t) => {
  const app = await start(t);
  const id = await save(app, 'Initial cellar fact');
  const f = await loggedIn(app);
  const bad = await f(`/memories/${id}`, form({ content: '', project: 'wildlog', tags: '' }));
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /<details class="pfold" id="edit" open>[\s\S]*?<p class="error"|<p class="error"[\s\S]*?<details class="pfold" id="edit" open>/);
  const base = app.deps.store.get(id)!.updatedAt;
  app.advance(60_000);
  await app.deps.service.update(id, { content: 'Current cellar fact' }, code);
  const stale = await f(`/memories/${id}`, form({ content: 'My draft', project: 'wildlog', tags: '', base }));
  assert.equal(stale.status, 409);
  const body = await stale.text();
  assert.match(body, /<h1 class="fact-text">Current cellar fact<\/h1>/);
  assert.match(body, /<details class="pfold" id="edit" open>/);
  assert.match(body, /<textarea[^>]*>My draft<\/textarea>/);
  assert.equal((await f(`/memories/${id}`, form({ content: 'My draft', project: 'wildlog', tags: '', base: app.deps.store.get(id)!.updatedAt }))).status, 303);
});

test('a failed undo comes back with History open', async (t) => {
  const app = await start(t);
  const id = await save(app, 'Undo me');
  await app.deps.service.update(id, { content: 'Undo this edit' }, owner);
  const f = await loggedIn(app);
  await f(`/memories/${id}/delete`, form({}));
  const h = app.deps.store.history(id).find((e) => e.action !== 'delete')!;
  const res = await f(`/history/${h.id}/undo`, form({}));
  assert.equal(res.status, 400);
  assert.match(await res.text(), /<details class="pfold" id="history" open>/);
});

test('Mark as replaced without a pick comes back with the picker open', async (t) => {
  const app = await start(t);
  const id = await save(app, 'Old cellar fact');
  await save(app, 'New cellar fact');
  const res = await (await loggedIn(app))(`/memories/${id}/supersede`, form({}));
  assert.equal(res.status, 400);
  assert.match(await res.text(), /<details class="pfold" id="picker" open>[\s\S]*?Pick the fact that holds now\./);
});

test('Where it shows names the project, its pages and the discussion', async (t) => {
  const app = await start(t);
  const d = app.deps.discussions.open({ name: 'Claude Code', model: 'Opus', access: 'full' }, { title: 'Which icon?', question: 'Which?', project: 'wildlog' });
  const closed = await app.deps.discussions.close('owner', d.id, { decision: 'Use the bottle.' });
  const page = await app.deps.pages.create({ title: 'wildlog — cellar', project: 'wildlog', body: 'Cellar.' }, 'owner');
  const f = await loggedIn(app);
  const body = await (await f(`/memories/${closed.memoryId}`)).text();
  assert.match(body, /<section class="where">[\s\S]*?Where it shows/);
  assert.match(body, /href="\/\?project=wildlog#panel"/);
  assert.match(body, new RegExp(`href="/pages/${page.id}\\?from=%2Fmemories%2F${closed.memoryId}"`));
  assert.match(body, new RegExp(`Decided in: <a href="/discussions/${d.id}">Which icon\\?</a>`));
  const alone = app.deps.store.insert({ kind: 'decision', content: 'Unplaced', project: null, tags: [], embedding: new Float32Array(384), by: 'owner' });
  assert.doesNotMatch(await (await f(`/memories/${alone.id}`)).text(), /<section class="where">/);
});

test('Related shows the facts linked straight to this one, by relation and direction, each linking to its page', async (t) => {
  const app = await start(t);
  const id = await save(app, 'Bottle labels');
  const blocked = await save(app, 'Bottling in April');
  const part = await save(app, 'Choose the label paper');
  const far = await save(app, 'Deliver to the shop');
  const f = await loggedIn(app);
  assert.doesNotMatch(await (await f(`/memories/${id}`)).text(), /related-box/);
  app.deps.service.link(id, 'blocks', blocked, owner);
  app.deps.service.link(part, 'part_of', id, claude);
  app.deps.service.link(blocked, 'blocks', far, owner);
  const body = await (await f(`/memories/${id}`)).text();
  const related = /<section class="replaces-box related-box">[\s\S]*?<\/section>/.exec(body)?.[0] ?? '';
  assert.match(related, /<h3>Related<\/h3>\s*<h4>Its parts<\/h4>[\s\S]*?Choose the label paper[\s\S]*?<h4>Blocks<\/h4>[\s\S]*?Bottling in April/);
  assert.match(related, new RegExp(`href="/memories/${blocked}\\?from=%2Fmemories%2F${id}"`));
  assert.doesNotMatch(related, /Deliver to the shop/);
  assert.match(await (await f(`/memories/${blocked}`)).text(), /<h4>Blocked by<\/h4>[\s\S]*?Bottle labels/);
});

test('a deleted fact reads as deleted with History open', async (t) => {
  const app = await start(t);
  const id = await save(app, 'A fact to delete');
  const f = await loggedIn(app);
  await f(`/memories/${id}/delete`, form({}));
  const body = await (await f(`/memories/${id}`)).text();
  assert.match(body, /<h1 class="fact-text">A fact to delete<\/h1>/);
  assert.match(body, /Deleted [\s\S]*?Use Undo in History to bring it back\./);
  assert.match(body, /<details class="pfold" id="history" open>/);
  assert.doesNotMatch(body, /id="edit"/);
});

test('Facts sits under Pages with three quick views', async (t) => {
  const app = await start(t);
  await save(app, 'Keep local decisions');
  await save(app, 'Lives in Berlin', owner, { kind: 'profile', project: null });
  const old = await save(app, 'Use SQLite');
  const newer = await save(app, 'Use Postgres');
  app.deps.service.supersede([old], newer, owner);
  const f = await loggedIn(app);
  const body = await (await f('/facts')).text();
  assert.match(body, /<nav class="subnav" aria-label="Pages">[\s\S]*?href="\/facts" aria-current="page">Facts/);
  assert.match(body, /<h1>Facts <span class="n">3 current<\/span><\/h1>/);
  assert.match(body, /About you 1/);
  assert.match(body, /Replaced 1/);
});

test('the filters are one visible row, and it says what it shows', async (t) => {
  const app = await start(t);
  const f = await loggedIn(app);
  const plain = await (await f('/facts')).text();
  assert.match(plain, /<form method="get" action="\/facts" class="frow-filters">/);
  assert.doesNotMatch(plain, /filter-fold/);
  const filtered = await (await f('/facts?project=wildlog&kind=decision')).text();
  assert.match(filtered, /<option value="decision" selected>/);
  assert.match(filtered, /<option value="wildlog" selected>/);
  assert.match(filtered, /href="\/\?project=wildlog#panel"[^>]*>‹ wildlog/);
  assert.match(filtered, /aria-label="Show"/);
});

test('About you says what it is', async (t) => {
  const app = await start(t);
  await save(app, 'Lives in Berlin', owner, { kind: 'profile', project: null });
  const f = await loggedIn(app);
  const body = await (await f('/facts?kind=profile')).text();
  assert.match(body, /What every assistant loads about you at the start of a conversation\. Assistants can only suggest changes here; you approve them on Projects\./);
  assert.match(body, /href="\/facts"[^>]*>‹ Facts/);
  assert.match(body, /href="\/facts\?kind=profile"[^>]*aria-current="page"/);
});

test('Tidy up lives at /facts/tidy and old addresses redirect', async (t) => {
  const app = await start(t);
  const f = await loggedIn(app);
  const tidy = await f('/facts/tidy');
  assert.equal(tidy.status, 200);
  const body = await tidy.text();
  assert.match(body, /Nothing waits for you\./);
  // Tidy up is part of the Inbox: its tab is lit, and it leads back to Projects when the Inbox itself is empty.
  assert.match(body, /href="\/approvals" aria-current="page">Inbox/);
  assert.match(body, /<a class="top-back" href="\/"><span>Projects<\/span><\/a>/);
  for (const path of ['/settings/tidy', '/tidy']) {
    const res = await f(path);
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), '/facts/tidy');
  }
});

test('an empty brain says so once', async (t) => {
  const app = await start(t);
  const f = await loggedIn(app);
  const body = await (await f('/facts')).text();
  assert.match(body, /No facts yet\. Assistants save them as you work\./);
  assert.doesNotMatch(body, /tidy-line|About you \d|Replaced \d/);
  assert.match(body, /<a class="button new-fact" href="\/memories\/new">New fact<\/a>/);
});

test('Tidy up is a line on Facts only when there is something', async (t) => {
  const app = await start(t);
  const f = await loggedIn(app);
  assert.doesNotMatch(await (await f('/facts')).text(), /class="tidy-line"/);
  await save(app, 'Use SQLite');
  await save(app, 'Use SQLite');
  const body = await (await f('/facts')).text();
  assert.match(body, /<p class="tidy-line">Tidy up: 2 facts look like duplicates\. <a href="\/facts\/tidy">Have a look<\/a><\/p>/);
  await save(app, 'A separate decision');
  let checked = 0;
  const original = app.deps.service.duplicates.bind(app.deps.service);
  app.deps.service.duplicates = ((...args: Parameters<typeof original>) => { checked++; return original(...args); }) as typeof original;
  await f('/');
  assert.equal(checked, 0);
});

test('every fact row goes back to the same list', async (t) => {
  const app = await start(t);
  for (let i = 0; i < 51; i++) app.deps.store.insert({ kind: 'decision', content: `Decision ${i}`, project: null, tags: [], embedding: new Float32Array(384), by: 'owner' });
  const f = await loggedIn(app);
  const body = await (await f('/facts?kind=decision&page=2')).text();
  assert.match(body, /class="card-link" href="\/memories\/[^" ]+\?from=%2Ffacts%3Fkind%3Ddecision%26page%3D2"/);
});

test('a new fact accepts a project from the list', async (t) => {
  const app = await start(t);
  const f = await loggedIn(app);
  assert.match(await (await f('/memories/new?project=wildlog')).text(), /name="project" value="wildlog"/);
});

async function start(t: TestContext) {
  const app = await startTestApp({ startAt: new Date('2026-09-20T09:00:00Z') });
  t.after(() => app.close());
  return app;
}
type App = Awaited<ReturnType<typeof start>>;
const form = (fields: Record<string, string>): RequestInit => ({ method: 'POST', body: new URLSearchParams(fields) });
const save = async (app: App, content: string, by: typeof owner | typeof claude | typeof code = owner, extra: Record<string, unknown> = {}) => {
  const r = await app.deps.service.remember({ kind: 'decision', content, project: 'wildlog', newProject: true, allowDuplicate: true, ...extra } as any, by) as any;
  assert.equal(r.status, 'saved', r.status);
  return r.memory.id as string;
};

/** The mockup's chain: the owner's producer notes (20 Sep) → Claude's Cellarium (5 Oct, edited 12 Oct) → Claude Code's by hand (30 Oct). */
async function chain(app: App) {
  const a = await save(app, "Drinking windows come from the producer's notes, typed in by hand.");
  app.advance(15 * DAY);
  const b = await save(app, 'Drinking windows come from Cellarium.', claude, { supersedes: [a] });
  app.advance(7 * DAY);
  await app.deps.service.update(b, { content: 'Drinking windows come from the Cellarium import.' }, claude);
  app.advance(18 * DAY);
  const c = await save(app, 'Drinking windows are set by hand per bottle; the Cellarium import was dropped because its export has no API (2026-10-30).', code, { supersedes: [b] });
  const ab = app.deps.store.supersessions.liveFor(a)!;
  const bc = app.deps.store.supersessions.liveFor(b)!;
  return { a, b, c, ab, bc };
}

test('a replaced fact\'s page opens with the calm note, the current fact and one Undo', async (t) => {
  const app = await start(t);
  const { b, c, bc } = await chain(app);
  const f = await loggedIn(app);
  const body = await (await f(`/memories/${b}`)).text();
  assert.match(body, /<span class="chip plain">replaced<\/span>/);
  assert.match(body, /Replaced on 30 Oct<\/strong> by <span class="writer w-code">Claude Code<\/span>\. Assistants no longer find this when they search\. It stays here, in its project and in the nightly export\./);
  assert.match(body, new RegExp(`<a class="now" href="/memories/${c}\\?from=%2Fmemories%2F${b}">Drinking windows are set by hand per bottle[^<]*<small>Current · decision · wildlog</small></a>`));
  assert.match(body, new RegExp(`<form method="post" action="/supersessions/${bc.id}/undo"[^>]*>[\\s\\S]*?Undo: bring this back</button>`));
  assert.equal(body.match(/Undo: bring this back/g)!.length, 1);
  assert.match(body, /<h3>This decision over time<\/h3>\s*<ol class="chain">/);
  assert.match(body, /<li class="here">/);
  assert.match(body, /<li class="cur">/);
  assert.match(body, /<details class="pfold" id="edit"><summary>Edit or delete<span class="chev"><\/span><\/summary><p class="quiet">Editing a replaced fact keeps it replaced\.<\/p>[\s\S]*?class="editor"[\s\S]*?\/delete"[\s\S]*?<\/details>/);
  assert.doesNotMatch(body, /Has a newer fact replaced this one\?/);
  assert.doesNotMatch(body, /\sstyle=/);
});

test('a current fact\'s page folds its editor and shows Replaces, the timeline and the picker', async (t) => {
  const app = await start(t);
  const { b, c } = await chain(app);
  for (let i = 0; i < 13; i++) { app.advance(60_000); await save(app, `wildlog rack ${i} holds the bottles from region ${i}`); }
  const f = await loggedIn(app);
  const body = await (await f(`/memories/${c}`)).text();
  assert.ok(body.indexOf('id="edit"') > 0 && body.indexOf('class="editor"') > body.indexOf('id="edit"') && body.indexOf('class="editor"') < body.indexOf('replaces-box'));
  assert.match(body, /<section class="replaces-box">\s*<h3>Replaces<\/h3>/);
  assert.match(body, new RegExp(`<a href="/memories/${b}\\?from=%2Fmemories%2F${c}">Drinking windows come from the Cellarium import\\.</a>`));
  assert.match(body, /<span class="writer w-claude">Claude<\/span> wrote it 5 Oct · replaced by <span class="writer w-code">Claude Code<\/span> 30 Oct/);
  assert.match(body, /<details class="pfold" id="picker"><summary>Has a newer fact replaced this one\?<span class="chev"><\/span><\/summary>/);
  assert.match(body, /<fieldset class="picker" id="replace">\s*<legend>Current wildlog decisions, most alike first<\/legend>/);
  assert.equal((body.match(/<label class="choice"><input type="radio" name="by" value="/g) ?? []).length, 10);
  assert.match(body, /Mark as replaced/);
  assert.match(body, new RegExp(`<a href="/memories/${c}\\?pick=all#replace">Show all 13 decisions</a>`));
  const picker = body.slice(body.indexOf('<details class="pfold" id="picker"><summary>Has a newer'), body.indexOf('</details>', body.indexOf('Has a newer')));
  assert.doesNotMatch(picker, /<select/);
  assert.match(body, /<li class="cur here">/);
  const all = await (await f(`/memories/${c}?pick=all`)).text();
  assert.equal((all.match(/<input type="radio" name="by" value="/g) ?? []).length, 13);
  assert.match(all, /<details class="pfold" id="picker" open><summary>Has a newer fact replaced this one\?<span class="chev"><\/span><\/summary>/);
  assert.match(all, /Current wildlog decisions, newest first/);
});

test('History mixes edits and replacements', async (t) => {
  const app = await start(t);
  const { b, bc } = await chain(app);
  app.advance(DAY);
  app.deps.service.undoSupersession(bc.id, owner);
  app.advance(DAY);
  const d = await save(app, 'Drinking windows are typed in per bottle.', code);
  const [row] = app.deps.service.supersede([b], d, code);
  const f = await loggedIn(app);
  const body = await (await f(`/memories/${b}`)).text();
  assert.match(body, /<details class="pfold" id="history"><summary>History <span class="n">4<\/span>/);
  assert.match(body, new RegExp(`Replaced by <span class="writer w-code">Claude Code</span> · 1 Nov</span>\\s*<form method="post" action="/supersessions/${row!.id}/undo"`));
  assert.match(body, /Brought back by <span class="writer w-you">You<\/span> · 31 Oct<\/p>/);
  assert.doesNotMatch(body, new RegExp(`action="/supersessions/${bc.id}/undo"`));
  assert.match(body, /Undo to this/);
});

test('Mark as replaced posts and reloads the page with the calm note', async (t) => {
  const app = await start(t);
  const a = await save(app, 'wildlog uses Core Data');
  app.advance(DAY);
  const b = await save(app, 'wildlog uses SwiftData');
  const s = await save(app, 'wildlog status: migrating', owner, { kind: 'summary' });
  const f = await loggedIn(app);
  const res = await f(`/memories/${a}/supersede`, form({ by: b }));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `/memories/${a}`);
  assert.match(await (await f(`/memories/${a}`)).text(), /<div class="replaced-note" role="note">/);
  const c = await save(app, 'wildlog uses Realm');
  const bad = await f(`/memories/${c}/supersede`, form({ by: s }));
  assert.equal(bad.status, 400);
  const text = await bad.text();
  assert.match(text, /<p class="error" role="alert">A decision can only replace a decision, and a status a status\.<\/p>/);
  assert.match(text, /Has a newer fact replaced this one\?/);
  assert.equal((await f(`/memories/${c}/supersede`, form({}))).status, 400);
});

test('Undo brings the fact back once, and a second Undo is an error line, not a crash', async (t) => {
  const app = await start(t);
  const a = await save(app, 'wildlog uses Core Data');
  const b = await save(app, 'wildlog uses SwiftData');
  const f = await loggedIn(app);
  const undo = async (back?: string) => {
    const [row] = app.deps.service.supersede([a], b, owner);
    const res = await f(`/supersessions/${row!.id}/undo`, form(back === undefined ? {} : { back }));
    return { res, row: row! };
  };
  const first = await undo();
  assert.equal(first.res.status, 303);
  assert.equal(first.res.headers.get('location'), `/memories/${a}`);
  const again = await f(`/supersessions/${first.row.id}/undo`, form({}));
  assert.equal(again.status, 400);
  assert.match(await again.text(), /<p class="error" role="alert">This was already brought back\.<\/p>/);
  assert.equal((await f('/supersessions/99999/undo', form({}))).status, 404);
  assert.equal((await f('/supersessions/abc/undo', form({}))).status, 404);
  assert.equal((await undo('panel')).res.headers.get('location'), '/?project=wildlog#panel');
  assert.equal((await undo('tidy')).res.headers.get('location'), '/facts/tidy');
  assert.equal((await undo('facts')).res.headers.get('location'), '/facts?show=replaced');
  assert.equal((await undo('https://evil.example')).res.headers.get('location'), `/memories/${a}`);
});

test('the replacement deleted: the note says so and links to the deleted fact', async (t) => {
  const app = await start(t);
  const a = await save(app, 'homeassistant heating follows the Hive schedule');
  app.advance(DAY);
  const b = await save(app, 'homeassistant heating follows the Ecobee schedule', code, { supersedes: [a] });
  app.advance(DAY);
  app.deps.service.forget(b, code);
  const f = await loggedIn(app);
  const body = await (await f(`/memories/${a}`)).text();
  assert.match(body, new RegExp(`<a href="/memories/${b}\\?from=%2Fmemories%2F${a}">Its replacement was deleted on 22 Sep\\.</a> Assistants no longer find this when they search\\.`));
  assert.match(body, /Undo: bring this back/);
  assert.doesNotMatch(body, /<a class="now"/);
});

test('hostile text in a replaced or replacing fact is escaped everywhere on the page', async (t) => {
  const app = await start(t);
  const a = await save(app, `old ${XSS}`);
  const b = await save(app, `new ${XSS}`, code, { supersedes: [a] });
  const c = await save(app, `other ${XSS}`);
  const f = await loggedIn(app);
  for (const id of [a, b, c]) {
    const body = await (await f(`/memories/${id}`)).text();
    assert.doesNotMatch(body, /<img src=x/);
  }
});

test('All facts shows Current by default and offers Replaced and Everything', async (t) => {
  const app = await start(t);
  const { a, b, c } = await chain(app);
  for (let i = 0; i < 5; i++) { app.advance(60_000); const o = await save(app, `wildlog shelf rule ${i}`); await save(app, `wildlog shelf rule ${i} revised`, code, { supersedes: [o] }); }
  const f = await loggedIn(app);
  const cur = await (await f('/facts?q=&kind=decision&project=wildlog')).text();
  void cur;
  const def = await (await f('/facts?kind=decision&project=wildlog')).text();
  assert.match(def, /<span class="seg" role="group" aria-label="Show">/);
  assert.match(def, /<a href="\/facts\?kind=decision&amp;project=wildlog" class="on" aria-current="true">Current<\/a>/);
  assert.match(def, /<a href="\/facts\?kind=decision&amp;project=wildlog&amp;show=replaced">Replaced<\/a>/);
  assert.match(def, /<a href="\/facts\?kind=decision&amp;project=wildlog&amp;show=everything">Everything<\/a>/);
  assert.ok(!def.includes(`/memories/${a}?from=`) && def.includes(`/memories/${c}?from=`));
  const rep = await (await f('/facts?show=replaced')).text();
  assert.equal((rep.match(/<li class="card rep">/g) ?? []).length, 7);
  assert.match(decodeEntities(rep), /7 replaced facts, newest replacement first\. You and your assistants don't find them in search\. Deleted ones are not listed\./);
  assert.match(rep, new RegExp(`<p class="by">→ replaced by <a href="/memories/${b}\\?from=%2Ffacts%3Fshow%3Dreplaced">Drinking windows come from the Cellarium import\\.</a> <span class="badge">also replaced</span></p>`));
  assert.match(rep, /replaced by <span class="writer w-code">Claude Code<\/span> 30 Oct/);
  const every = await (await f('/facts?show=everything&project=wildlog')).text();
  assert.ok(every.includes(`/memories/${a}?from=`) && every.includes(`/memories/${c}?from=`));
  assert.match(every, new RegExp(`<li class="frow rep" id="f-${a}"[^>]*>[\\s\\S]*?<a class="card-link" href="/memories/${a}\\\?from=`));
  const hits = await (await f('/facts?show=replaced&q=' + encodeURIComponent('drinking windows'))).text();
  assert.ok(hits.includes(`/memories/${a}?from=`) && !hits.includes(`<a class="card-link" href="/memories/${c}"`));
  const curHits = await (await f('/facts?q=' + encodeURIComponent('drinking windows'))).text();
  assert.ok(curHits.includes(`/memories/${c}?from=`) && !curHits.includes(`<a class="card-link" href="/memories/${a}?from=`));
  assert.match(await (await f('/facts?show=nonsense')).text(), /href="\/facts" aria-current="page">All \d+/);
  const paged = await (await f('/facts?show=replaced&page=2')).text();
  assert.equal(paged.match(/<li class="card rep">/g), null);
});

test('a Replaced-only search marks nothing as recalled', async (t) => {
  const app = await start(t);
  const { a, c } = await chain(app);
  const f = await loggedIn(app);
  const recalled = () => (app.deps.store.list({ replaced: 'include' }).map((m) => [m.id, m.lastRecalledAt]));
  const before = JSON.stringify(recalled());
  await f('/facts?show=replaced&q=' + encodeURIComponent('drinking windows'));
  assert.equal(JSON.stringify(recalled()), before);
  app.advance(60_000);
  await f('/facts?q=' + encodeURIComponent('drinking windows'));
  assert.notEqual(app.deps.store.get(c)!.lastRecalledAt, null);
  app.advance(60_000);
  const at = app.deps.store.get(c)!.lastRecalledAt;
  await f('/facts?show=everything&q=' + encodeURIComponent('drinking windows'));
  assert.notEqual(app.deps.store.get(c)!.lastRecalledAt, at);
  assert.equal(app.deps.store.get(a)!.lastRecalledAt, null);
});

test('All facts › Replaced cuts the replacing fact to a short excerpt', async (t) => {
  const app = await start(t);
  const a = await save(app, 'Drinking windows come from Cellarium.');
  const b = await save(app, 'Drinking windows are set by hand per bottle; the Cellarium import was dropped because its export has no API (2026-10-30).', owner, { supersedes: [a] });
  const f = await loggedIn(app);
  const rep = await (await f('/facts?show=replaced')).text();
  assert.match(rep, new RegExp(`<p class="by">→ replaced by <a href="/memories/${b}\\?from=%2Ffacts%3Fshow%3Dreplaced">Drinking windows are set by hand per bottle; the Cellarium import was dropped…</a></p>`));
});

test('All facts › Replaced says when the replacement was deleted', async (t) => {
  const app = await start(t);
  const a = await save(app, 'Home Assistant runs on a Raspberry Pi 4.');
  const b = await save(app, 'Home Assistant runs on a Raspberry Pi 5 in the server rack.', code, { supersedes: [a] });
  app.advance(DAY);
  app.deps.service.forget(b, code);
  const f = await loggedIn(app);
  const rep = await (await f('/facts?show=replaced')).text();
  assert.match(rep, new RegExp(`<p class="by">→ <a href="/memories/${b}\\?from=%2Ffacts%3Fshow%3Dreplaced">Its replacement was deleted on 21 Sep\\.</a></p>`));
  assert.doesNotMatch(rep, /replaced by <a href="\/memories\/[^"]+">Home Assistant runs on a Raspberry Pi 5/);
});

test("the fact page's Delete says assistants will ask before saving it again", async (t) => {
  const app = await startTestApp();
  t.after(() => app.close());
  const m = (await app.deps.service.remember({ kind: 'decision', project: 'wildlog', content: 'The cellar list sorts by drinking window' }, { type: 'owner' }) as any).memory;
  const body = await (await (await loggedIn(app))(`/memories/${m.id}`)).text();
  const edit = body.slice(body.indexOf('<details class="pfold" id="edit">'), body.indexOf('</details>', body.indexOf('<details class="pfold" id="edit">')));
  assert.match(edit, /<p class="meta">It leaves search for you and your assistants\. Assistants that try to save it again will ask you first\. You can bring it back from its History\.<\/p>/);
  // Inside the delete form: the Mac's fact sheet hides that form (its Delete… question says the same), so no stray copy.
  assert.match(edit, /<form method="post" action="\/memories\/[^"]+\/delete" class="danger">[\s\S]*Assistants that try to save it again will ask you first\.[\s\S]*<\/form>/);
});

// ---- Facts by project (UI round, task 6) ----

const one = (over: Partial<Memory>): Memory => ({
  id: 'x', kind: 'decision', content: 'A fact.', project: null, tags: [], createdAt: '2026-09-20T09:00:00Z', createdBy: 'owner',
  updatedAt: '2026-09-20T09:00:00Z', updatedBy: 'owner', lastRecalledAt: null, deletedAt: null, keys: '', ...over,
});

test('groupFacts puts the profile first, the projects by their newest fact, and the facts with no project last', () => {
  const facts = [
    one({ id: 'p1', kind: 'profile', content: 'Lives in Berlin', updatedAt: '2026-09-01T00:00:00Z' }),
    one({ id: 'p2', kind: 'profile', content: 'Prefers tea', updatedAt: '2026-09-02T00:00:00Z' }),
    one({ id: 'p3', kind: 'profile', content: 'Owns a NAS', updatedAt: '2026-09-03T00:00:00Z' }),
    one({ id: 'h1', project: 'homelab', content: 'The router', updatedAt: '2026-09-10T00:00:00Z' }),
    one({ id: 'h2', project: 'homelab', content: 'The NAS', updatedAt: '2026-09-11T00:00:00Z' }),
    one({ id: 'h3', project: 'homelab', content: 'The switch', updatedAt: '2026-09-12T00:00:00Z' }),
    one({ id: 'g1', project: 'garden', content: 'The beds', updatedAt: '2026-09-20T00:00:00Z' }),
    one({ id: 'n1', content: 'A fact with no project', updatedAt: '2026-09-15T00:00:00Z' }),
  ];
  const groups = groupFacts(facts, 2);
  assert.deepEqual(groups.map((g) => g.label), ['About you', 'garden', 'homelab', 'No project']);
  assert.deepEqual(groups.map((g) => g.total), [3, 1, 3, 1]);
  assert.deepEqual(groups.map((g) => g.shown.length), [2, 1, 2, 1]);
  assert.deepEqual(groups[0]!.shown.map((m) => m.id), ['p3', 'p2'], 'the newest facts of the group');
  assert.deepEqual(groups[2]!.shown.map((m) => m.id), ['h3', 'h2']);
  assert.equal(groups[2]!.project, 'homelab');
  assert.equal(groups[0]!.project, null);
});

test('groupFacts leaves every fact in one group, and a group with one fact has no room to show', () => {
  const facts = [one({ id: 'a', kind: 'profile' }), one({ id: 'b', project: 'p' }), one({ id: 'c' })];
  const groups = groupFacts(facts, 5);
  const ids = groups.flatMap((g) => g.shown.map((m) => m.id));
  assert.deepEqual(ids.sort(), ['a', 'b', 'c']);
  assert.deepEqual(groups.map((g) => g.total), [1, 1, 1]);
});

/** A fact in a project (or none), saved by the owner. */
const fact = async (app: App, content: string, project: string | null = null, kind: 'decision' | 'profile' | 'roadmap' = 'decision') =>
  (await app.deps.service.remember({ kind, content, project: project ?? undefined, newProject: true, allowDuplicate: true } as any, owner) as any).memory as Memory;

test('/facts groups the facts by project, the profile first, and every fact appears once', async (t) => {
  const app = await start(t);
  await fact(app, 'Lives in Berlin', null, 'profile');
  app.advance(DAY);
  await fact(app, 'The beds', 'garden');
  for (let i = 0; i < 7; i++) { app.advance(DAY); await fact(app, `The router ${i}`, 'homelab'); }
  const f = await loggedIn(app);
  const body = await (await f('/facts')).text();
  // The profile group comes first, then the projects by their newest fact.
  assert.ok(body.indexOf('About you') < body.indexOf('>garden</a>'), 'About you comes before the projects');
  assert.ok(body.indexOf('>homelab</a>') < body.indexOf('>garden</a>'), 'the newest project comes first');
  assert.match(body, /<h2><a href="\/\?project=homelab#panel">homelab<\/a> <span class="n">7<\/span><\/h2>/);
  assert.match(body, /<a class="fall" href="\/facts\?project=homelab">All 7 homelab facts<\/a>/);
  // Every fact is in one group only: no fact is listed twice.
  for (const m of app.deps.store.list({ limit: -1 })) {
    const hits = body.split(`<li class="frow" id="f-${m.id}"`).length - 1;
    assert.ok(hits <= 1, `${m.content} appears ${hits} times`);
  }
  // The facts a group does not show are behind the group's own link: the profile fact, five of the seven homelab
  // facts and the one garden fact.
  const shown = app.deps.store.list({ limit: -1 }).filter((m) => body.includes(`<li class="frow" id="f-${m.id}"`)).length;
  assert.equal(shown, 7);
});

test('the grouped rows are the rows the desktop list steps through and marks (a.card-link)', async (t) => {
  const app = await start(t);
  const m = await fact(app, 'The beds', 'garden');
  const body = await (await (await loggedIn(app))('/facts')).text();
  assert.match(body, new RegExp(`<li class="frow" id="f-${m.id}"[^>]*>[\\s\\S]*?<a class="card-link" href="/memories/${m.id}\\?from=%2Ffacts"><span class="visually-hidden">Open this fact, saved </span>`));
  assert.equal(body.match(new RegExp(`class="card-link" href="/memories/${m.id}`, 'g'))?.length, 1, 'one a.card-link per row');
});

test('a roadmap fact reads as Now, Next and Done', async (t) => {
  const app = await start(t);
  await fact(app, 'Done: tools merged (2026-10-20); design plan (2026-10-21)\nNow: design refresh (8/15)\nNext: final review; merge\nLater: dark mode', 'homelab', 'roadmap');
  const body = await (await (await loggedIn(app))('/facts')).text();
  assert.match(body, /<dt>Now:<\/dt><dd>design refresh \(8\/15\)<\/dd>/);
  assert.match(body, /<dt>Next:<\/dt><dd>final review<\/dd>/);
  assert.match(body, /<dt>Done:<\/dt><dd>design plan<\/dd>/);
});

test("a roadmap fact's page keeps the one-line heading and shows the whole roadmap below it, also once deleted", async (t) => {
  const app = await start(t);
  const m = await fact(app, 'Done: tools merged (2026-10-20)\nNow: design refresh (8/15)\nNext: final review; merge\nLater: dark mode\nWaiting on you: device checklist (by 2026-12-01)', 'homelab', 'roadmap');
  const f = await loggedIn(app);
  const check = (body: string) => {
    assert.match(body, /<h1 class="fact-text">Now: design refresh \(8\/15\) · Next: final review<\/h1>/);
    for (const [label, value] of [['Done:', 'tools merged \\(2026-10-20\\)'], ['Now:', 'design refresh \\(8\\/15\\)'], ['Next:', 'final review; merge'], ['Later:', 'dark mode'], ['Waiting on you:', 'device checklist \\(by 2026-12-01\\)']]) {
      assert.match(body, new RegExp(`<dt>${label}</dt><dd>${value}</dd>`), label);
    }
  };
  check(await (await f(`/memories/${m.id}`)).text());
  await f(`/memories/${m.id}/delete`, form({}));
  check(await (await f(`/memories/${m.id}`)).text());
});

test('the filter row is one visible row, and New fact sits at the top', async (t) => {
  const app = await start(t);
  await fact(app, 'The router', 'homelab');
  const body = await (await (await loggedIn(app))('/facts')).text();
  assert.doesNotMatch(body, /<details class="fold filter-fold">/);
  assert.match(body, /<form method="get" action="\/facts" class="frow-filters">/);
  assert.match(body, /<input type="search" name="q"/);
  assert.match(body, /<select name="kind"/);
  assert.match(body, /<select name="project"/);
  assert.match(body, /aria-label="Show"/);
  // New fact is in the header row, before the first group, and the old row at the foot is gone.
  assert.ok(body.indexOf('New fact') < body.indexOf('class="fgroup"'), 'New fact comes before the groups');
  assert.equal(body.match(/New fact/g)?.length, 1);
});

test('/facts with a search or a project still shows the flat list', async (t) => {
  const app = await start(t);
  await fact(app, 'The router', 'homelab');
  await fact(app, 'The beds', 'garden');
  const f = await loggedIn(app);
  const byProject = await (await f('/facts?project=homelab')).text();
  assert.match(byProject, /The router/);
  assert.doesNotMatch(byProject, /The beds/);
  assert.doesNotMatch(byProject, /class="fgroup"/);
  const bySearch = await (await f('/facts?q=router')).text();
  assert.match(bySearch, /The router/);
  assert.doesNotMatch(bySearch, /class="fgroup"/);
});

// ---- B9: search words on the fact page ----
test('the fact page shows its search words and edits them; a keys-only save keeps the date', async (t) => {
  const app = await start(t);
  const id = await save(app, 'vino-db prints two label sizes');
  await app.deps.service.update(id, { content: 'vino-db prints two label sizes', keys: 'Grapevine cellar' }, owner);
  const f = await loggedIn(app);
  const body = await (await f(`/memories/${id}`)).text();
  assert.match(body, /<p class="fact-keys">Search words: Grapevine cellar<\/p>/);
  assert.match(body, /<input type="text" name="keys" value="Grapevine cellar" maxlength="200">/);
  assert.match(body, /Search words \(help search find this fact; never in search results\)/);
  const before = app.deps.store.get(id)!;
  app.advance(DAY);
  const res = await f(`/memories/${id}`, form({ content: before.content, project: before.project ?? '', tags: '', keys: 'Grapevine wine cellar', base: before.updatedAt }));
  assert.equal(res.status, 303);
  const after = app.deps.store.get(id)!;
  assert.equal(after.keys, 'Grapevine wine cellar');
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(app.deps.store.history(id).length, 0);
  // A fact with none shows no line.
  const other = await save(app, 'vino-db exports a csv');
  assert.doesNotMatch(await (await f(`/memories/${other}`)).text(), /class="fact-keys"/);
});
test('a save from a form without the search-words field keeps the fact\'s search words', async (t) => {
  const app = await start(t);
  const id = await save(app, 'vino-db prints two label sizes');
  await app.deps.service.update(id, { content: 'vino-db prints two label sizes', keys: 'Grapevine cellar' }, owner);
  const f = await loggedIn(app);
  const m = app.deps.store.get(id)!;
  assert.equal((await f(`/memories/${id}`, form({ content: 'vino-db prints three label sizes', project: m.project ?? '', tags: '', base: m.updatedAt }))).status, 303);
  assert.equal(app.deps.store.get(id)!.keys, 'Grapevine cellar');
});

test('Facts lists mark facts in open disagreements and possible duplicates, with links, in all list modes and both languages', async (t) => {
  const app = await start(t);
  const add = async (content: string, project = 'homelab') =>
    ((await app.deps.service.remember({ kind: 'decision', content, project, allowDuplicate: true, newProject: true }, code)) as { memory: Memory }).memory;
  const c1 = await add('The server listens on port 3000');
  const c2 = await add('The server listens on port 3100');
  const dg = app.deps.service.flagDisagreement(c1.id, c2.id, 'Two different ports', code).disagreement;
  const d1 = await add('Prefer dark theme for dashboard');
  const d2 = await add('Prefer dark theme for dashboard');
  const plain = await add('Backups run at midnight');
  const f = await loggedIn(app);

  const rowOf = (body: string, id: string): string => {
    const start = body.indexOf(`<li class="frow" id="f-${id}"`);
    assert.ok(start >= 0, `row for ${id} not found`);
    const end = body.indexOf('</li>', start);
    return body.slice(start, end + '</li>'.length);
  };

  // Grouped (/facts), flat (/facts?project=homelab), and search (/facts?q=...)
  for (const path of ['/facts', '/facts?project=homelab']) {
    const body = await (await f(path)).text();
    for (const id of [c1.id, c2.id]) {
      const r = rowOf(body, id);
      assert.match(r, new RegExp(`<a class="chip plain" href="/disagreements\\?id=${dg.id}">Contradicts another</a>`), `${path} ${id}`);
      assert.doesNotMatch(r, /Possible duplicate/, `${path} ${id}`);
    }
    for (const id of [d1.id, d2.id]) {
      const r = rowOf(body, id);
      assert.match(r, /<a class="chip plain" href="\/facts\/tidy">Possible duplicate<\/a>/, `${path} ${id}`);
      assert.doesNotMatch(r, /Contradicts another/, `${path} ${id}`);
    }
    const rPlain = rowOf(body, plain.id);
    assert.doesNotMatch(rPlain, /Contradicts another|Possible duplicate/, path);
  }
  const searchPort = await (await f('/facts?q=port')).text();
  assert.match(rowOf(searchPort, c1.id), new RegExp(`<a class="chip plain" href="/disagreements\\?id=${dg.id}">Contradicts another</a>`));
  const searchTheme = await (await f('/facts?q=dashboard')).text();
  assert.match(rowOf(searchTheme, d1.id), /<a class="chip plain" href="\/facts\/tidy">Possible duplicate<\/a>/);

  // Spanish
  app.deps.store.setSwitch('ui_language', 'es');
  const es = await (await f('/facts')).text();
  assert.match(rowOf(es, c1.id), new RegExp(`<a class="chip plain" href="/disagreements\\?id=${dg.id}">Choca con otro</a>`));
  assert.match(rowOf(es, d1.id), /<a class="chip plain" href="\/facts\/tidy">¿Duplicado\?<\/a>/);

  // Settled disagreement shows no chip
  app.deps.store.setSwitch('ui_language', 'en');
  app.deps.service.settleDisagreement(dg.id, 'both', owner);
  const after = await (await f('/facts')).text();
  assert.doesNotMatch(rowOf(after, c1.id), /Contradicts another/);
  assert.doesNotMatch(rowOf(after, c2.id), /Contradicts another/);
});

test('the project filter lists every project while searching and while showing replaced facts', async (t) => {
  const app = await start(t);
  await save(app, 'wildlog shelf rule', owner, { project: 'wildlog' });
  await save(app, 'garden quince rule', owner, { project: 'garden' });
  const f = await loggedIn(app);
  for (const url of ['/facts?q=quince', '/facts?show=replaced', '/facts?kind=decision', '/facts?show=everything&q=shelf']) {
    const sel = (await (await f(url)).text()).match(/<select name="project"[\s\S]*?<\/select>/)![0];
    assert.match(sel, /<option value="wildlog"/, url);
    assert.match(sel, /<option value="garden"/, url);
  }
});

test('the Edit fact form offers the project names', async (t) => {
  const app = await start(t);
  await save(app, 'garden quince rule', owner, { project: 'garden' });
  const id = await save(app, 'wildlog shelf rule');
  const body = await (await (await loggedIn(app))(`/memories/${id}`)).text();
  assert.match(body, /<input type="text" name="project" value="wildlog" list="project-paths"/);
  assert.match(body, /<datalist id="project-paths">[\s\S]*<option value="garden">[\s\S]*<option value="wildlog">/);
});

test('the grouped page and every filtered page show facts as the same comfortable row, with the density control and the lede on the grouped page only', async (t) => {
  const app = await start(t);
  const m = await fact(app, 'The router', 'homelab');
  const f = await loggedIn(app);
  const row = new RegExp(`<li class="frow" id="f-${m.id}" data-fact="${m.id}" data-base="[^"]+" data-kind="decision"[^>]*>`);
  for (const path of ['/facts', '/facts?project=homelab', '/facts?kind=decision', '/facts?q=router']) {
    const body = await (await f(path)).text();
    assert.match(body, row, path);
    assert.match(body, /<ul class="flist" data-max="1000" data-hard="1200">/, path);
    assert.match(body, /<span class="seg density" role="group" aria-label="Density"><button type="button" data-density="comfortable" aria-pressed="true">Comfortable<\/button><button type="button" data-density="compact" aria-pressed="false">Compact<\/button><\/span>/, path);
    assert.doesNotMatch(body, /<li class="card"/, `${path}: no old card rows`);
  }
  assert.match(await (await f('/facts')).text(), /<p class="lede flede">What your assistants have saved\. Point at a fact to act on it, or click its words to change them\.<\/p>/);
  assert.doesNotMatch(await (await f('/facts?project=homelab')).text(), /What your assistants have saved/);
});

test('the Facts page rows speak Spanish when the interface does', async (t) => {
  const app = await start(t);
  await fact(app, 'The router', 'homelab');
  app.deps.store.setSwitch('ui_language', 'es');
  const body = await (await (await loggedIn(app))('/facts')).text();
  for (const w of ['Abrir este dato, guardado ', '>Editar<', '>Sustituir<', '>Olvidar<', 'aria-label="Densidad"', '>Cómoda<', '>Compacta<', 'Pasa el puntero por un dato']) assert.ok(body.includes(w), w);
});

test('the density switch sits with the quick views, not in the filter row, and the project shows only in lists that mix projects', async (t) => {
  const app = await start(t);
  await fact(app, 'The router', 'homelab');
  await fact(app, 'The beds', 'garden');
  app.deps.store.insert({ kind: 'decision', content: 'Loose fact', project: null, tags: [], embedding: new Float32Array(384), by: 'owner' });
  const f = await loggedIn(app);
  for (const path of ['/facts', '/facts?project=homelab', '/facts?q=router']) {
    const body = await (await f(path)).text();
    const form = body.slice(body.indexOf('<form method="get" action="/facts" class="frow-filters">'), body.indexOf('</form>'));
    assert.ok(!form.includes('density'), `${path}: not in the filter form`);
    assert.match(body, /<div class="fbar"><nav class="seg"[^>]*>[\s\S]*?<\/nav><span class="seg density"/, path);
  }
  const single = await (await f('/facts?project=homelab')).text();
  assert.ok(!single.includes('<a class="project"'), 'one project: no project chip on its rows');
  assert.ok(single.includes('data-fact') && !single.includes('data-show-project'));
  const loose = one({ id: 'n1', content: 'Loose fact', project: null });
  const noneList = listView({ items: [loose, one({ id: 'n2', content: 'Other', project: 'garden' })], filter: { project: 'none' }, page: 1, hasNext: false }).value;
  assert.ok(noneList.includes('Loose fact') && !noneList.includes('data-show-project'), 'the no-project list repeats nothing');
  const kind = await (await f('/facts?kind=decision')).text();
  assert.ok(kind.includes('<a class="project" href="/facts?project=homelab">') && kind.includes('data-show-project="1"'));
  const search = await (await f('/facts?q=router')).text();
  assert.ok(search.includes('<a class="project"'));
});

test('the Facts page loads facts.js as a module, and no other page does', async (t) => {
  const app = await start(t);
  await fact(app, 'The router', 'homelab');
  const f = await loggedIn(app);
  for (const path of ['/facts', '/facts?project=homelab', '/facts?q=router']) assert.match(await (await f(path)).text(), /<script type="module" src="\/static\/facts\.js\?v=[0-9a-f]+"><\/script>/, path);
  for (const path of ['/', '/inbox']) assert.doesNotMatch(await (await f(path)).text(), /facts\.js/, path);
});
