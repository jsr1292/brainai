import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createServer as createTcp } from 'node:net';
import { brainaiUrl, downNote, probeBrainai, projectNameFor, repoRoot, startContext } from './memoryStart.js';
import { readToolUses, saveNudge, WORK_THRESHOLD, NUDGE, compactNote, COMPACT_NOTE } from './memorySave.js';
import * as codexCursor from './memoryNudge.js';

test('the project name comes from the git repository folder, else the current folder', () => {
  assert.equal(projectNameFor('/Users/owner/Projects/brainai/src', '/Users/owner/Projects/brainai', '/Users/owner'), 'brainai');
  assert.equal(projectNameFor('/Users/owner/Projects/Casa Azul', null, '/Users/owner'), 'casa-azul');
  assert.equal(projectNameFor('/Users/owner/Projects/CsvMerge', null, '/Users/owner'), 'csvmerge');
  assert.equal(projectNameFor('/Users/owner', null, '/Users/owner'), null);
  assert.equal(projectNameFor('/', null, '/Users/owner'), null);
});

test('a session in a git worktree is named after the repository, not the branch', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'memstart-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  const repo = join(dir, 'wildlog');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'worktree', 'add', '-q', join(repo, '.worktrees', 'icloud-sync'), '-b', 'icloud-sync');
  git(repo, 'worktree', 'add', '-q', join(dir, 'feature-widgets'), '-b', 'feature-widgets');
  mkdirSync(join(repo, '.worktrees', 'icloud-sync', 'src'));
  assert.equal(projectNameFor(join(repo, '.worktrees', 'icloud-sync', 'src'), repoRoot(join(repo, '.worktrees', 'icloud-sync', 'src')), '/nowhere'), 'wildlog');
  assert.equal(projectNameFor(join(dir, 'feature-widgets'), repoRoot(join(dir, 'feature-widgets')), '/nowhere'), 'wildlog');
  assert.equal(repoRoot(repo), repo);
  assert.equal(repoRoot(dir), null);
});

test('a full clone kept in a .worktrees folder is named after the project folder above it', () => {
  assert.equal(projectNameFor('/Users/owner/Projects/inflow/.worktrees/feature-a/src', '/Users/owner/Projects/inflow/.worktrees/feature-a', '/Users/owner'), 'inflow');
  assert.equal(projectNameFor('/Users/owner/Projects/dossiers/.claude/worktrees/fix-a', '/Users/owner/Projects/dossiers/.claude/worktrees/fix-a', '/Users/owner'), 'dossiers');
});

test('accents are dropped from folder names, whichever way the system encodes them', () => {
  assert.equal(projectNameFor('/Users/owner/Projects/carpeta sin titulo'.replace('titulo', 'ti\u0301tulo'), null, '/Users/owner'), 'carpeta-sin-titulo');
  assert.equal(projectNameFor('/Users/owner/Projects/Programa Jardín', null, '/Users/owner'), 'programa-jardin');
});

