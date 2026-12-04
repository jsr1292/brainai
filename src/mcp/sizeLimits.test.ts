import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ProjectStore } from '../projects/store.js';
import { NoteService } from '../pages/notes.js';
import { makeGrowth, makePages, makeService } from '../testing/helpers.js';
import { buildMcpServer } from './server.js';
import { RECENT_WORK_BUDGET, WHATS_LEFT_BUDGET } from './budget.js';

const owner = { type: 'owner' } as const;

function setup() {
  let t = Date.parse('2026-11-10T10:00:00Z');
  const given = makeService({ now: () => new Date(t) });
  const { service, db } = given;
  const registry = new ProjectStore(db, () => new Date(t));
  const growth = makeGrowth(given);
  const pages = makePages(given, () => new Date(t));
  const notes = new NoteService(db, pages, () => new Date(t));
  const connect = async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(service, 'Claude Code', { registry, growth, pages, notes, access: 'full' } as never).connect(st);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(ct);
    const call = async (tool: string, args: Record<string, unknown> = {}) => {
      const r: any = await client.callTool({ name: tool, arguments: args });
      return { text: r.content[0].text as string, isError: !!r.isError };
    };
    return { call };
  };
  const tick = () => { t += 60_000; };
  return { connect, service, registry, tick };
}

const dataOf = (text: string) => JSON.parse(text.slice(text.indexOf('<memories>\n') + 11, text.lastIndexOf('\n</memories>')));

test('recent_work stays within RECENT_WORK_BUDGET + 2000 with 30 long statuses and decisions', async () => {
  const { connect, service, registry, tick } = setup();
  for (let i = 0; i < 30; i++) {
    const name = `proj-${String(i).padStart(2, '0')}`;
    registry.create(name, { state: 'open', area: 'apps' }, 'owner');
    tick();
    await service.remember({ kind: 'summary', content: `${name} status: ${'s'.repeat(900)}`, project: name, allowDuplicate: true }, owner);
    tick();
    await service.remember({ kind: 'decision', content: `${name} decision: ${'d'.repeat(300)}`, project: name, allowDuplicate: true }, owner);
  }
  const { call } = await connect();
  const r = await call('recent_work', { days: 7 });
  assert.equal(r.isError, false);
  assert.ok(r.text.length <= RECENT_WORK_BUDGET + 2000, `recent_work length ${r.text.length} exceeded ${RECENT_WORK_BUDGET + 2000}`);
  const d = dataOf(r.text);
  assert.equal(d.statuses.length, 30);
  const full = d.statuses.filter((s: any) => 'content' in s);
  const excerpts = d.statuses.filter((s: any) => 'excerpt' in s);
  assert.ok(full.length >= 3, 'at least 3 newest statuses stay in full');
  assert.ok(excerpts.length > 0, 'older statuses are shortened to excerpts');
  assert.equal(d.statuses_as_excerpts, excerpts.length);
  assert.deepEqual(Object.keys(excerpts[0]).sort(), ['excerpt', 'id', 'project', 'updatedAt']);
  assert.equal(d.decisions.length + d.omitted_decisions, 30);
  assert.match(r.text, /project_brief.*full status/i);
});

