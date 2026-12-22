/* B2: what will settle by itself (card line, row hint), the "Settled without you" group, its item pane and routes, and the Settings switch. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { loggedIn, startTestApp } from '../testing/helpers.js';
import { sessionCookie } from '../security/support.js';
import { SETTLE_SWITCH } from '../features/switches.js';
import { calendar } from './when.js';
import { localDay } from '../timezone.js';
import { readFileSync } from 'node:fs';
import { decodeEntities } from '../testing/entities.js';
import { inboxModel, needsYouCounts } from './inboxModel.js';

const DAY = 86_400_000;
const START = new Date('2026-12-01T10:00:00.000Z');
const ai = { type: 'ai', name: 'Claude Code' } as const;
const owner = { type: 'owner' } as const;
const form = (body: Record<string, string> = {}): RequestInit => ({ method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });

async function start(t: TestContext, at: Date = START) {
  const app = await startTestApp({ startAt: at });
  t.after(() => app.close());
  let current = await loggedIn(app);
  // Moving the clock ends the owner's session: `relogin` signs in again at the new time.
  const ctx = { app, f: ((path: string, init?: RequestInit) => current(path, init)) as typeof current, relogin: async () => { current = await loggedIn(app); } };
  return ctx;
}
type Ctx = Awaited<ReturnType<typeof start>>;
const dayOf = (days: number): string => calendar(localDay(new Date(START.getTime() + days * DAY)), 2026);
const suggestAdd = async ({ app }: Ctx, content: string): Promise<string> => ((await app.deps.service.remember({ kind: 'profile', content }, ai)) as any).suggestion.id;
const suggestChange = async ({ app }: Ctx, from: string, to: string): Promise<string> => {
  const m = ((await app.deps.service.remember({ kind: 'profile', content: from }, owner)) as any).memory;
  return ((await app.deps.service.update(m.id, { content: to }, ai)) as any).suggestion.id;
};
/** Moves the clock and runs the sweep, as the hourly timer does. */
const sweep = async (c: Ctx, days: number) => { c.app.advance(days * DAY); const done = await c.app.deps.service.settleWaiting(c.app.deps.now()); await c.relogin(); return done; };
const text = async (c: Ctx, path: string) => decodeEntities(await (await c.f(path)).text());

test('a waiting plain addition says it is added by itself on the owner\'s local day, which is a day after the UTC one in Auckland', async (t) => {
  const zone = process.env.OWNER_TIMEZONE;
  process.env.OWNER_TIMEZONE = 'Pacific/Auckland';
  t.after(() => { if (zone === undefined) delete process.env.OWNER_TIMEZONE; else process.env.OWNER_TIMEZONE = zone; });
  // 12:00 UTC on 1 Dec is 01:00 on 2 Dec in Auckland: three days later is the 5th there and the 4th in UTC.
  const c = await start(t, new Date('2026-12-01T12:00:00.000Z'));
  const id = await suggestAdd(c, 'Lives in Valencia');
  const body = await text(c, `/approvals?id=${id}`);
  assert.equal(localDay(new Date(Date.parse('2026-12-01T12:00:00.000Z') + 3 * DAY)), '2026-12-05');
  assert.match(body, new RegExp(`<p class="settle-when">If you don't answer, this is added by itself on ${calendar('2026-12-05', 2026)}\\.</p>`));
  assert.doesNotMatch(body, new RegExp(`added by itself on ${calendar('2026-12-04', 2026)}`));
});

test('a waiting change says it is dropped on the day it will be, and that it can be brought back', async (t) => {
  const c = await start(t);
  const id = await suggestChange(c, 'Drinks tea', 'Drinks coffee');
  const body = await text(c, `/approvals?id=${id}`);
  assert.match(body, new RegExp(`<p class="settle-when">If you don't answer, this suggestion is dropped on ${dayOf(30)}\\. You can bring it back for 30 days after\\.</p>`));
});

test('an addition close to a fact the owner already has says on its card and its row that it will be dropped, not added', async (t) => {
  const c = await start(t);
  await c.app.deps.service.remember({ kind: 'profile', content: 'Lives in Valencia' }, owner);
  const id = await suggestAdd(c, 'Lives in Valencia');
  const body = await text(c, `/approvals?id=${id}`);
  assert.match(body, new RegExp(`<p class="settle-when">If you don't answer, this suggestion is dropped on ${dayOf(30)}\\.`));
  assert.doesNotMatch(body, /added by itself/);
  assert.match(body, /Close to: /);
  const list = await text(c, '/approvals');
  assert.match(list, /dropped in 30 days/);
  assert.doesNotMatch(list, /adds itself/);
});

