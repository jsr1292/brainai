import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createServer as createTcp } from 'node:net';
import { brainaiUrl, downNote, probeBrainai, projectNameFor, repoRoot, startContext } from './memoryStart.js';
import { readToolUses, saveNudge, workThreshold, WORK_THRESHOLD, NUDGE, compactNote, COMPACT_NOTE, isReadOnlyBash, type ToolUse } from './memorySave.js';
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

const entry = (...uses: (string | ToolUse)[]) => JSON.stringify({
  type: 'assistant',
  message: { content: uses.map((u) => (typeof u === 'string' ? { type: 'tool_use', name: u, input: {} } : { type: 'tool_use', name: u.name, input: u.command === undefined ? {} : { command: u.command } })) },
});
const tool = (name: string, command?: string): ToolUse => (command === undefined ? { name } : { name, command });

test('tool uses are read from the transcript in order, skipping lines it does not understand', () => {
  const transcript = [
    entry('Read', 'Edit', tool('Bash', 'git status')),
    'not json',
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    entry('mcp__memory__remember'),
  ].join('\n');
  assert.deepEqual(readToolUses(transcript), [
    { name: 'Read' },
    { name: 'Edit' },
    { name: 'Bash', command: 'git status' },
    { name: 'mcp__memory__remember' },
  ]);
});

test('after a stretch of work with no save, the stop is blocked once with a reminder', () => {
  const work = Array.from({ length: WORK_THRESHOLD }, () => tool('Edit'));
  const r = saveNudge({ tools: [tool('mcp__memory__load_profile'), ...work], stopHookActive: false, nudgedAt: 0 });
  assert.equal(r.block, true);
  assert.equal(r.reason, NUDGE);
  assert.match(r.reason!, /remember/);
  assert.match(r.reason!, /harvest-session/);
  assert.equal(r.nudgedAt, WORK_THRESHOLD + 1);

  assert.equal(saveNudge({ tools: [tool('mcp__memory__load_profile'), ...work], stopHookActive: false, nudgedAt: r.nudgedAt }).block, false);
  assert.equal(saveNudge({ tools: [...work], stopHookActive: true, nudgedAt: 0 }).block, false);
});

test('no reminder when the work is small or was followed by a save', () => {
  assert.equal(saveNudge({ tools: Array.from({ length: WORK_THRESHOLD - 1 }, () => tool('Bash')), stopHookActive: false, nudgedAt: 0 }).block, false);
  const saved = [...Array.from({ length: WORK_THRESHOLD }, () => tool('Write')), tool('mcp__memory__update_memory'), tool('Edit')];
  assert.equal(saveNudge({ tools: saved, stopHookActive: false, nudgedAt: 0 }).block, false);
  const reads = Array.from({ length: WORK_THRESHOLD * 2 }, () => tool('Read'));
  assert.equal(saveNudge({ tools: reads, stopHookActive: false, nudgedAt: 0 }).block, false);
});

