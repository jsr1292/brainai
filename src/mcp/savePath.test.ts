import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ProjectStore } from '../projects/store.js';
import { NoteService } from '../pages/notes.js';
import { makeGrowth, makePages, makeService, makeTidy } from '../testing/helpers.js';
import { HARD_CONTENT, HARD_ROADMAP, MAX_CONTENT, MAX_ROADMAP } from '../memory/service.js';
import type { Memory } from '../memory/types.js';
import { Upkeep } from '../memory/upkeep.js';
import { buildMcpServer } from './server.js';

const owner = { type: 'owner' } as const;

async function setup(opts: { savesWait?: boolean; now?: () => Date } = {}) {
  const given = makeService(opts.now ? { now: opts.now } : {});
  const { service, db, store } = given;
  const pages = makePages(given);
  const registry = new ProjectStore(db, () => store.nowDate());
  const tidy = makeTidy(given);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(service, 'Claude Code', {
    registry, growth: makeGrowth(given), pages, notes: new NoteService(db, pages, () => new Date()),
    tidy, upkeep: new Upkeep({ store, service, pages, registry, tidy, now: () => store.nowDate() }), ...(opts.savesWait ? { grantId: 'g1', savesWait: () => true } : {}),
  }).connect(st);
  const client = new Client({ name: 't', version: '0' }); await client.connect(ct);
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name: tool, arguments: args });
    return { text: String(r.content[0].text), isError: !!r.isError };
  };
  const save = async (content: string, kind: 'decision' | 'roadmap' | 'summary' = 'decision', project = 'homelab') =>
    ((await service.remember({ kind, content, project, allowDuplicate: true }, owner)) as { memory: Memory }).memory;
  return { client, call, service, store, save };
}

const dataOf = (text: string) => JSON.parse(text.slice(text.indexOf('<memories>\n') + 11, text.lastIndexOf('\n</memories>')));
const sentenceOf = (text: string) => text.slice(0, text.indexOf('Stored memory data'));
const words = (n: number) => `The homelab notes say ${'x'.repeat(n)}`.slice(0, n);
const roadmap = (n: number) => `Now: ${'y'.repeat(n - 5)}`;

// ---- A. Soft limit ----

test('the accepted limits are 20% above the told ones', () => {
  assert.deepEqual([MAX_CONTENT, HARD_CONTENT, MAX_ROADMAP, HARD_ROADMAP], [1000, 1200, 1500, 1800]);
});

test('remember accepts a fact of 1,200 characters and a roadmap of 1,800, and says to aim under the told number', async () => {
  const { call, service } = await setup();
  const fact = await call('remember', { kind: 'decision', project: 'homelab', content: words(HARD_CONTENT) });
  assert.equal(fact.isError, false, fact.text);
  assert.match(fact.text, /It is 1200 characters: aim for under 1000 next time\./);
  const plan = await call('remember', { kind: 'roadmap', project: 'homelab', content: roadmap(HARD_ROADMAP) });
  assert.equal(plan.isError, false, plan.text);
  assert.match(plan.text, /It is 1800 characters: aim for under 1500 next time\./);
  assert.equal(service.roadmapOf('homelab')!.content.length, 1800);
  const fine = await call('remember', { kind: 'decision', project: 'homelab', content: 'Backups run at night' });
  assert.doesNotMatch(fine.text, /aim for under/);
});

test('beyond the accepted limit the refusal names the told number', async () => {
  const { call } = await setup();
  const fact = await call('remember', { kind: 'decision', project: 'homelab', content: words(HARD_CONTENT + 1) });
  assert.equal(fact.isError, true);
  assert.match(fact.text, /content is 1201 characters; the limit is 1000\./);
  const plan = await call('remember', { kind: 'roadmap', project: 'homelab', content: roadmap(HARD_ROADMAP + 1) });
  assert.match(plan.text, /content is 1801 characters; the limit is 1500\./);
});