test('a new session is told to load the profile and the briefing for its folder', () => {
  const text = startContext('startup', 'wildlog');
  assert.match(text, /load_profile/);
  assert.match(text, /project_brief with project "wildlog"/);
  assert.match(text, /closest name/);
  assert.match(text, /save this session's memories under project "wildlog"/i);
  assert.match(text, /tell the owner/);
  assert.doesNotMatch(startContext('startup', null), /project_brief with/);
  assert.match(startContext('compact', 'wildlog'), /compacted/);
});

const entry = (...names: string[]) => JSON.stringify({ type: 'assistant', message: { content: names.map((name) => ({ type: 'tool_use', name, input: {} })) } });

test('tool uses are read from the transcript in order, skipping lines it does not understand', () => {
  const transcript = [entry('Read', 'Edit'), 'not json', JSON.stringify({ type: 'user', message: { content: 'hi' } }), entry('mcp__memory__remember')].join('\n');
  assert.deepEqual(readToolUses(transcript), ['Read', 'Edit', 'mcp__memory__remember']);
});

test('after a stretch of work with no save, the stop is blocked once with a reminder', () => {
  const work = Array<string>(WORK_THRESHOLD).fill('Edit');
  const r = saveNudge({ tools: ['mcp__memory__load_profile', ...work], stopHookActive: false, nudgedAt: 0 });
  assert.equal(r.block, true);
  assert.equal(r.reason, NUDGE);
  assert.match(r.reason!, /remember/);
  assert.match(r.reason!, /harvest-session/);
  assert.equal(r.nudgedAt, WORK_THRESHOLD + 1);

  assert.equal(saveNudge({ tools: ['mcp__memory__load_profile', ...work], stopHookActive: false, nudgedAt: r.nudgedAt }).block, false);
  assert.equal(saveNudge({ tools: [...work], stopHookActive: true, nudgedAt: 0 }).block, false);
});

test('no reminder when the work is small or was followed by a save', () => {
  assert.equal(saveNudge({ tools: Array<string>(WORK_THRESHOLD - 1).fill('Bash'), stopHookActive: false, nudgedAt: 0 }).block, false);
  const saved = [...Array<string>(WORK_THRESHOLD).fill('Write'), 'mcp__memory__update_memory', 'Edit'];
  assert.equal(saveNudge({ tools: saved, stopHookActive: false, nudgedAt: 0 }).block, false);
  const reads = Array<string>(WORK_THRESHOLD * 2).fill('Read');
  assert.equal(saveNudge({ tools: reads, stopHookActive: false, nudgedAt: 0 }).block, false);
});

test('PreCompact: a note for the summary only after some unsaved work, and a save resets it', () => {
  assert.equal(compactNote(['Edit', 'Edit', 'Bash']), COMPACT_NOTE);
  assert.match(COMPACT_NOTE, new RegExp(NUDGE.slice(0, 40)));
  assert.equal(compactNote(['Edit', 'Edit']), '');
  assert.equal(compactNote(['Edit', 'Edit', 'Bash', 'mcp__brainai__suggest_memories']), '');
  assert.equal(compactNote(['Read', 'Read', 'Read', 'Read']), '');
});

test('the PreCompact hook script prints the note for the summary and nothing when little was done', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memhook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (tools: string[]) => {
    const transcript = join(dir, 't.jsonl');
    writeFileSync(transcript, tools.map((n) => entry(n)).join('\n'));
    return execFileSync('node', ['--import', 'tsx', join(import.meta.dirname, 'memorySave.ts')], {
      input: JSON.stringify({ hook_event_name: 'PreCompact', transcript_path: transcript, trigger: 'auto' }), encoding: 'utf8', env: { ...process.env, HOME: dir },
    });
  };
  assert.equal(run(['Edit', 'Write', 'Bash']), COMPACT_NOTE);
  assert.equal(run(['Read']), '');
});

test('the same reminder text is used by every tool\'s hook', () => {
  assert.equal(codexCursor.NUDGE, NUDGE);
});

test('Codex and Cursor: work is counted from tool events, a save resets it, and the stop asks once in the tool\'s own format', () => {
  const post = (tool_name: string) => ({ hook_event_name: 'PostToolUse', tool_name });
  let work = 0;
  for (let i = 0; i < codexCursor.WORK_THRESHOLD; i++) work = codexCursor.handle('codex', post(i % 2 ? 'Bash' : 'apply_patch'), work).work;
  assert.equal(codexCursor.handle('codex', post('Read'), work).work, work);
  assert.equal(codexCursor.handle('codex', post('mcp__brainai__remember'), work).work, 0);
  const codex = codexCursor.handle('codex', { hook_event_name: 'Stop' }, work);
  assert.deepEqual(JSON.parse(codex.out!), { decision: 'block', reason: NUDGE });
  assert.equal(codex.work, 0);
  const cursor = codexCursor.handle('cursor', { hook_event_name: 'postToolUse', tool_name: 'Shell' }, work);
  assert.equal(cursor.work, work + 1);
  assert.deepEqual(JSON.parse(codexCursor.handle('cursor', { hook_event_name: 'stop' }, work).out!), { followup_message: NUDGE });
  assert.equal(codexCursor.handle('codex', { hook_event_name: 'Stop' }, 3).out, null);
  assert.equal(codexCursor.handle('codex', { hook_event_name: 'Stop', stop_hook_active: true }, work).out, null);
});

test('the Codex/Cursor script keeps its count between events', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'memnudge-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const send = (payload: object) => execFileSync('node', ['--import', 'tsx', join(import.meta.dirname, 'memoryNudge.ts'), 'cursor'], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, HOME: home } });
  for (let i = 0; i < codexCursor.WORK_THRESHOLD; i++) send({ hook_event_name: 'postToolUse', conversation_id: 'c1', tool_name: 'Shell' });
  assert.deepEqual(JSON.parse(send({ hook_event_name: 'stop', conversation_id: 'c1', status: 'completed' })), { followup_message: NUDGE });
  assert.equal(send({ hook_event_name: 'stop', conversation_id: 'c1' }), '');
});

// The hook tells a new session when BrainAI is not answering (all of these use a temp config folder, never the real one).
const withConfig = (mcpServers: unknown, raw?: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'hook-claude-'));
  writeFileSync(join(dir, '.claude.json'), raw ?? JSON.stringify({ mcpServers }));
  return dir;
};

