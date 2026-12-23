import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { AutoTokenizer } from '@huggingface/transformers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../../config.js';
import { openDb, type DB } from '../../db.js';
import { GrowthService } from '../../growth/service.js';
import { GrowthStore } from '../../growth/store.js';
import { runWithLocale } from '../../i18n/core.js';
import { assistantRecall, weakMatch } from '../../mcp/assistantRecall.js';
import { buildMcpServer } from '../../mcp/server.js';
import { createSaveNudgeState } from '../../mcp/saveNudgeState.js';
import { cosine, createLocalEmbedder, E5_FILES, E5_MODEL, EMBEDDING_DIM, GEMMA_FILES, GEMMA_MODEL, type Embedder } from '../../memory/embedder.js';
import { createFakeEmbedder } from '../../memory/fakeEmbedder.js';
import { modelSessionOptions } from '../../memory/onnxOptions.js';
import {
  createLocalReranker, RERANK_BATCH, RERANK_FILES, RERANK_MAX_TOKENS, RERANK_MODEL,
  rerankerSessionOptions, sha256Of, type Reranker,
} from '../../memory/reranker.js';
import { MemoryService } from '../../memory/service.js';
import { MemoryStore } from '../../memory/store.js';
import { NoteService } from '../../pages/notes.js';
import { PageService } from '../../pages/service.js';
import { PageStore } from '../../pages/store.js';
import { ProjectStore } from '../../projects/store.js';
import type { FreshnessAction, RecallArgs } from './cases.js';
import { canonicalJson, FIXTURE_START, fixtureIds, makeFixture, REQUEST_TIME, type FixtureFact, type FixtureSpec } from './fixture.js';
import type { IdMap, Models, PaddingEstimate, Phases, RecallBenchmarkReport, Scores } from './types.js';

export { comparePaired } from '../../memory/recallTest.js';

type ToolArgs = Record<string, unknown>;
interface RequestOptions { requireRerank?: boolean; rawScores?: number[][] }
export interface ConnectionOptions { access?: 'full' | 'projects'; projects?: string[] }
export interface BenchClient {
  call(tool: string, args?: ToolArgs, opts?: RequestOptions): Promise<string>;
  recall(args: RecallArgs, opts?: RequestOptions): Promise<string>;
  traceRecall(args: RecallArgs, opts?: RequestOptions): Promise<{ text: string; phases: Phases }>;
  close(): Promise<void>;
}
export interface AppOptions {
  models?: Models['kind'];
  modelDir?: string;
  embedModel?: string;
  /** Parent for the adapter's own fresh temporary directory. */
  dir?: string;
  /** Optional file name within the directory allocated by the adapter. */
  dbPath?: string;
  cacheDir?: string;
  spec?: FixtureSpec;
  wrapEmbedderForTest?: (embedder: Embedder) => Embedder;
  wrapRerankerForTest?: (reranker: Reranker) => Reranker;
}
interface CacheStats { hits: number; misses: number; verified: number; queryEmbeddings: number }
export interface BenchPass {
  idMap: IdMap;
  service: MemoryService;
  connect(options?: ConnectionOptions): Promise<BenchClient>;
  /** Recall args and result IDs use the harness' logical IDs. */
  diagnose(args: RecallArgs, opts?: ConnectionOptions & RequestOptions): Promise<Scores>;
  apply(action: FreshnessAction, client?: BenchClient): Promise<void>;
  recallMarks(): { id: string; at: string | null; requestKey: string }[];
  close(): Promise<void>;
}
export interface BenchApp extends BenchPass {
  spec: FixtureSpec;
  models: Models;
  threads: RecallBenchmarkReport['threads'];
  modelLoadMs: number;
  buildMs: number;
  cache: Readonly<CacheStats>;
  batchCache?: Reranker['batchCache'];
  cleanCopy(opts?: { trace?: boolean }): Promise<BenchPass>;
}

const owner = { type: 'owner' } as const;
const writer = { type: 'ai', name: 'Benchmark fixture' } as const;
const appClock = () => new Date(REQUEST_TIME);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

