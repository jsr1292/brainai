import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ProjectStore } from '../projects/store.js';
import { NoteService } from '../pages/notes.js';
import { makeGrowth, makePages, makeService } from '../testing/helpers.js';
import { buildMcpServer } from './server.js';

const owner = { type: 'owner' } as const;
const ROOT = 'conciliaciones', GROUP = 'conciliaciones/grupo-x', BRANCH = 'conciliaciones/grupo-x/sucursal-1';

async function setup() {
  let t = Date.parse('2026-11-10T10:00:00Z');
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
    return async (tool: string, args: Record<string, unknown> = {}) => {
      const r: any = await client.callTool({ name: tool, arguments: args });
      return r.content[0].text as string;
    };
  };
  const save = async (kind: string, content: string, project: string) => {
    t += 60_000;
    await service.remember({ kind: kind as never, content, project, allowDuplicate: true }, owner);
  };
  registry.create(ROOT, { state: 'open', area: 'work' }, 'owner');
  registry.create(GROUP, { state: 'open' }, 'owner');
  registry.create(BRANCH, { state: 'open' }, 'owner');
  registry.create('conciliaciones-old', { state: 'open' }, 'owner');
  return { connect, save, registry };
}
const dataOf = (text: string) => JSON.parse(text.slice(text.indexOf('<memories>\n') + 11, text.lastIndexOf('\n</memories>')));

test('list_projects lists a project followed by its sub-projects by full path, with the root area', async () => {
  const { connect, save } = await setup();
  await save('decision', 'ROOT', ROOT); await save('decision', 'GROUP', GROUP); await save('decision', 'BRANCH', BRANCH); await save('decision', 'OLD', 'conciliaciones-old');
  const rows = dataOf(await (await connect())('list_projects'));
  assert.deepEqual(rows.map((r: any) => r.project), [ROOT, GROUP, BRANCH, 'conciliaciones-old']);
  assert.equal(rows[2].area, 'work');
});

test('whats_left lists a project followed by its sub-projects, even when the sub-project was touched last', async () => {
  const { connect, save } = await setup();
  await save('roadmap', 'Now: root work', ROOT);
  await save('roadmap', 'Now: old work', 'conciliaciones-old');
  await save('roadmap', 'Now: branch work', BRANCH);
  await save('roadmap', 'Now: group work', GROUP);
  const rows = dataOf(await (await connect())('whats_left')).projects;
  assert.deepEqual(rows.map((r: any) => r.project), [ROOT, GROUP, BRANCH, 'conciliaciones-old']);
});

test('a read-only grant on a branch lists only the branch, never its ancestors', async () => {
  const { connect, save } = await setup();
  await save('decision', 'ROOT', ROOT); await save('decision', 'GROUP', GROUP); await save('decision', 'BRANCH', BRANCH);
  const rows = dataOf(await (await connect({ access: 'projects', projects: [GROUP] }))('list_projects'));
  assert.deepEqual(rows.map((r: any) => r.project), [GROUP, BRANCH]);
});

test('parking a parent leaves its sub-project open and still listed under it', async () => {
  const { connect, save, registry } = await setup();
  await save('roadmap', 'Now: root work', ROOT);
  await save('roadmap', 'Now: group work', GROUP);
  registry.setState(ROOT, 'parked', 'owner');
  assert.equal(registry.get(GROUP)?.state, 'open');
  assert.equal(registry.get(BRANCH)?.state, 'open');
  const rows = dataOf(await (await connect())('list_projects'));
  assert.deepEqual(rows.filter((r: any) => r.project.startsWith(ROOT + '/') || r.project === ROOT).map((r: any) => [r.project, r.state]),
    [[ROOT, 'parked'], [GROUP, 'open'], [BRANCH, 'open']]);
  const left = dataOf(await (await connect())('whats_left')).projects;
  assert.deepEqual(left.map((r: any) => [r.project, r.state]), [[ROOT, 'parked'], [GROUP, 'open']]);
});

test('archiving a parent hides only the parent from list_projects, not its sub-projects', async () => {
  const { connect, registry } = await setup();
  registry.setState(ROOT, 'archived', 'owner');
  const rows = dataOf(await (await connect())('list_projects'));
  assert.deepEqual(rows.map((r: any) => r.project), [GROUP, BRANCH, 'conciliaciones-old']);
});

test('the list_projects and set_project_info descriptions tell assistants to name sub-projects by path', async () => {
  const { connect } = await setup();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const given = makeService({});
  const registry = new ProjectStore(given.db, () => new Date());
  const growth = makeGrowth(given);
  const pages = makePages(given, () => new Date());
  await buildMcpServer(given.service, 'Claude Code', { registry, growth, pages, notes: new NoteService(given.db, pages, () => new Date()), access: 'full' } as never).connect(st);
  void connect;
  const client = new Client({ name: 't', version: '0' }); await client.connect(ct);
  const tools = (await client.listTools()).tools;
  for (const n of ['list_projects', 'set_project_info']) assert.match(tools.find((x) => x.name === n)?.description ?? '', /parent\/child/, n);
});

test('project_brief shows a sub-project\'s root area in project_info, with memories or without', async () => {
  const { connect, save } = await setup();
  await save('decision', 'GROUP rule', GROUP);
  const brief = (project: string) => connect().then((call) => call('project_brief', { project })).then((text) => dataOf(text));
  assert.equal((await brief(GROUP)).project_info.area, 'work');
  assert.equal((await brief(BRANCH)).project_info.area, 'work', 'a branch with no memories of its own');
  assert.equal((await brief(ROOT)).project_info.area, 'work');
});

test('a save that creates a sub-project says so', async () => {
  const { connect, save, registry } = await setup();
  await save('decision', 'ROOT', ROOT);
  registry.create('conciliaciones/filial-3', { state: 'open' }, 'owner');
  const out = await (await connect())('remember', { kind: 'decision', content: 'The cash desk closes at six', project: 'conciliaciones/filial-3/caja' });
  assert.match(out, /Created the new sub-project conciliaciones\/filial-3\/caja under conciliaciones\/filial-3\./);
});

test('set_project_info refuses names no save accepts', async () => {
  const { connect, registry } = await setup();
  const call = await connect();
  for (const project of [`${BRANCH}/caja`, 'conciliaciones/Grupo Z', 'conciliaciones/grupo_w']) {
    const r = await call('set_project_info', { project, one_liner: 'A new place' });
    assert.doesNotMatch(r, /^Saved the info/, project);
    assert.equal(registry.get(project), undefined, project);
  }
});

test('set_project_info asks before creating a sub-project one character off an existing one', async () => {
  const { connect, registry } = await setup();
  const call = await connect();
  const near = 'conciliaciones/grupo-x/sucursal1';
  const refused = await call('set_project_info', { project: near, one_liner: 'A near twin' });
  assert.doesNotMatch(refused, /^Saved the info/);
  assert.ok(refused.includes(BRANCH));
  assert.match(refused, /new_project: true/);
  assert.equal(registry.get(near), undefined);
  const made = await call('set_project_info', { project: near, one_liner: 'A real new branch', new_project: true });
  assert.match(made, /^Saved the info/);
  assert.ok(registry.get(near));
});
