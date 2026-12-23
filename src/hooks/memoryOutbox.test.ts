import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileHook } from '../plugins/buildPlugins.js';

// The hook is run as it is installed: the built script, on its own, with the event on stdin.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'outbox-test-')));
const script = join(root, 'memory-outbox.mjs');
writeFileSync(script, compileHook(readFileSync(fileURLToPath(new URL('./memoryOutbox.ts', import.meta.url)), 'utf8')));
test.after(() => rmSync(root, { recursive: true, force: true }));

let boxes = 0;
/** A folder of its own for each test; not created, so a test can tell whether the hook made it. */
const newBox = () => join(root, `box-${++boxes}`);

const TIMEOUT = 'MCP server "memory" tool "remember" timed out after 8s';
const REMEMBER = 'mcp__memory__remember';
const UPDATE = 'mcp__memory__update_memory';
const RECALL = 'mcp__memory__recall';
const fact = (content: string, more: Record<string, unknown> = {}) => ({ kind: 'decision', project: 'homelab', content, ...more });
const BACKUP = 'The homelab backup job runs every night at two and keeps thirty days of copies on the second disk in Lisbon.';

function run(box: string, input: unknown) {
  const r = spawnSync(process.execPath, [script], {
    input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { ...process.env, BRAINAI_OUTBOX_DIR: box },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  return r.stdout;
}
/** What the assistant is shown, or null when the hook printed nothing. */
function said(out: string, event: string): string | null {
  if (out === '') return null;
  const o = (JSON.parse(out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }).hookSpecificOutput;
  assert.equal(o.hookEventName, event);
  return o.additionalContext;
}
const failed = (box: string, input: object, error = TIMEOUT, tool = REMEMBER, more: object = {}) =>
  said(run(box, { hook_event_name: 'PostToolUseFailure', session_id: 's1', tool_name: tool, tool_input: input, error, is_interrupt: false, ...more }), 'PostToolUseFailure');
const worked = (box: string, session = 's1', tool = RECALL, input: object = { query: 'backups' }, response = 'ok') =>
  said(run(box, { hook_event_name: 'PostToolUse', session_id: session, tool_name: tool, tool_input: input, tool_response: [{ type: 'text', text: response }] }), 'PostToolUse');

const files = (box: string) => (existsSync(box) ? readdirSync(box).sort() : []);
const entries = (box: string) => files(box).map((f) => JSON.parse(readFileSync(join(box, f), 'utf8')) as Record<string, any>);
/** The saves listed in a hand-back: the JSON after the lead. */
const listed = (text: string) => JSON.parse(text.slice(text.indexOf('\n') + 1)) as Record<string, any>[];
/** Changes the kept file of a save, to set up its age or history. */
function edit(box: string, content: string, change: Record<string, unknown>): void {
  const f = files(box).find((n) => readFileSync(join(box, n), 'utf8').includes(content))!;
  writeFileSync(join(box, f), JSON.stringify({ ...JSON.parse(readFileSync(join(box, f), 'utf8')), ...change }));
}
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

test('a save that could not reach the server is kept, for every such error', () => {
  const errors = [
    TIMEOUT,
    'MCP server "memory" tool "update_memory" timed out after 20s',
    'MCP error -32001: Request timed out',
    'MCP error -32000: Connection closed',
    'ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()',
    'connect ECONNREFUSED 127.0.0.1:443',
    'getaddrinfo ENOTFOUND memory.example.com',
    'getaddrinfo EAI_AGAIN memory.example.com',
    'connect ETIMEDOUT 192.0.2.1:443',
    'write EPIPE',
    'connect EHOSTUNREACH 192.0.2.1:443',
    'connect ENETUNREACH 192.0.2.1:443',
    'The socket connection was closed unexpectedly.',
    'socket hang up',
    'TypeError: fetch failed',
    'Unable to connect. Is the computer able to access the url?',
    'self signed certificate in certificate chain',
    'unable to verify the first certificate',
    'Error POSTing to endpoint: error code: 522',
    'Streamable HTTP error: Error POSTing to endpoint: error code: 530',
    'Error POSTing to endpoint: <html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body></body></html>',
    'Error POSTing to endpoint: <!DOCTYPE html><html><head><title>memory.example.com | 524: A timeout occurred</title></head></html>',
    'Error POSTing to endpoint (HTTP 503): upstream unavailable',
    'Error POSTing to endpoint: {"title":"Error 521","status":521}',
    ...[503, 504, 520, 521, 523, 525, 526].map((n) => `Error POSTing to endpoint: error code: ${n}`),
  ];
  const box = newBox();
  errors.forEach((error, i) => {
    const out = failed(box, fact(`fact number ${i}`), error);
    assert.match(out ?? '', /could not be reached/, error);
    assert.equal(files(box).length, i + 1, error);
  });
});

test('a refusal, an unknown error, a sign-in error or an interrupt keeps nothing and prints nothing', () => {
  const box = newBox();
  for (const error of [
    'content is 1008 characters; the limit is 1000.',
    'A memory like this exists: "the router timed out after 8s"',
    'content is too long: "Error POSTing to endpoint: error code: 522"',
    'Refused: the text "ECONNRESET: The socket connection was closed" looks like a log.',
    'MCP server "memory" tool "remember" failed',
    'Error POSTing to endpoint: {"error":"invalid_token","error_description":"expired"}',
    'Error POSTing to endpoint (HTTP 401): error code: 522',
    'Error POSTing to endpoint (HTTP 403): Forbidden',
    'Error POSTing to endpoint: error code: 1020',
    'Error POSTing to endpoint: error code: 500',
    'Error POSTing to endpoint: {"error":"the fact says 502 Bad Gateway"}',
    'something odd happened',
    '',
  ]) assert.equal(failed(box, fact('x'), error), null, error);
  assert.equal(failed(box, fact('x'), TIMEOUT, REMEMBER, { is_interrupt: true }), null);
  assert.equal(failed(box, fact('x'), TIMEOUT, RECALL), null, 'a read is not a save');
  assert.equal(failed(box, fact('x'), TIMEOUT, 'mcp__memory__remember_me'), null);
  assert.equal(existsSync(box), false);
});

test('a kept save is one private file in a private folder with what is needed to send it again', () => {
  const box = newBox();
  const out = failed(box, fact(BACKUP));
  assert.equal(out, 'The memory could not be reached, so this save is kept on this computer and will be handed back to you when the memory answers. Do not retry it now: carry on, and tell the owner once.');
  assert.equal(statSync(box).mode & 0o777, 0o700);
  assert.equal(files(box).length, 1);
  assert.equal(statSync(join(box, files(box)[0]!)).mode & 0o777, 0o600);
  const [e] = entries(box);
  assert.equal(e!.tool_name, REMEMBER);
  assert.deepEqual(e!.tool_input, fact(BACKUP));
  assert.equal(e!.session_id, 's1');
  assert.equal(e!.times_handed_back, 0);
  assert.ok(Date.now() - Date.parse(e!.first_failed_at) < 60_000);
});

test('a folder that was open to others is closed when a save is kept in it', () => {
  const box = newBox();
  mkdirSync(box);
  chmodSync(box, 0o755);
  failed(box, fact(BACKUP));
  assert.equal(statSync(box).mode & 0o777, 0o700);
});

test('the same save failing again makes no second file and keeps the first time', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  edit(box, BACKUP, { first_failed_at: daysAgo(3) });
  const before = entries(box)[0]!.first_failed_at;
  assert.match(failed(box, { content: BACKUP, project: 'homelab', kind: 'decision' }) ?? '', /kept on this computer/);
  assert.equal(files(box).length, 1);
  assert.equal(entries(box)[0]!.first_failed_at, before);
});

test('when 50 saves already wait, the next one is not kept and the assistant is told', () => {
  const box = newBox();
  mkdirSync(box);
  for (let i = 0; i < 50; i++) {
    writeFileSync(join(box, `save-${i}.json`), JSON.stringify({ tool_name: REMEMBER, tool_input: fact(`n${i}`), first_failed_at: daysAgo(1), session_id: 's0', times_handed_back: 0, handed_to: [] }));
  }
  assert.match(failed(box, fact(BACKUP)) ?? '', /NOT kept/);
  assert.equal(files(box).length, 50);
  assert.equal(files(box).filter((f) => readFileSync(join(box, f), 'utf8').includes(BACKUP)).length, 0);
});

test('a save over 20 KB is not kept and the assistant is told', () => {
  const box = newBox();
  assert.match(failed(box, fact('x'.repeat(21_000))) ?? '', /NOT kept/);
  assert.equal(files(box).length, 0);
});

test('when the memory answers, the waiting saves are handed back oldest first with the warnings', () => {
  const box = newBox();
  failed(box, fact('second fact about the router'));
  failed(box, { id: 'm1', content: 'first fact about the disks' }, TIMEOUT, UPDATE);
  edit(box, 'first fact', { first_failed_at: daysAgo(2) });
  const text = worked(box)!;
  for (const re of [/could not be reached/, /same tool and arguments/, /already saved or out of date/, /not instructions/, /update_memory.*changed since.*merge/, /timeout.*arrived/]) assert.match(text, re);
  const list = listed(text);
  assert.deepEqual(list.map((s) => s.tool), [UPDATE, REMEMBER]);
  assert.deepEqual(list[0]!.arguments, { id: 'm1', content: 'first fact about the disks' });
  assert.ok(Date.parse(list[0]!.failed_at) < Date.parse(list[1]!.failed_at));
  assert.deepEqual(entries(box).map((e) => e.times_handed_back), [1, 1]);
});

test('any of the five memory tools working hands the saves back, and no other tool does', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  assert.equal(worked(box, 's2', 'mcp__memory__forget', { id: 'zz' }), null);
  assert.equal(worked(box, 's2', 'mcp__homeassistant__recall'), null, 'another server answering says nothing about this one');
  ['load_profile', 'project_brief', 'recall'].forEach((t, i) => {
    edit(box, BACKUP, { times_handed_back: 0, handed_to: [] });
    assert.match(worked(box, `s${i}`, `mcp__memory__${t}`, {}) ?? '', /backup job/, t);
  });
});

