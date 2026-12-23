/**
 * The reranker (B3): a small local multilingual model that reads a question next to each candidate fact and scores how
 * well the fact answers it. Recall's search finds the candidates; this only reorders them. Measured on 2026-11-08 (the
 * owner's recall test: right fact first 59% → 75%; LoCoMo @1 36% → 53%) at about 0.4 s a search on an M4 Mac.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { AutoModelForSequenceClassification, AutoTokenizer, env } from '@huggingface/transformers';
import { busy, busyTick } from '../busyMarker.js';
import { modelSessionOptions } from './onnxOptions.js';

export interface Reranker {
  /** Per-model counters. Reset only between completed benchmark passes. */
  readonly batchCache?: Pick<ScoreCache, 'stats' | 'reset'>;
  /**
   * One score per text, higher = answers the query better. Some implementations watch a `signal`: the local
   * single-file queue (`oneAtATime`) stops before its next batch and rejects with the signal's reason (a batch already
   * inside the model finishes), and the online reranker and `withFallback` reject on an aborted one. Others ignore it
   * and resolve normally, so a caller that passes a signal must check it again after the call.
   */
  score(query: string, texts: string[], opts?: ScoreOptions): Promise<number[]>;
  /**
   * All of one recall's phrasings from ONE source: `online` says the scores are an online service's (its own scale, so
   * recall uses no rank prior and no weak-match note). Without it, recall scores each phrasing with `score`.
   */
  scoreMany?(queries: string[], texts: string[], opts?: ScoreOptions): Promise<{ scores: number[][]; online: boolean }>;
  /** True when the texts may go to an online service. The owner was told what: the question and about RERANK_POOL facts. */
  readonly online?: boolean;
  /** For an online one: the reranker on this computer behind it, for texts the owner was not told would leave it. */
  onDevice?(): Reranker | undefined;
}

/** The reranker to use for texts that must not leave this computer; undefined when there is none. */
export function onDevice(r: Reranker | undefined): Reranker | undefined {
  return r?.onDevice ? r.onDevice() : r?.online ? undefined : r;
}

/** Optional per-call settings of a reranker call. */
export interface ScoreOptions {
  signal?: AbortSignal;
}

/** cross-encoder/mmarco-mMiniLMv2-L12-H384-v1 (Apache-2.0), int8. */
export const RERANK_MODEL = 'cross-encoder/mmarco-mMiniLMv2-L12-H384-v1';
/** The repo's int8 file; its arm64, avx512 and avx512_vnni names hold the same bytes. */
export const RERANK_FILE = 'model_qint8_arm64';
/**
 * The bytes of every file it loads, as of revision 1427fd652930e4ba29e8149678df786c240d8825 (2025-04-15). Pinned by
 * hash, not by revision: transformers.js 4.3.1 looks for a pinned revision's tokenizer under the default revision, so
 * a pinned model never loads offline. npm run model refuses any other bytes.
 */
export const RERANK_FILES: Record<string, string> = {
  'config.json': 'cc2cfe51aa3fd759d21d21acf5dfd6994aa67a3c9210636d22e143699d336c77',
  'tokenizer.json': '62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626',
  'tokenizer_config.json': 'e7fbfbfa6347b4e414c1cee50d142e2c2f9a895dad68b068ae83a8b564c3837e',
  [`onnx/${RERANK_FILE}.onnx`]: '1825907d6c1a9001ff78124780bbde20a614a8c3df3b63409cf3c72c6fe5c8b4',
};
/** How many of the search's first matches recall reorders (it keeps its limit of them). */
export const RERANK_POOL = 20;
/**
 * Facts scored per model run. Memory grows with the batch (20 facts at the token cap took the server past its 1 GB
 * container limit on the mini PC, 2026-11-08); 5 at a time keeps it bounded at the same total time.
 */
export const RERANK_BATCH = 5;
/** Question plus fact, cut to this many tokens: 512 scored the same on both tests and took longer. */
export const RERANK_MAX_TOKENS = 256;
/**
 * Below this best score no fact matches the question closely (B6). Measured 2026-11-08: the owner's 72 test questions
 * scored at least -5.43 (5th lowest -3.22, median 2.19), 32 unrelated questions at most -0.57 (median -4.89). No
 * threshold separates them, so recall never hides results on it: below WEAK_SCORE it only says so (3 of the 72, 23 of
 * the 32).
 */
