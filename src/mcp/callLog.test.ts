import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ProjectStore } from '../projects/store.js';
import { NoteService } from '../pages/notes.js';
import { HARD_CONTENT } from '../memory/service.js';
import { makeGrowth, makePages, makeService } from '../testing/helpers.js';
import { setRemoving, writesInFlight } from '../desktop/removing.js';
import { buildMcpServer } from './server.js';

interface Row { at: string; client: string; tool: string; result: string | null; code: string | null; ms: number | null; chars: number | null }

async function setup(t: TestContext) {
  const clock = { now: new Date('2026-11-18T10:00:00.000Z') };
  const given = makeService({ now: () => clock.now });
  const { service, db } = given;
  const waiting = new Set<string>();
  const pages = makePages(given, () => clock.now);
  new ProjectStore(db, () => clock.now).create('homelab', { state: 'open', area: 'apps' }, 'owner');
  const server = buildMcpServer(service, 'Codex', {
    registry: new ProjectStore(db, () => clock.now), growth: makeGrowth(given), pages, notes: new NoteService(db, pages, () => clock.now),
    access: 'full', grantId: 'g1', savesWait: (id: string) => waiting.has(id),
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(ct);
  t.after(() => client.close());
  const replies: string[] = [];
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { content: { type: string; text: string }[]; isError?: boolean };
    replies.push(...r.content.map((c) => c.text));
    return { raw: r, text: r.content.map((c) => c.text).join(''), isError: !!r.isError };
  };
  const rows = () => db.prepare('SELECT * FROM tool_calls ORDER BY rowid').all() as Row[];
  /** Runs one call and returns the single row it must add. */
  const one = async (name: string, args: Record<string, unknown> = {}) => {
    const before = rows().length;
    const reply = await call(name, args);
    const added = rows().slice(before);
    assert.equal(added.length, 1, `${name} adds exactly one row`);
    return { row: added[0]!, reply };
  };
  return { clock, service, db, waiting, call, rows, one, replies };
}
const fact = { kind: 'decision', project: 'homelab', content: 'The backups go to Lisbon every night' };
const pick = (r: Row) => [r.result, r.code];

test('a saved fact is one row: ok, no code, its duration in whole ms and the length of the reply text', async (t) => {
  const s = await setup(t);
  const { row, reply } = await s.one('remember', fact);
  assert.deepEqual(pick(row), ['ok', null]);
  assert.equal(row.client, 'Codex');
  assert.equal(row.tool, 'remember');
  assert.ok(Number.isInteger(row.ms) && row.ms! >= 0);
  assert.equal(row.chars, reply.text.length);
  assert.deepEqual(Object.keys(reply.raw).sort(), ['content'], 'nothing extra reaches the assistant');
});

test('the row keeps the time the call started, not when it ended', async (t) => {
  const s = await setup(t);
  const real = s.service.listProjects.bind(s.service);
  s.service.listProjects = ((...a: Parameters<typeof real>) => { s.clock.now = new Date('2026-11-18T11:00:00.000Z'); return real(...a); }) as typeof real;
  const { row } = await s.one('list_projects');
  assert.equal(row.at, '2026-11-18T10:00:00.000Z');
});

test('a too-long save is refused with the code too_long, other invalid input with invalid', async (t) => {
  const s = await setup(t);
  assert.deepEqual(pick((await s.one('remember', { ...fact, content: 'x'.repeat(HARD_CONTENT + 1) })).row), ['refused', 'too_long']);
  assert.deepEqual(pick((await s.one('remember', { kind: 'roadmap', project: 'homelab', content: 'Now: '.repeat(5000) })).row), ['refused', 'too_long']);
  assert.deepEqual(pick((await s.one('update_memory', { id: 'nothing' })).row), ['refused', 'invalid']);
  assert.deepEqual(pick((await s.one('forget', { id: 'nothing' })).row), ['refused', 'not_found']);
});

test('a duplicate save that did not save is ok with the code similar_exists, and a save that waits for the owner with held', async (t) => {
  const s = await setup(t);
  await s.call('remember', fact);
  assert.deepEqual(pick((await s.one('remember', fact)).row), ['ok', 'similar_exists']);
  s.waiting.add('g1');
  assert.deepEqual(pick((await s.one('remember', { ...fact, content: 'The router is in the hall' })).row), ['ok', 'held']);
});

test('an isError reply with no error behind it is refused as other', async (t) => {
  const s = await setup(t);
  assert.deepEqual(pick((await s.one('write_page', { project: 'homelab' })).row), ['refused', 'other']);
});

test('a paused server, a connection whose saves wait and a brain being removed each add one refused row with their own code', async (t) => {
  const s = await setup(t);
  s.service.setSavesPaused(true);
  assert.deepEqual(pick((await s.one('remember', fact)).row), ['refused', 'saves_paused']);
  s.service.setSavesPaused(false);
  s.waiting.add('g1');
  assert.deepEqual(pick((await s.one('write_page', { title: 'Homelab', body: 'Text.' })).row), ['refused', 'page_edits_paused']);
  assert.deepEqual(pick((await s.one('set_project_info', { project: 'homelab', one_liner: 'x' })).row), ['refused', 'changes_paused']);
  s.waiting.delete('g1');
  setRemoving(true);
  t.after(() => setRemoving(false));
  assert.deepEqual(pick((await s.one('remember', fact)).row), ['refused', 'being_removed']);
});

test('an unexpected exception adds one row with result error, and still reaches the assistant as before', async (t) => {
  const s = await setup(t);
  s.service.loadProfile = () => { throw new Error('boom with a private detail'); };
  const { row, reply } = await s.one('load_profile');
  assert.deepEqual(pick(row), ['error', 'other']);
  assert.equal(reply.isError, true);
  assert.equal(row.chars, 'boom with a private detail'.length);
});

test('no text of any argument or reply is stored', async (t) => {
  const s = await setup(t);
  await s.call('remember', fact);
  await s.call('remember', fact);
  await s.call('recall', { query: 'where do the backups go' });
  await s.call('forget', { id: 'zebra-secret-id' });
  s.service.loadProfile = () => { throw new Error('boom with a private detail'); };
  await s.call('load_profile');
  const stored = JSON.stringify(s.rows());
  for (const word of ['Lisbon', 'backups', 'homelab', 'zebra', 'private', 'boom']) assert.doesNotMatch(stored, new RegExp(word, 'i'));
  for (const reply of s.replies) assert.ok(!stored.includes(reply.slice(0, 20)));
});

test('a log that cannot be written is reported on the console and the save still succeeds', async (t) => {
  const s = await setup(t);
  s.db.exec("CREATE TRIGGER no_log BEFORE INSERT ON tool_calls BEGIN SELECT RAISE(ABORT, 'log is broken'); END");
  const errors = t.mock.method(console, 'error', () => {});
  const r = await s.call('remember', fact);
  assert.equal(r.isError, false);
  assert.match(r.text, /^Saved/);
  assert.equal(s.rows().length, 0);
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(writesInFlight(), 0);
});

test('the row is written while the write is still counted, so removing the app waits for it', async (t) => {
  const s = await setup(t);
  const real = s.service.recordUse.bind(s.service);
  let seen = -1;
  s.service.recordUse = (...a) => { seen = writesInFlight(); real(...a); };
  await s.call('remember', fact);
  assert.equal(seen, 1);
});