test('brainaiUrl reads the brainai HTTP entry from CLAUDE_CONFIG_DIR/.claude.json', () => {
  const dir = withConfig({ brainai: { type: 'http', url: 'http://localhost:3100/mcp' }, other: { type: 'http', url: 'http://x.test/' } });
  const none = withConfig({ brainai: { command: 'npx', args: ['bridge'] } });
  const broken = withConfig(null, '{ not json');
  const missing = mkdtempSync(join(tmpdir(), 'hook-claude-'));
  const home = mkdtempSync(join(tmpdir(), 'hook-home-'));
  try {
    assert.equal(brainaiUrl({ CLAUDE_CONFIG_DIR: dir }, home), 'http://localhost:3100/mcp');
    assert.equal(brainaiUrl({ CLAUDE_CONFIG_DIR: none }, home), null);
    assert.equal(brainaiUrl({ CLAUDE_CONFIG_DIR: broken }, home), null);
    assert.equal(brainaiUrl({ CLAUDE_CONFIG_DIR: missing }, home), null);
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { brainai: { type: 'http', url: 'http://localhost:3100/mcp' } } }));
    assert.equal(brainaiUrl({}, home), 'http://localhost:3100/mcp');
    assert.equal(brainaiUrl({ CLAUDE_CONFIG_DIR: 'relative/dir' }, home), 'http://localhost:3100/mcp');
  } finally {
    for (const d of [dir, none, broken, missing, home]) rmSync(d, { recursive: true, force: true });
  }
});

test('brainaiUrl copes with a BOM and returns the URL in its normal form', () => {
  const home = mkdtempSync(join(tmpdir(), 'hook-home-'));
  const dir = withConfig(null, '\uFEFF' + JSON.stringify({ mcpServers: { brainai: { type: 'http', url: 'HTTP://LOCALHOST:3100/mcp' } } }));
  try {
    assert.equal(brainaiUrl({ CLAUDE_CONFIG_DIR: dir }, home), 'http://localhost:3100/mcp');
  } finally {
    for (const d of [dir, home]) rmSync(d, { recursive: true, force: true });
  }
});