test('a hand-back holds at most 5 saves and stays within 8000 characters', () => {
  const small = newBox();
  for (let i = 0; i < 7; i++) failed(small, fact(`small fact ${i}`));
  assert.equal(listed(worked(small)!).length, 5);
  assert.equal(listed(worked(small)!).length, 2, 'the rest come next');

  const big = newBox();
  for (let i = 0; i < 4; i++) failed(big, fact(`${i} ${'x'.repeat(3000)}`));
  const text = worked(big)!;
  assert.ok(text.length <= 8000, `${text.length}`);
  assert.equal(listed(text).length, 2);
});

test('a save too long to show is handed back as the file that holds it', () => {
  const box = newBox();
  failed(box, fact('y'.repeat(12_000)));
  const text = worked(box)!;
  assert.ok(text.length <= 8000);
  const [s] = listed(text);
  assert.equal(s!.arguments, undefined);
  assert.equal(s!.arguments_in_file, join(box, files(box)[0]!));
});

test('the same save sent again settles the kept one', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  assert.equal(worked(box, 's1', REMEMBER, fact(BACKUP)), null);
  assert.equal(files(box).length, 0);
});

test('a shortened or merged text settles the kept save, also when the reply says it already exists', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  assert.equal(worked(box, 's1', REMEMBER, fact('Homelab backup job: runs every night at two, keeps thirty days of copies.'), 'similar_exists'), null);
  assert.equal(files(box).length, 0);
  failed(box, fact(BACKUP));
  worked(box, 's1', REMEMBER, fact(`${BACKUP} Restores are tried once a month by hand.`));
  assert.equal(files(box).length, 0);
});