let utcUsers = 0;
let savedZone: [string | undefined, string | undefined];
function useUtc(): () => void {
  if (utcUsers++ === 0) {
    savedZone = [process.env.TZ, process.env.OWNER_TIMEZONE];
    process.env.TZ = 'UTC';
    process.env.OWNER_TIMEZONE = 'UTC';
  }
  return () => {
    if (--utcUsers !== 0) return;
    for (const [i, key] of ['TZ', 'OWNER_TIMEZONE'].entries()) {
      if (savedZone[i] === undefined) delete process.env[key];
      else process.env[key] = savedZone[i];
    }
  };
}

function disposablePath(dir: string, file: string): string {
  const path = resolve(dir, file);
  // Only direct children of an adapter-owned mkdtemp are allowed. The exclusive
  // create or copy below also refuses an existing file or symlink.
  if (dirname(path) !== dir) throw new Error('Database path is outside the benchmark temp directory');
  return path;
}

function checkPinned(modelDir: string, model: Models['embedder']): void {
  for (const [file, hash] of Object.entries(model.files)) {
    const path = join(modelDir, model.id, file);
    let actual: string;
    try { actual = sha256Of(path); }
    catch (error) {
      if (isMissing(error)) throw new Error(`Missing pinned model file: ${path}`, { cause: error });
      throw error;
    }
    if (actual !== hash) throw new Error(`Pinned model file hash mismatch: ${path} (expected ${hash}, got ${actual})`);
  }
}

const words = (text: string) => text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
type PairLength = (query: string, text: string) => number;
const fakeReranker: Reranker = {
  async score(query, texts) {
    const question = new Set(words(query));
    return texts.map((text) => {
      const passage = new Set(words(text));
      const matches = [...question].filter((word) => passage.has(word)).length;
      return -6 + 12 * matches / Math.max(question.size, 1);
    });
  },
};

function loadBenchConfig(opts: AppOptions) {
  // The parser requires a public URL even though this adapter has no listener.
  return loadConfig({ PUBLIC_URL: 'http://localhost', MODEL_DIR: opts.modelDir, EMBED_MODEL: opts.embedModel });
}

async function loadModels(kind: Models['kind'], config: ReturnType<typeof loadBenchConfig>) {
  const profile = config.embedModel;
  const modelDir = resolve(config.modelDir);
  const started = performance.now();
  const models: Models = kind === 'fake' ? {
    kind, embedder: { id: 'fake-bag-of-words-v1', files: {} }, reranker: { id: 'fake-overlap-v1', files: {} },
  } : {
    kind,
    embedder: profile.id === 'gemma' ? { id: GEMMA_MODEL, files: GEMMA_FILES } : { id: E5_MODEL, files: E5_FILES },
    reranker: { id: RERANK_MODEL, files: RERANK_FILES },
  };
  if (kind === 'real') {
    checkPinned(modelDir, models.embedder);
    checkPinned(modelDir, models.reranker);
  }
  const embedder = kind === 'fake' ? createFakeEmbedder()
    : await createLocalEmbedder({ modelDir, model: profile, allowRemote: false, verified: true });
  const reranker = kind === 'fake' ? fakeReranker
    : await createLocalReranker({ modelDir, allowRemote: false, verified: true });
  const session = modelSessionOptions();
  return {
    embedder, reranker, models, modelLoadMs: performance.now() - started,
    dim: kind === 'fake' ? EMBEDDING_DIM : profile.dim,
    threads: kind === 'fake' ? { modelThreads: null, sessionOptions: {} } : {
      modelThreads: session.intraOpNumThreads,
      sessionOptions: { embedder: session, reranker: rerankerSessionOptions() },
    },
    async loadPairLength(): Promise<PairLength> {
      if (kind === 'fake') return (query, text) => words(query).length + words(text).length + 3;
      const tokenizer = await AutoTokenizer.from_pretrained(RERANK_MODEL, { cache_dir: modelDir, local_files_only: true });
      return (query, text) => tokenizer(query, {
        text_pair: text, padding: false, truncation: true, max_length: RERANK_MAX_TOKENS, return_tensor: false,
      }).input_ids.length;
    },
  };
}