test('brainaiUrl only takes an address on this computer, so the hook never calls out of it', () => {
  const home = mkdtempSync(join(tmpdir(), 'hook-home-'));
  const urlFor = (url: string) => {
    const dir = withConfig(null, JSON.stringify({ mcpServers: { brainai: { type: 'http', url } } }));
    try { return brainaiUrl({ CLAUDE_CONFIG_DIR: dir }, home); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  try {
    assert.equal(urlFor('http://127.0.0.1:3100/mcp'), 'http://127.0.0.1:3100/mcp');
    assert.equal(urlFor('http://[::1]:3100/mcp'), 'http://[::1]:3100/mcp');
    assert.equal(urlFor('https://brain.example.test/mcp'), null);
    assert.equal(urlFor('http://brain.example.test/mcp'), null);
    assert.equal(urlFor('http://192.0.2.10:3100/mcp'), null);
    assert.equal(urlFor('https://localhost:3100/mcp'), null);
    assert.equal(urlFor('http://localhost@evil.test/mcp'), null);
    assert.equal(urlFor('http://localhost.evil.test/mcp'), null);
    assert.equal(urlFor('http://localhost./mcp'), null);
    assert.equal(urlFor('http://user:secret@localhost:3100/mcp?token=abc#x'), 'http://localhost:3100/mcp', 'no user name, password, query or fragment');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('probeBrainai: any HTTP status is up; a closed port and a silent server are down', async () => {
  const answering = createServer((_req, res) => { res.statusCode = 401; res.end(); });
  const silent = createServer(() => { /* never answers */ });
  await new Promise<void>((r) => answering.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  const closed = createTcp();
  await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
  const closedPort = (closed.address() as { port: number }).port;
  await new Promise((r) => closed.close(r));
  try {
    assert.equal(await probeBrainai(`http://127.0.0.1:${(answering.address() as { port: number }).port}/mcp`, 1500), true);
    assert.equal(await probeBrainai(`http://127.0.0.1:${closedPort}/mcp`, 1500), false);
    const t = Date.now();
    assert.equal(await probeBrainai(`http://127.0.0.1:${(silent.address() as { port: number }).port}/mcp`, 300), false);
    assert.ok(Date.now() - t < 1500);
  } finally {
    answering.closeAllConnections(); silent.closeAllConnections();
    answering.close(); silent.close();
  }
});

test('downNote says what to tell the owner', () => {
  const note = downNote('http://localhost:3100/mcp');
  assert.match(note, /BrainAI did not answer at http:\/\/localhost:3100\/mcp when this session started/);
  assert.match(note, /run \/mcp, choose brainai and pick Reconnect/);
});

test('the hook run as a script: normal output when up or unconfigured, plus a note and systemMessage when down', async () => {
  const script = join(process.cwd(), 'src', 'hooks', 'memoryStart.ts');
  const run = (config: string) => new Promise<{ out: any; ms: number }>((resolve, reject) => {
    const t = Date.now();
    const child = execFile(process.execPath, ['--import', 'tsx', script], { env: { ...process.env, CLAUDE_CONFIG_DIR: config }, encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve({ out: JSON.parse(stdout), ms: Date.now() - t })));
    child.stdin!.end(JSON.stringify({ cwd: tmpdir(), source: 'startup' }));
  });
  const answering = createServer((_req, res) => { res.statusCode = 401; res.end(); });
  await new Promise<void>((r) => answering.listen(0, '127.0.0.1', r));
  const closed = createTcp();
  await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
  const closedPort = (closed.address() as { port: number }).port;
  await new Promise((r) => closed.close(r));
  const dirs = [
    withConfig({}),
    withConfig({ brainai: { type: 'http', url: `http://127.0.0.1:${(answering.address() as { port: number }).port}/mcp` } }),
    withConfig({ brainai: { type: 'http', url: `http://127.0.0.1:${closedPort}/mcp` } }),
  ];
  try {
    const none = await run(dirs[0]!);
    const up = await run(dirs[1]!);
    const down = await run(dirs[2]!);
    for (const r of [none, up]) {
      assert.equal(r.out.systemMessage, undefined);
      assert.doesNotMatch(r.out.hookSpecificOutput.additionalContext, /did not answer/);
    }
    assert.match(down.out.hookSpecificOutput.additionalContext, /load_profile/);
    assert.match(down.out.hookSpecificOutput.additionalContext, /BrainAI did not answer at http:\/\/127\.0\.0\.1:\d+\/mcp/);
    assert.equal(down.out.systemMessage, 'BrainAI isn\'t answering yet. When it\'s running, type /mcp, choose brainai and pick Reconnect.');
  } finally {
    answering.closeAllConnections(); answering.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
});

test('a slow git does not make a running BrainAI look down, and the hook stays within about 2 s', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'hook-fakegit-'));
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nexec sleep 1.7\n', { mode: 0o755 });
  const answering = createServer((_req, res) => { res.statusCode = 401; res.end(); });
  await new Promise<void>((r) => answering.listen(0, '127.0.0.1', r));
  const dir = withConfig({ brainai: { type: 'http', url: `http://127.0.0.1:${(answering.address() as { port: number }).port}/mcp` } });
  try {
    const t = Date.now();
    const out = await new Promise<any>((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', join(process.cwd(), 'src', 'hooks', 'memoryStart.ts')], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout))));
      child.stdin!.end(JSON.stringify({ cwd: tmpdir(), source: 'startup' }));
    });
    assert.ok(Date.now() - t < 4000, `took ${Date.now() - t} ms`);
    assert.equal(out.systemMessage, undefined);
    assert.match(out.hookSpecificOutput.additionalContext, /load_profile/);
  } finally {
    answering.closeAllConnections(); answering.close();
    rmSync(dir, { recursive: true, force: true }); rmSync(bin, { recursive: true, force: true });
  }
});

test('probeBrainai reaches localhost without a name lookup or a proxy from the environment', async () => {
  const answering = createServer((_req, res) => { res.statusCode = 401; res.end(); });
  await new Promise<void>((r) => answering.listen(0, '127.0.0.1', r));
  let proxied = 0;
  const proxy = createServer((_req, res) => { proxied++; res.statusCode = 200; res.end(); });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const closed = createTcp();
  await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
  const closedPort = (closed.address() as { port: number }).port;
  await new Promise((r) => closed.close(r));
  const dir = withConfig({ brainai: { type: 'http', url: `http://localhost:${closedPort}/mcp` } });
  try {
    assert.equal(await probeBrainai(`http://localhost:${(answering.address() as { port: number }).port}/mcp`, 1500), true);
    const env = { ...process.env, CLAUDE_CONFIG_DIR: dir, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`, http_proxy: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`, NO_PROXY: '', no_proxy: '' };
    const out = await new Promise<any>((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', join(process.cwd(), 'src', 'hooks', 'memoryStart.ts')], { env, encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout))));
      child.stdin!.end(JSON.stringify({ cwd: tmpdir(), source: 'startup' }));
    });
    assert.equal(proxied, 0, 'the proxy got the check');
    assert.ok(out.systemMessage, 'a closed port behind a proxy is still down');
  } finally {
    answering.closeAllConnections(); proxy.closeAllConnections();
    answering.close(); proxy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
