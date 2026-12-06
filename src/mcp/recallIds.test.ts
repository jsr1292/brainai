import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ProjectStore } from '../projects/store.js';
import { NoteService } from '../pages/notes.js';
import { makeGrowth, makePages, makeService } from '../testing/helpers.js';
import { buildMcpServer } from './server.js';

const owner = { type: 'owner' } as const;

function setup() {
  let t = Date.parse('2026-10-01T10:00:00Z');
  const given = makeService({ now: () => new Date(t) });
  const { service, db } = given;
  const registry = new ProjectStore(db, () => new Date(t));
  const growth = makeGrowth(given);
  const pages = makePages(given, () => new Date(t));
  const notes = new NoteService(db, pages, () => new Date(t));
  const connect = async (o: { access?: 'full' | 'projects'; projects?: string[] } = {}) => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(service, 'Claude Code', { registry, growth, pages, notes, access: o.access ?? 'full', projects: o.projects } as never).connect(st);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(ct);
    const call = async (tool: string, args: Record<string, unknown> = {}) => {
      const r: any = await client.callTool({ name: tool, arguments: args });
      return { text: r.content[0].text as string, isError: !!r.isError };
    };
    return { client, call };
  };
  const save = async (kind: string, content: string, project?: string, opts: { supersedes?: string[] } = {}) => {
    t += 60_000;
    const r = await service.remember({ kind: kind as never, content, project, allowDuplicate: true, newProject: true, supersedes: opts.supersedes }, owner);
    assert.equal(r.status, 'saved');
    return r.memory;
  };
  const tick = () => { t += 60_000; };
  return { connect, save, registry, pages, service, tick };
}

const dataOf = (text: string) => JSON.parse(text.slice(text.indexOf('<memories>\n') + 11, text.lastIndexOf('\n</memories>')));

test('recall with ids returns full text of excerpted facts in the requested order without nudge or pages', async () => {
  const { connect, save, pages } = setup();
  const longA = 'ALPHA ' + 'a'.repeat(900);
  const longB = 'BETA ' + 'b'.repeat(900);
  const longC = 'GAMMA ' + 'c'.repeat(900);
  const a = await save('decision', longA, 'big');
  const b = await save('decision', longB, 'big');
  const c = await save('decision', longC, 'big');
  // Add enough decisions so project_brief shows older ones as excerpts.
  for (let i = 0; i < 20; i++) await save('decision', `DEC${i} ` + 'x'.repeat(900), 'big');
  await pages.create({ title: 'ALPHA guide', project: 'big', body: 'ALPHA details.\n\n## More\nStuff.' }, 'owner');

  const { call } = await connect();
  const brief = await call('project_brief', { project: 'big' });
  assert.match(brief.text, /recall with ids for one in full/);
  const excerpted = dataOf(brief.text).decisions.find((d: any) => d.id === a.id);
  assert.equal(excerpted.excerpt, true);
  // Make two more reads so the next normal recall would nudge: id-lookup recall still never gets it.
  await call('recall', { query: 'ALPHA' });

  // Request in reverse order and pass extra arguments that must be ignored.
  const r = await call('recall', { ids: [c.id, a.id, b.id], query: 'ALPHA', since: 'not-a-date', project: 'no-such-project' });
  assert.equal(r.isError, false);
  assert.doesNotMatch(r.text, /When this turn reaches a decision/);
  assert.doesNotMatch(r.text, /<pages>/);
  const d = dataOf(r.text);
  assert.deepEqual(d.facts.map((f: any) => f.id), [c.id, a.id, b.id]);
  assert.equal(d.facts[0].content, longC);
  assert.equal(d.facts[1].content, longA);
  assert.equal(d.facts[2].content, longB);
  assert.equal(d.not_found, undefined);
});

test('recall with ids returns replaces, replaced_by and disagrees_with just like search', async () => {
  const { connect, save, service } = setup();
  const oldFact = await save('decision', 'Uses Postgres 14', 'app');
  const newFact = await save('decision', 'Uses Postgres 16', 'app', { supersedes: [oldFact.id] });
  const other = await save('decision', 'Uses SQLite instead', 'app');
  service.flagDisagreement(newFact.id, other.id, 'Conflicting databases', owner);

  const { call } = await connect();
  const r = await call('recall', { ids: [newFact.id, oldFact.id] });
  assert.equal(r.isError, false);
  assert.match(r.text, /disagrees_with/);
  const d = dataOf(r.text);
  assert.equal(d.facts[0].id, newFact.id);
  assert.equal(d.facts[0].replaces[0].id, oldFact.id);
  assert.equal(d.facts[0].disagrees_with[0].id, other.id);
  assert.equal(d.facts[1].id, oldFact.id);
  assert.equal(d.facts[1].replaced_by.id, newFact.id);
  assert.equal(d.facts[1].current.id, newFact.id);
});

test('recall with ids puts unknown and deleted ids in not_found without saying why', async () => {
  const { connect, save, service } = setup();
  const kept = await save('decision', 'Kept fact', 'app');
  const gone = await save('decision', 'Deleted fact', 'app');
  service.forget(gone.id, owner);

  const { call } = await connect();
  const r = await call('recall', { ids: [kept.id, gone.id, 'no-such-id'] });
  assert.equal(r.isError, false);
  assert.doesNotMatch(r.text, /deleted/i);
  const d = dataOf(r.text);
  assert.deepEqual(d.facts.map((f: any) => f.id), [kept.id]);
  assert.deepEqual(d.not_found, [gone.id, 'no-such-id']);
});

test('read-only connection gets not_found for other projects and profile facts', async () => {
  const { connect, save } = setup();
  const allowed = await save('decision', 'Allowed project fact', 'open-proj');
  const secret = await save('decision', 'Secret project fact', 'private-proj');
  const profile = await save('profile', 'Owner prefers dark mode');

  const { call } = await connect({ access: 'projects', projects: ['open-proj'] });
  const r = await call('recall', { ids: [allowed.id, secret.id, profile.id] });
  assert.equal(r.isError, false);
  assert.doesNotMatch(r.text, /private-proj|profile|not one of/i);
  const d = dataOf(r.text);
  assert.deepEqual(d.facts.map((f: any) => f.id), [allowed.id]);
  assert.deepEqual(d.not_found, [secret.id, profile.id]);
});

test('recall with ids marks returned facts recalled and respects observeOnly', async () => {
  const { connect, save, service, tick } = setup();
  const f1 = await save('decision', 'First fact', 'app');
  const f2 = await save('decision', 'Second fact', 'app');
  assert.equal(service.get(f1.id)!.lastRecalledAt, null);
  assert.equal(service.get(f2.id)!.lastRecalledAt, null);

  const { call } = await connect();
  tick();
  service.observeOnly = true;
  await call('recall', { ids: [f1.id] });
  assert.equal(service.get(f1.id)!.lastRecalledAt, null, 'observeOnly skips marking');

  service.observeOnly = false;
  tick();
  await call('recall', { ids: [f2.id] });
  assert.notEqual(service.get(f2.id)!.lastRecalledAt, null, 'marks returned fact recalled');
});

test('recall with neither query nor ids returns an invalid error', async () => {
  const { connect } = setup();
  const { call } = await connect();
  const empty = await call('recall', {});
  assert.equal(empty.isError, true);
  assert.match(empty.text, /query.*ids|ids.*query/i);

  const emptyIds = await call('recall', { ids: [] });
  assert.equal(emptyIds.isError, true);
  assert.match(emptyIds.text, /query.*ids|ids.*query/i);
});