test('update_memory, a harvested suggestion and a held save and its approval accept 1,200 characters', async () => {
  const { call, save, service } = await setup();
  const m = await save('The proxy is Caddy');
  const up = await call('update_memory', { id: m.id, content: words(HARD_CONTENT) });
  assert.equal(up.isError, false, up.text);
  assert.match(up.text, /It is 1200 characters: aim for under 1000 next time\./);
  const harvest = await call('suggest_memories', { session: 'homelab session', items: [{ kind: 'decision', project: 'homelab', content: `Lisbon ${words(HARD_CONTENT - 7)}` }] });
  assert.equal(dataOf(harvest.text)[0].status, 'waiting_for_owner');
  const id = service.pendingSuggestions()[0]!.id;
  assert.equal((await service.approveSuggestion(id))!.content.length, HARD_CONTENT);

  const held = await setup({ savesWait: true });
  const r = await held.call('remember', { kind: 'decision', project: 'homelab', content: words(1100) });
  assert.match(r.text, /It is 1100 characters: aim for under 1000 next time\./);
  const waiting = held.service.pendingSuggestions()[0]!;
  assert.equal((await held.service.approveSuggestion(waiting.id, words(HARD_CONTENT)))!.content.length, HARD_CONTENT);
});

test('a tidy merge accepts 1,200 characters and its refusal names 1,000', async () => {
  const { call, save } = await setup();
  const a = await save('The proxy is Caddy on the homelab box');
  const b = await save('The proxy on the homelab box terminates TLS');
  const propose = (content: string) => call('propose_tidy', { ids: [a.id, b.id], proposal: { merge: { ids: [a.id, b.id], content, kind: 'decision' } }, reason: 'same thing' });
  const long = await propose(words(HARD_CONTENT + 1));
  assert.equal(long.isError, true);
  assert.match(long.text, /1000 characters/);
  const ok = await propose(words(HARD_CONTENT));
  assert.equal(ok.isError, false, ok.text);
});

// ---- B. Short replies ----

test('a good save answers with the fact\'s fields and without its text, tags when empty or updatedBy', async () => {
  const { call } = await setup();
  const r = await call('remember', { kind: 'decision', project: 'homelab', content: 'The proxy is Caddy', valid_until: '2027-03-01' });
  const [row] = dataOf(r.text);
  assert.deepEqual(Object.keys(row).sort(), ['id', 'kind', 'project', 'updatedAt', 'valid_until']);
  assert.doesNotMatch(r.text, /Caddy/);
  const up = await call('update_memory', { id: row.id, content: 'The proxy is Traefik', tags: ['network'] });
  const [after] = dataOf(up.text);
  assert.deepEqual(after.tags, ['network']);
  assert.equal(after.content, undefined);
});

test('a save whose search words were changed by normalising says which were stored', async () => {
  const { call } = await setup();
  const same = await call('remember', { kind: 'decision', project: 'homelab', content: 'The proxy is Caddy', keys: 'reverse proxy' });
  assert.equal(dataOf(same.text)[0].keys, undefined);
  const spaced = await call('remember', { kind: 'decision', project: 'homelab', content: 'Backups run at night', keys: '  restic    backups ' });
  assert.equal(dataOf(spaced.text)[0].keys, 'restic backups');
});

test('a roadmap save whose tick the server put back returns the stored text', async () => {
  const { call, save, store } = await setup();
  const m = await save('Done: rack (2026-12-01)\nNow: proxy\nWaiting on you: buy disk', 'roadmap');
  const stale = m.content;
  store.update(m.id, { content: 'Done: rack (2026-12-01); buy disk (2026-12-20)\nNow: proxy', project: 'homelab', tags: [], keys: '', embedding: new Float32Array(384), by: 'Owner' });
  const r = await call('remember', { kind: 'roadmap', project: 'homelab', content: stale.replace('proxy', 'backups') });
  assert.match(dataOf(r.text)[0].content, /buy disk \(2026-12-20\)/);
  const clean = await call('update_memory', { id: m.id, content: 'Done: rack (2026-12-01); buy disk (2026-12-20)\nNow: monitoring' });
  assert.equal(dataOf(clean.text)[0].content, undefined);
});