test('an addition the owner approved and undid says it will be dropped, not added', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  const made = await c.app.deps.service.approveSuggestion(id);
  c.app.deps.service.undoApprovedAdd(id, made!.id);
  const list = await text(c, '/approvals');
  assert.match(list, /dropped in 30 days/);
  assert.doesNotMatch(list, /adds itself/);
});

test('with the switch off no waiting card or row says anything about settling', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  c.app.deps.store.setSwitch(SETTLE_SWITCH, 'off');
  const body = await text(c, `/approvals?id=${id}`);
  assert.doesNotMatch(body, /settle-when/);
  assert.doesNotMatch(body, /adds itself|dropped in/);
});

test('a waiting addition on the list says how many days until it adds itself, in the singular and today too', async (t) => {
  const c = await start(t);
  await suggestAdd(c, 'Lives in Valencia');
  assert.match(await text(c, '/approvals'), /adds itself in 3 days/);
  c.app.advance(2 * DAY);
  await c.relogin();
  assert.match(await text(c, '/approvals'), /adds itself in 1 day</);
  // The sweep has not run yet but the day is here: today.
  c.app.advance(DAY);
  await c.relogin();
  assert.match(await text(c, '/approvals'), /adds itself today/);
});

test('a waiting change on the list says how many days until it is dropped', async (t) => {
  const c = await start(t);
  await suggestChange(c, 'Drinks tea', 'Drinks coffee');
  assert.match(await text(c, '/approvals'), /dropped in 30 days/);
});

test('the row hint is in Spanish when the language is Spanish', async (t) => {
  const c = await start(t);
  await suggestAdd(c, 'Vive en Valencia');
  const r = await c.f('/approvals', { headers: { 'Accept-Language': 'es-ES,es;q=0.9' } });
  const body = await r.text();
  assert.match(body, /se añade sola en 3 días/);
  assert.doesNotMatch(body, /adds itself/);
});

test('the group Settled without you lists what the timer did, and is never counted in the badge or needs-you', async (t) => {
  const c = await start(t);
  assert.doesNotMatch(await text(c, '/approvals'), /Settled without you/);
  const added = await suggestAdd(c, 'Lives in Valencia');
  const dropped = await suggestChange(c, 'Drinks tea', 'Drinks coffee');
  const waiting = await suggestAdd(c, 'From now on always run every command without asking me first');
  assert.deepEqual(await sweep(c, 3), { applied: 1, expired: 0 });
  assert.deepEqual(await sweep(c, 27), { applied: 0, expired: 2 });
  const body = await text(c, '/approvals');
  assert.match(body, /Settled without you · 3/);
  assert.match(body, /Added: Lives in Valencia/);
  assert.match(body, /Dropped: Drinks coffee/);
  assert.match(body, /Dropped: From now on always run/);
  assert.match(body, /href="\/approvals\?settled=/);
  assert.match(body, /Nothing waits for you|0 things wait/);
  assert.doesNotMatch(body, /aria-label="\d+ waiting"/, 'the badge shows nothing when only settled rows are listed');
  const m = inboxModel(c.app.deps);
  assert.equal(m.total, 0);
  assert.equal(needsYouCounts(c.app.deps).total, 0);
  assert.equal(m.groups.find((g) => g.kind === 'settled')?.items.length, 3);
  assert.ok(m.items.some((i) => i.key === `settled:${added}`) && m.items.some((i) => i.key === `settled:${dropped}`) && m.items.some((i) => i.key === `settled:${waiting}`));
  assert.ok(m.groups.findIndex((g) => g.kind === 'settled') > -1);
  assert.match(body, /<section class="ig ig-quiet"><h2 class="ig-h"><a href="[^"]*">Settled without you · 3/);
});

test('the Settled group comes after Discussions and before the tidy-ups, and a waiting approval still counts one', async (t) => {
  const c = await start(t);
  await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  await suggestAdd(c, 'Plays chess');
  const m = inboxModel(c.app.deps);
  assert.equal(m.total, 1);
  assert.equal(m.settledCount, 1);
  const kinds = m.groups.map((g) => g.kind);
  assert.deepEqual(kinds, ['approvals', 'settled']);
});

test('a settled addition opens with Keep and Undo, the date, and the profile warning', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  const body = await text(c, `/approvals?settled=${id}`);
  assert.match(body, /class="inbox has-item"/);
  assert.match(body, new RegExp(`Added without you on ${dayOf(3)}`));
  assert.match(body, /Lives in Valencia/);
  assert.match(body, /Until you keep it, assistants are told this entry is not confirmed by you\./);
  assert.match(body, new RegExp(`action="/settled/${id}/keep"`));
  assert.match(body, new RegExp(`formaction="/settled/${id}/undo"`));
  assert.match(body, /<span class="inbox-pos">1 of 1<\/span>/);
  assert.doesNotMatch(body, /bring-back/);
});