test('read-only Bash calls do not trigger a reminder, while write commands and mixed calls do', () => {
  const readOnlyCommands = [
    'ls -la',
    'cat package.json',
    'head -n 20 src/index.ts',
    'tail -f logs.txt',
    'wc -l src/*.ts',
    'grep "foo > bar" src/index.ts',
    'rg TODO src/',
    'pwd',
    'echo hello',
    'which node',
    'stat package.json',
    'file package.json',
    'du -sh .',
    'df -h',
    'date',
    'date -u +%Y-%m-%d',
    'date -R',
    'date -r package.json',
    'jq .version package.json',
    'sed -n "1,20p" package.json',
    'sed -n "12p" package.json',
    'sed -n "$p" package.json',
    'sed -n "12,$p" package.json',
    'sed -n "/version/p" package.json',
    'sed -nE "/foo\\/bar/p" package.json',
    'find . -name "*.ts"',
    'git status',
    'git diff --stat',
    'git log -n 5',
    'git show HEAD',
    'git rev-parse --show-toplevel',
    'git ls-files',
    'git worktree list',
    'git branch',
    'git branch --show-current',
    'git branch -a -v',
    'git branch -vv --list',
    'cd /tmp/repo && LC_ALL=C git status && git diff | head -n 10',
    'git status\ngit log -1',
    'ls missing 2>/dev/null',
    'ls missing 2> /dev/null',
    'git log --oneline -3 2>&1 | head',
    'git branch 2>/dev/null',
    'rg foo >/dev/null',
    'rg foo > /dev/null',
    'rg foo 1>/dev/null',
    'rg foo >>/dev/null',
    'rg foo >> /dev/null',
    'grep -q x f &>/dev/null',
    'grep -q x f &> /dev/null',
    'ls 1>&2',
    'ls >&2',
  ];
  for (const cmd of readOnlyCommands) assert.equal(isReadOnlyBash(cmd), true, `expected read-only: ${cmd}`);

  const writeCommands = [
    'git branch -D x',
    'git branch new-branch',
    "echo $'a\\'' ; rm -rf x #'",
    "echo $'\\'' > out.txt #'",
    'echo $"hello"',
    'sed -i "s/a/b/" file.txt',
    'sed -n -i "s/a/b/" file.txt',
    "sed -n -I '' '1d' file.txt",
    'sed -n --in-place "1,5p" file.txt',
    'sed -n --in "1,5p" file.txt',
    'sed -n "w out.txt" in.txt',
    'sed -n "s/a/b/w file" in.txt',
    'sed -n "1e touch x" in.txt',
    'sed -n "/foo/w out" in.txt',
    'sed -n "/foo/e" in.txt',
    'sed -n "/foo/p;w out" in.txt',
    'sed -n "/foo/{w out}" in.txt',
    'sed -n -f script.sed in.txt',
    'sed -n --file=script.sed in.txt',
    'sed -n "1,20p" -i file.txt',
    'sed "s/a/b/" file.txt',
    "GIT_EXTERNAL_DIFF='touch ext' git diff",
    'FOO=bar ls',
    'rg --pre ./run.sh foo src/',
    'rg --pre=./run.sh foo src/',
    'file -C',
    'file -kC foo',
    'file --compile',
    'date -s "2026-01-01"',
    'date --set="2026-01-01"',
    'date 12032200',
    'find . -delete',
    'find . -exec rm {} +',
    'find . -execdir rm {} +',
    'find . -ok rm {} \\;',
    'ls > out.txt',
    'echo x 2>err.log',
    'cat a &>log',
    'ls >| /dev/null',
    'ls >&3',
    'ls 3>/dev/null',
    'ls >/dev/null2',
    'echo hi >> out.txt',
    'cat a | tee b',
    'git worktree add ../wt',
    'npm test',
    'echo $(touch pwn)',
    'grep "unclosed',
  ];
  for (const cmd of writeCommands) assert.equal(isReadOnlyBash(cmd), false, `expected work: ${cmd}`);

  // 15 read-only Bash calls do not trigger.
  const onlyReads = readOnlyCommands.slice(0, 15).map((cmd) => tool('Bash', cmd));
  assert.equal(saveNudge({ tools: onlyReads, stopHookActive: false, nudgedAt: 0 }).block, false);

  // 12 mixed calls with writes (Edit + non-read-only Bash) do trigger.
  const mixed = [
    ...Array.from({ length: 6 }, () => tool('Edit')),
    tool('Bash', 'git branch -D x'),
    tool('Bash', 'sed -i "s/a/b/" f'),
    tool('Bash', 'find . -delete'),
    tool('Bash', 'ls > out.txt'),
    tool('Bash', 'cat a | tee b'),
    tool('Bash', 'npm test'),
  ];
  assert.equal(mixed.length, WORK_THRESHOLD);
  assert.equal(saveNudge({ tools: mixed, stopHookActive: false, nudgedAt: 0 }).block, true);
});

test('writing or editing a page resets the save reminder in both hooks', () => {
  const work = Array.from({ length: WORK_THRESHOLD }, () => tool('Edit'));
  for (const pageTool of ['mcp__brainai__write_page', 'mcp__brainai__edit_page_section']) {
    assert.equal(saveNudge({ tools: [...work, tool(pageTool), tool('Edit')], stopHookActive: false, nudgedAt: 0 }).block, false);
    assert.equal(compactNote([tool('Edit'), tool('Edit'), tool('Write'), tool(pageTool)]), '');
    assert.equal(codexCursor.handle('codex', { hook_event_name: 'PostToolUse', tool_name: pageTool }, WORK_THRESHOLD).work, 0);
  }
});

