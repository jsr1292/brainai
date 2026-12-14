import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CompareOptions, Comparison } from './compare.js';
import { formatComparison } from './format.js';
import { DEFAULT_RESULTS, gitRevision, lockHash, reportPath, writeReport, type RunOptions } from './run.js';
import { PAIR_SCHEMA, type PairReport } from './types.js';

type Side = 'base' | 'candidate';
type Order = PairReport['rounds'][number]['order'];

export interface ChildRun {
  side: Side;
  prime?: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
  options: RunOptions;
  cacheDir: string;
  signal?: AbortSignal;
  timeoutMs: number;
}

interface PairOptions extends CompareOptions, Pick<RunOptions, 'quick' | 'models' | 'facts' | 'seed' | 'label' | 'resultsDir'> {
  baseRef?: string;
  baseDir?: string;
  candidateDir?: string;
  rounds?: number;
  childTimeoutMin?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runChild?: (child: ChildRun) => Promise<unknown>;
}

async function spawnRun(child: ChildRun) {
  const { cwd, env, options, prime, signal, timeoutMs } = child;
  const path = reportPath(options.resultsDir!, options.label!);
  // An old report must never satisfy a child that exited before writing one.
  rmSync(path, { force: true });
  await new Promise<void>((complete, reject) => {
    signal?.throwIfAborted();
    const proc = spawn(process.execPath, [
      '--import', 'tsx', 'src/scripts/benchRecall.ts', 'run', '--pair-context', JSON.stringify({ ...options, prime, parentPid: process.pid }),
    ], { cwd, env, stdio: ['ignore', 'inherit', 'inherit'] });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped: Error | undefined;
    let spawnError: Error | undefined;
    const stop = (reason: Error) => {
      if (stopped) return;
      stopped = reason;
      proc.kill('SIGTERM');
      killTimer = setTimeout(() => proc.kill('SIGKILL'), 5000);
      killTimer.unref();
    };
    const abort = () => stop(signal?.reason ?? new Error('Parent interrupted'));
    const label = `${child.side} ${prime ? 'priming' : 'timed'} child`;
    const timeout = setTimeout(() => stop(new Error(`${label} timed out after ${timeoutMs / 60_000} minute(s)`)), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    proc.once('error', (error) => { spawnError = error; });
    proc.once('close', (code, killedBy) => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (stopped ?? spawnError) reject(stopped ?? spawnError);
      else if (code === 0 || (!prime && code === 1 && existsSync(path))) complete();
      else reject(new Error(`${label} exited with ${killedBy ?? code}`));
    });
  });
  if (!prime) return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function copyHarness(root: string, deps: string, dest: string) {
  // Destinations are disposable worktree/overlay directories, never user checkouts.
  const source = 'src/bench/recall';
  const script = 'src/scripts/benchRecall.ts';
  rmSync(join(dest, source), { force: true, recursive: true });
  rmSync(join(dest, script), { force: true });
  mkdirSync(join(dest, 'src/scripts'), { recursive: true });
  cpSync(join(root, source), join(dest, source), { recursive: true });
  cpSync(join(root, script), join(dest, script));
  symlinkSync(deps, join(dest, 'node_modules'), 'dir');
}

function overlayCheckout(root: string, deps: string, source: string, destination: string) {
  mkdirSync(destination);
  for (const path of ['src', 'package.json', 'package-lock.json', 'tsconfig.json']) {
    cpSync(join(source, path), join(destination, path), { recursive: true, dereference: true });
  }
  copyHarness(root, deps, destination);
}

export async function pairBenchmark(opts: PairOptions): Promise<{ report: PairReport<Comparison>; path: string }> {
  if ((opts.baseRef === undefined) === (opts.baseDir === undefined)) throw new Error('Supply exactly one of --base-ref or --base-dir');
  const rounds = opts.rounds ?? 4;
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error('--rounds must be a positive integer');
  const timeoutMs = (opts.childTimeoutMin ?? 45) * 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1) {
    throw new Error('--child-timeout-min must specify a positive duration representable by a Node timer');
  }
  opts.signal?.throwIfAborted();
  const root = realpathSync(process.cwd());
  const harness = gitRevision(root);
  const target = opts.target ?? 'unique';
  const resultsDir = resolve(opts.resultsDir ?? DEFAULT_RESULTS);
  const path = reportPath(resultsDir, opts.label ?? `pair-${new Date().toISOString().replaceAll(':', '-')}`);
  const cacheDir = join(resultsDir, 'cache');
  const sourceEnv = opts.env ?? process.env;
  const env = {
    PATH: sourceEnv.PATH, HOME: sourceEnv.HOME, TZ: 'UTC',
    MODEL_DIR: resolve(sourceEnv.MODEL_DIR ?? join(root, 'models')), EMBED_MODEL: sourceEnv.EMBED_MODEL,
  };
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
  const runChild = opts.runChild ?? spawnRun;
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'brainai-recall-pair-'));
  const checkout = join(temp, 'base');
  let children: string | undefined;
  let worktreeAdded = false;
  const cleanup = () => {
    try {
      if (worktreeAdded) git('worktree', 'remove', '--force', checkout);
    } catch (error) {
      rmSync(checkout, { recursive: true, force: true });
      git('worktree', 'prune', '--expire', 'now');
      throw error;
    } finally {
      rmSync(temp, { recursive: true, force: true });
      if (children) rmSync(children, { recursive: true, force: true });
    }
  };
  try {
    const candidateSource = realpathSync(opts.candidateDir ?? root);
    const deps = realpathSync(join(candidateSource, 'node_modules'));
    let base: { cwd: string; revision: NonNullable<RunOptions['app']> };
    const prepareDir = (dir: string, side: Side) => {
      const source = realpathSync(dir);
      const revision = gitRevision(source);
      const cwd = join(temp, side);
      overlayCheckout(root, deps, source, cwd);
      return { cwd, revision };
    };
    if (opts.baseRef !== undefined) {
      const sha = git('rev-parse', '--verify', '--end-of-options', `${opts.baseRef}^{commit}`);
      git('worktree', 'add', '--detach', checkout, sha);
      worktreeAdded = true;
      base = { cwd: checkout, revision: { sha, dirty: false } };
      copyHarness(root, deps, checkout);
    } else {
      base = prepareDir(opts.baseDir!, 'base');
    }
    const candidate = prepareDir(candidateSource, 'candidate');
    if (lockHash(base.cwd) !== lockHash(candidate.cwd)) {
      throw new Error('incompatible: a dependency change cannot be compared by pair (package-lock.json differs)');
    }
    mkdirSync(resultsDir, { recursive: true });
    children = mkdtempSync(join(resultsDir, '.pair-'));
    const childOptions: RunOptions = {
      quick: opts.quick, models: opts.models, facts: opts.facts, seed: opts.seed,
      resultsDir: children, cacheDir, tempParent: temp, harness,
    };
    await runChild({
      side: 'base', prime: true, cwd: base.cwd, env, cacheDir, signal: opts.signal, timeoutMs,
      options: { ...childOptions, label: 'prime', app: base.revision },
    });
    const results: { order: Order; base: unknown; candidate: unknown }[] = [];
    for (let i = 0; i < rounds; i++) {
      const order: Order = i % 2 === 0 ? ['base', 'candidate'] : ['candidate', 'base'];
      const round = { order, base: undefined as unknown, candidate: undefined as unknown };
      for (const side of order) {
        opts.signal?.throwIfAborted();
        const { cwd, revision } = side === 'base' ? base : candidate;
        round[side] = await runChild({
          side, cwd, env, cacheDir, signal: opts.signal, timeoutMs,
          options: {
            ...childOptions, label: `${i + 1}-${side}`, app: revision,
          },
        });
        opts.signal?.throwIfAborted();
      }
      results.push(round);
    }
    const { compareRounds, readReport } = await import('./compare.js');
    const verdict = compareRounds(results, { target, rssLimitMb: opts.rssLimitMb, allowThreadsDiffer: opts.allowThreadsDiffer });
    if (verdict.exitCode === 2) throw new Error(formatComparison(verdict));
    const report: PairReport<Comparison> = {
      schema: PAIR_SCHEMA,
      rounds: results.map(({ order, base, candidate }) => ({ order, base: readReport(base), candidate: readReport(candidate) })),
      verdict,
    };
    writeReport(path, report);
    return { report, path };
  } finally {
    cleanup();
  }
}
