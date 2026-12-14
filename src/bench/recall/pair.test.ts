import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { pairBenchmark, type ChildRun } from './pair.js';
import { sampleReport } from './reportSample.js';

const originalCwd = process.cwd();
const repo = mkdtempSync(join(tmpdir(), 'recall-pair-repo-'));
before(() => {
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
  mkdirSync(join(repo, 'src/bench/recall'), { recursive: true });
  mkdirSync(join(repo, 'src/scripts'), { recursive: true });
  mkdirSync(join(repo, 'node_modules'));
  for (const file of ['package.json', 'tsconfig.json', 'package-lock.json']) writeFileSync(join(repo, file), '{}');
  writeFileSync(join(repo, 'src/scripts/benchRecall.ts'), '');
  writeFileSync(join(repo, 'src/app.ts'), 'original');
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture');
  process.chdir(repo);
});
after(() => {
  process.chdir(originalCwd);
  rmSync(repo, { recursive: true, force: true });
});

test('pair alternates child runs, shares cache and scrubs environment', async (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'recall-pair-test-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const childRuns: ChildRun[] = [];
  const result = await pairBenchmark({
    baseDir: '.', resultsDir, label: 'stubbed',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATA_DIR: '/must-not-passthrough', API_KEY: 'test-secret' },
    runChild: async (child) => { childRuns.push(child); return sampleReport(); },
  });
  assert.deepEqual(childRuns.filter((c) => c.prime).map((c) => c.side), ['base']);
  assert.ok(childRuns[0].prime);
  assert.deepEqual(childRuns.filter((c) => !c.prime).map((c) => c.side), ['base', 'candidate', 'candidate', 'base', 'base', 'candidate', 'candidate', 'base']);
  assert.ok(childRuns.every((c) => !('DATA_DIR' in c.env) && !('API_KEY' in c.env) && c.env.TZ === 'UTC'));
  assert.equal(new Set(childRuns.map((c) => c.cacheDir)).size, 1);
  assert.equal(result.report.verdict.exitCode, 0);
  assert.ok(existsSync(result.path));
});

test('pair reports the decision and failing round when a child report is incompatible', async (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'recall-pair-incompatible-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  await assert.rejects(pairBenchmark({
    baseDir: '.', resultsDir, label: 'incompatible', rounds: 1,
    runChild: async ({ side }) => side === 'base' ? sampleReport() : {},
  }), /Recall comparison reject \(target unique\)\n  round 1 incompatible report Invalid report field schema/);
});

test('temporary detached worktrees are removed on success, failed child and termination', async (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'recall-pair-cleanup-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const list = () => execFileSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  const stale = join(resultsDir, 'stale');
  execFileSync('git', ['config', 'gc.worktreePruneExpire', 'now']);
  execFileSync('git', ['worktree', 'add', '--detach', stale, 'HEAD']);
  rmSync(stale, { recursive: true });
  const original = list();
  for (const mode of ['success', 'failure', 'signal']) {
    const controller = new AbortController();
    let worktree = '';
    const paired = pairBenchmark({
      baseRef: 'HEAD', resultsDir, label: mode, rounds: 1, signal: controller.signal,
      runChild: async (child) => {
        if (child.side === 'base' && !child.prime) {
          worktree = child.cwd;
          const fromRepo = relative(process.cwd(), worktree);
          assert.ok(fromRepo.startsWith('..') || isAbsolute(fromRepo));
          assert.ok(list().includes('detached'));
          assert.ok(existsSync(join(worktree, 'src/scripts/benchRecall.ts')));
          assert.ok(existsSync(join(worktree, 'node_modules')));
          if (mode === 'failure') throw new Error('injected child failure');
          if (mode === 'signal') controller.abort(new Error('SIGTERM'));
        }
        return sampleReport();
      },
    });
    if (mode === 'success') await paired;
    else await assert.rejects(paired, mode === 'failure' ? /injected child failure/ : /SIGTERM/);
    assert.ok(worktree && !existsSync(worktree));
    assert.equal(list(), original);
  }
});