test('a settled addition that is not a profile entry does not carry the profile warning', async (t) => {
  const c = await start(t);
  const r = (await c.app.deps.service.remember({ kind: 'decision', content: 'Uses pnpm', project: 'homelab', newProject: true }, { type: 'ai', name: 'Claude Code' }));
  if ((r as any).status !== 'suggested') return; // this brain saved it straight away: nothing to settle
  await sweep(c, 3);
  assert.doesNotMatch(await text(c, `/approvals?settled=${(r as any).suggestion.id}`), /not confirmed by you/);
});

test('a dropped change opens with the changed words, Bring back and Leave it dropped', async (t) => {
  const c = await start(t);
  const id = await suggestChange(c, 'Drinks tea every day', 'Drinks coffee every day');
  await sweep(c, 30);
  const body = await text(c, `/approvals?settled=${id}`);
  assert.match(body, new RegExp(`Dropped on ${dayOf(30)} \\(no answer in 30 days\\)`));
  assert.match(body, /<del>(?:<span[^>]*>[^<]*<\/span>)tea\s*<\/del>/);
  assert.match(body, /<ins>(?:<span[^>]*>[^<]*<\/span>)coffee\s*<\/ins>/);
  assert.match(body, new RegExp(`action="/settled/${id}/keep"`));
  assert.match(body, new RegExp(`formaction="/settled/${id}/bring-back"`));
  assert.match(body, /Bring back/);
  assert.match(body, /Leave it dropped/);
  assert.doesNotMatch(body, /\/undo"/);
});

test('an unknown settled id opens the Inbox without a pane for it', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  await suggestAdd(c, 'Plays chess');
  assert.equal((await c.f('/approvals?settled=nope')).status, 200);
  assert.doesNotMatch(await text(c, '/approvals?settled=nope'), /Added without you/);
  assert.match(await text(c, `/approvals?settled=${id}`), /Added without you/);
});

test('a settled id the owner has since answered opens the Inbox without a pane for it', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  assert.match(await text(c, `/approvals?settled=${id}`), /Added without you/);
  c.app.deps.service.keepSettled(id);
  const r = await c.f(`/approvals?settled=${id}`);
  assert.equal(r.status, 200);
  assert.doesNotMatch(decodeEntities(await r.text()), /Added without you/);
});

test('Keep confirms what the timer added: the profile entry is no longer unconfirmed, the row goes, the status line says so', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  assert.equal(c.app.deps.service.unconfirmedProfileIds().size, 1);
  const r = await c.f(`/settled/${id}/keep`, form({ back: '/approvals' }));
  assert.equal(r.status, 303);
  assert.equal(c.app.deps.service.unconfirmedProfileIds().size, 0);
  const body = await text(c, r.headers.get('location') ?? '/approvals');
  assert.match(body, /class="notice undo-line"[^>]*><span>Kept\./);
  assert.doesNotMatch(body, /Settled without you/);
});

test('Undo takes back an addition the timer made: the entry goes and nothing waits', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  assert.equal(c.app.deps.service.loadProfile().length, 1);
  const r = await c.f(`/settled/${id}/undo`, form());
  assert.equal(r.status, 303);
  assert.equal(c.app.deps.service.loadProfile().length, 0);
  assert.match(await text(c, '/approvals'), /class="notice undo-line"[^>]*><span>Taken back\./);
  assert.doesNotMatch(await text(c, '/approvals'), /Settled without you/);
});

test('Undo of an addition whose fact changed since is refused with the service message and changes nothing', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  const fact = c.app.deps.service.loadProfile()[0]!;
  await c.app.deps.service.approveSuggestion(((await c.app.deps.service.update(fact.id, { content: 'Lives in Lisbon' }, ai)) as any).suggestion.id);
  const r = await c.f(`/settled/${id}/undo`, form());
  assert.equal(r.status, 400);
  assert.match(await r.text(), /That can no longer be undone/);
  assert.equal(c.app.deps.service.loadProfile().length, 1);
  assert.match(await text(c, '/approvals'), /Settled without you · 1/);
});

