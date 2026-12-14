import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { formatComparison, formatRun } from '../bench/recall/format.js';
import { primeBenchmark, runBenchmark, type RunOptions } from '../bench/recall/run.js';
import { PAIR_SCHEMA, workloadNames, type Workload } from '../bench/recall/types.js';

const usage = [
  'npm run bench:recall -- run [--quick] [--models real|fake] [--facts N] [--seed N] [--label NAME]',
  'npm run bench:recall -- compare BASE.json CANDIDATE.json [--target WORKLOAD] [--rss-limit-mb N] [--allow-threads-differ]',
  'npm run bench:recall -- compare PAIR.json [--target WORKLOAD] [--rss-limit-mb N] [--allow-threads-differ]',
  'npm run bench:recall -- pair (--base-ref REF | --base-dir DIR) [--candidate-dir DIR] [--rounds N] [--child-timeout-min N] [--target WORKLOAD] [--rss-limit-mb N] [--allow-threads-differ] [--quick] [--models real|fake] [--facts N] [--seed N] [--label NAME]',
  'pair defaults to 4 rounds and a timeout of 45 minutes per child',
  `WORKLOAD is one of ${workloadNames.join(', ')} (default unique)`,
].join('\n');

const runFlags = {
  quick: { type: 'boolean' }, models: { type: 'string' }, facts: { type: 'string' }, seed: { type: 'string' }, label: { type: 'string' },
} as const;
const compareFlags = { target: { type: 'string' }, 'rss-limit-mb': { type: 'string' }, 'allow-threads-differ': { type: 'boolean' } } as const;

function integer(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) throw new Error(`Invalid --${flag}: ${value}`);
  return parsed;
}

function runOptions(values: { quick?: boolean; models?: string; facts?: string; seed?: string; label?: string }) {
  const { quick, models, facts, seed, label } = values;
  if (models !== undefined && models !== 'real' && models !== 'fake') throw new Error('Expected --models real or fake');
  return { quick, models, facts: integer(facts, 'facts'), seed: integer(seed, 'seed'), label } satisfies RunOptions;
}

function compareOptions(values: { target?: string; 'rss-limit-mb'?: string; 'allow-threads-differ'?: boolean }) {
  const target = values.target as Workload | undefined;
  if (target !== undefined && !workloadNames.includes(target)) throw new Error(`Invalid --target: ${target}`);
  const rssLimitMb = integer(values['rss-limit-mb'], 'rss-limit-mb');
  if (rssLimitMb === 0) throw new Error('--rss-limit-mb must be positive');
  return { target, rssLimitMb, allowThreadsDiffer: values['allow-threads-differ'] };
}

function watchParent(parentPid: number) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) throw new Error('Invalid paired parent PID');
  const check = () => {
    try {
      process.kill(parentPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      process.exit(1);
    }
  };
  check();
  setInterval(check, 3000).unref();
}

async function main([command, ...args]: string[]) {
  if (command === undefined || command === '--help' || args.includes('--help')) {
    console.log(usage);
    return 0;
  }
  if (command === 'run') {
    const { values } = parseArgs({ args, options: { ...runFlags, 'pair-context': { type: 'string' } } });
    const paired = values['pair-context'] ? JSON.parse(values['pair-context']) as RunOptions & { prime?: boolean; parentPid?: number } : {};
    if (paired.parentPid !== undefined) watchParent(paired.parentPid);
    const options = { ...runOptions(values), ...paired, modelDir: process.env.MODEL_DIR, embedModel: process.env.EMBED_MODEL };
    if (paired.prime) {
      const { hits, misses, verified } = await primeBenchmark(options);
      console.log(`Passage cache primed (${hits} hits, ${misses} misses, ${verified} cached vectors verified)`);
      return 0;
    }
    const result = await runBenchmark({
      ...options,
      onError: (id, error) => console.error(`${id}`, error),
    });
    console.log(formatRun(result.report));
    console.log(result.path);
    return result.exitCode;
  }
  if (command === 'compare') {
    const { values, positionals } = parseArgs({ args, options: compareFlags, allowPositionals: true });
    const options = compareOptions(values);
    const { compare, compareRounds } = await import('../bench/recall/compare.js');
    const read = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));
    let result;
    if (positionals.length === 2) result = compare(read(positionals[0]), read(positionals[1]), options);
    else if (positionals.length === 1) {
      const pair = read(positionals[0]) as { schema?: unknown; rounds?: Parameters<typeof compareRounds>[0]; verdict?: { target?: Workload } } | null;
      if (pair?.schema !== PAIR_SCHEMA || !Array.isArray(pair.rounds)) throw new Error('incompatible: expected a paired report');
      const target = options.target ?? pair.verdict?.target;
      if (target && !workloadNames.includes(target)) throw new Error('incompatible: invalid paired target');
      result = compareRounds(pair.rounds, { ...options, target });
    } else throw new Error(usage);
    console.log(formatComparison(result));
    return result.exitCode;
  }
  if (command === 'pair') {
    const { values } = parseArgs({ args, options: {
      ...runFlags, ...compareFlags, rounds: { type: 'string' }, 'base-ref': { type: 'string' },
      'base-dir': { type: 'string' }, 'candidate-dir': { type: 'string' }, 'child-timeout-min': { type: 'string' },
    } });
    const { pairBenchmark } = await import('../bench/recall/pair.js');
    const result = await pairBenchmark({
      ...runOptions(values), ...compareOptions(values), signal: termination.signal,
      baseRef: values['base-ref'], baseDir: values['base-dir'], candidateDir: values['candidate-dir'],
      rounds: integer(values.rounds, 'rounds'),
      childTimeoutMin: values['child-timeout-min'] === undefined ? undefined : Number(values['child-timeout-min']),
    });
    console.log(formatComparison(result.report.verdict));
    console.log(result.path);
    return result.report.verdict.exitCode;
  }
  throw new Error(`Unknown command: ${command}\n${usage}`);
}

const termination = new AbortController();
let signalExit: number | undefined;
function onSignal(signal: 'SIGHUP' | 'SIGINT' | 'SIGTERM') {
  signalExit ??= { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }[signal];
  // A run has a synchronous exit hook. A pair first waits for its child and then removes the checkout.
  if (process.argv[2] !== 'pair') process.exit(signalExit);
  termination.abort(new Error(signal));
}
process.on('SIGHUP', () => onSignal('SIGHUP'));
process.on('SIGINT', () => onSignal('SIGINT'));
process.on('SIGTERM', () => onSignal('SIGTERM'));
try {
  const exitCode = await main(process.argv.slice(2));
  process.exitCode = signalExit ?? exitCode;
} catch (error) {
  console.error(error);
  process.exitCode = signalExit ?? 2;
}