test('whats_left stays within WHATS_LEFT_BUDGET + 2000 with 30 long roadmaps, keeps all waiting items, and puts open projects first', async () => {
  const { connect, service, registry, tick } = setup();
  const expectedWaiting: string[] = [];
  for (let i = 0; i < 30; i++) {
    const name = `proj-${String(i).padStart(2, '0')}`;
    // Make the newest 10 projects idea/parked and the older 20 open, so open-first ordering is exercised.
    const state = i >= 20 ? (i % 2 === 0 ? 'idea' : 'parked') : 'open';
    registry.create(name, { state, area: 'apps' }, 'owner');
    const waitItem = `Approve ${name}`;
    expectedWaiting.push(waitItem);
    const done = Array.from({ length: 5 }, (_, k) => `Finished step ${k} ${'x'.repeat(60)} (2026-11-0${k + 1})`).join('; ');
    const next = Array.from({ length: 4 }, (_, k) => `Next step ${k} ${'n'.repeat(80)}`).join('; ');
    const later = Array.from({ length: 4 }, (_, k) => `Later step ${k} ${'l'.repeat(80)}`).join('; ');
    tick();
    await service.remember({
      kind: 'roadmap',
      project: name,
      content: `Done: ${done}\nNow: Current task for ${name}\nNext: ${next}\nLater: ${later}\nWaiting on you: ${waitItem}`,
    }, owner);
  }
  const { call } = await connect();
  const r = await call('whats_left');
  assert.equal(r.isError, false);
  assert.ok(r.text.length <= WHATS_LEFT_BUDGET + 2000, `whats_left length ${r.text.length} exceeded ${WHATS_LEFT_BUDGET + 2000}`);
  const d = dataOf(r.text);
  assert.equal(d.waiting_on_owner.length, 30, 'every waiting item is present');
  assert.deepEqual(d.waiting_on_owner.map((w: any) => w.item).sort(), [...expectedWaiting].sort());
  assert.equal(d.projects.length, 30);
  // Open projects come before idea/parked projects.
  const firstNonOpen = d.projects.findIndex((p: any) => p.state !== 'open');
  assert.equal(firstNonOpen, 20, 'all 20 open projects come first');
  const full = d.projects.filter((p: any) => 'next' in p);
  const shortened = d.projects.filter((p: any) => !('next' in p));
  assert.ok(full.length >= 1, 'at least one open project stays in full');
  assert.ok(shortened.length > 0, 'projects past the budget are shortened');
  assert.ok(full.every((p: any) => p.state === 'open'), 'full projects are the open ones first');
  assert.deepEqual(Object.keys(shortened[0]).sort(), ['now', 'project', 'state', 'updatedAt']);
  assert.equal(d.projects_shortened, shortened.length);
  assert.match(r.text, new RegExp(`${shortened.length} projects? (?:was|were) shortened.*project_brief.*full roadmap`, 'i'));
});

test('under the budget, recent_work and whats_left behave unchanged', async () => {
  const { connect, service, registry, tick } = setup();
  for (const name of ['alpha', 'beta']) {
    registry.create(name, { state: 'open', area: 'apps' }, 'owner');
    tick();
    await service.remember({ kind: 'summary', content: `${name} status: running well`, project: name }, owner);
    tick();
    await service.remember({ kind: 'decision', content: `${name} uses SQLite`, project: name }, owner);
    tick();
    await service.remember({ kind: 'roadmap', content: `Now: build ${name}\nNext: ship ${name}\nWaiting on you: check ${name}`, project: name }, owner);
  }
  const { call } = await connect();

  const recent = await call('recent_work', { days: 7 });
  const rd = dataOf(recent.text);
  assert.equal(rd.statuses.length, 2);
  assert.ok(rd.statuses.every((s: any) => 'content' in s));
  assert.equal(rd.statuses_as_excerpts, undefined);
  assert.equal(rd.decisions.length, 2);
  assert.equal(rd.omitted_decisions, 0);
  assert.doesNotMatch(recent.text, /shown as excerpts|full status/i);

  const left = await call('whats_left');
  const ld = dataOf(left.text);
  assert.equal(ld.waiting_on_owner.length, 2);
  assert.equal(ld.projects.length, 2);
  assert.ok(ld.projects.every((p: any) => 'next' in p && 'done' in p && 'later' in p));
  assert.equal(ld.projects_shortened, undefined);
  assert.doesNotMatch(left.text, /shortened/i);
});

test('whats_left keeps newest-activity order across states when under budget', async () => {
  const { connect, service, registry, tick } = setup();
  registry.create('older-open', { state: 'open', area: 'apps' }, 'owner');
  tick();
  await service.remember({ kind: 'roadmap', content: 'Now: build older-open\nNext: ship', project: 'older-open' }, owner);
  registry.create('newer-idea', { state: 'idea', area: 'apps' }, 'owner');
  tick();
  await service.remember({ kind: 'roadmap', content: 'Now: explore newer-idea\nNext: prototype', project: 'newer-idea' }, owner);

  const { call } = await connect();
  const ld = dataOf((await call('whats_left')).text);
  assert.equal(ld.projects_shortened, undefined);
  assert.deepEqual(ld.projects.map((p: any) => p.project), ['newer-idea', 'older-open']);
});
