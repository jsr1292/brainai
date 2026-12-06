import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ProjectStore } from '../projects/store.js';
import { NoteService } from '../pages/notes.js';
import { makeGrowth, makePages, makeService } from '../testing/helpers.js';
import { buildMcpServer } from './server.js';
import { createSaveNudgeState, MAX_CALLERS, NUDGE_COOLDOWN_MS, READ_WINDOW_MS } from './saveNudgeState.js';

const owner = { type: 'owner' } as const;
const NUDGE_RE = /When this turn reaches a decision or finishes a step of work, save it in the same turn/;

test('saveNudgeState: first two reads do not nudge, third nudges, fourth within 30 minutes does not, after 30 minutes nudges again', () => {
  let now = Date.parse('2026-11-18T10:00:00Z');
  const state = createSaveNudgeState(() => now);

  state.noteRead('c1', now);
  assert.equal(state.shouldNudge('c1', now), false);
  state.noteRead('c1', now);
  assert.equal(state.shouldNudge('c1', now), false);
  state.noteRead('c1', now);
  assert.equal(state.shouldNudge('c1', now), true);

  // Fourth read within 30 minutes: no nudge.
  now += 5 * 60_000;
  state.noteRead('c1', now);
  assert.equal(state.shouldNudge('c1', now), false);

  // After 30 minutes: nudges again.
  now += NUDGE_COOLDOWN_MS;
  state.noteRead('c1', now);
  assert.equal(state.shouldNudge('c1', now), true);
});

test('saveNudgeState: noteSave resets readsSinceSave; two callers are counted separately; cap drops oldest past 500', () => {
  let now = Date.parse('2026-11-18T10:00:00Z');
  const state = createSaveNudgeState(() => now);

  state.noteRead('a', now);
  state.noteRead('a', now);
  state.noteRead('b', now);
  state.noteSave('a', now);
  assert.equal(state.get('a')!.readsSinceSave, 0);
  assert.equal(state.get('a')!.lastSaveAt, now);
  assert.equal(state.get('b')!.readsSinceSave, 1);

  // Caller a needs 3 fresh reads again.
  state.noteRead('a', now);
  assert.equal(state.shouldNudge('a', now), false);
  state.noteRead('a', now);
  assert.equal(state.shouldNudge('a', now), false);
  state.noteRead('a', now);
  assert.equal(state.shouldNudge('a', now), true);
  // Caller b is unaffected by a's nudge.
  state.noteRead('b', now);
  assert.equal(state.shouldNudge('b', now), false);
  state.noteRead('b', now);
  assert.equal(state.shouldNudge('b', now), true);

  // Cap at 500 callers drops the oldest.
  const capped = createSaveNudgeState(() => now);
  for (let i = 0; i < MAX_CALLERS + 5; i++) capped.noteRead(`caller-${i}`, now);
  assert.equal(capped.size, MAX_CALLERS);
  assert.equal(capped.get('caller-0'), undefined);
  assert.equal(capped.get('caller-4'), undefined);
  assert.notEqual(capped.get('caller-5'), undefined);
  assert.notEqual(capped.get(`caller-${MAX_CALLERS + 4}`), undefined);
});

test('saveNudgeState: staleStatusDays > 14 triggers on first read, subject to 30-minute cooldown', () => {
  let now = Date.parse('2026-11-18T10:00:00Z');
  const state = createSaveNudgeState(() => now);

  state.noteRead('c1', now);
  assert.equal(state.shouldNudge('c1', now, { staleStatusDays: 14 }), false);
  assert.equal(state.shouldNudge('c1', now, { staleStatusDays: 15 }), true);
  // Cooldown suppresses another stale nudge within 30 minutes.
  now += 10 * 60_000;
  assert.equal(state.shouldNudge('c1', now, { staleStatusDays: 20 }), false);
  now += NUDGE_COOLDOWN_MS;
  assert.equal(state.shouldNudge('c1', now, { staleStatusDays: 20 }), true);
});

test('saveNudgeState: reads older than READ_WINDOW_MS reset readsSinceSave before counting', () => {
  let now = Date.parse('2026-11-18T10:00:00Z');
  const state = createSaveNudgeState(() => now);

  state.noteRead('c1');
  now += 5 * 60_000;
  state.noteRead('c1');
  assert.equal(state.get('c1')!.readsSinceSave, 2);
  assert.equal(state.get('c1')!.lastReadAt, now);

  // Idle for more than 30 minutes: next read resets the old count to 0 before counting, so it is read #1 (no nudge).
  now += READ_WINDOW_MS + 1;
  state.noteRead('c1');
  assert.equal(state.get('c1')!.readsSinceSave, 1);
  assert.equal(state.get('c1')!.lastReadAt, now);
  assert.equal(state.shouldNudge('c1'), false);

  // Two more reads within the window reach 3 and nudge.
  now += 10 * 60_000;
  state.noteRead('c1');
  assert.equal(state.shouldNudge('c1'), false);
  now += 10 * 60_000;
  state.noteRead('c1');
  assert.equal(state.shouldNudge('c1'), true);
});