function samplePassages(spec: FixtureSpec): string[] {
  const groups = (['en', 'es'] as const).flatMap((language) => (['short', 'medium', 'long'] as const)
    .map((band) => spec.facts.filter((fact) => fact.language === language && fact.band === band)));
  return Array.from({ length: Math.max(...groups.map((group) => group.length)) }, (_, i) =>
    groups.flatMap((group) => group[i]?.content ?? [])).flat().slice(0, 24);
}

async function cachePassages(embedder: Embedder, model: Models['embedder'], dim: number, dir: string, stats: CacheStats, sample: string[]): Promise<Embedder> {
  const modelKey = sha256(canonicalJson(model));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pathFor = (text: string) => join(dir, `${modelKey}-${sha256('passage\0' + text)}.f32`);
  const valid = (vector: Float32Array) => vector.length === dim && vector.every(Number.isFinite) && vector.some(Boolean);
  const read = (path: string) => {
    try {
      const bytes = readFileSync(path);
      if (bytes.length === dim * 4) {
        const vector = Float32Array.from({ length: dim }, (_, i) => bytes.readFloatLE(i * 4));
        if (valid(vector)) return vector;
      }
      throw new Error(`Invalid fixture embedding cache entry: ${basename(path)}`);
    } catch (error) {
      if (!isMissing(error)) throw error;
      return undefined;
    }
  };
  const embedPassage = async (text: string) => {
    const vector = await embedder.embed(text, 'passage');
    if (!valid(vector)) throw new Error(`Fixture embedding has no finite, nonzero ${dim}-dimensional vector`);
    return vector;
  };
  const sampled = new Map<string, Float32Array>();
  for (const text of sample) {
    const live = await embedPassage(text);
    const cached = read(pathFor(text));
    if (cached) {
      const similarity = cosine(live, cached) / Math.sqrt(cosine(live, live) * cosine(cached, cached));
      if (similarity < 0.9999) {
        throw new Error('This revision embeds passages differently from the cache. Delete the benchmark cache if it is stale. A candidate embedding change is a result change.');
      }
      stats.verified++;
    } else {
      sampled.set(text, live);
    }
  }
  return {
    async embed(text, purpose) {
      if (purpose !== 'passage') return embedder.embed(text, purpose);
      const path = pathFor(text);
      const cached = read(path);
      if (cached) {
        stats.hits++;
        return cached;
      }
      stats.misses++;
      const vector = sampled.get(text) ?? await embedPassage(text);
      const bytes = Buffer.alloc(dim * 4);
      vector.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
      const staged = `${path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(staged, bytes, { flag: 'wx', mode: 0o600 });
        renameSync(staged, path);
      } finally {
        rmSync(staged, { force: true });
      }
      return vector;
    },
  };
}

interface Trace {
  embedMs: number;
  retrieveMs: number;
  rerankMs: number;
  pagesMs: number;
  pairs: { query: string; texts: string[] }[];
}
interface RequestState {
  requestKey?: string;
  rawScores?: number[][];
  trace?: Trace;
  rerankCalls: number;
  rerankError?: Error;
  bestScore: number | null;
}

function estimatePadding(pairs: Trace['pairs'], pairLength: PairLength): PaddingEstimate {
  let batches = 0, realTokens = 0, paddedTokens = 0;
  for (const { query, texts } of pairs) {
    for (let i = 0; i < texts.length; i += RERANK_BATCH) {
      const lengths = texts.slice(i, i + RERANK_BATCH).map((text) => Math.min(pairLength(query, text), RERANK_MAX_TOKENS));
      batches++;
      realTokens += lengths.reduce((sum, length) => sum + length, 0);
      paddedTokens += Math.max(...lengths) * lengths.length;
    }
  }
  return { batches, realTokens, paddedTokens, wastePct: paddedTokens === 0 ? 0 : (1 - realTokens / paddedTokens) * 100 };
}

function realId(ids: IdMap, logical: string, prefix: string): string {
  const id = ids.get(logical);
  if (!logical.startsWith(prefix) || id === undefined) throw new Error(`unknown-id: ${logical}`);
  return id;
}

function wireArgs(args: RecallArgs, ids: IdMap): ToolArgs {
  return {
    ...args,
    ...(args.project === undefined ? {} : { project: realId(ids, args.project, 'proj:') }),
    ...(args.ids === undefined ? {} : { ids: args.ids.map((id) => realId(ids, id, 'f:')) }),
  };
}

async function saveFact(service: MemoryService, ids: Map<string, string>, fact: FixtureFact): Promise<void> {
  const { id, kind, content, source, validUntil } = fact;
  try {
    if (!id.startsWith('f:') || ids.has(id)) throw new Error(`Duplicate or invalid logical ID ${id}`);
    const project = realId(ids, fact.project, 'proj:');
    const moveTo = fact.moveTo === undefined ? undefined : realId(ids, fact.moveTo, 'proj:');
    const supersedes = fact.supersedes?.map((old) => realId(ids, old, 'f:'));
    // Similar synthetic siblings are intentionally distinct. Keep the normal
    // assistant checks for instruction-like content and refused saves.
    const result = await service.remember({
      kind, content, project, supersedes, allowDuplicate: true, separateWork: kind === 'summary',
      meta: { validUntil, source, sourceNote: source === 'owner_said' ? content.slice(0, 200) : undefined },
    }, writer);
    if (result.status !== 'saved') throw new Error(result.status);
    const saved = result.memory;
    if (saved.project !== project || saved.content !== content || saved.kind !== kind
      || saved.validUntil !== (validUntil ?? null) || saved.source !== (source ?? null)
      || (supersedes?.length ?? 0) !== result.replaced.length || result.replaced.some((old) => !supersedes?.includes(old.id))) {
      throw new Error('Stored fact differs from fixture');
    }
    if (moveTo !== undefined) {
      const moved = await service.update(saved.id, { project: moveTo }, owner);
      if (moved.status !== 'updated' || moved.memory.project !== moveTo) throw new Error('Could not move the replacement');
    }
    ids.set(id, saved.id);
  } catch (error) {
    throw new Error(`Fixture save ${id}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

interface PassOptions {
  db: DB;
  now: () => Date;
  idMap: Map<string, string>;
  spec: FixtureSpec;
  model: Awaited<ReturnType<typeof loadModels>>;
  config: ReturnType<typeof loadBenchConfig>;
  cacheStats: CacheStats;
  building: () => boolean;
  cachedEmbedder: Embedder;
  pairLength?: PairLength;
  onClose?: () => void;
}

function makePass(opts: PassOptions) {
  const { db, now, idMap, spec, model, config, cacheStats, pairLength } = opts;
  const request = new AsyncLocalStorage<RequestState>();
  // The fixture clock is frozen. A final timestamp alone cannot distinguish
  // one recall from ten. Keep committed writes in this connection's temp DB.
  db.function('bench_request', () => request.getStore()?.requestKey ?? 'outside');
  db.exec(`
    CREATE TEMP TABLE bench_marks(requestKey TEXT, id TEXT, stamp TEXT);
    CREATE TEMP TRIGGER bench_mark AFTER UPDATE OF last_recalled_at ON memories
    BEGIN
      INSERT INTO bench_marks VALUES (bench_request(), NEW.id, NEW.last_recalled_at);
    END;
  `);
  const embedder: Embedder = {
    async embed(text, purpose) {
      if (purpose === 'query') cacheStats.queryEmbeddings++;
      const embed = opts.building() ? opts.cachedEmbedder : model.embedder;
      const trace = request.getStore()?.trace;
      if (!trace) return embed.embed(text, purpose);
      const at = performance.now();
      try { return await embed.embed(text, purpose); }
      finally { trace.embedMs += performance.now() - at; }
    },
  };
  const reranker: Reranker = {
    async score(query, texts) {
      const state = request.getStore();
      const trace = state?.trace;
      const at = trace ? performance.now() : 0;
      try {
        const scores = await model.reranker.score(query, texts);
        if (scores.length !== texts.length || scores.some((score) => !Number.isFinite(score))) {
          throw new Error('Invalid local reranker scores');
        }
        if (state) {
          state.rerankCalls++;
          state.rawScores?.push(scores.slice());
        }
        return scores;
      } catch (error) {
        if (state) state.rerankError = new Error('request-failed: local reranker failed', { cause: error });
        throw error;
      } finally {
        if (trace) {
          trace.rerankMs += performance.now() - at;
          trace.pairs.push({ query, texts });
        }
      }
    },
  };
  const profile = config.embedModel;
  const store = new MemoryStore(db, now);
  const service = new MemoryService(store, embedder, {
    duplicateThreshold: config.duplicateThreshold,
    minRecallSimilarity: config.minRecallSimilarity,
    recallConfidentSimilarity: config.recallConfidentSimilarity,
    recallWindow: config.recallWindow,
    keywordWeight: profile.keywordWeight,
    rerankPrior: profile.rerankPrior,
    ownerSaidWeight: config.ownerSaidWeight ?? profile.ownerSaidWeight,
    closeFacts: profile.closeFacts,
    deletedMargin: profile.deletedMargin,
    altPoolWeight: profile.altPoolWeight,
    altRerankMargin: profile.altRerankMargin,
    altPoolReserve: profile.altPoolReserve,
    keywordPlaces: profile.keywordPlaces,
    reranker,
  });
  const registry = new ProjectStore(db, now);
  const pages = new PageService(new PageStore(db, now), embedder, service, registry, store, now, { keywordWeight: profile.keywordWeight, reranker, ranking: () => profile });
  const notes = new NoteService(db, pages, now);
  const growth = new GrowthService(new GrowthStore(db, now), embedder, service, registry, store, { duplicateThreshold: config.duplicateThreshold }, now);
  const saveNudgeState = createSaveNudgeState(() => now().getTime());
  const defaultProjects = spec.projects.filter((project) => !project.restricted).map((project) => project.id);
  const grant = (options?: ConnectionOptions) => options?.access === 'projects'
    ? (options.projects ?? defaultProjects).map((id) => realId(idMap, id, 'proj:')) : undefined;

  const recall = service.recall.bind(service);
  service.recall = async (args) => {
    const state = request.getStore();
    if (!state) return recall(args);
    const trace = state.trace;
    const before = trace ? performance.now() : 0;
    const priorModelMs = trace ? trace.embedMs + trace.rerankMs : 0;
    const found = await recall({
      ...args,
      report: (info) => { state.bestScore = info.bestScore; args.report?.(info); },
    });
    if (trace) trace.retrieveMs += Math.max(0, performance.now() - before - (trace.embedMs + trace.rerankMs - priorModelMs));
    return found;
  };
  if (pairLength) {
    const embedQuery = pages.embedQuery.bind(pages);
    pages.embedQuery = async (text) => {
      const trace = request.getStore()?.trace;
      if (!trace) return embedQuery(text);
      const priorEmbedMs = trace.embedMs;
      const at = performance.now();
      try { return await embedQuery(text); }
      finally { trace.embedMs = priorEmbedMs + (performance.now() - at); }
    };
    const sections = pages.recallSections.bind(pages);
    pages.recallSections = async (q) => {
      const trace = request.getStore()?.trace;
      if (!trace) return sections(q);
      // The reranker's part counts as reranking, as it does for facts.
      const priorRerankMs = trace.rerankMs;
      const at = performance.now();
      try { return await sections(q); }
      finally { trace.pagesMs += Math.max(0, performance.now() - at - (trace.rerankMs - priorRerankMs)); }
    };
  }

  function verifyReranking(state: RequestState, requireRerank?: boolean) {
    if (state.rerankError) throw state.rerankError;
    if (state.rerankCalls === 0 && requireRerank) throw new Error('request-failed: local reranker was skipped');
  }

  let nextGrant = 0;
  let closed = false;
  const clients = new Map<BenchClient, (projects: string[]) => Promise<void>>();
  const assertOpen = () => { if (closed) throw new Error('Benchmark database is closed'); };
  async function connect(options: ConnectionOptions = {}): Promise<BenchClient> {
    assertOpen();
    const grantId = `benchmark-grant-${++nextGrant}`;
    async function open(connection: ConnectionOptions) {
      const projects = grant(connection);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'benchmark', version: '1' });
      const server = buildMcpServer(service, 'Benchmark', {
        registry, pages, notes, growth, grantId, access: connection.access ?? 'full', projects, saveNudgeState,
      });
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
      } catch (error) {
        await Promise.allSettled([client.close(), server.close()]);
        throw error;
      }
      return { client, server };
    }

    let transport = await open(options);

    let sequence = 0;
    async function invoke(tool: string, args: ToolArgs, options?: RequestOptions, trace?: Trace) {
      assertOpen();
      if (!clients.has(connection)) throw new Error('Benchmark client is closed');
      const state: RequestState = {
        trace, rerankCalls: 0, bestScore: null, requestKey: `${grantId}:${++sequence}`, rawScores: options?.rawScores,
      };
      const reply = await runWithLocale('en', () => request.run(state, () => transport.client.callTool({ name: tool, arguments: args })));
      verifyReranking(state, options?.requireRerank);
      const blocks = reply.content;
      if (!Array.isArray(blocks) || blocks.some((part) => part.type !== 'text' || typeof part.text !== 'string')) {
        throw new Error(`request-failed: ${tool} returned non-text content`);
      }
      const text = blocks.map((part) => part.text).join('\n');
      if (reply.isError) throw new Error(`request-failed: ${tool}: ${text}`);
      return text;
    }

    const disconnect = async (current: typeof transport) => {
      await Promise.all([current.client.close(), current.server.close()]);
    };
    const connection: BenchClient = {
      call: (tool, args = {}, opts) => invoke(tool, args, opts),
      recall: (args, opts) => invoke('recall', wireArgs(args, idMap), opts),
      async traceRecall(args, opts) {
        if (!pairLength) throw new Error('Tracing requires a diagnostic copy');
        const wire = wireArgs(args, idMap);
        const trace: Trace = { embedMs: 0, retrieveMs: 0, rerankMs: 0, pagesMs: 0, pairs: [] };
        const at = performance.now();
        const text = await invoke('recall', wire, opts, trace);
        const { embedMs, retrieveMs, rerankMs, pagesMs, pairs } = trace;
        const respondMs = Math.max(0, performance.now() - at - embedMs - retrieveMs - rerankMs - pagesMs);
        // Tokenizing for the estimate would stall other in-flight clients.
        const length = pairLength;
        let padding: PaddingEstimate | undefined;
        return { text, phases: {
          embedMs, retrieveMs, rerankMs, pagesMs, respondMs,
          get paddingEstimate() { return padding ??= estimatePadding(pairs, length); },
        } };
      },
      async close() {
        if (clients.delete(connection)) await disconnect(transport);
      },
    };
    clients.set(connection, async (projects) => {
      // The application binds the grant during MCP construction. Reopen this
      // transport with the same grant ID and the updated access, as on a new HTTP request.
      const next = await open({ access: 'projects', projects });
      const previous = transport;
      transport = next;
      await disconnect(previous);
    });
    return connection;
  }

  function logicalFacts() {
    return new Map([...idMap].filter(([key]) => key.startsWith('f:')).map(([key, value]) => [value, key]));
  }

  const pass: BenchPass = {
    service, idMap, connect,
    async diagnose(args, options) {
      assertOpen();
      if (args.query === undefined || args.ids !== undefined) throw new Error('Diagnostics require a search query');
      const projects = grant(options);
      const state: RequestState = { rerankCalls: 0, bestScore: null };
      const { full, more } = await request.run(state, () => assistantRecall(service, {
        query: args.query!, kind: args.kind, project: args.project === undefined ? undefined : realId(idMap, args.project, 'proj:'),
        projects, limit: args.limit, touch: false, readTime: true, alt: args.alt_queries,
        replaced: args.include_replaced ? 'include' : 'hide',
        range: args.since || args.until ? { from: args.since, to: args.until, strict: true } : undefined,
      }));
      verifyReranking(state, options?.requireRerank);
      const reverse = logicalFacts();
      const found = [...full, ...more];
      return {
        ids: found.map(({ memory }) => {
          const id = reverse.get(memory.id);
          if (!id) throw new Error(`unknown-id: ${memory.id}`);
          return id;
        }),
        scores: found.map((row) => row.score), bestScore: state.bestScore,
        weak: weakMatch(args.kind, state.bestScore, full.length),
      };
    },
    async apply(action, client) {
      assertOpen();
      if (action.kind === 'grant') {
        const change = client && clients.get(client);
        if (!change) throw new Error('A grant change requires an open client on this pass');
        await change(action.projects);
        return;
      }
      if (action.kind === 'disagree') {
        if (!client || !clients.has(client)) throw new Error('A disagreement requires an open client on this pass');
        const result = await client.call('flag_disagreement', {
          a: realId(idMap, action.a, 'f:'), b: realId(idMap, action.b, 'f:'),
          why: 'The reports describe different values for the same checksum.',
        });
        if (!result.startsWith('Flagged:')) throw new Error('Could not flag fixture disagreement');
        return;
      }
      const id = realId(idMap, action.id, 'f:');
      if (action.kind === 'update') {
        const result = await service.update(id, { content: action.content }, owner);
        if (result.status !== 'updated' || result.memory.content !== action.content) throw new Error(`Freshness update failed: ${action.id}`);
      } else if (action.kind === 'delete') {
        if (service.forget(id, owner).status !== 'deleted') throw new Error(`Freshness delete failed: ${action.id}`);
      } else if (action.kind === 'undo') {
        const replacement = service.replacement(id);
        if (!replacement) throw new Error(`No replacement to undo: ${action.id}`);
        service.undoSupersession(replacement.row.id, owner);
      } else if (action.kind === 'replace') {
        const memory = service.get(id);
        const project = spec.projects.find((item) => item.name === memory?.project);
        if (!project || (memory?.kind !== 'decision' && memory?.kind !== 'summary')) throw new Error(`Cannot replace fixture fact: ${action.id}`);
        await saveFact(service, idMap, {
          id: action.newId, project: project.id, kind: memory.kind, content: action.content,
          supersedes: [action.id], topic: '', language: 'en', band: 'short',
        });
      }
    },
    recallMarks() {
      assertOpen();
      const reverse = logicalFacts();
      // Include the final state too. Compare independently of client scheduling
      // and the random SQLite IDs, preserving the multiplicity of each write.
      const rows = db.prepare(`
        SELECT requestKey, id, stamp AS at FROM bench_marks
        UNION ALL
        SELECT 'final', id, last_recalled_at FROM memories WHERE last_recalled_at IS NOT NULL
      `).all() as ReturnType<BenchPass['recallMarks']>;
      return rows.map(({ requestKey, id, at }) => {
        const logical = reverse.get(id);
        if (!logical) throw new Error(`unknown-id: ${id}`);
        return { requestKey, id: logical, at };
      }).sort((a, b) => a.requestKey.localeCompare(b.requestKey, 'en') || a.id.localeCompare(b.id, 'en')
        || String(a.at).localeCompare(String(b.at), 'en'));
    },
    async close() {
      if (closed) return;
      closed = true;
      try { await Promise.all([...clients.keys()].map((client) => client.close())); }
      finally {
        db.close();
        opts.onClose?.();
      }
    },
  };

  return { pass, registry, pages };
}