test('a save gets one reminder at most: close facts come before the status one, and only its data is sent', async () => {
  const { call, save } = await setup();
  const old = await save('The media server listens on port 3000 behind the reverse proxy');
  await save('Status: setting up the homelab', 'summary');
  const close = await call('remember', { kind: 'decision', project: 'homelab', content: 'The media server listens on port 3100 behind the proxy' });
  assert.match(sentenceOf(close.text), /Close facts follow as data/);
  assert.doesNotMatch(close.text, /finishes a step of work/);
  assert.equal(dataOf(close.text).at(-1).close_facts[0].id, old.id);
  const far = await call('remember', { kind: 'decision', project: 'homelab', content: 'Nightly backups copy everything offsite' });
  assert.match(far.text, /finishes a step of work/);
  assert.doesNotMatch(far.text, /Close facts/);
});

test('the roadmap reminder after a status names the roadmap to edit, and gives way to the growth note when the roadmap was just updated', async () => {
  let t = Date.parse('2026-12-20T10:00:00Z');
  const { call, save } = await setup({ now: () => new Date(t) });
  const plan = await save('Now: proxy', 'roadmap');
  t += 3_600_000;
  const first = await call('remember', { kind: 'summary', project: 'homelab', content: 'Status: proxy installed' });
  assert.match(first.text, new RegExp(`roadmap \\(update_memory with edits, id ${plan.id}\\)`));
  assert.doesNotMatch(first.text, /Growth:/);
  const id = dataOf(first.text)[0].id;
  await call('update_memory', { id: plan.id, edits: [{ old: 'proxy', new: 'backups' }] });
  t += 60_000;
  const second = await call('update_memory', { id, content: 'Status: proxy done, backups next' });
  assert.doesNotMatch(second.text, /Also update project/);
  assert.match(second.text, /Growth:/);
});

// ---- C. Edits ----

test('edits change the named lines in order and keep the rest', async () => {
  const { call, save, service } = await setup();
  const m = await save('Status: proxy up.\nBackups: missing.\nNext: monitoring.', 'summary');
  const r = await call('update_memory', { id: m.id, edits: [{ old: 'missing', new: 'done' }, { old: 'Backups: done.\n', new: '' }, { old: 'monitoring', new: 'alerts' }] });
  assert.equal(r.isError, false, r.text);
  assert.equal(service.get(m.id)!.content, 'Status: proxy up.\nNext: alerts.');
  assert.equal(dataOf(r.text)[0].content, 'Status: proxy up.\nNext: alerts.', 'without base_updated_at the reply carries the text');
  const based = await call('update_memory', { id: m.id, base_updated_at: dataOf(r.text)[0].updatedAt, edits: [{ old: 'alerts', new: 'dashboards' }] });
  assert.equal(dataOf(based.text)[0].content, undefined, 'with the base that was read it does not');
});

test('an edit whose old text is missing or appears twice saves nothing and returns the current text', async () => {
  const { call, save, service } = await setup();
  const m = await save('port 80 and port 443');
  const missing = await call('update_memory', { id: m.id, edits: [{ old: '80', new: '8080' }, { old: 'nothing', new: 'x' }] });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /^Not saved: edit 2: its old text is not in the fact\./);
  assert.equal(dataOf(missing.text)[0].content, 'port 80 and port 443');
  assert.equal(dataOf(missing.text)[0].updatedAt, m.updatedAt);
  const twice = await call('update_memory', { id: m.id, edits: [{ old: 'port', new: 'x' }] });
  assert.match(twice.text, /^Not saved: edit 1: its old text is in the fact more than once\./);
  const empty = await call('update_memory', { id: m.id, edits: [{ old: '', new: 'x' }] });
  assert.match(empty.text, /edit 1: old is empty/);
  assert.equal(service.get(m.id)!.content, 'port 80 and port 443');
});

