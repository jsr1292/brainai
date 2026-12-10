import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ProjectStore } from '../projects/store.js';
import { NoteService } from '../pages/notes.js';
import { makeGrowth, makePages, makeService } from '../testing/helpers.js';
import { buildMcpServer } from './server.js';

const owner = { type: 'owner' } as const;
const ROOT = 'conc', GROUP = 'conc/grupo-x', S2 = 'conc/grupo-x/sucursal-2';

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
  for (const p of [ROOT, GROUP, S2]) registry.create(p, p === ROOT ? { state: 'open', area: 'work' } : { state: 'open' }, 'owner');
  return { connect, save };
}
const dataOf = (text: string) => JSON.parse(text.slice(text.indexOf('<memories>\n') + 11, text.lastIndexOf('\n</memories>')));

test('group override reaches a branch with a large root', async () => {
  const { connect, save } = await setup();
  for (let n = 1; n <= 26; n++) await save('decision', `las diferencias menores de ${n} EUR se ajustan contra la cuenta de diferencias (${n % 2 ? 'cierre diario' : 'cierre mensual'})`, ROOT);
  await save('decision', 'Grupo X: no se ajusta ninguna diferencia, se escala al controller', GROUP);
  const out = await (await connect())('recall', { query: '¿Qué hago con una diferencia de 3 EUR?', project: S2 });
  const rows = dataOf(out);
  const fromGroup = rows.find((r: any) => r.level === 'inherited' && r.from === GROUP);
  assert.ok(fromGroup, 'a row from the group');
  assert.equal(fromGroup.distance, 1);
  for (const r of rows.filter((r: any) => r.level === 'inherited')) assert.ok(r.from && r.distance, 'inherited rows say from and distance');
  assert.match(out, /the parent over the grandparent/);
});

test('a branch does not recall its root status or roadmap', async () => {
  const { connect, save } = await setup();
  await save('decision', 'Differences are adjusted every day', ROOT);
  await save('roadmap', 'Now: adjust differences roadmap', ROOT);
  await save('summary', 'Status: differences adjusted this week', ROOT);
  const call = await connect();
  const rows = dataOf(await call('recall', { query: 'differences adjusted', project: S2 }));
  assert.ok(rows.length > 0);
  assert.deepEqual(rows.filter((r: any) => r.kind !== 'decision'), []);
  const sum = dataOf(await call('recall', { query: 'differences adjusted', project: S2, kind: 'summary' }));
  assert.ok(sum.some((r: any) => r.kind === 'summary' && r.from === ROOT));
});

test('a read-only grant on the branch backfills nothing it cannot read', async () => {
  const { connect, save } = await setup();
  await save('decision', 'Differences are adjusted every day', ROOT);
  await save('decision', 'Differences are escalated', GROUP);
  await save('decision', 'Differences of the branch are adjusted', S2);
  const rows = dataOf(await (await connect({ access: 'projects', projects: [S2] }))('recall', { query: 'differences adjusted', project: S2 }));
  assert.ok(rows.length > 0);
  assert.deepEqual(rows.filter((r: any) => r.project !== S2), []);
});