export async function openBenchApp(opts: AppOptions = {}): Promise<BenchApp> {
  const spec = opts.spec ?? makeFixture();
  const expected = fixtureIds(spec);
  const dir = mkdtempSync(join(realpathSync(opts.dir ?? tmpdir()), 'brainai-recall-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  process.once('exit', cleanup);
  const restoreZone = useUtc();
  const copies = new Set<BenchPass>();
  let db: DB | undefined;
  let base: BenchPass | undefined;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await Promise.all([...copies, ...(base ? [base] : [])].map((pass) => pass.close())); }
    finally {
      if (db?.open) db.close();
      process.removeListener('exit', cleanup);
      restoreZone();
      cleanup();
    }
  };
  try {
    const dbPath = disposablePath(dir, opts.dbPath ?? 'memory.db');
    // Keep the clean snapshot name out of the caller's filename namespace.
    const snapshotDir = mkdtempSync(join(dir, 'snapshot-'));
    const snapshot = disposablePath(snapshotDir, 'memory.db');
    const config = loadBenchConfig(opts);
    const model = await loadModels(opts.models ?? 'real', config);
    model.embedder = opts.wrapEmbedderForTest?.(model.embedder) ?? model.embedder;
    model.reranker = opts.wrapRerankerForTest?.(model.reranker) ?? model.reranker;
    const cacheStats: CacheStats = { hits: 0, misses: 0, verified: 0, queryEmbeddings: 0 };
    const cacheDir = resolve(opts.cacheDir ?? 'bench-results/recall/cache');
    const cachedEmbedder = await cachePassages(model.embedder, model.models.embedder, model.dim, cacheDir, cacheStats, samplePassages(spec));
    const buildStarted = performance.now();
    writeFileSync(dbPath, '', { flag: 'wx', mode: 0o600 });
    db = openDb(dbPath);
    let t = Date.parse(FIXTURE_START);
    let building = true;
    const tick = () => { t += 60_000; };
    const idMap = new Map<string, string>();
    const passOptions = { now: () => building ? new Date(t) : appClock(), spec, model, config, cacheStats, cachedEmbedder, building: () => building };
    const { pass, registry, pages } = makePass({ ...passOptions, db, idMap });
    base = pass;
    for (const project of spec.projects) {
      tick();
      const saved = registry.create(project.name, { state: 'open', ...(project.name.includes('/') ? {} : { area: 'work' }) }, 'owner');
      idMap.set(project.id, saved.name);
    }
    for (const fact of spec.facts) {
      tick();
      await saveFact(pass.service, idMap, fact);
    }
    for (const page of spec.pages) {
      tick();
      const body = page.sections.map((s) => `## ${s.heading}\n\n${s.content}`).join('\n\n');
      const saved = await pages.create({ title: page.title, project: realId(idMap, page.project, 'proj:'), body }, 'owner');
      idMap.set(page.id, saved.id);
      const actual = pages.sections(saved.id);
      if (actual.length !== page.sections.length) throw new Error(`Page sections differ from fixture: ${page.id}`);
      for (const section of page.sections) {
        if (!actual.some((s) => s.anchor === section.anchor)) throw new Error(`unknown-id: ${section.id}`);
        idMap.set(section.id, `${saved.id}#${section.anchor}`);
      }
    }
    for (const id of expected) if (!idMap.has(id)) throw new Error(`unknown-id: ${id}`);
    building = false;
    await db.backup(snapshot);
    const cleanIds = new Map(idMap);
    const buildMs = performance.now() - buildStarted;
    let pairLength: Promise<PairLength> | undefined;
    return {
      ...pass, spec, models: model.models, threads: model.threads, modelLoadMs: model.modelLoadMs, buildMs,
      cache: cacheStats, batchCache: model.reranker.batchCache, close,
      async cleanCopy(options = {}) {
        if (closed) throw new Error('Benchmark database is closed');
        const length = options.trace ? await (pairLength ??= model.loadPairLength()) : undefined;
        if (closed) throw new Error('Benchmark database is closed');
        const copyDir = mkdtempSync(join(dir, 'pass-'));
        const path = disposablePath(copyDir, 'memory.db');
        let copyDb: DB | undefined;
        try {
          copyFileSync(snapshot, path, constants.COPYFILE_EXCL);
          copyDb = openDb(path);
          const { pass: copy } = makePass({
            ...passOptions, db: copyDb, idMap: new Map(cleanIds), pairLength: length,
            onClose: () => { copies.delete(copy); rmSync(copyDir, { recursive: true, force: true }); },
          });
          copies.add(copy);
          return copy;
        } catch (error) {
          if (copyDb?.open) copyDb.close();
          rmSync(copyDir, { recursive: true, force: true });
          throw error;
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