test('PreCompact: a note for the summary only after some unsaved work, and a save resets it', () => {
  assert.equal(compactNote([tool('Edit'), tool('Edit'), tool('Bash')]), COMPACT_NOTE);
  assert.match(COMPACT_NOTE, new RegExp(NUDGE.slice(0, 40)));
  assert.equal(compactNote([tool('Edit'), tool('Edit')]), '');
  assert.equal(compactNote([tool('Edit'), tool('Edit'), tool('Bash', 'git status')]), '');
  assert.equal(compactNote([tool('Edit'), tool('Edit'), tool('Bash'), tool('mcp__brainai__suggest_memories')]), '');
  assert.equal(compactNote([tool('Read'), tool('Read'), tool('Read'), tool('Read')]), '');
});

test('the PreCompact hook script prints the note for the summary and nothing when little was done', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memhook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (tools: string[]) => {
    const transcript = join(dir, 't.jsonl');
    writeFileSync(transcript, tools.map((n) => entry(n)).join('\n'));
    return execFileSync('node', ['--import', 'tsx', join(import.meta.dirname, 'memorySave.ts')], {
      input: JSON.stringify({ hook_event_name: 'PreCompact', transcript_path: transcript, trigger: 'auto' }), encoding: 'utf8', env: { ...process.env, HOME: dir, BRAINAI_SAVE_THRESHOLD: '' },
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
  const send = (payload: object) => execFileSync('node', ['--import', 'tsx', join(import.meta.dirname, 'memoryNudge.ts'), 'cursor'], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, HOME: home, BRAINAI_SAVE_THRESHOLD: '' } });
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

test('BRAINAI_SAVE_THRESHOLD: a whole number of 1 or more overrides the default, anything else falls back to it', () => {
  const key = 'BRAINAI_SAVE_THRESHOLD';
  for (const parse of [workThreshold, codexCursor.workThreshold]) {
    assert.equal(parse({}), 12);
    assert.equal(parse({ [key]: '40' }), 40);
    assert.equal(parse({ [key]: ' 7 ' }), 7);
    assert.equal(parse({ [key]: '1' }), 1);
    for (const bad of ['', '  ', '0', '-3', 'abc', '2.5', '1e2', '+5', '12abc', '0x10', '99999999999999999999']) assert.equal(parse({ [key]: bad }), 12, `"${bad}"`);
  }
});

test('saveNudge with a threshold of 40 does not block at 39 work items and blocks at 40', () => {
  const work = (n: number) => Array.from({ length: n }, () => tool('Edit'));
  assert.equal(saveNudge({ tools: work(39), stopHookActive: false, nudgedAt: 0 }, 40).block, false);
  assert.equal(saveNudge({ tools: work(40), stopHookActive: false, nudgedAt: 0 }, 40).block, true);
  assert.equal(saveNudge({ tools: work(12), stopHookActive: false, nudgedAt: 0 }).block, true);
});

test('Codex and Cursor with a threshold of 40 stop quietly at 39 and ask at 40', () => {
  for (const t of ['codex', 'cursor'] as const) {
    assert.equal(codexCursor.handle(t, { hook_event_name: 'Stop' }, 39, 40).out, null);
    assert.notEqual(codexCursor.handle(t, { hook_event_name: 'Stop' }, 40, 40).out, null);
    assert.notEqual(codexCursor.handle(t, { hook_event_name: 'Stop' }, 12).out, null);
  }
});

test('the hook scripts read BRAINAI_SAVE_THRESHOLD from their environment', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'memthr-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const transcript = join(home, 't.jsonl');
  writeFileSync(transcript, Array.from({ length: 20 }, () => entry('Edit')).join('\n'));
  const save = (thr: string, sid: string) => execFileSync('node', ['--import', 'tsx', join(import.meta.dirname, 'memorySave.ts')], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: sid, transcript_path: transcript }), encoding: 'utf8', env: { ...process.env, HOME: home, BRAINAI_SAVE_THRESHOLD: thr },
  });
  assert.equal(save('40', 'a'), '');
  assert.match(save('15', 'b'), /block/);
  const send = (thr: string, payload: object) => execFileSync('node', ['--import', 'tsx', join(import.meta.dirname, 'memoryNudge.ts'), 'cursor'], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, HOME: home, BRAINAI_SAVE_THRESHOLD: thr } });
  for (let i = 0; i < 15; i++) send('40', { hook_event_name: 'postToolUse', conversation_id: 'c', tool_name: 'Shell' });
  assert.equal(send('40', { hook_event_name: 'stop', conversation_id: 'c' }), '');
  assert.match(send('15', { hook_event_name: 'stop', conversation_id: 'c' }), /followup_message/);
});