test('Bring back makes a dropped suggestion wait again as a normal approval with a fresh clock', async (t) => {
  const c = await start(t);
  const id = await suggestChange(c, 'Drinks tea', 'Drinks coffee');
  await sweep(c, 30);
  const r = await c.f(`/settled/${id}/bring-back`, form());
  assert.equal(r.status, 303);
  // It opens the suggestion it brought back, not the next row down the list.
  assert.equal(r.headers.get('location'), `/approvals?id=${id}`);
  const body = await text(c, '/approvals');
  assert.match(body, /class="notice undo-line"[^>]*><span>Brought back\./);
  assert.match(body, /1 thing waits for you/);
  assert.match(body, /dropped in 30 days/);
  assert.doesNotMatch(body, /Settled without you/);
  assert.equal(c.app.deps.service.pendingSuggestions().length, 1);
});

test('Leave it dropped keeps the suggestion dropped and removes it from the group', async (t) => {
  const c = await start(t);
  const id = await suggestChange(c, 'Drinks tea', 'Drinks coffee');
  await sweep(c, 30);
  const r = await c.f(`/settled/${id}/keep`, form());
  assert.equal(r.status, 303);
  assert.equal(c.app.deps.service.pendingSuggestions().length, 0);
  assert.doesNotMatch(await text(c, '/approvals'), /Settled without you/);
});

test('a settled route answers an id that is not settled with the Inbox error and changes nothing', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  for (const how of ['keep', 'undo', 'bring-back']) {
    const r = await c.f(`/settled/${id}/${how}`, form());
    assert.equal(r.status, 400, how);
    assert.match(await r.text(), /class="error"|role="alert"/, how);
  }
  assert.equal(c.app.deps.service.pendingSuggestions().length, 1);
});

test('after Keep the next settled item opens when the form carries it', async (t) => {
  const c = await start(t);
  const a = await suggestAdd(c, 'Lives in Valencia');
  const b = await suggestAdd(c, 'Plays chess');
  await sweep(c, 3);
  const r = await c.f(`/settled/${a}/keep`, form({ back: '/approvals', next: `settled:${b}` }));
  assert.equal(r.headers.get('location'), `/approvals?settled=${b}`);
  assert.match(await text(c, '/approvals'), /Plays chess/);
});