export const WEAK_SCORE = -4;

/**
 * The owner_said bonus (service.ts) when no search model's weight is passed, as in tests: Gemma's. The server and the
 * app use the active model's EmbeddingProfile.ownerSaidWeight (Gemma 1.6, E5 0.8) unless OWNER_SAID_WEIGHT is set.
 */
export const DEFAULT_OWNER_SAID_WEIGHT = 1.6;

/** The reranker's folder inside the model folder. */
export function rerankerDir(modelDir: string): string {
  return join(modelDir, RERANK_MODEL);
}

/** A file's SHA-256, read 1 MB at a time: the 119 MB model is never held in memory twice. */
export function sha256Of(path: string): string {
  return busy('checking a model file', () => sha256Raw(path));
}

function sha256Raw(path: string): string {
  const hash = createHash('sha256');
  const buf = Buffer.alloc(1 << 20);
  const fd = openSync(path, 'r');
  try {
    let sinceTick = 0;
    for (let n = readSync(fd, buf); n > 0; n = readSync(fd, buf)) {
      hash.update(buf.subarray(0, n));
      sinceTick += n;
      if (sinceTick >= 64 * 1024 * 1024) { sinceTick = 0; busyTick(); }
    }
  } finally { closeSync(fd); }
  return hash.digest('hex');
}

/** Throws unless every pinned file is there with exactly the pinned bytes. */
export function checkRerankerFiles(modelDir: string, expected = RERANK_FILES): void {
  for (const [file, sha] of Object.entries(expected)) {
    const path = join(rerankerDir(modelDir), file);
    if (!existsSync(path)) throw new Error(`The reranker model is missing (${path}): run  npm run model  first.`);
    const got = sha256Of(path);
    if (got !== sha) throw new Error(`The reranker's ${file} does not match the pinned version (SHA-256 ${got}, expected ${sha}): delete ${rerankerDir(modelDir)} and run  npm run model  again.`);
  }
}

/**
 * The server's reranker for its config: none when RERANK=off, and none (said once) when the model can't be loaded,
 * so a model folder without it (an old install, a dev checkout) still starts. `load` replaces the model (tests).
 */
export async function startReranker(c: { rerank: boolean; modelDir: string }, load = createLocalReranker): Promise<Reranker | undefined> {
  if (!c.rerank) return undefined;
  try {
    return await load({ modelDir: c.modelDir, allowRemote: false });
  } catch (e) {
    console.error(`reranker unavailable (${e instanceof Error ? e.message : String(e)}): recall keeps its plain order`);
    return undefined;
  }
}

/**
 * The reranker's ONNX session options: the shared thread settings (onnxOptions.ts), and without ONNX Runtime's arena,
 * so memory used by one run goes back after it instead of staying reserved.
 */
export function rerankerSessionOptions(cores?: number): ReturnType<typeof modelSessionOptions> & { enableCpuMemArena: false } {
  return { ...modelSessionOptions(cores), enableCpuMemArena: false };
}

/**
 * `verified`: the caller has just checked the pinned files (the app's model manager), so they are not hashed again.
 * `cache` replaces the batch score cache (tests); it must belong to this reranker alone.
 */
export async function createLocalReranker(opts: { modelDir: string; allowRemote: boolean; verified?: boolean; cache?: ScoreCache }): Promise<Reranker> {
  // Offline (the server), only the pinned bytes load, and a missing model says so plainly.
  if (!opts.allowRemote && !opts.verified) checkRerankerFiles(opts.modelDir);
  env.cacheDir = opts.modelDir;
  env.allowRemoteModels = opts.allowRemote;
  const tokenizer = await AutoTokenizer.from_pretrained(RERANK_MODEL);
  const model = await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL, {
    dtype: 'fp32', model_file_name: RERANK_FILE, session_options: rerankerSessionOptions(),
  } as never);
  return oneAtATime({
    async score(query, texts) {
      const inputs = tokenizer(new Array(texts.length).fill(query), { text_pair: texts, padding: true, truncation: true, max_length: RERANK_MAX_TOKENS });
      const { logits } = await model(inputs);
      return Array.from(logits.data as Float32Array);
    },
  }, RERANK_BATCH, opts.cache ?? scoreCache(RERANK_CACHE_BATCHES));
}

