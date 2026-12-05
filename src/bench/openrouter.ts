/**
 * OpenRouter chat client for end-to-end answer benchmarks (Tasks 1–4).
 *
 * - Reads the API key from OPENROUTER_KEY_FILE (default ~/.config/brainai/openrouter-key) and sends it only in the
 *   Authorization header: never logs, prints, caches or puts it (or prompt text) in any error.
 * - Always sends provider.data_collection = "deny" and usage.include = true.
 * - Caches every valid reply on disk as JSON lines keyed by SHA-256 of the canonical request body: a cached call costs
 *   nothing and sends no HTTP request. Empty replies (no text and no tool calls) and finish_reason "error" are never cached.
 * - Enforces a per-run dollar budget (default $2) before each uncached request, retries 429/5xx, HTTP 200 error/empty/
 *   unparsable bodies up to 6 attempts (honouring Retry-After capped at 60 s, with jittered backoff), deduplicates
 *   identical in-flight requests, and caps concurrent requests to `parallel` (default 4). Because up to `--parallel`
 *   requests can be in flight at once, actual spend may overshoot `--max-dollars` by at most `--parallel` requests.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const DEFAULT_MAX_DOLLARS = 2;
export const DEFAULT_PARALLEL = 4;
export const MAX_ATTEMPTS = 6;
export const MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_RETRY_BASE_MS = 1000;

export interface RawToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: RawToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  temperature: number;
  maxTokens?: number;
  responseFormat?: Record<string, unknown>;
  tools?: ToolDefinition[];
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  cost: number;
}

export interface ChatResponse {
  text: string;
  toolCalls: ToolCall[];
  usage: ChatUsage;
  cached?: boolean;
}

export interface OpenRouterStats {
  requests: number;
  cacheHits: number;
  promptTokens: number;
  completionTokens: number;
  dollars: number;
  cachedPromptTokens: number;
  cachedCompletionTokens: number;
  cachedDollars: number;
}

export interface UsageBreakdown {
  thisRun: {
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    dollars: number;
  };
  cached: {
    hits: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    dollars: number;
  };
  totalIncludingCache: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    dollars: number;
  };
}

export function buildUsageBreakdown(stats: OpenRouterStats): UsageBreakdown {
  return {
    thisRun: {
      requests: stats.requests,
      promptTokens: stats.promptTokens,
      completionTokens: stats.completionTokens,
      totalTokens: stats.promptTokens + stats.completionTokens,
      dollars: stats.dollars,
    },
    cached: {
      hits: stats.cacheHits,
      promptTokens: stats.cachedPromptTokens,
      completionTokens: stats.cachedCompletionTokens,
      totalTokens: stats.cachedPromptTokens + stats.cachedCompletionTokens,
      dollars: stats.cachedDollars,
    },
    totalIncludingCache: {
      promptTokens: stats.promptTokens + stats.cachedPromptTokens,
      completionTokens: stats.completionTokens + stats.cachedCompletionTokens,
      totalTokens: stats.promptTokens + stats.cachedPromptTokens + stats.completionTokens + stats.cachedCompletionTokens,
      dollars: stats.dollars + stats.cachedDollars,
    },
  };
}

export interface OpenRouterClient {
  chat(req: ChatRequest): Promise<ChatResponse>;
  spent(): number;
  stats(): OpenRouterStats;
}

export class OpenRouterError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'OpenRouterError';
    this.status = status;
  }
}

export class EmptyReplyError extends OpenRouterError {
  constructor(message: string, status?: number) {
    super(message, status);
    this.name = 'EmptyReplyError';
  }
}

export class BudgetExceededError extends Error {
  readonly spent: number;
  readonly maxDollars: number;
  constructor(spent: number, maxDollars: number) {
    super(`Budget cap reached ($${spent.toFixed(4)} / $${maxDollars.toFixed(2)})`);
    this.name = 'BudgetExceededError';
    this.spent = spent;
    this.maxDollars = maxDollars;
  }
}

/** Parses --max-dollars strictly using Number.isFinite so "0" means 0. */
export function parseMaxDollars(raw: string | undefined, fallback = DEFAULT_MAX_DOLLARS): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === '') throw new Error('--max-dollars must be a non-negative number');
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) throw new Error('--max-dollars must be a non-negative number');
  return n;
}

/** Parses an HTTP Retry-After header (seconds or HTTP-date), capped at 60 s. */
export function parseRetryAfterMs(header: string | null, nowMs = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (!Number.isFinite(secs)) return null;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(secs * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, dateMs - nowMs));
  }
  return null;
}