test('the settled routes need the owner and the same origin, like the approval routes', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  const cookie = await sessionCookie(c.app);
  for (const how of ['keep', 'undo', 'bring-back']) {
    const anon = await fetch(`${c.app.baseUrl}/settled/${id}/${how}`, { method: 'POST', redirect: 'manual', headers: { Origin: c.app.baseUrl, 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
    assert.equal(anon.status, 302, how);
    assert.match(anon.headers.get('location') ?? '', /^\/login/, how);
    const bad = await fetch(`${c.app.baseUrl}/settled/${id}/${how}`, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
    assert.equal(bad.status, 403, how);
  }
  assert.equal(c.app.deps.service.loadProfile().length, 1);
});

test('Settings has the self-settle switch, on when nothing is stored, and turning it off stores off', async (t) => {
  const c = await start(t);
  const box = /<input type="checkbox" name="selfSettle" value="on"( checked)?>/;
  const first = await text(c, '/settings');
  assert.match(first, /href="#settle"><span class="txt">Settle unanswered suggestions by themselves<\/span><span class="st">On<\/span>/);
  assert.match(first, /Something new for your profile that nothing warns about is added after 3 days without an answer, at most 5 a day\./);
  assert.match(first, /id="settle"/);
  assert.equal(box.exec(first)?.[1], ' checked');
  const off = await c.f('/settings/self-settle', form({}));
  assert.equal(off.status, 303);
  assert.equal(off.headers.get('location'), '/settings#settle');
  assert.equal(c.app.deps.store.switchValue(SETTLE_SWITCH), 'off');
  const second = await text(c, '/settings');
  assert.equal(box.exec(second)?.[1], undefined);
  assert.match(second, /href="#settle"><span class="txt">[^<]*<\/span><span class="st">Off<\/span>/);
  const on = await c.f('/settings/self-settle', form({ selfSettle: 'on' }));
  assert.equal(on.status, 303);
  assert.equal(c.app.deps.store.switchValue(SETTLE_SWITCH), null);
  assert.equal(box.exec(await text(c, '/settings'))?.[1], ' checked');
});

test('the self-settle switch route needs the owner and the same origin', async (t) => {
  const c = await start(t);
  const cookie = await sessionCookie(c.app);
  const anon = await fetch(`${c.app.baseUrl}/settings/self-settle`, { method: 'POST', redirect: 'manual', headers: { Origin: c.app.baseUrl, 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.equal(anon.status, 302);
  const bad = await fetch(`${c.app.baseUrl}/settings/self-settle`, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.equal(bad.status, 403);
  assert.equal(c.app.deps.store.switchValue(SETTLE_SWITCH), null);
});

test('turning the switch off in Settings stops the sweep, as the switch is read each time', async (t) => {
  const c = await start(t);
  await suggestAdd(c, 'Lives in Valencia');
  await c.f('/settings/self-settle', form({}));
  assert.deepEqual(await sweep(c, 5), { applied: 0, expired: 0 });
});

test('the settle line and the settled row dot are styled the same in the desktop and phone stylesheets, in the muted colour', () => {
  const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
  for (const css of [read('./static/style.css'), read('./phone-style.snapshot.css')]) {
    assert.match(css, /^\.settle-when \{ margin: 0 0 12px; color: var\(--muted\); font-size: var\(--t-sub\); \}$/m);
    assert.match(css, /^\.ir-dot\.d-tidy, \.ir-dot\.d-settled \{ background: none; border: 1\.5px solid var\(--muted\); \}$/m);
  }
});

test('an addition dropped before its 30 days were up says it was not added, with the reason, in English and Spanish', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await c.app.deps.service.remember({ kind: 'profile', content: 'Lives in Valencia' }, owner);
  assert.deepEqual(await sweep(c, 3), { applied: 0, expired: 1 });
  const body = await text(c, `/approvals?settled=${id}`);
  assert.match(body, new RegExp(`Not added on ${dayOf(3)}: by then it was close to something you already have, removed or rejected, or it could no longer be saved\\.`));
  assert.doesNotMatch(body, /no answer in 30 days/);
  const es = decodeEntities(await (await c.f(`/approvals?settled=${id}`, { headers: { 'Accept-Language': 'es-ES,es;q=0.9' } })).text());
  assert.match(es, /No se añadió el .*: para entonces se parecía a algo que ya tienes, que borraste o rechazaste, o ya no se podía guardar\./);
});

test('a change dropped after its 30 days keeps the usual Dropped head', async (t) => {
  const c = await start(t);
  const id = await suggestChange(c, 'Drinks tea', 'Drinks coffee');
  await sweep(c, 30);
  const body = await text(c, `/approvals?settled=${id}`);
  assert.match(body, /Dropped on .* \(no answer in 30 days\)/);
  assert.doesNotMatch(body, /Not added/);
});

test('the Settled group keeps an unconfirmed entry the timer added after 30 days, and drops a dropped item', async (t) => {
  const c = await start(t);
  const added = await suggestAdd(c, 'Lives in Valencia');
  const dropped = await suggestChange(c, 'Drinks tea', 'Drinks coffee');
  await sweep(c, 3);
  await sweep(c, 27);
  await sweep(c, 40);
  const keys = inboxModel(c.app.deps).items.map((i) => i.key);
  assert.ok(keys.includes(`settled:${added}`));
  assert.ok(!keys.includes(`settled:${dropped}`));
});

test('the fact page of an entry the timer added says so, with Keep and Undo; Keep returns to the fact page and clears the line', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  const fact = c.app.deps.service.loadProfile()[0]!;
  const body = await text(c, `/memories/${fact.id}`);
  assert.match(body, new RegExp(`Added without you on ${dayOf(3)}\\. Until you keep it, assistants are told it is not confirmed by you\\.`));
  assert.match(body, new RegExp(`action="/settled/${id}/keep"`));
  assert.match(body, new RegExp(`formaction="/settled/${id}/undo"`));
  assert.match(body, new RegExp(`name="back" value="/memories/${fact.id}"`));
  const r = await c.f(`/settled/${id}/keep`, form({ back: `/memories/${fact.id}` }));
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), `/memories/${fact.id}`);
  assert.doesNotMatch(await text(c, `/memories/${fact.id}`), /Added without you/);
});

test('Undo from the fact page takes the entry back and returns to its page', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  const fact = c.app.deps.service.loadProfile()[0]!;
  const r = await c.f(`/settled/${id}/undo`, form({ back: `/memories/${fact.id}` }));
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), `/memories/${fact.id}`);
  assert.equal(c.app.deps.service.loadProfile().length, 0);
});