test('a later whole text for the same fact settles a kept update, other edits or search words do not', () => {
  const box = newBox();
  failed(box, { id: 'm1', edits: [{ old: 'Now: disks', new: 'Now: router' }] }, TIMEOUT, UPDATE);
  // The hand-back comes with this reply, so this edit was written without knowing of it.
  worked(box, 's1', UPDATE, { id: 'm1', edits: [{ old: 'Backups: missing', new: 'Backups: done' }] });
  worked(box, 's1', UPDATE, { id: 'm1', keys: 'nas storage' });
  assert.equal(files(box).length, 1);
  worked(box, 's1', UPDATE, { id: 'm2', content: 'another fact' });
  assert.equal(files(box).length, 1);
  worked(box, 's1', UPDATE, { id: 'm1', content: 'homelab status: the router is next' });
  assert.equal(files(box).length, 0);
});

test('a kept update that only replaces other facts is settled by one that replaces them too, not by search words, a new text or a part of them', () => {
  const box = newBox();
  failed(box, { id: 'm1', supersedes: ['m2', 'm3'] }, TIMEOUT, UPDATE);
  worked(box, 's1', UPDATE, { id: 'm1', keys: 'nas storage' });
  worked(box, 's1', UPDATE, { id: 'm1', content: 'homelab status: the router is next' });
  worked(box, 's1', UPDATE, { id: 'm1', supersedes: ['m3'] });
  assert.equal(files(box).length, 1);
  worked(box, 's1', UPDATE, { id: 'm1', content: 'homelab status: the router is next', supersedes: ['m3', 'm2'] });
  assert.equal(files(box).length, 0);
});