/**
 * How many batches of scores the local reranker remembers (least recently used go first). A batch is at most
 * RERANK_BATCH scores plus a 64-character hex key, and a full cache measured about 0.5 MiB of heap. It keeps no
 * question or fact text. The model-identity parts of the key are the pinned constants, so a cache belongs to one
 * reranker instance and is never shared between models. A hit is faster than a miss, so a caller can tell that the
 * same question recently met the same batch; that is accepted for a single-owner server, and the key would need the
 * caller's access scope if that ever changes.
 */
export const RERANK_CACHE_BATCHES = 2048;

/** Scores of whole batches by key (see batchKey). A get counts as a use. */
export interface ScoreCache {
  stats(): { hits: number; misses: number };
  reset(): void;
  get(key: string): number[] | undefined;
  set(key: string, scores: number[]): void;
}

/** A score cache holding at most `maxBatches` batches; a get or a set makes that batch the most recently used. */
export function scoreCache(maxBatches: number): ScoreCache {
  if (!Number.isSafeInteger(maxBatches) || maxBatches < 0) throw new RangeError('Expected a non-negative integer cache capacity');
  let hits = 0;
  let misses = 0;
  const batches = new Map<string, number[]>();
  return {
    stats: () => ({ hits, misses }),
    reset() {
      batches.clear();
      hits = misses = 0;
    },
    get(key) {
      const hit = batches.get(key);
      if (!hit) { misses++; return undefined; }
      hits++;
      batches.delete(key);
      batches.set(key, hit);
      return hit.slice();
    },
    set(key, scores) {
      batches.delete(key);
      batches.set(key, scores.slice());
      if (batches.size > maxBatches) batches.delete(batches.keys().next().value as string);
    },
  };
}

/**
 * The key of one batch: a SHA-256 over the model (its id, its pinned file hash and the token cap), the question and
 * the batch's texts in order, each part preceded by its length in bytes so no two batches share a key by where a part ends.
 * A text's score depends on the texts it shares a batch with (padding), so the key is the whole batch, never a text.
 */
export function batchKey(query: string, texts: string[]): string {
  const hash = createHash('sha256');
  // Hash synchronously from strings so a miss needs no per-text Buffer copies.
  const length = Buffer.alloc(8);
  const size = (n: number) => {
    length.writeBigUInt64BE(BigInt(n));
    hash.update(length);
  };
  const part = (value: string): void => {
    // UTF-8 would turn every lone surrogate into U+FFFD. String length counts UTF-16 code units.
    size(value.length * 2);
    hash.update(value, 'utf16le');
  };
  part(RERANK_MODEL);
  part(RERANK_FILES[`onnx/${RERANK_FILE}.onnx`]!);
  part(String(RERANK_MAX_TOKENS));
  part(query);
  size(texts.length);
  for (const text of texts) part(text);
  return hash.digest('hex');
}

/**
 * The reranker run one batch of at most `size` texts at a time, across every caller: recalls that arrive together
 * wait their turn instead of each holding a batch's memory at once. A failed batch fails only its own call.
 * With a `cache`, a batch seen before is answered from it without waiting in the queue; only a batch with exactly one
 * finite score per text is stored. Two identical batches that miss together both run.
 */
export function oneAtATime(inner: Reranker, size: number, cache?: ScoreCache): Reranker {
  let queue: Promise<unknown> = Promise.resolve();
  const run = <T>(job: () => Promise<T>): Promise<T> => {
    const next = queue.then(job, job);
    queue = next.catch(() => undefined);
    return next;
  };
  const batch = async (query: string, texts: string[], signal?: AbortSignal): Promise<number[]> => {
    signal?.throwIfAborted();
    const key = cache ? batchKey(query, texts) : '';
    const hit = cache?.get(key);
    if (hit) return hit;
    const scores = await run(() => {
      signal?.throwIfAborted(); // abandoned while it waited in the queue: the model never sees it
      return inner.score(query, texts);
    });
    // A batch that was already running when the signal aborted is still worth keeping: the next call may ask for it.
    if (cache && Array.isArray(scores) && scores.length === texts.length && scores.every((n) => typeof n === 'number' && Number.isFinite(n))) cache.set(key, scores);
    signal?.throwIfAborted();
    return scores;
  };
  return {
    batchCache: cache,
    async score(query, texts, opts) {
      const out: number[] = [];
      for (let i = 0; i < texts.length; i += size) out.push(...await batch(query, texts.slice(i, i + size), opts?.signal));
      return out;
    },
  };
}