test('update_memory refuses content and edits together', async () => {
  const { call, save } = await setup();
  const m = await save('The proxy is Caddy');
  const r = await call('update_memory', { id: m.id, content: 'x', edits: [{ old: 'Caddy', new: 'Traefik' }] });
  assert.equal(r.isError, true);
  assert.match(r.text, /content or edits, not both/);
});

test('the result of edits goes through the same checks as a full rewrite', async () => {
  const { call, save, service } = await setup();
  const m = await save(words(1190));
  const long = await call('update_memory', { id: m.id, edits: [{ old: 'The homelab', new: 'The homelab server' }, { old: 'notes', new: 'long notes' }, { old: 'say', new: 'say here' }] });
  assert.match(long.text, /the limit is 1000/);
  const plan = await save('Now: proxy', 'roadmap');
  const shape = await call('update_memory', { id: plan.id, edits: [{ old: 'Now: proxy', new: 'proxy soon' }] });
  assert.match(shape.text, /A roadmap starts each line with/);
  assert.equal(service.get(plan.id)!.content, 'Now: proxy');
});

test('edits on a roadmap where the owner ticked an item off since keep the tick', async () => {
  let t = Date.parse('2026-12-20T10:00:00Z');
  const { call, save, service, store } = await setup({ now: () => new Date(t += 1000) });
  const m = await save('Done: rack (2026-12-01)\nNow: proxy\nWaiting on you: buy disk', 'roadmap');
  store.update(m.id, { content: 'Done: rack (2026-12-01); buy disk (2026-12-20)\nNow: proxy', project: 'homelab', tags: [], keys: '', embedding: new Float32Array(384), by: 'Owner' });
  const r = await call('update_memory', { id: m.id, base_updated_at: m.updatedAt, edits: [{ old: 'Now: proxy', new: 'Now: backups' }] });
  assert.equal(r.isError, false, r.text);
  assert.equal(service.get(m.id)!.content, 'Done: rack (2026-12-01); buy disk (2026-12-20)\nNow: backups');
  assert.match(dataOf(r.text)[0].content, /buy disk \(2026-12-20\)/, 'changed since it was read: the text comes back');
  // Edits that would undo the tick: it stays, and the reply carries the stored text.
  const undo = await call('update_memory', { id: m.id, edits: [{ old: '; buy disk (2026-12-20)', new: '' }, { old: 'Now: backups', new: 'Now: alerts\nWaiting on you: buy disk' }] });
  assert.equal(service.get(m.id)!.content, 'Done: rack (2026-12-01); buy disk (2026-12-20)\nNow: alerts');
  assert.match(dataOf(undo.text)[0].content, /Now: alerts/);
});

test('edits on a profile entry build on the assistant\'s own change still waiting', async () => {
  const { call, service } = await setup();
  const made = await service.remember({ kind: 'profile', content: 'Likes short answers in English' }, owner);
  const id = (made as { memory: Memory }).memory.id;
  await call('update_memory', { id, edits: [{ old: 'short', new: 'brief' }] });
  await call('update_memory', { id, edits: [{ old: 'English', new: 'Spanish' }] });
  const waiting = service.pendingSuggestions();
  assert.deepEqual(waiting.map((s) => s.content), ['Likes brief answers in Spanish']);
});

test('tool text prefers edits for small changes', async () => {
  const { client } = await setup();
  const tools = (await client.listTools()).tools;
  const update = tools.find((t) => t.name === 'update_memory')!;
  assert.match(update.description!, /prefer edits/);
  assert.match((update.inputSchema.properties!.edits as { description: string }).description, /Pass base_updated_at too/);
  assert.match(tools.find((t) => t.name === 'remember')!.description!, /update_memory and edits/);
});