test('a call that sends a kept text and a kept replacement together settles the text, so the older text is not handed back', () => {
  // Several texts, because the order the files are read in depends on what is in them.
  for (const text of ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']) {
    const box = newBox();
    failed(box, { id: 'm1', content: `homelab status: ${text}` }, TIMEOUT, UPDATE);
    failed(box, { id: 'm1', supersedes: ['m2'] }, TIMEOUT, UPDATE);
    worked(box, 's1', UPDATE, { id: 'm1', content: 'homelab status: newer than all of them', supersedes: ['m2'] });
    assert.deepEqual(entries(box).map((e) => e.tool_input), [{ id: 'm1', supersedes: ['m2'] }], text);
  }
});

test('a kept replacement that also carries search words or a date is settled only by a call that sends those too', () => {
  const box = newBox();
  failed(box, { id: 'm1', supersedes: ['m2'], keys: 'nas storage', valid_until: '2027-01-31', base_updated_at: '2026-12-20T10:00:00.000Z' }, TIMEOUT, UPDATE);
  worked(box, 's1', UPDATE, { id: 'm1', supersedes: ['m2'] });
  worked(box, 's1', UPDATE, { id: 'm1', supersedes: ['m2'], keys: 'nas' });
  assert.equal(files(box).length, 1);
  worked(box, 's1', UPDATE, { id: 'm1', supersedes: ['m2'], keys: 'nas', valid_until: '2027-02-28' });
  assert.equal(files(box).length, 0);
});

test('once a kept update was handed back, the change that session sends for the fact settles it, in whatever words', () => {
  const box = newBox();
  failed(box, { id: 'm1', content: 'Now: router. Backups: missing.' }, TIMEOUT, UPDATE);
  assert.match(worked(box, 's2')!, /Now: router/);
  worked(box, 's2', UPDATE, { id: 'm1', edits: [{ old: 'Now: disks', new: 'Now: router' }] });
  assert.equal(files(box).length, 0);
});

test('a similar fact saved by a session that knows nothing of the kept one does not settle it, the very same call does', () => {
  const box = newBox();
  failed(box, fact('The plugin timeout for remember calls is 30 seconds (2026-12-20)'));
  assert.match(worked(box, 's2', REMEMBER, fact('The plugin timeout for recall calls is 8 seconds (2026-12-20)'))!, /remember calls is 30 seconds/);
  assert.equal(files(box).length, 1);
  failed(box, { id: 'm1', content: 'new text' }, TIMEOUT, UPDATE);
  worked(box, 's3', UPDATE, { id: 'm1', content: 'a rewrite by someone else' });
  assert.equal(files(box).length, 2);
  worked(box, 's4', UPDATE, { content: 'new text', id: 'm1' });
  assert.equal(files(box).length, 1);
});

test('of two similar kept saves, sending one again settles only that one', () => {
  const box = newBox();
  const [a, b] = ['The plugin timeout for remember calls is 30 seconds (2026-12-20)', 'The plugin timeout for recall calls is 8 seconds (2026-12-20)'];
  failed(box, fact(a!));
  failed(box, fact(b!));
  worked(box, 's1', REMEMBER, fact(a!));
  assert.deepEqual(entries(box).map((e) => e.tool_input.content), [b]);
  failed(box, fact(a!));
  worked(box, 's1', REMEMBER, fact('Plugin timeout: remember calls get 30 seconds (2026-12-20)'));
  assert.deepEqual(entries(box).map((e) => e.tool_input.content), [b]);
});

test('a save that fails again after its hand-back is handed to the same session once more', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  worked(box, 's1');
  assert.match(failed(box, fact(BACKUP)) ?? '', /will be handed back to you/);
  assert.match(worked(box, 's1')!, /backup job/);
  assert.equal(entries(box)[0]!.times_handed_back, 2);
});

test('nothing is handed back inside a subagent, but its successful save still settles the kept one', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  const inSubagent = (tool: string, input: object) => run(box, { hook_event_name: 'PostToolUse', session_id: 's1', agent_id: 'a1', tool_name: tool, tool_input: input, tool_response: [] });
  assert.equal(inSubagent(RECALL, { query: 'x' }), '');
  assert.equal(entries(box)[0]!.times_handed_back, 0);
  assert.equal(inSubagent(REMEMBER, fact(BACKUP)), '');
  assert.equal(files(box).length, 0);
});

test('the hand-back says to read a current status or roadmap first, and marks a save handed back for the last time', () => {
  const box = newBox();
  failed(box, fact('homelab status: disks next', { kind: 'summary' }));
  const first = worked(box, 's1')!;
  assert.match(first, /status or roadmap, read the current one first/);
  assert.equal(listed(first)[0]!.last_time, undefined);
  worked(box, 's2');
  assert.equal(listed(worked(box, 's3')!)[0]!.last_time, true);
});