test('pair snapshots the candidate and resolves both sides against its dependencies', async (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'recall-pair-snapshot-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const source = join(repo, 'src/app.ts');
  t.after(() => writeFileSync(source, 'original'));
  await pairBenchmark({
    baseRef: 'HEAD', resultsDir, rounds: 2,
    runChild: async ({ cwd, side }) => {
      assert.notEqual(cwd, process.cwd());
      assert.equal(readFileSync(join(cwd, 'src/app.ts'), 'utf8'), 'original');
      assert.equal(realpathSync(join(cwd, 'node_modules')), realpathSync(join(repo, 'node_modules')));
      if (side === 'base') writeFileSync(source, 'edited during pair');
      return sampleReport();
    },
  });
});

test('pair refuses mismatched lockfiles before running a child', async (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'recall-pair-lock-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const lock = join(repo, 'package-lock.json');
  writeFileSync(lock, '{"changed":true}');
  t.after(() => writeFileSync(lock, '{}'));
  await assert.rejects(pairBenchmark({
    baseRef: 'HEAD', resultsDir, rounds: 1,
    runChild: async () => { throw new Error('unexpected child'); },
  }), /incompatible.*dependency change/);
});

test('a child timeout terminates the child and removes the isolated worktree', async (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'recall-pair-timeout-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const script = join(repo, 'src/scripts/benchRecall.ts');
  writeFileSync(script, 'process.exitCode = 7;');
  t.after(() => writeFileSync(script, ''));
  const tsx = join(repo, 'node_modules/tsx');
  symlinkSync(join(originalCwd, 'node_modules/tsx'), tsx, 'dir');
  t.after(() => rmSync(tsx));
  const list = () => execFileSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  const original = list();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pair = pairBenchmark({ baseRef: 'HEAD', resultsDir, rounds: 1, childTimeoutMin: 1 });
  t.mock.timers.tick(60_000);
  await assert.rejects(pair, /base priming child timed out after 1 minute/);
  assert.equal(list(), original);
});

test('a paired CLI handles SIGHUP and cleans up its running child and worktree', async (t) => {
  const script = join(repo, 'src/scripts/benchRecall.ts');
  writeFileSync(script, 'console.log("child-ready"); setTimeout(() => {}, 4000);');
  t.after(() => writeFileSync(script, ''));
  const tsx = join(repo, 'node_modules/tsx');
  symlinkSync(join(originalCwd, 'node_modules/tsx'), tsx, 'dir');
  t.after(() => rmSync(tsx));
  const list = () => execFileSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  const original = list();
  const proc = spawn(process.execPath, ['--import', 'tsx', join(originalCwd, 'src/scripts/benchRecall.ts'),
    'pair', '--base-ref', 'HEAD', '--rounds', '1'], { cwd: repo });
  const closed = once(proc, 'close');
  proc.stdout.on('data', (data) => {
    if (data.toString().includes('child-ready')) proc.kill('SIGHUP');
  });
  assert.deepEqual(await closed, [129, null]);
  assert.equal(list(), original);
});

test('run child exits if its advertised parent is already gone', async () => {
  const proc = spawn(process.execPath, ['--import', 'tsx', 'src/scripts/benchRecall.ts', 'run', '--pair-context',
    JSON.stringify({ parentPid: 2147483647, models: 'fake', facts: 1 })], { cwd: originalCwd });
  const closed = once(proc, 'close');
  assert.deepEqual(await closed, [1, null]);
});

test('pair forwards the thread mismatch override to comparison', async (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'recall-pair-threads-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const result = await pairBenchmark({
    baseDir: '.', resultsDir, rounds: 1, allowThreadsDiffer: true,
    runChild: async ({ side }) => {
      const report = sampleReport();
      if (side === 'candidate') report.threads.modelThreads = 1;
      return report;
    },
  });
  assert.deepEqual(result.report.verdict.warnings.map((w) => w.code), ['threads-differ']);
});