/** Path to the disk cache file for a benchmark run: bench-results/cache/answers-<name>.jsonl by default. */
export function answerCachePath(cacheDir: string, name: string): string {
  return join(cacheDir, `answers-${name}.jsonl`);
}

/** Reads the OpenRouter API key from OPENROUTER_KEY_FILE or ~/.config/brainai/openrouter-key. */
export function readOpenRouterKey(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  const configured = env.OPENROUTER_KEY_FILE?.trim();
  const path = configured
    ? (configured.startsWith('~/') ? join(home, configured.slice(2)) : configured)
    : join(home, '.config', 'brainai', 'openrouter-key');
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    throw new OpenRouterError(`Cannot read OpenRouter key file: ${path}`);
  }
  const key = raw.trim();
  if (!key) throw new OpenRouterError(`OpenRouter key file is empty: ${path}`);
  return key;
}

/** Deterministic JSON serialization with sorted object keys for stable cache hashing. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

interface CacheEntry {
  key: string;
  text: string;
  toolCalls: ToolCall[];
  usage: ChatUsage;
}

class Semaphore {
  private active = 0;
  private readonly queue: (() => void)[] = [];
  constructor(private readonly max: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  release(): void {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }
}

function buildBody(req: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    messages: req.messages,
    temperature: req.temperature,
    provider: { data_collection: 'deny' },
    usage: { include: true },
  };
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  if (req.responseFormat !== undefined) body.response_format = req.responseFormat;
  if (req.tools !== undefined && req.tools.length > 0) body.tools = req.tools;
  return body;
}

type ParseOutcome =
  | { kind: 'ok'; text: string; toolCalls: ToolCall[]; usage: ChatUsage }
  | { kind: 'retryable'; reason: string }
  | { kind: 'empty'; reason: string; usage?: ChatUsage }
  | { kind: 'fatal'; message: string };

function parseReply(data: unknown): ParseOutcome {
  if (!data || typeof data !== 'object') {
    return { kind: 'retryable', reason: 'unreadable response body' };
  }
  const obj = data as Record<string, unknown>;
  if ('error' in obj && obj.error !== undefined && obj.error !== null) {
    return { kind: 'retryable', reason: 'HTTP 200 error body' };
  }
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  if (choices.length === 0) {
    return { kind: 'retryable', reason: 'HTTP 200 with no choices' };
  }
  const first = choices[0] as Record<string, unknown> | undefined;
  const msg = first?.message as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== 'object') {
    return { kind: 'retryable', reason: 'HTTP 200 with no message' };
  }
  const finishReason = typeof first?.finish_reason === 'string' ? first.finish_reason : '';
  const text = typeof msg.content === 'string' ? msg.content : '';
  const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const toolCalls: ToolCall[] = rawCalls.map((c: unknown) => {
    const tc = c as Record<string, unknown>;
    const fn = (tc.function ?? {}) as Record<string, unknown>;
    return {
      id: String(tc.id ?? ''),
      name: String(fn.name ?? ''),
      arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    };
  });

  const u = (obj.usage ?? null) as Record<string, unknown> | null;
  const rawCost = u ? u.cost : undefined;
  const hasValidCost = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0;
  const parsedUsage: ChatUsage | undefined = hasValidCost
    ? {
        promptTokens: Number(u?.prompt_tokens ?? 0) || 0,
        completionTokens: Number(u?.completion_tokens ?? 0) || 0,
        cost: rawCost,
      }
    : undefined;

  if (finishReason === 'error') {
    return { kind: 'empty', reason: 'finish_reason "error"', usage: parsedUsage };
  }
  if (text.trim() === '' && toolCalls.length === 0) {
    return { kind: 'empty', reason: 'empty reply', usage: parsedUsage };
  }
  if (!parsedUsage) {
    return {
      kind: 'fatal',
      message: 'OpenRouter reply is missing numeric usage.cost; stopping to protect budget cap',
    };
  }
  return { kind: 'ok', text, toolCalls, usage: parsedUsage };
}

export interface OpenRouterClientOptions {
  apiKey: string;
  cacheFile: string;
  maxDollars?: number;
  parallel?: number;
  fetch?: typeof globalThis.fetch;
  retryBaseMs?: number;
  url?: string;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export function createOpenRouterClient(opts: OpenRouterClientOptions): OpenRouterClient {
  const maxDollars = opts.maxDollars ?? DEFAULT_MAX_DOLLARS;
  const parallel = Math.max(1, Math.trunc(opts.parallel ?? DEFAULT_PARALLEL) || DEFAULT_PARALLEL);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const retryBaseMs = opts.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const url = opts.url ?? OPENROUTER_URL;
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => (ms <= 0 ? Promise.resolve() : new Promise<void>((r) => setTimeout(r, ms))));
  const sem = new Semaphore(parallel);

  const cache = new Map<string, CacheEntry>();
  if (existsSync(opts.cacheFile)) {
    const raw = readFileSync(opts.cacheFile, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as CacheEntry;
        if (
          entry
          && typeof entry.key === 'string'
          && ((typeof entry.text === 'string' && entry.text.trim() !== '') || (Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0))
        ) {
          cache.set(entry.key, entry);
        }
      } catch {
        // Ignore truncated trailing line from an interrupted run.
      }
    }
  }

  let cacheDirReady = false;
  const persist = (entry: CacheEntry) => {
    if (!cacheDirReady) {
      mkdirSync(dirname(opts.cacheFile), { recursive: true });
      cacheDirReady = true;
    }
    appendFileSync(opts.cacheFile, `${JSON.stringify(entry)}\n`);
  };

  let spentDollars = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let requests = 0;
  let cacheHits = 0;
  let cachedPromptTokens = 0;
  let cachedCompletionTokens = 0;
  let cachedDollars = 0;

  const inFlight = new Map<string, Promise<ChatResponse>>();

  const recordCacheHit = (entry: CacheEntry): ChatResponse => {
    cacheHits++;
    cachedPromptTokens += entry.usage?.promptTokens ?? 0;
    cachedCompletionTokens += entry.usage?.completionTokens ?? 0;
    cachedDollars += entry.usage?.cost ?? 0;
    return {
      text: entry.text,
      toolCalls: entry.toolCalls,
      usage: { promptTokens: 0, completionTokens: 0, cost: 0 },
      cached: true,
    };
  };

  const backoffMs = (attempt: number, retryAfterHeader: string | null): number => {
    const parsedRetryAfter = parseRetryAfterMs(retryAfterHeader, now());
    if (parsedRetryAfter !== null) return parsedRetryAfter;
    if (retryBaseMs <= 0) return 0;
    const exp = retryBaseMs * (2 ** (attempt - 1));
    const jittered = Math.round(exp * (0.5 + random() * 0.5));
    return Math.min(MAX_RETRY_AFTER_MS, jittered);
  };

  async function sendWithRetry(bodyJson: string): Promise<{ text: string; toolCalls: ToolCall[]; usage: ChatUsage }> {
    let lastStatus: number | undefined;
    let lastEmptyReason: string | null = null;
    let lastReason = 'unknown';

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${opts.apiKey}`,
          },
          body: bodyJson,
        });
      } catch {
        lastReason = 'network error';
        lastEmptyReason = null;
        if (attempt < MAX_ATTEMPTS) {
          await sleep(backoffMs(attempt, null));
          continue;
        }
        throw new OpenRouterError(`OpenRouter request failed after ${MAX_ATTEMPTS} attempts (network error)`);
      }

      if (res.ok) {
        let parsed: unknown;
        try {
          parsed = await res.json();
        } catch {
          lastStatus = res.status;
          lastReason = 'unparsable response body';
          lastEmptyReason = null;
          if (attempt < MAX_ATTEMPTS) {
            await sleep(backoffMs(attempt, null));
            continue;
          }
          throw new OpenRouterError(`OpenRouter request failed after ${MAX_ATTEMPTS} attempts (unparsable response body)`, res.status);
        }

        const outcome = parseReply(parsed);
        if (outcome.kind === 'ok') return outcome;
        if (outcome.kind === 'fatal') {
          throw new OpenRouterError(outcome.message, res.status);
        }
        if (outcome.kind === 'empty') {
          if (outcome.usage) {
            requests++;
            spentDollars += outcome.usage.cost;
            totalPromptTokens += outcome.usage.promptTokens;
            totalCompletionTokens += outcome.usage.completionTokens;
          }
          lastStatus = res.status;
          lastEmptyReason = outcome.reason;
          lastReason = outcome.reason;
          if (attempt < MAX_ATTEMPTS) {
            if (spentDollars >= maxDollars) {
              throw new BudgetExceededError(spentDollars, maxDollars);
            }
            await sleep(backoffMs(attempt, null));
            continue;
          }
          throw new EmptyReplyError(`OpenRouter returned ${outcome.reason} after ${MAX_ATTEMPTS} attempts`, res.status);
        }
        // retryable 200 error / no choices
        lastStatus = res.status;
        lastReason = outcome.reason;
        lastEmptyReason = null;
        if (attempt < MAX_ATTEMPTS) {
          await sleep(backoffMs(attempt, null));
          continue;
        }
        throw new OpenRouterError(`OpenRouter request failed after ${MAX_ATTEMPTS} attempts (${outcome.reason})`, res.status);
      }

      lastStatus = res.status;
      lastEmptyReason = null;
      lastReason = `HTTP ${res.status}`;
      const retryable = res.status === 429 || (res.status >= 500 && res.status <= 599);
      if (!retryable) {
        throw new OpenRouterError(`OpenRouter request failed with HTTP ${res.status}`, res.status);
      }
      if (attempt < MAX_ATTEMPTS) {
        const retryAfter = res.status === 429 || res.status === 503 ? res.headers.get('retry-after') : null;
        await sleep(backoffMs(attempt, retryAfter));
      }
    }

    if (lastEmptyReason !== null) {
      throw new EmptyReplyError(`OpenRouter returned ${lastEmptyReason} after ${MAX_ATTEMPTS} attempts`, lastStatus);
    }
    throw new OpenRouterError(`OpenRouter request failed after ${MAX_ATTEMPTS} attempts (${lastReason})`, lastStatus);
  }

  return {
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const body = buildBody(req);
      const cacheKey = createHash('sha256').update(canonicalJson(body)).digest('hex');

      const cached = cache.get(cacheKey);
      if (cached) return recordCacheHit(cached);

      const existing = inFlight.get(cacheKey);
      if (existing) {
        const shared = await existing;
        return {
          text: shared.text,
          toolCalls: shared.toolCalls,
          usage: { promptTokens: 0, completionTokens: 0, cost: 0 },
          cached: true,
        };
      }

      const work = (async (): Promise<ChatResponse> => {
        await sem.acquire();
        try {
          const hitAfterWait = cache.get(cacheKey);
          if (hitAfterWait) return recordCacheHit(hitAfterWait);

          if (spentDollars >= maxDollars) {
            throw new BudgetExceededError(spentDollars, maxDollars);
          }

          const reply = await sendWithRetry(JSON.stringify(body));
          requests++;
          spentDollars += reply.usage.cost;
          totalPromptTokens += reply.usage.promptTokens;
          totalCompletionTokens += reply.usage.completionTokens;

          const entry: CacheEntry = { key: cacheKey, text: reply.text, toolCalls: reply.toolCalls, usage: reply.usage };
          cache.set(cacheKey, entry);
          persist(entry);

          return { text: reply.text, toolCalls: reply.toolCalls, usage: reply.usage, cached: false };
        } finally {
          sem.release();
        }
      })();

      inFlight.set(cacheKey, work);
      try {
        return await work;
      } finally {
        inFlight.delete(cacheKey);
      }
    },

    spent(): number {
      return spentDollars;
    },

    stats(): OpenRouterStats {
      return {
        requests,
        cacheHits,
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        dollars: spentDollars,
        cachedPromptTokens,
        cachedCompletionTokens,
        cachedDollars,
      };
    },
  };
}

/**
 * Runs `fn` over `items` with up to `concurrency` workers. Stops launching new work cleanly if any item throws
 * BudgetExceededError or another fatal error, returning completed results in original item order alongside the error.
 */
export async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<{ results: R[]; stoppedByBudget: BudgetExceededError | null; fatalError: Error | null }> {
  const limit = Math.max(1, Math.trunc(concurrency) || 1);
  const slots: (R | undefined)[] = new Array(items.length);
  let cursor = 0;
  let stoppedByBudget: BudgetExceededError | null = null;
  let fatalError: Error | null = null;

  const worker = async () => {
    while (true) {
      if (stoppedByBudget !== null || fatalError !== null) return;
      const idx = cursor++;
      if (idx >= items.length) return;
      try {
        slots[idx] = await fn(items[idx]!, idx);
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          if (stoppedByBudget === null) stoppedByBudget = err;
          return;
        }
        if (fatalError === null) {
          fatalError = err instanceof Error ? err : new Error(String(err));
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return {
    results: slots.filter((r): r is R => r !== undefined),
    stoppedByBudget,
    fatalError,
  };
}