function setupMcp(startIso = '2026-11-18T10:00:00Z') {
  let now = Date.parse(startIso);
  const given = makeService({ now: () => new Date(now) });
  const { service, db } = given;
  const registry = new ProjectStore(db, () => new Date(now));
  const growth = makeGrowth(given);
  const pages = makePages(given, () => new Date(now));
  const notes = new NoteService(db, pages, () => new Date(now));
  const nudge = createSaveNudgeState(() => now);

  const connect = async (actorName = 'Claude Code', extra: { clientId?: string; grantId?: string; access?: 'full' | 'projects'; projects?: string[] } = {}) => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(service, actorName, {
      registry, growth, pages, notes, saveNudgeState: nudge,
      access: extra.access ?? 'full', projects: extra.projects,
      clientId: extra.clientId, grantId: extra.grantId,
    } as never).connect(st);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(ct);
    const call = async (tool: string, args: Record<string, unknown> = {}) => {
      const r: any = await client.callTool({ name: tool, arguments: args });
      return { text: (r.content.find((b: any) => !String(b.text).startsWith('BrainAI operating rules')) ?? r.content[0]).text as string, isError: !!r.isError };
    };
    return { call };
  };
  return { service, registry, connect, advance: (ms: number) => { now += ms; }, setNow: (iso: string) => { now = Date.parse(iso); }, nudge };
}

