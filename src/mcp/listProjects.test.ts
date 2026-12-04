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
  const now = () => new Date('2026-11-10T10:00:00Z');
  const given = makeService({ now });
  const { service, db } = given;
  const registry = new ProjectStore(db, now);
  const growth = makeGrowth(given);
  const pages = makePages(given, now);
  const notes = new NoteService(db, pages, now);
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
  return { connect, service, registry, db };
}

const dataOf = (text: string) => JSON.parse(text.slice(text.indexOf('<memories>\n') + 11, text.lastIndexOf('\n</memories>')));

test('list_projects returns state, area and one_liner for projects with memories, and null without a registry entry', async () => {
  const { connect, service, registry, db } = setup();
  await service.remember({ kind: 'decision', content: 'Wildlog uses SwiftUI', project: 'wildlog', newProject: true }, owner);
  service.addAlias('cellar', 'wildlog', owner);
  registry.setInfo('wildlog', { oneLiner: 'Wine cellar app for iPhone', area: 'apps', nicknames: ['the cellar'] }, 'owner');
  await service.remember({ kind: 'decision', content: 'Bare fact without registry row', project: 'bare', newProject: true }, owner);
  // Remove the auto-created registry row to cover a project with memories and no registry entry.
  db.prepare('DELETE FROM projects WHERE name = ?').run('bare');
  registry.create('spark', { state: 'idea', area: 'tools', oneLiner: 'CLI helper' }, 'owner');

  const { client, call } = await connect();
  const tool = (await client.listTools()).tools.find((t) => t.name === 'list_projects')!;
  assert.match(tool.description ?? '', /state.*area.*one-liner/i);
  assert.match(tool.description ?? '', /archived/i);

  const r = await call('list_projects');
  assert.equal(r.isError, false);
  const rows = dataOf(r.text);
  assert.deepEqual(rows.find((p: any) => p.project === 'wildlog'), {
    project: 'wildlog', count: 1, aliases: ['cellar'], nicknames: ['the cellar'],
    state: 'open', area: 'apps', one_liner: 'Wine cellar app for iPhone',
  });
  assert.deepEqual(rows.find((p: any) => p.project === 'bare'), {
    project: 'bare', count: 1, aliases: [], nicknames: [],
    state: null, area: null, one_liner: null,
  });
  assert.deepEqual(rows.find((p: any) => p.project === 'spark'), {
    project: 'spark', count: 0, aliases: [], nicknames: [],
    state: 'idea', area: 'tools', one_liner: 'CLI helper',
  });
});

test('archived projects are hidden by default with a lead note and shown with include_archived', async () => {
  const { connect, service, registry } = setup();
  await service.remember({ kind: 'decision', content: 'Active project', project: 'live', newProject: true }, owner);
  registry.setInfo('live', { area: 'apps', oneLiner: 'Still active' }, 'owner');
  await service.remember({ kind: 'decision', content: 'Old project', project: 'attic', newProject: true }, owner);
  registry.setInfo('attic', { area: 'home', oneLiner: 'Retired' }, 'owner');
  registry.setState('attic', 'archived', 'owner');
  registry.create('dusty', { state: 'archived', oneLiner: 'Old idea' }, 'owner');

  const { call } = await connect();
  const hidden = await call('list_projects');
  assert.match(hidden.text, /2 archived projects.*include_archived: true/i);
  assert.deepEqual(dataOf(hidden.text).map((p: any) => p.project), ['live']);

  const shown = await call('list_projects', { include_archived: true });
  assert.doesNotMatch(shown.text, /archived projects? (?:is|are) hidden/i);
  const names = dataOf(shown.text).map((p: any) => p.project).sort();
  assert.deepEqual(names, ['attic', 'dusty', 'live']);
  assert.equal(dataOf(shown.text).find((p: any) => p.project === 'attic').state, 'archived');
});

test('read-only connection sees only its granted projects and never learns of other archived projects', async () => {
  const { connect, service, registry } = setup();
  await service.remember({ kind: 'decision', content: 'Granted fact', project: 'open-proj', newProject: true }, owner);
  registry.setInfo('open-proj', { area: 'work', oneLiner: 'Visible project' }, 'owner');
  await service.remember({ kind: 'decision', content: 'Secret fact', project: 'secret-proj', newProject: true }, owner);
  registry.setInfo('secret-proj', { area: 'personal', oneLiner: 'Hidden project' }, 'owner');
  registry.setState('secret-proj', 'archived', 'owner');

  const { call } = await connect({ access: 'projects', projects: ['open-proj'] });
  const r = await call('list_projects');
  assert.doesNotMatch(r.text, /archived|secret-proj/i);
  assert.deepEqual(dataOf(r.text), [{
    project: 'open-proj', count: 1, aliases: [], nicknames: [],
    state: 'open', area: 'work', one_liner: 'Visible project',
  }]);

  const withArchived = await call('list_projects', { include_archived: true });
  assert.deepEqual(dataOf(withArchived.text).map((p: any) => p.project), ['open-proj']);
});