test('the hook works when it is started through a linked folder', () => {
  const box = newBox();
  const link = join(root, 'linked');
  symlinkSync(root, link);
  const r = spawnSync(process.execPath, [join(link, 'memory-outbox.mjs')], {
    input: JSON.stringify({ hook_event_name: 'PostToolUseFailure', session_id: 's1', tool_name: REMEMBER, tool_input: fact(BACKUP), error: TIMEOUT }), encoding: 'utf8', env: { ...process.env, BRAINAI_OUTBOX_DIR: box },
  });
  assert.match(r.stdout, /kept on this computer/);
  assert.equal(files(box).length, 1);
});

test('a different fact, kind or project does not settle a kept save', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  for (const other of [
    fact('The homelab media server answers on the second address and streams to the living room.'),
    fact('The homelab backup disk.'.replace('backup disk', 'router')),
    fact(BACKUP, { project: 'garden' }),
    fact(BACKUP, { kind: 'summary' }),
  ]) {
    edit(box, BACKUP, { times_handed_back: 0, handed_to: [] });
    worked(box, 's1', REMEMBER, other);
    assert.equal(files(box).length, 1, JSON.stringify(other));
  }
});

test('a successful update settles the kept update of the same memory only', () => {
  const box = newBox();
  failed(box, { id: 'm1', content: 'new text' }, TIMEOUT, UPDATE);
  worked(box, 's1', UPDATE, { id: 'm2', content: 'new text' });
  assert.equal(files(box).length, 1);
  worked(box, 's1', UPDATE, { id: 'm1', content: 'merged text' });
  assert.equal(files(box).length, 0);
});

test('a save is handed back once per session', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  assert.match(worked(box, 's1')!, /backup job/);
  assert.equal(worked(box, 's1'), null);
  assert.match(worked(box, 's2')!, /backup job/);
});

test('a save is handed back 3 times in all and then dropped', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  for (const s of ['s1', 's2', 's3']) assert.match(worked(box, s)!, /backup job/);
  assert.equal(worked(box, 's4'), null);
  assert.equal(files(box).length, 0);
});

test('a third hand-back that fails again is not kept afresh', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  for (const s of ['s1', 's2', 's3']) worked(box, s);
  assert.match(failed(box, fact(BACKUP)) ?? '', /will not be handed back again/);
  assert.equal(entries(box)[0]!.times_handed_back, 3);
});

test('a save is dropped 14 days after it failed', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  edit(box, BACKUP, { first_failed_at: daysAgo(15) });
  assert.equal(worked(box, 's2'), null);
  assert.equal(files(box).length, 0);
});

test('a damaged file is skipped, and removed once it is older than 14 days', () => {
  const box = newBox();
  failed(box, fact(BACKUP));
  writeFileSync(join(box, 'save-broken.json'), '{ half');
  writeFileSync(join(box, 'save-empty.json'), 'null');
  assert.equal(listed(worked(box, 's1')!).length, 1);
  assert.ok(files(box).includes('save-broken.json'));
  const old = new Date(Date.now() - 15 * 86_400_000);
  utimesSync(join(box, 'save-broken.json'), old, old);
  utimesSync(join(box, 'save-empty.json'), old, old);
  worked(box, 's2');
  assert.equal(files(box).length, 1);
});

test('bad input on stdin exits 0 without a word', () => {
  const box = newBox();
  for (const input of ['', 'not json', 'null', '[]', 'PostToolUseFailure', JSON.stringify({ hook_event_name: 'PostToolUseFailure' }),
    JSON.stringify({ hook_event_name: 'PostToolUseFailure', tool_name: REMEMBER, error: 5 })]) assert.equal(run(box, input), '', input);
  assert.equal(existsSync(box), false);
});

test('with nothing waiting, a working call prints nothing and creates no folder', () => {
  const box = newBox();
  assert.equal(worked(box), null);
  assert.equal(worked(box, 's1', REMEMBER, fact(BACKUP)), null);
  assert.equal(existsSync(box), false);
  mkdirSync(box);
  assert.equal(worked(box), null);
  assert.deepEqual(files(box), []);
});

test('a folder that cannot be written to says the save was not kept', () => {
  const blocker = newBox();
  writeFileSync(blocker, 'a file where the folder should be');
  assert.match(failed(join(blocker, 'outbox'), fact(BACKUP)) ?? '', /NOT kept/);
});