test('MCP recall: first and second have no reminder, third has it, fourth within 30m has none; save resets count; callers are separate', async () => {
  const { service, connect, advance } = setupMcp();
  await service.remember({ kind: 'decision', content: 'casa uses SQLite', project: 'casa', newProject: true }, owner);

  const c1 = await connect('Claude Code', { clientId: 'client-1' });
  const c2 = await connect('Claude Code', { clientId: 'client-2' });

  assert.doesNotMatch((await c1.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.doesNotMatch((await c1.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  // Second caller is counted separately.
  assert.doesNotMatch((await c2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  // Third read for client-1 triggers the reminder.
  assert.match((await c1.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  // Fourth read within 30 minutes does not.
  advance(5 * 60_000);
  assert.doesNotMatch((await c1.call('recall', { query: 'sqlite' })).text, NUDGE_RE);

  // After a save (and past cooldown), the count starts again from zero.
  advance(NUDGE_COOLDOWN_MS);
  const saved = await c1.call('remember', { kind: 'decision', content: 'casa uses WAL mode', project: 'casa' });
  assert.match(saved.text, /^Saved\./);
  assert.doesNotMatch((await c1.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.doesNotMatch((await c1.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.match((await c1.call('recall', { query: 'sqlite' })).text, NUDGE_RE);

  // Page writes and suggest_memories also reset the count.
  advance(NUDGE_COOLDOWN_MS);
  const page = await c2.call('write_page', { title: 'casa — notes', project: 'casa', body: 'Details.\n\n## Setup\nRun it.' });
  assert.equal(page.isError, false);
  assert.doesNotMatch((await c2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.doesNotMatch((await c2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  const pageId = /Created page (\S+)/.exec(page.text)![1]!;
  const edited = await c2.call('edit_page_section', { id: pageId, section: 'setup', base_version: 1, text: 'Run it nightly.' });
  assert.equal(edited.isError, false);
  assert.doesNotMatch((await c2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.doesNotMatch((await c2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  const suggested = await c2.call('suggest_memories', { session: 's', items: [{ content: 'casa runs on a mini PC', kind: 'decision', project: 'casa' }] });
  assert.equal(suggested.isError, false);
  assert.doesNotMatch((await c2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.doesNotMatch((await c2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.match((await c2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
});

test('MCP project_brief: open project with 20-day-old status gets age line on first call; parked or done project does not; read-only never does', async () => {
  const { service, registry, connect, setNow } = setupMcp('2026-10-29T10:00:00Z');
  await service.remember({ kind: 'summary', content: 'harbor status: deploying', project: 'harbor', newProject: true }, owner);
  await service.remember({ kind: 'summary', content: 'oldproj status: paused', project: 'oldproj', newProject: true }, owner);
  await service.remember({ kind: 'summary', content: 'doneproj status: shipped', project: 'doneproj', newProject: true }, owner);
  registry.setState('oldproj', 'parked', 'owner');
  registry.setState('doneproj', 'done', 'owner');

  // 20 days later.
  setNow('2026-11-18T10:00:00Z');

  // Open project gets age line + reminder on first call.
  const openCaller = await connect('Claude Code', { clientId: 'open-caller' });
  const openBrief = await openCaller.call('project_brief', { project: 'harbor' });
  assert.match(openBrief.text, /The latest status of harbor is 20 days old: if this session changes it, update it\. When this turn reaches a decision/);

  // Parked project does NOT get the reminder on first call.
  const parkedCaller = await connect('Claude Code', { clientId: 'parked-caller' });
  const parkedBrief = await parkedCaller.call('project_brief', { project: 'oldproj' });
  assert.doesNotMatch(parkedBrief.text, /days old: if this session changes it/);
  assert.doesNotMatch(parkedBrief.text, NUDGE_RE);

  // Done project does NOT get the reminder on first call.
  const doneCaller = await connect('Claude Code', { clientId: 'done-caller' });
  const doneBrief = await doneCaller.call('project_brief', { project: 'doneproj' });
  assert.doesNotMatch(doneBrief.text, /days old: if this session changes it/);
  assert.doesNotMatch(doneBrief.text, NUDGE_RE);

  // Read-only connection NEVER gets the reminder.
  const roCaller = await connect('Claude Code', { clientId: 'ro-caller', access: 'projects', projects: ['harbor'] });
  for (let i = 0; i < 4; i++) {
    const r = await roCaller.call('project_brief', { project: 'harbor' });
    assert.doesNotMatch(r.text, /days old: if this session changes it/);
    assert.doesNotMatch(r.text, NUDGE_RE);
  }
});

test('default saveNudgeState is scoped per MemoryService: three recalls on the first give the reminder, the first recall on the second does not', async () => {
  const makeDefaultConnect = async () => {
    const now = Date.parse('2026-11-18T10:00:00Z');
    const given = makeService({ now: () => new Date(now) });
    const { service, db } = given;
    const registry = new ProjectStore(db, () => new Date(now));
    const growth = makeGrowth(given);
    const pages = makePages(given, () => new Date(now));
    const notes = new NoteService(db, pages, () => new Date(now));
    await service.remember({ kind: 'decision', content: 'casa uses SQLite', project: 'casa', newProject: true }, owner);
    // Build a fresh stateless MCP server per request without passing saveNudgeState in opts.
    const recallOnce = async () => {
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await buildMcpServer(service, 'IsolatedCaller', { registry, growth, pages, notes, access: 'full' } as never).connect(st);
      const client = new Client({ name: 't', version: '0' });
      await client.connect(ct);
      const r: any = await client.callTool({ name: 'recall', arguments: { query: 'sqlite' } });
      return (r.content.find((b: any) => !String(b.text).startsWith('BrainAI operating rules')) ?? r.content[0]).text as string;
    };
    return { recallOnce };
  };

  const svc1 = await makeDefaultConnect();
  const svc2 = await makeDefaultConnect();

  // Two recalls on service 1, then first recall on service 2: service 2 must not inherit service 1's 2 reads and nudge.
  assert.doesNotMatch(await svc1.recallOnce(), NUDGE_RE);
  assert.doesNotMatch(await svc1.recallOnce(), NUDGE_RE);
  assert.doesNotMatch(await svc2.recallOnce(), NUDGE_RE);

  // Third stateless recall on service 1 triggers the reminder.
  assert.match(await svc1.recallOnce(), NUDGE_RE);

  // Service 2 still has its own independent counter: 2nd recall quiet, 3rd recall nudges (not blocked by service 1's cooldown).
  assert.doesNotMatch(await svc2.recallOnce(), NUDGE_RE);
  assert.match(await svc2.recallOnce(), NUDGE_RE);
});

test('two connections with the same clientId and different grantIds are counted separately', async () => {
  const { service, connect } = setupMcp();
  await service.remember({ kind: 'decision', content: 'casa uses SQLite', project: 'casa', newProject: true }, owner);

  const g1 = await connect('Claude Code', { clientId: 'claude-app', grantId: 'grant-1' });
  const g2 = await connect('Claude Code', { clientId: 'claude-app', grantId: 'grant-2' });

  assert.doesNotMatch((await g1.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.doesNotMatch((await g1.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  // Different grantId must not inherit grant-1's two reads.
  assert.doesNotMatch((await g2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  // Grant-1's third read triggers its own reminder.
  assert.match((await g1.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  // Grant-2 reaches its own third read independently (not blocked by grant-1's cooldown).
  assert.doesNotMatch((await g2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.match((await g2.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
});

test('MCP: a save held for the owner (a profile fact) also resets the read count', async () => {
  const { service, connect } = setupMcp('2026-10-29T10:00:00Z');
  await service.remember({ kind: 'decision', content: 'casa uses SQLite', project: 'casa', newProject: true }, owner);
  const c = await connect('Claude Code', { clientId: 'held-caller' });
  assert.doesNotMatch((await c.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.doesNotMatch((await c.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  const held = await c.call('remember', { kind: 'profile', content: 'The owner prefers short answers.' });
  assert.equal(held.isError, false);
  assert.doesNotMatch(held.text, /^Saved\./);
  assert.doesNotMatch((await c.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.doesNotMatch((await c.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
  assert.match((await c.call('recall', { query: 'sqlite' })).text, NUDGE_RE);
});