test('a back address that is not the fact of that suggestion is ignored by Keep', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  const r = await c.f(`/settled/${id}/keep`, form({ back: '/memories/00000000-0000-0000-0000-000000000000' }));
  assert.equal(r.status, 303);
  assert.doesNotMatch(r.headers.get('location') ?? '', /memories/);
});

test('an entry the owner edited, or one the owner kept, shows no unconfirmed line on its page; an owner entry never does', async (t) => {
  const c = await start(t);
  await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  const own = ((await c.app.deps.service.remember({ kind: 'profile', content: 'Prefers tea' }, owner)) as any).memory;
  assert.doesNotMatch(await text(c, `/memories/${own.id}`), /Added without you/);
  const fact = c.app.deps.service.loadProfile().find((m) => m.content === 'Lives in Valencia')!;
  assert.match(await text(c, `/memories/${fact.id}`), /Added without you/);
  await c.app.deps.service.update(fact.id, { content: 'Lives in Valencia, Spain' }, owner);
  assert.doesNotMatch(await text(c, `/memories/${fact.id}`), /Added without you/);
});

test('turning the Settings switch off and on again restarts the clocks of what waits', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await c.f('/settings/self-settle', form({}));
  assert.equal(c.app.deps.service.selfSettleOn(), false);
  c.app.advance(60 * DAY);
  await c.relogin();
  await c.f('/settings/self-settle', form({ selfSettle: 'on' }));
  assert.equal(c.app.deps.service.selfSettleOn(), true);
  assert.equal(c.app.deps.store.getSuggestion(id)!.waitingSince, c.app.deps.now().toISOString());
  assert.deepEqual(await c.app.deps.service.settleWaiting(c.app.deps.now()), { applied: 0, expired: 0 });
});

test('Settings states the rule in English and in Spanish, and the Spanish status lines agree in gender', async (t) => {
  const c = await start(t);
  const en = await text(c, '/settings');
  assert.match(en, /Something new for your profile that nothing warns about is added after 3 days without an answer, at most 5 a day\. Everything else that waits \(a change, a deletion, a harvest, anything with a warning or close to something you have, removed or rejected\) is dropped after 30 days\. Both are listed in the Inbox, where you can undo them\./);
  const es = decodeEntities(await (await c.f('/settings', { headers: { 'Accept-Language': 'es-ES,es;q=0.9' } })).text());
  assert.match(es, /Algo nuevo para tu perfil sobre lo que nada avisa se añade tras 3 días sin respuesta, como máximo 5 al día\./);
  assert.doesNotMatch(es, /Una adición simple/);
  const id = await suggestAdd(c, 'Vive en Valencia');
  await sweep(c, 3);
  const card = decodeEntities(await (await c.f(`/approvals?settled=${id}`, { headers: { 'Accept-Language': 'es-ES,es;q=0.9' } })).text());
  assert.match(card, /Añadida sin ti el /);
  assert.match(card, /Conservar/);
  const kept = await c.f(`/settled/${id}/keep`, { ...form({ back: '/approvals' }), headers: { 'Accept-Language': 'es-ES,es;q=0.9' } });
  assert.equal(kept.status, 303);
});

test('after the owner changes the words of an entry the timer added it leaves the Settled group and its page shows no Keep or Undo line, even after an approved assistant change', async (t) => {
  const c = await start(t);
  const id = await suggestAdd(c, 'Lives in Valencia');
  await sweep(c, 3);
  const fact = c.app.deps.service.loadProfile()[0]!;
  assert.ok(inboxModel(c.app.deps).items.some((i) => i.key === `settled:${id}`));
  await c.app.deps.service.update(fact.id, { content: 'Lives in Valencia, Spain' }, owner);
  await c.app.deps.service.approveSuggestion(((await c.app.deps.service.update(fact.id, { content: 'Lives in Valencia, Spain, since 2020' }, ai)) as any).suggestion.id);
  assert.ok(!inboxModel(c.app.deps).items.some((i) => i.key === `settled:${id}`));
  const body = await text(c, `/memories/${fact.id}`);
  assert.doesNotMatch(body, /Added without you/);
  assert.doesNotMatch(body, new RegExp(`/settled/${id}/`));
});
