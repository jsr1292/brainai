/**
 * npm run bench:replay -- --from <agent-result.json> [--cache <dir>] [--out <dir>] [--only <id,...>] [--sample <n>]
 *
 * Replays the searches recorded in an agent-mode end-to-end result file (LongMemEval_S or LoCoMo) locally against the
 * same rebuilt brain and selectAssistantRecall, comparing 5 search variants:
 *   question | question+alts | model | model+alts | all-searches
 *
 * Sanity check: verifies that `model+alts` reproduces the recorded first search on at least 95% of questions before
 * reporting results (direct fact-id equality when IDs match, or byte-for-byte Turn-1 OpenRouter cache SHA-256 + count
 * match when brains are rebuilt with fresh random UUIDs). Stops loudly if below 95%.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_HISTORY_PLACEHOLDER,
  AGENT_MAX_CALLS,
  AGENT_SYSTEM_PROMPT,
  buildRecallAgentTool,
  hashRecallResults,
  recallToolDefinitionHash,
  type AgentSearchCall,
} from '../bench/agent.js';
import { answerCachePath, canonicalJson, type ChatMessage, type ToolCall } from '../bench/openrouter.js';
import { ownerSaidWeight } from '../config.js';
import { openDb } from '../db.js';
import { selectAssistantRecall } from '../mcp/assistantRecall.js';
import { createLocalEmbedder, type Embedder } from '../memory/embedder.js';
import { profileFor, type EmbeddingProfile } from '../memory/embeddingProfile.js';
import {
  applyAudit,
  CATEGORY_NAMES,
  loadPinnedLocomoFile,
  LOCOMO_AUDIT_COMMIT,
  LOCOMO_AUDIT_SHA256,
  LOCOMO_AUDIT_URL,
  LOCOMO_COMMIT,
  LOCOMO_SHA256,
  LOCOMO_URL,
  parseLocomo,
  saveConversation,
  type Conversation,
} from '../memory/locomo.js';
import {
  cachedPassageEmbedder,
  createLmeBrain,
  lmeDate,
  loadLongMemEval,
  rankResults,
  saveLmeQuestion,
  type LmeFact,
  type LmeQuestion,
} from '../memory/longmemeval.js';
import { createLocalReranker, RERANK_MODEL, type Reranker } from '../memory/reranker.js';
import { MemoryService } from '../memory/service.js';

type RecallHit = Awaited<ReturnType<typeof selectAssistantRecall>>[number];
import { MemoryStore } from '../memory/store.js';
import {
  formatLmeAnswerPrompt,
  LME_ANSWER_MAX_TOKENS,
  LME_ANSWER_MODELS,
  LME_QUESTION_TYPES,
} from './benchLmeAnswer.js';
import { formatLocomoAnswerPrompt, LOCOMO_ANSWER_MODELS } from './benchLocomoAnswer.js';

export type ReplayDataset = 'longmemeval' | 'locomo';

export const REPLAY_VARIANTS = ['question', 'question+alts', 'model', 'model+alts', 'all-searches'] as const;
export type ReplayVariant = (typeof REPLAY_VARIANTS)[number];

export const SANITY_THRESHOLD = 0.95;
const LOCOMO_SCORED_CATEGORIES = [1, 2, 3, 4] as const;
const LOCOMO_CATEGORY_ORDER = LOCOMO_SCORED_CATEGORIES.map((c) => CATEGORY_NAMES[c]!);

export interface ReplayCliArgs {
  from: string;
  cache: string;
  out: string;
  only: string[];
  sample: number;
  altPoolWeight?: number;
  altRerankMargin?: number;
  altPoolReserve?: number;
  sweep: boolean;
  sweepReserve: boolean;
  skipSanityCheck: boolean;
}

export interface SweepSetting {
  altPoolWeight: number;
  altRerankMargin: number;
  altPoolReserve?: number;
}

export const SWEEP_GRID: readonly SweepSetting[] = [
  { altPoolWeight: 1, altRerankMargin: 0, altPoolReserve: 0 },
  { altPoolWeight: 1, altRerankMargin: 0.5, altPoolReserve: 0 },
  { altPoolWeight: 1, altRerankMargin: 1, altPoolReserve: 0 },
  { altPoolWeight: 1, altRerankMargin: 2, altPoolReserve: 0 },
  { altPoolWeight: 0.5, altRerankMargin: 0, altPoolReserve: 0 },
  { altPoolWeight: 0.5, altRerankMargin: 0.5, altPoolReserve: 0 },
  { altPoolWeight: 0.5, altRerankMargin: 1, altPoolReserve: 0 },
  { altPoolWeight: 0.5, altRerankMargin: 2, altPoolReserve: 0 },
  { altPoolWeight: 0.25, altRerankMargin: 0, altPoolReserve: 0 },
  { altPoolWeight: 0.25, altRerankMargin: 0.5, altPoolReserve: 0 },
  { altPoolWeight: 0.25, altRerankMargin: 1, altPoolReserve: 0 },
  { altPoolWeight: 0.25, altRerankMargin: 2, altPoolReserve: 0 },
  { altPoolWeight: 0, altRerankMargin: Infinity, altPoolReserve: 0 },
];

export const RESERVE_SWEEP_VALUES = [0, 2, 3, 5] as const;

export interface ReplaySweepResult {
  dataset: ReplayDataset;
  sanityCheck: SanityCheckResult | null;
  skipped: { noEvidence: number };
  results: { setting: SweepSetting; summary: ReplaySummary }[];
}

export interface ReplayInputRow {
  id: string;
  type?: string;
  category?: number | string;
  categoryName?: string;
  question: string;
  searches: AgentSearchCall[];
}

export interface AgentAnswerCacheEntry {
  key: string;
  text: string;
  toolCalls: ToolCall[];
}

export interface RecallCallSpec {
  query: string;
  alt?: string[];
}

export type VariantQueryPlan = Record<ReplayVariant, RecallCallSpec[]>;

export interface VariantScore {
  any: boolean;
  all: boolean;
  facts: number;
}

export interface ReplayQuestionDetail {
  id: string;
  category: string;
  variants: Record<ReplayVariant, VariantScore>;
}

export interface VariantAggregate {
  questions: number;
  anyCount: number;
  allCount: number;
  anyRate: number;
  allRate: number;
}

export interface VsQuestionCount {
  any: { gained: number; lost: number; net: number };
  all: { gained: number; lost: number; net: number };
}

export interface ReplaySummary {
  overall: Record<ReplayVariant, VariantAggregate>;
  byCategory: Record<string, Record<ReplayVariant, VariantAggregate>>;
  vsQuestion: Record<Exclude<ReplayVariant, 'question'>, VsQuestionCount>;
}

export interface SanityCheckResult {
  matched: number;
  total: number;
  rate: number;
  threshold: number;
  mode: 'result-hash' | 'fact-ids' | 'turn1-cache-hash' | 'mixed';
  mismatchedIds: string[];
}

export interface ReplayRunResult {
  dataset: ReplayDataset;
  sanityCheck: SanityCheckResult;
  skipped: { noEvidence: number };
  summary: ReplaySummary;
  perQuestion: ReplayQuestionDetail[];
}

export class ReplayMismatchError extends Error {
  readonly sanityCheck: SanityCheckResult;
  constructor(sanityCheck: SanityCheckResult) {
    const pct = (100 * sanityCheck.rate).toFixed(1);
    const req = (100 * sanityCheck.threshold).toFixed(1);
    const sampleIds = sanityCheck.mismatchedIds.slice(0, 10).join(', ');
    super(
      sanityCheck.total === 0
        ? 'Replay sanity check failed: 0 questions checked (cannot verify replay)'
        : `Replay sanity check failed: model+alts matched ${sanityCheck.matched}/${sanityCheck.total} (${pct}%) < ${req}% threshold (mode: ${sanityCheck.mode})`
            + (sampleIds ? `. First mismatches: ${sampleIds}` : ''),
    );
    this.name = 'ReplayMismatchError';
    this.sanityCheck = sanityCheck;
  }
}

export function recordedBaseline(settings: Record<string, unknown> | undefined): Required<SweepSetting> {
  const altPoolWeight = typeof settings?.altPoolWeight === 'number' && Number.isFinite(settings.altPoolWeight)
    ? settings.altPoolWeight
    : 1;
  const rawM = settings?.altRerankMargin;
  const altRerankMargin = rawM === 'inf' || rawM === 'Infinity'
    ? Infinity
    : typeof rawM === 'number' && Number.isFinite(rawM)
      ? rawM
      : 0;
  const altPoolReserve = typeof settings?.altPoolReserve === 'number' && Number.isInteger(settings.altPoolReserve) && settings.altPoolReserve >= 0
    ? settings.altPoolReserve
    : 0;
  return { altPoolWeight, altRerankMargin, altPoolReserve };
}

function sameSetting(a: SweepSetting, b: SweepSetting): boolean {
  return (
    a.altPoolWeight === b.altPoolWeight
    && a.altRerankMargin === b.altRerankMargin
    && (a.altPoolReserve ?? 0) === (b.altPoolReserve ?? 0)
  );
}

function searchesOf(row: ReplayInputRow): AgentSearchCall[] {
  return Array.isArray(row.searches) ? row.searches : [];
}

function checkToolDefinitionHashIfNeeded(
  rows: readonly ReplayInputRow[],
  protocolToolDefinitionHash: string | undefined,
  enforceSanity: boolean,
): void {
  if (!protocolToolDefinitionHash) return;
  const needsCacheFallback = rows.some((r) => {
    const s = searchesOf(r);
    return s.length > 0 && typeof s[0]!.resultHash !== 'string';
  });
  if (!needsCacheFallback) return;
  const current = recallToolDefinitionHash();
  if (protocolToolDefinitionHash !== current) {
    const msg = `tool definition changed since this run (recorded ${protocolToolDefinitionHash.slice(0, 12)}, current ${current.slice(0, 12)})`;
    if (enforceSanity) throw new Error(`Replay sanity check failed: ${msg}`);
    console.warn(`WARNING (sanity check skipped): ${msg}`);
  }
}

export function detectDataset(doc: Record<string, unknown>): ReplayDataset {
  const protocol = doc.protocol as Record<string, unknown> | undefined;
  const data = doc.data as Record<string, unknown> | undefined;
  if (protocol?.benchmark === 'LongMemEval_S' || data?.variant === 'longmemeval_s_cleaned') {
    return 'longmemeval';
  }
  if (protocol?.benchmark === 'LoCoMo' || (data && typeof data.commit === 'string' && !('variant' in data))) {
    return 'locomo';
  }
  throw new Error('Cannot detect dataset from input file: expected LongMemEval_S or LoCoMo protocol/data block');
}

function parseNonNegNumber(flag: string, raw: string, allowInf: boolean): number {
  const trimmed = raw.trim().toLowerCase();
  if (allowInf && (trimmed === 'inf' || trimmed === 'infinity')) return Infinity;
  const n = Number(trimmed);
  if (trimmed === '' || !Number.isFinite(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative number${allowInf ? ' or inf' : ''}`);
  }
  return n;
}

function parseNonNegInt(flag: string, raw: string): number {
  const trimmed = raw.trim();
  const n = Number(trimmed);
  if (trimmed === '' || !Number.isInteger(n) || n < 0) {
    throw new Error(`${flag} must be a whole number from 0`);
  }
  return n;
}

export function parseReplayArgs(argv: string[]): ReplayCliArgs {
  const arg = (name: string, fallback: string) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
  };
  const opt = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${name} requires a value`);
    return v;
  };
  const from = arg('--from', '').trim();
  if (!from) throw new Error('--from <path> is required');
  const cache = arg('--cache', 'bench-results/cache');
  const out = arg('--out', 'bench-results');
  const only = arg('--only', '').split(',').filter(Boolean);
  const sample = Math.max(0, Number(arg('--sample', '0')) || 0);
  const rawWeight = opt('--alt-pool-weight');
  const rawMargin = opt('--alt-rerank-margin');
  const rawReserve = opt('--alt-pool-reserve');
  const altPoolWeight = rawWeight !== undefined ? parseNonNegNumber('--alt-pool-weight', rawWeight, false) : undefined;
  const altRerankMargin = rawMargin !== undefined ? parseNonNegNumber('--alt-rerank-margin', rawMargin, true) : undefined;
  const altPoolReserve = rawReserve !== undefined ? parseNonNegInt('--alt-pool-reserve', rawReserve) : undefined;
  const sweep = argv.includes('--sweep');
  const sweepReserve = argv.includes('--sweep-reserve');
  const skipSanityCheck = argv.includes('--skip-sanity-check');
  return { from, cache, out, only, sample, altPoolWeight, altRerankMargin, altPoolReserve, sweep, sweepReserve, skipSanityCheck };
}

export function buildVariantQueries(question: string, searches: readonly AgentSearchCall[]): VariantQueryPlan {
  const first = searches[0];
  const firstAlts = first?.altQueries && first.altQueries.length > 0 ? [...first.altQueries] : undefined;
  return {
    question: [{ query: question }],
    'question+alts': [{ query: question, ...(firstAlts ? { alt: firstAlts } : {}) }],
    model: first ? [{ query: first.query }] : [],
    'model+alts': first ? [{ query: first.query, ...(firstAlts ? { alt: firstAlts } : {}) }] : [],
    'all-searches': searches.map((s) => ({
      query: s.query,
      ...(s.altQueries && s.altQueries.length > 0 ? { alt: [...s.altQueries] } : {}),
    })),
  };
}

export function unionFactIds(lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ids of lists) {
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

export function scoreLmeEvidence(
  factIds: readonly string[],
  byId: ReadonlyMap<string, LmeFact>,
  answerSessions: readonly string[],
): { any: boolean; all: boolean } {
  const { turnRank, allRank } = rankResults(
    factIds.map((id) => byId.get(id)),
    [...answerSessions],
  );
  return { any: turnRank !== null, all: allRank !== null };
}

export function scoreLocomoEvidence(
  factIds: readonly string[],
  diaOf: ReadonlyMap<string, readonly string[]>,
  evidence: readonly string[],
): { any: boolean; all: boolean } {
  const wanted = new Set(evidence);
  if (wanted.size === 0) return { any: false, all: false };
  const found = new Set<string>();
  for (const id of factIds) {
    for (const d of diaOf.get(id) ?? []) {
      if (wanted.has(d)) found.add(d);
    }
  }
  return { any: found.size > 0, all: found.size === wanted.size };
}

export function assertSanityCheck(sanity: SanityCheckResult): void {
  if (sanity.total === 0 || sanity.rate < sanity.threshold) {
    throw new ReplayMismatchError(sanity);
  }
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function requestCacheKey(opts: {
  model: string;
  messages: ChatMessage[];
  temperature: number;
  maxTokens?: number;
  tools?: ReturnType<typeof buildRecallAgentTool>[];
}): string {
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    temperature: opts.temperature,
    provider: { data_collection: 'deny' },
    usage: { include: true },
  };
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  if (opts.tools !== undefined && opts.tools.length > 0) body.tools = opts.tools;
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

export function loadAgentAnswerCache(cacheFile: string): Map<string, AgentAnswerCacheEntry> | undefined {
  if (!existsSync(cacheFile)) return undefined;
  const map = new Map<string, AgentAnswerCacheEntry>();
  const raw = readFileSync(cacheFile, 'utf8');
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as AgentAnswerCacheEntry;
      if (entry && typeof entry.key === 'string') {
        map.set(entry.key, {
          key: entry.key,
          text: typeof entry.text === 'string' ? entry.text : '',
          toolCalls: Array.isArray(entry.toolCalls) ? entry.toolCalls : [],
        });
      }
    } catch {
      // Ignore truncated trailing line.
    }
  }
  return map;
}

function verifyTurn1CacheHit(opts: {
  answerCache: ReadonlyMap<string, AgentAnswerCacheEntry>;
  answerModel: string;
  userPrompt: string;
  maxTokens?: number;
  searchHits: readonly (readonly RecallHit[])[];
  recordedFirstFactIds: readonly string[];
}): boolean {
  const firstHits = opts.searchHits[0];
  if (!firstHits || firstHits.length !== opts.recordedFirstFactIds.length) return false;

  const tool = buildRecallAgentTool();
  const turn0Messages: ChatMessage[] = [
    { role: 'system', content: AGENT_SYSTEM_PROMPT },
    { role: 'user', content: opts.userPrompt },
  ];
  const k0 = requestCacheKey({
    model: opts.answerModel,
    messages: turn0Messages,
    temperature: 0,
    maxTokens: opts.maxTokens,
    tools: [tool],
  });
  const res0 = opts.answerCache.get(k0);
  if (!res0 || res0.toolCalls.length === 0) return false;

  const turn1Messages: ChatMessage[] = [
    ...turn0Messages,
    {
      role: 'assistant',
      content: res0.text || null,
      tool_calls: res0.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      })),
    },
  ];

  let searchIdx = 0;
  let executed = 0;
  for (const tc of res0.toolCalls) {
    if (tc.name !== 'recall') {
      turn1Messages.push({ role: 'tool', tool_call_id: tc.id, content: `Unknown tool: ${tc.name}` });
      continue;
    }
    if (executed >= AGENT_MAX_CALLS) {
      turn1Messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: `Search limit reached (${AGENT_MAX_CALLS}). Please answer now using the facts you have.`,
      });
      continue;
    }
    let query = '';
    try {
      const parsed = JSON.parse(tc.arguments) as Record<string, unknown>;
      if (typeof parsed.query === 'string') query = parsed.query.trim();
    } catch {
      // Malformed tool JSON handled below.
    }
    if (!query) {
      turn1Messages.push({ role: 'tool', tool_call_id: tc.id, content: 'Error: query is required.' });
      continue;
    }
    const hits = opts.searchHits[searchIdx++] ?? [];
    executed++;
    const content = hits.length > 0 ? hits.map((h) => h.memory.content).join('\n') : '(no matching facts)';
    turn1Messages.push({ role: 'tool', tool_call_id: tc.id, content });
  }

  const allowTools = executed < AGENT_MAX_CALLS;
  const k1 = requestCacheKey({
    model: opts.answerModel,
    messages: turn1Messages,
    temperature: 0,
    maxTokens: opts.maxTokens,
    ...(allowTools ? { tools: [tool] } : {}),
  });
  return opts.answerCache.has(k1);
}

function summarizeReplay(
  details: readonly ReplayQuestionDetail[],
  categoryOrder: readonly string[],
): ReplaySummary {
  const agg = (rows: readonly ReplayQuestionDetail[]): Record<ReplayVariant, VariantAggregate> => {
    const out = {} as Record<ReplayVariant, VariantAggregate>;
    const n = rows.length;
    for (const v of REPLAY_VARIANTS) {
      const anyCount = rows.filter((r) => r.variants[v].any).length;
      const allCount = rows.filter((r) => r.variants[v].all).length;
      out[v] = {
        questions: n,
        anyCount,
        allCount,
        anyRate: n === 0 ? 0 : anyCount / n,
        allRate: n === 0 ? 0 : allCount / n,
      };
    }
    return out;
  };

  const byCategory: Record<string, Record<ReplayVariant, VariantAggregate>> = {};
  const seenCats = new Set<string>(categoryOrder);
  for (const r of details) seenCats.add(r.category);
  for (const cat of seenCats) {
    const rows = details.filter((r) => r.category === cat);
    if (rows.length > 0) byCategory[cat] = agg(rows);
  }

  const vsQuestion = {} as Record<Exclude<ReplayVariant, 'question'>, VsQuestionCount>;
  for (const v of REPLAY_VARIANTS) {
    if (v === 'question') continue;
    let anyGained = 0;
    let anyLost = 0;
    let allGained = 0;
    let allLost = 0;
    for (const r of details) {
      const qScore = r.variants.question;
      const vScore = r.variants[v];
      if (vScore.any && !qScore.any) anyGained++;
      if (!vScore.any && qScore.any) anyLost++;
      if (vScore.all && !qScore.all) allGained++;
      if (!vScore.all && qScore.all) allLost++;
    }
    vsQuestion[v] = {
      any: { gained: anyGained, lost: anyLost, net: anyGained - anyLost },
      all: { gained: allGained, lost: allLost, net: allGained - allLost },
    };
  }

  return { overall: agg(details), byCategory, vsQuestion };
}

async function runVariantsOnBrain(
  service: MemoryService,
  plan: VariantQueryPlan,
  opts: { project: string; k?: number; plainMemo?: Map<string, RecallHit[]> },
): Promise<{
  variantFactIds: Record<ReplayVariant, string[]>;
  searchHits: RecallHit[][];
}> {
  // Memoize identical (query, alt) calls within one read-only brain snapshot; calls without alt can share plainMemo across settings.
  const memo = new Map<string, RecallHit[]>();
  const runSpec = async (spec: RecallCallSpec): Promise<RecallHit[]> => {
    const hasAlt = spec.alt !== undefined && spec.alt.length > 0;
    if (!hasAlt && opts.plainMemo) {
      const hit = opts.plainMemo.get(spec.query);
      if (hit) return hit;
    }
    const key = canonicalJson({ query: spec.query, alt: spec.alt ?? null });
    const cached = memo.get(key);
    if (cached) return cached;
    const hits = await selectAssistantRecall(service, {
      query: spec.query,
      ...(spec.alt ? { alt: spec.alt } : {}),
      project: opts.project,
      limit: opts.k,
      touch: false,
      readTime: true,
    });
    memo.set(key, hits);
    if (!hasAlt && opts.plainMemo) opts.plainMemo.set(spec.query, hits);
    return hits;
  };

  const searchHits: RecallHit[][] = [];
  for (const spec of plan['all-searches']) {
    searchHits.push(await runSpec(spec));
  }

  const variantFactIds = {} as Record<ReplayVariant, string[]>;
  for (const v of REPLAY_VARIANTS) {
    if (v === 'all-searches') {
      variantFactIds[v] = unionFactIds(searchHits.map((hs) => hs.map((h) => h.memory.id)));
    } else {
      const specs = plan[v];
      if (specs.length === 0) {
        variantFactIds[v] = [];
      } else {
        const hs = await runSpec(specs[0]!);
        variantFactIds[v] = hs.map((h) => h.memory.id);
      }
    }
  }
  return { variantFactIds, searchHits };
}

function finalizeSanity(counts: {
  resultHashMatches: number;
  factIdMatches: number;
  cacheHashMatches: number;
  total: number;
  mismatchedIds: string[];
  threshold: number;
}): SanityCheckResult {
  const matched = counts.resultHashMatches + counts.factIdMatches + counts.cacheHashMatches;
  const rate = counts.total === 0 ? 0 : matched / counts.total;
  const usedModes = [
    counts.resultHashMatches > 0 ? 'result-hash' : null,
    counts.factIdMatches > 0 ? 'fact-ids' : null,
    counts.cacheHashMatches > 0 ? 'turn1-cache-hash' : null,
  ].filter((m): m is 'result-hash' | 'fact-ids' | 'turn1-cache-hash' => m !== null);
  const mode: SanityCheckResult['mode'] =
    usedModes.length > 1 ? 'mixed' : (usedModes[0] ?? 'fact-ids');
  return {
    matched,
    total: counts.total,
    rate,
    threshold: counts.threshold,
    mode,
    mismatchedIds: counts.mismatchedIds,
  };
}

function checkFirstSearchMatch(opts: {
  firstSearch: AgentSearchCall;
  replayedFirstIds: readonly string[];
  searchHits: readonly (readonly RecallHit[])[];
  answerCache?: ReadonlyMap<string, AgentAnswerCacheEntry>;
  answerModel?: string;
  userPrompt: string;
  maxTokens?: number;
}): 'result-hash' | 'fact-ids' | 'turn1-cache-hash' | null {
  if (typeof opts.firstSearch.resultHash === 'string') {
    const got = hashRecallResults((opts.searchHits[0] ?? []).map((h) => h.memory.content));
    return got === opts.firstSearch.resultHash ? 'result-hash' : null;
  }
  if (arraysEqual(opts.replayedFirstIds, opts.firstSearch.factIds)) {
    return 'fact-ids';
  }
  if (
    opts.answerCache
    && opts.answerModel
    && verifyTurn1CacheHit({
      answerCache: opts.answerCache,
      answerModel: opts.answerModel,
      userPrompt: opts.userPrompt,
      maxTokens: opts.maxTokens,
      searchHits: opts.searchHits,
      recordedFirstFactIds: opts.firstSearch.factIds,
    })
  ) {
    return 'turn1-cache-hash';
  }
  return null;
}

export interface ReplayLmeOptions {
  questions: readonly LmeQuestion[];
  rows: readonly ReplayInputRow[];
  dated: boolean;
  k?: number;
  project?: string;
  answerModel?: string;
  answerCache?: ReadonlyMap<string, AgentAnswerCacheEntry>;
  protocolToolDefinitionHash?: string;
  threshold?: number;
  enforceSanity?: boolean;
  makeBrain: (now: () => Date) => { service: MemoryService };
  onProgress?: (done: number, total: number) => void;
}

export async function replayLme(opts: ReplayLmeOptions): Promise<ReplayRunResult> {
  const project = opts.project ?? 'lme';
  const threshold = opts.threshold ?? SANITY_THRESHOLD;
  const enforce = opts.enforceSanity !== false;
  checkToolDefinitionHashIfNeeded(opts.rows, opts.protocolToolDefinitionHash, enforce);
  const qById = new Map(opts.questions.map((q) => [q.id, q]));

  let resultHashMatches = 0;
  let factIdMatches = 0;
  let cacheHashMatches = 0;
  let checkedTotal = 0;
  const mismatchedIds: string[] = [];
  const perQuestion: ReplayQuestionDetail[] = [];

  for (const [idx, row] of opts.rows.entries()) {
    const q = qById.get(row.id);
    if (!q) throw new Error(`LongMemEval question not found in dataset: ${row.id}`);
    const searches = searchesOf(row);

    let at: Date | null = null;
    const { service } = opts.makeBrain(() => at ?? new Date());
    const setDate = opts.dated ? (d: Date | null) => { at = d; } : undefined;
    const stored = await saveLmeQuestion(q, service, { dated: setDate, project });
    if (setDate) setDate(lmeDate(q.questionDate));

    const plan = buildVariantQueries(q.question, searches);
    const { variantFactIds, searchHits } = await runVariantsOnBrain(service, plan, { project, k: opts.k });
    setDate?.(null);

    if (searches.length > 0) {
      checkedTotal++;
      const matched = checkFirstSearchMatch({
        firstSearch: searches[0]!,
        replayedFirstIds: variantFactIds['model+alts'],
        searchHits,
        answerCache: opts.answerCache,
        answerModel: opts.answerModel,
        userPrompt: formatLmeAnswerPrompt(AGENT_HISTORY_PLACEHOLDER, q.questionDate, q.question),
        maxTokens: LME_ANSWER_MAX_TOKENS,
      });
      if (matched === 'result-hash') resultHashMatches++;
      else if (matched === 'fact-ids') factIdMatches++;
      else if (matched === 'turn1-cache-hash') cacheHashMatches++;
      else mismatchedIds.push(q.id);
    }

    const variants = {} as Record<ReplayVariant, VariantScore>;
    for (const v of REPLAY_VARIANTS) {
      const ids = variantFactIds[v];
      const sc = scoreLmeEvidence(ids, stored.byId, q.answerSessions);
      variants[v] = { any: sc.any, all: sc.all, facts: ids.length };
    }
    perQuestion.push({ id: q.id, category: q.type, variants });
    opts.onProgress?.(idx + 1, opts.rows.length);
  }

  const sanityCheck = finalizeSanity({
    resultHashMatches,
    factIdMatches,
    cacheHashMatches,
    total: checkedTotal,
    mismatchedIds,
    threshold,
  });
  if (enforce) assertSanityCheck(sanityCheck);

  return {
    dataset: 'longmemeval',
    sanityCheck,
    skipped: { noEvidence: 0 },
    summary: summarizeReplay(perQuestion, LME_QUESTION_TYPES),
    perQuestion,
  };
}

export interface ReplayLocomoOptions {
  conversations: readonly Conversation[];
  rows: readonly ReplayInputRow[];
  dated: boolean;
  k?: number;
  project?: string;
  answerModel?: string;
  answerCache?: ReadonlyMap<string, AgentAnswerCacheEntry>;
  protocolToolDefinitionHash?: string;
  threshold?: number;
  enforceSanity?: boolean;
  makeBrain: (now: () => Date) => { service: MemoryService };
  onConversation?: (convId: string, done: number, total: number) => void;
}

export async function replayLocomo(opts: ReplayLocomoOptions): Promise<ReplayRunResult> {
  const project = opts.project ?? 'locomo';
  const threshold = opts.threshold ?? SANITY_THRESHOLD;
  const enforce = opts.enforceSanity !== false;
  checkToolDefinitionHashIfNeeded(opts.rows, opts.protocolToolDefinitionHash, enforce);
  const rowById = new Map(opts.rows.map((r) => [r.id, r]));

  let resultHashMatches = 0;
  let factIdMatches = 0;
  let cacheHashMatches = 0;
  let checkedTotal = 0;
  let skippedNoEvidence = 0;
  const mismatchedIds: string[] = [];
  const perQuestion: ReplayQuestionDetail[] = [];
  let doneCount = 0;

  for (const c of opts.conversations) {
    const selectedQs = c.qa.filter((q) => rowById.has(q.id));
    if (selectedQs.length === 0) continue;

    let at: Date | null = null;
    const { service } = opts.makeBrain(() => at ?? new Date());
    const setDate = opts.dated ? (d: Date | null) => { at = d; } : undefined;
    const saved = await saveConversation(c, service, { project, dated: setDate });
    if (setDate && saved.lastDate) setDate(new Date(saved.lastDate.getTime() + 86_400_000));

    for (const q of selectedQs) {
      const row = rowById.get(q.id)!;
      const searches = searchesOf(row);
      const plan = buildVariantQueries(q.question, searches);
      const { variantFactIds, searchHits } = await runVariantsOnBrain(service, plan, { project, k: opts.k });

      if (searches.length > 0) {
        checkedTotal++;
        const matched = checkFirstSearchMatch({
          firstSearch: searches[0]!,
          replayedFirstIds: variantFactIds['model+alts'],
          searchHits,
          answerCache: opts.answerCache,
          answerModel: opts.answerModel,
          userPrompt: formatLocomoAnswerPrompt(
            c.speakers[0],
            AGENT_HISTORY_PLACEHOLDER,
            c.speakers[1],
            AGENT_HISTORY_PLACEHOLDER,
            q.question,
          ),
        });
        if (matched === 'result-hash') resultHashMatches++;
        else if (matched === 'fact-ids') factIdMatches++;
        else if (matched === 'turn1-cache-hash') cacheHashMatches++;
        else mismatchedIds.push(q.id);
      }

      doneCount++;
      if (q.evidence.length === 0) {
        skippedNoEvidence++;
        continue;
      }

      const variants = {} as Record<ReplayVariant, VariantScore>;
      for (const v of REPLAY_VARIANTS) {
        const ids = variantFactIds[v];
        const sc = scoreLocomoEvidence(ids, saved.diaOf, q.evidence);
        variants[v] = { any: sc.any, all: sc.all, facts: ids.length };
      }
      const catName = CATEGORY_NAMES[q.category] ?? String(q.category);
      perQuestion.push({ id: q.id, category: catName, variants });
    }

    setDate?.(null);
    opts.onConversation?.(c.id, doneCount, opts.rows.length);
  }

  const sanityCheck = finalizeSanity({
    resultHashMatches,
    factIdMatches,
    cacheHashMatches,
    total: checkedTotal,
    mismatchedIds,
    threshold,
  });
  if (enforce) assertSanityCheck(sanityCheck);

  return {
    dataset: 'locomo',
    sanityCheck,
    skipped: { noEvidence: skippedNoEvidence },
    summary: summarizeReplay(perQuestion, LOCOMO_CATEGORY_ORDER),
    perQuestion,
  };
}

function memoQueryEmbedder(inner: Embedder): Embedder {
  const queries = new Map<string, Float32Array>();
  return {
    async embed(text, purpose) {
      if (purpose !== 'query') return inner.embed(text, purpose);
      const hit = queries.get(text);
      if (hit) return hit;
      const v = await inner.embed(text, purpose);
      queries.set(text, v);
      return v;
    },
  };
}

function memoReranker(inner: Reranker): Reranker {
  const cache = new Map<string, number[]>();
  return {
    async score(query, texts) {
      const key = `${query}\0${texts.length}\0${texts.join('\0')}`;
      const hit = cache.get(key);
      if (hit) return hit;
      const scores = await inner.score(query, texts);
      cache.set(key, scores);
      return scores;
    },
  };
}

function makeBrainServices(opts: {
  store: MemoryStore;
  embedder: Embedder;
  profile: EmbeddingProfile;
  ownerSaidWeight: number;
  reranker?: Reranker;
  settings: readonly SweepSetting[];
}): MemoryService[] {
  const r = opts.reranker ? memoReranker(opts.reranker) : undefined;
  return opts.settings.map(
    (s) =>
      new MemoryService(opts.store, opts.embedder, {
        duplicateThreshold: opts.profile.duplicate,
        minRecallSimilarity: opts.profile.minRecall,
        recallConfidentSimilarity: opts.profile.confident,
        recallWindow: opts.profile.window,
        reranker: r,
        ownerSaidWeight: opts.ownerSaidWeight,
        keywordWeight: opts.profile.keywordWeight,
        rerankPrior: opts.profile.rerankPrior,
        closeFacts: opts.profile.closeFacts,
        altPoolWeight: s.altPoolWeight,
        altRerankMargin: s.altRerankMargin,
        altPoolReserve: s.altPoolReserve ?? 0,
        keywordPlaces: opts.profile.keywordPlaces,
      }),
  );
}

export interface SweepLmeOptions {
  questions: readonly LmeQuestion[];
  rows: readonly ReplayInputRow[];
  dated: boolean;
  k?: number;
  project?: string;
  answerModel?: string;
  answerCache?: ReadonlyMap<string, AgentAnswerCacheEntry>;
  protocolToolDefinitionHash?: string;
  threshold?: number;
  enforceSanity?: boolean;
  baseline?: SweepSetting;
  grid?: readonly SweepSetting[];
  makeServices: (now: () => Date, grid: readonly SweepSetting[]) => MemoryService[];
  onProgress?: (done: number, total: number) => void;
}

export async function sweepLme(opts: SweepLmeOptions): Promise<ReplaySweepResult> {
  const project = opts.project ?? 'lme';
  const threshold = opts.threshold ?? SANITY_THRESHOLD;
  const grid = opts.grid ?? SWEEP_GRID;
  const baseline = opts.baseline ?? { altPoolWeight: 1, altRerankMargin: 0, altPoolReserve: 0 };
  const baselineIdx = grid.findIndex((s) => sameSetting(s, baseline));
  const enforce = opts.enforceSanity !== false && baselineIdx >= 0;
  checkToolDefinitionHashIfNeeded(opts.rows, opts.protocolToolDefinitionHash, enforce);
  const qById = new Map(opts.questions.map((q) => [q.id, q]));

  let resultHashMatches = 0;
  let factIdMatches = 0;
  let cacheHashMatches = 0;
  let checkedTotal = 0;
  const mismatchedIds: string[] = [];
  const detailsBySetting: ReplayQuestionDetail[][] = grid.map(() => []);

  for (const [idx, row] of opts.rows.entries()) {
    const q = qById.get(row.id);
    if (!q) throw new Error(`LongMemEval question not found in dataset: ${row.id}`);
    const searches = searchesOf(row);

    let at: Date | null = null;
    const services = opts.makeServices(() => at ?? new Date(), grid);
    const setDate = opts.dated ? (d: Date | null) => { at = d; } : undefined;
    const stored = await saveLmeQuestion(q, services[0]!, { dated: setDate, project });
    if (setDate) setDate(lmeDate(q.questionDate));

    const plan = buildVariantQueries(q.question, searches);
    const plainMemo = new Map<string, RecallHit[]>();

    for (let g = 0; g < grid.length; g++) {
      const { variantFactIds, searchHits } = await runVariantsOnBrain(services[g]!, plan, {
        project,
        k: opts.k,
        plainMemo,
      });

      if (g === baselineIdx && searches.length > 0) {
        checkedTotal++;
        const matched = checkFirstSearchMatch({
          firstSearch: searches[0]!,
          replayedFirstIds: variantFactIds['model+alts'],
          searchHits,
          answerCache: opts.answerCache,
          answerModel: opts.answerModel,
          userPrompt: formatLmeAnswerPrompt(AGENT_HISTORY_PLACEHOLDER, q.questionDate, q.question),
          maxTokens: LME_ANSWER_MAX_TOKENS,
        });
        if (matched === 'result-hash') resultHashMatches++;
        else if (matched === 'fact-ids') factIdMatches++;
        else if (matched === 'turn1-cache-hash') cacheHashMatches++;
        else mismatchedIds.push(q.id);
      }

      const variants = {} as Record<ReplayVariant, VariantScore>;
      for (const v of REPLAY_VARIANTS) {
        const ids = variantFactIds[v];
        const sc = scoreLmeEvidence(ids, stored.byId, q.answerSessions);
        variants[v] = { any: sc.any, all: sc.all, facts: ids.length };
      }
      detailsBySetting[g]!.push({ id: q.id, category: q.type, variants });
    }
    setDate?.(null);
    opts.onProgress?.(idx + 1, opts.rows.length);
  }

  let sanityCheck: SanityCheckResult | null = null;
  if (baselineIdx >= 0) {
    sanityCheck = finalizeSanity({
      resultHashMatches,
      factIdMatches,
      cacheHashMatches,
      total: checkedTotal,
      mismatchedIds,
      threshold,
    });
    if (enforce) assertSanityCheck(sanityCheck);
  }

  return {
    dataset: 'longmemeval',
    sanityCheck,
    skipped: { noEvidence: 0 },
    results: grid.map((setting, g) => ({
      setting,
      summary: summarizeReplay(detailsBySetting[g]!, LME_QUESTION_TYPES),
    })),
  };
}

export interface SweepLocomoOptions {
  conversations: readonly Conversation[];
  rows: readonly ReplayInputRow[];
  dated: boolean;
  k?: number;
  project?: string;
  answerModel?: string;
  answerCache?: ReadonlyMap<string, AgentAnswerCacheEntry>;
  protocolToolDefinitionHash?: string;
  threshold?: number;
  enforceSanity?: boolean;
  baseline?: SweepSetting;
  grid?: readonly SweepSetting[];
  makeServices: (now: () => Date, grid: readonly SweepSetting[]) => MemoryService[];
  onConversation?: (convId: string, done: number, total: number) => void;
}

export async function sweepLocomo(opts: SweepLocomoOptions): Promise<ReplaySweepResult> {
  const project = opts.project ?? 'locomo';
  const threshold = opts.threshold ?? SANITY_THRESHOLD;
  const grid = opts.grid ?? SWEEP_GRID;
  const baseline = opts.baseline ?? { altPoolWeight: 1, altRerankMargin: 0, altPoolReserve: 0 };
  const baselineIdx = grid.findIndex((s) => sameSetting(s, baseline));
  const enforce = opts.enforceSanity !== false && baselineIdx >= 0;
  checkToolDefinitionHashIfNeeded(opts.rows, opts.protocolToolDefinitionHash, enforce);
  const rowById = new Map(opts.rows.map((r) => [r.id, r]));

  let resultHashMatches = 0;
  let factIdMatches = 0;
  let cacheHashMatches = 0;
  let checkedTotal = 0;
  let skippedNoEvidence = 0;
  const mismatchedIds: string[] = [];
  const detailsBySetting: ReplayQuestionDetail[][] = grid.map(() => []);
  let doneCount = 0;

  for (const c of opts.conversations) {
    const selectedQs = c.qa.filter((q) => rowById.has(q.id));
    if (selectedQs.length === 0) continue;

    let at: Date | null = null;
    const services = opts.makeServices(() => at ?? new Date(), grid);
    const setDate = opts.dated ? (d: Date | null) => { at = d; } : undefined;
    const saved = await saveConversation(c, services[0]!, { project, dated: setDate });
    if (setDate && saved.lastDate) setDate(new Date(saved.lastDate.getTime() + 86_400_000));

    for (const q of selectedQs) {
      const row = rowById.get(q.id)!;
      const searches = searchesOf(row);
      const plan = buildVariantQueries(q.question, searches);
      const plainMemo = new Map<string, RecallHit[]>();

      for (let g = 0; g < grid.length; g++) {
        const { variantFactIds, searchHits } = await runVariantsOnBrain(services[g]!, plan, {
          project,
          k: opts.k,
          plainMemo,
        });

        if (g === baselineIdx && searches.length > 0) {
          checkedTotal++;
          const matched = checkFirstSearchMatch({
            firstSearch: searches[0]!,
            replayedFirstIds: variantFactIds['model+alts'],
            searchHits,
            answerCache: opts.answerCache,
            answerModel: opts.answerModel,
            userPrompt: formatLocomoAnswerPrompt(
              c.speakers[0],
              AGENT_HISTORY_PLACEHOLDER,
              c.speakers[1],
              AGENT_HISTORY_PLACEHOLDER,
              q.question,
            ),
          });
          if (matched === 'result-hash') resultHashMatches++;
          else if (matched === 'fact-ids') factIdMatches++;
          else if (matched === 'turn1-cache-hash') cacheHashMatches++;
          else mismatchedIds.push(q.id);
        }

        if (q.evidence.length === 0) continue;

        const variants = {} as Record<ReplayVariant, VariantScore>;
        for (const v of REPLAY_VARIANTS) {
          const ids = variantFactIds[v];
          const sc = scoreLocomoEvidence(ids, saved.diaOf, q.evidence);
          variants[v] = { any: sc.any, all: sc.all, facts: ids.length };
        }
        const catName = CATEGORY_NAMES[q.category] ?? String(q.category);
        detailsBySetting[g]!.push({ id: q.id, category: catName, variants });
      }

      doneCount++;
      if (q.evidence.length === 0) skippedNoEvidence++;
    }

    setDate?.(null);
    opts.onConversation?.(c.id, doneCount, opts.rows.length);
  }

  let sanityCheck: SanityCheckResult | null = null;
  if (baselineIdx >= 0) {
    sanityCheck = finalizeSanity({
      resultHashMatches,
      factIdMatches,
      cacheHashMatches,
      total: checkedTotal,
      mismatchedIds,
      threshold,
    });
    if (enforce) assertSanityCheck(sanityCheck);
  }

  return {
    dataset: 'locomo',
    sanityCheck,
    skipped: { noEvidence: skippedNoEvidence },
    results: grid.map((setting, g) => ({
      setting,
      summary: summarizeReplay(detailsBySetting[g]!, LOCOMO_CATEGORY_ORDER),
    })),
  };
}

function fmtSetting(s: SweepSetting): string {
  const m = s.altRerankMargin === Infinity ? 'inf' : String(s.altRerankMargin);
  const r = s.altPoolReserve ?? 0;
  return r > 0 ? `w=${s.altPoolWeight}, m=${m}, r=${r}` : `w=${s.altPoolWeight}, m=${m}`;
}

export function formatSweepTable(dataset: ReplayDataset, sweep: ReplaySweepResult): string {
  const lines: string[] = [];
  const label = dataset === 'longmemeval' ? 'any-turn% / all-sessions%' : 'any% / all% (audited evidence)';
  const colWidth = 15;
  const hasReserve = sweep.results.some((r) => (r.setting.altPoolReserve ?? 0) > 0);
  const settingWidth = hasReserve ? 20 : 16;
  const fmtCell = (a: VariantAggregate) =>
    `${(100 * a.anyRate).toFixed(1)}% / ${(100 * a.allRate).toFixed(1)}%`.padStart(colWidth);
  const labelOf = (s: SweepSetting) => {
    const m = s.altRerankMargin === Infinity ? 'inf' : String(s.altRerankMargin);
    const r = s.altPoolReserve ?? 0;
    return hasReserve ? `w=${s.altPoolWeight}, m=${m}, r=${r}` : fmtSetting(s);
  };

  lines.push(`${dataset === 'longmemeval' ? 'LongMemEval_S' : 'LoCoMo'} Phase B1 sweep — cells: ${label}`);
  lines.push(
    `${'setting'.padEnd(settingWidth)}  ${REPLAY_VARIANTS.map((v) => v.padStart(colWidth)).join('  ')}  ${'q+alts net(a/A)'.padStart(16)}`,
  );
  for (const { setting, summary } of sweep.results) {
    const o = summary.overall;
    const vs = summary.vsQuestion['question+alts'];
    const net = `${vs.any.net >= 0 ? '+' : ''}${vs.any.net} / ${vs.all.net >= 0 ? '+' : ''}${vs.all.net}`;
    lines.push(
      `${labelOf(setting).padEnd(settingWidth)}  ${REPLAY_VARIANTS.map((v) => fmtCell(o[v])).join('  ')}  ${net.padStart(16)}`,
    );
  }
  return lines.join('\n');
}

export function selectReplayRows(
  rows: readonly ReplayInputRow[],
  dataset: ReplayDataset,
  opts: { only: readonly string[]; sample: number },
): ReplayInputRow[] {
  if (opts.only.length > 0) {
    const wanted = new Set(opts.only);
    return rows.filter((r) => wanted.has(r.id));
  }
  if (opts.sample > 0) {
    const catOf = (r: ReplayInputRow): string =>
      dataset === 'longmemeval'
        ? String(r.type ?? r.category ?? '')
        : String(r.categoryName ?? CATEGORY_NAMES[Number(r.category)] ?? r.category ?? '');
    const order = dataset === 'longmemeval' ? LME_QUESTION_TYPES : LOCOMO_CATEGORY_ORDER;
    const out: ReplayInputRow[] = [];
    for (const c of order) {
      const of = rows.filter((r) => catOf(r) === c);
      const take = Math.min(opts.sample, of.length);
      const step = of.length / (take || 1);
      for (let i = 0; i < take; i++) out.push(of[Math.floor(i * step)]!);
    }
    return out;
  }
  return [...rows];
}

export function formatReplayTable(dataset: ReplayDataset, summary: ReplaySummary): string {
  const lines: string[] = [];
  const label = dataset === 'longmemeval' ? 'any-turn% / all-sessions%' : 'any% / all% (audited evidence)';
  const catWidth = dataset === 'longmemeval' ? 26 : 14;
  const colWidth = 15;
  const fmtCell = (a: VariantAggregate) =>
    `${(100 * a.anyRate).toFixed(1)}% / ${(100 * a.allRate).toFixed(1)}%`.padStart(colWidth);
  const fmtRow = (name: string, byVar: Record<ReplayVariant, VariantAggregate>) =>
    `${name.padEnd(catWidth)} ${String(byVar.question.questions).padStart(4)}  ${REPLAY_VARIANTS.map((v) => fmtCell(byVar[v])).join('  ')}`;

  lines.push(`${dataset === 'longmemeval' ? 'LongMemEval_S' : 'LoCoMo'} search replay — cells: ${label}`);
  lines.push(
    `${'category'.padEnd(catWidth)} ${'qs'.padStart(4)}  ${REPLAY_VARIANTS.map((v) => v.padStart(colWidth)).join('  ')}`,
  );
  const order = dataset === 'longmemeval' ? LME_QUESTION_TYPES : LOCOMO_CATEGORY_ORDER;
  for (const cat of order) {
    if (summary.byCategory[cat]) lines.push(fmtRow(cat, summary.byCategory[cat]!));
  }
  for (const [cat, vals] of Object.entries(summary.byCategory)) {
    if (!order.includes(cat)) lines.push(fmtRow(cat, vals));
  }
  lines.push(fmtRow('all', summary.overall));

  lines.push('');
  const anyLabel = dataset === 'longmemeval' ? 'any-turn' : 'any';
  const allLabel = dataset === 'longmemeval' ? 'all-sessions' : 'all';
  lines.push(`Head-to-head vs question (+found when question missed / -missed when question found):`);
  for (const v of REPLAY_VARIANTS) {
    if (v === 'question') continue;
    const c = summary.vsQuestion[v];
    const fmtNet = (n: number) => `${n >= 0 ? '+' : ''}${n}`;
    lines.push(
      `  ${v.padEnd(14)} ${anyLabel}: +${c.any.gained} / -${c.any.lost} (net ${fmtNet(c.any.net)})   ${allLabel}: +${c.all.gained} / -${c.all.lost} (net ${fmtNet(c.all.net)})`,
    );
  }
  return lines.join('\n');
}

function shortModelName(dataset: ReplayDataset, fullModel: string | undefined): string | undefined {
  if (!fullModel) return undefined;
  const map = dataset === 'longmemeval' ? LME_ANSWER_MODELS : LOCOMO_ANSWER_MODELS;
  for (const [short, full] of Object.entries(map)) {
    if (full === fullModel) return short;
  }
  return undefined;
}

async function main(): Promise<void> {
  const args = parseReplayArgs(process.argv.slice(2));
  const raw = JSON.parse(readFileSync(args.from, 'utf8')) as Record<string, unknown>;
  const dataset = detectDataset(raw);
  const protocol = (raw.protocol ?? {}) as Record<string, unknown>;
  if (raw.mode !== 'agent' && protocol.mode !== 'agent') {
    throw new Error(`Input file ${args.from} is not an agent-mode result file`);
  }
  if (!Array.isArray(raw.perQuestion)) {
    throw new Error(`Input file ${args.from} has no perQuestion array`);
  }

  const allRows = raw.perQuestion as ReplayInputRow[];
  const rows = selectReplayRows(allRows, dataset, { only: args.only, sample: args.sample });
  const settings = (raw.settings ?? {}) as Record<string, unknown>;
  const retrieval = (protocol.retrieval ?? {}) as Record<string, unknown>;

  const dated = typeof protocol.dated === 'boolean'
    ? protocol.dated
    : typeof settings.dated === 'boolean'
      ? settings.dated
      : true;
  const k = retrieval.selection === 'top-k' && typeof retrieval.k === 'number'
    ? retrieval.k
    : typeof settings.k === 'number'
      ? settings.k
      : undefined;
  const rerank = raw.reranker !== null;
  const embedModelName = typeof raw.embedModel === 'string'
    ? raw.embedModel
    : typeof settings.id === 'string'
      ? settings.id
      : process.env.EMBED_MODEL;
  const baseProfile = profileFor(embedModelName);
  const baseline = recordedBaseline(settings);
  const protocolToolDefinitionHash = typeof protocol.toolDefinitionHash === 'string'
    ? protocol.toolDefinitionHash
    : undefined;
  const profile: EmbeddingProfile = {
    ...baseProfile,
    altPoolWeight: args.altPoolWeight ?? baseline.altPoolWeight,
    altRerankMargin: args.altRerankMargin ?? baseline.altRerankMargin,
    altPoolReserve: args.altPoolReserve ?? baseline.altPoolReserve,
  };
  const isBaseline = sameSetting(profile, baseline);
  const isTuned = !isBaseline;
  const weight = typeof settings.ownerSaidWeight === 'number'
    ? settings.ownerSaidWeight
    : (ownerSaidWeight(process.env.OWNER_SAID_WEIGHT) ?? profile.ownerSaidWeight);

  const answerModel = typeof raw.answerModel === 'string' ? raw.answerModel : undefined;
  const modelShort = shortModelName(dataset, answerModel);
  const cachePrefix = dataset === 'longmemeval' ? 'lme' : 'locomo';
  const answerCacheFile = modelShort ? answerCachePath(args.cache, `${cachePrefix}-${modelShort}-agent`) : undefined;
  const answerCache = answerCacheFile ? loadAgentAnswerCache(answerCacheFile) : undefined;

  const inner = await createLocalEmbedder({
    modelDir: process.env.MODEL_DIR ?? './models',
    allowRemote: false,
    model: profile,
  });
  const reranker = rerank
    ? await createLocalReranker({ modelDir: process.env.MODEL_DIR ?? './models', allowRemote: false })
    : undefined;

  const started = Date.now();
  const day = new Date().toISOString().slice(0, 10);

  if (args.sweep || args.sweepReserve) {
    const rawGrid: SweepSetting[] = args.sweepReserve
      ? [
          baseline,
          ...RESERVE_SWEEP_VALUES.map((altPoolReserve) => ({
            altPoolWeight: args.altPoolWeight ?? 0.25,
            altRerankMargin: args.altRerankMargin ?? 1,
            altPoolReserve,
          })),
        ]
      : [baseline, ...SWEEP_GRID];
    const sweepGrid: SweepSetting[] = [];
    for (const s of rawGrid) {
      if (!sweepGrid.some((x) => sameSetting(x, s))) sweepGrid.push(s);
    }
    const queryCachedInner = memoQueryEmbedder(inner);
    let sweep: ReplaySweepResult;
    if (dataset === 'longmemeval') {
      const questions = await loadLongMemEval(args.cache);
      const { embedder, stats: embStats } = cachedPassageEmbedder(
        queryCachedInner,
        join(args.cache, `lme-embeddings-${profile.id}.bin`),
      );
      sweep = await sweepLme({
        questions,
        rows,
        dated,
        k,
        answerModel,
        answerCache,
        protocolToolDefinitionHash,
        enforceSanity: !args.skipSanityCheck,
        baseline,
        grid: sweepGrid,
        makeServices: (now, grid) =>
          makeBrainServices({
            store: new MemoryStore(openDb(':memory:'), now),
            embedder,
            profile,
            ownerSaidWeight: weight,
            reranker,
            settings: grid,
          }),
        onProgress: (done, total) => {
          if (done % 25 === 0 || done === total) {
            const { hits, misses } = embStats();
            console.log(
              `${done}/${total} questions, ${((Date.now() - started) / 1000).toFixed(0)} s, ${hits} cached / ${misses} new embeddings`,
            );
          }
        },
      });
    } else {
      const conversations = parseLocomo(
        (await loadPinnedLocomoFile(
          args.cache,
          'locomo10.json',
          LOCOMO_URL,
          LOCOMO_SHA256,
          `LoCoMo (snap-research/locomo at ${LOCOMO_COMMIT.slice(0, 7)}, CC BY-NC 4.0)`,
        )).toString('utf8'),
      );
      applyAudit(
        conversations,
        (await loadPinnedLocomoFile(
          args.cache,
          'locomo-audit-errors.json',
          LOCOMO_AUDIT_URL,
          LOCOMO_AUDIT_SHA256,
          `the LoCoMo audit (dial481/locomo-audit at ${LOCOMO_AUDIT_COMMIT.slice(0, 7)}, CC BY-NC 4.0)`,
        )).toString('utf8'),
      );
      sweep = await sweepLocomo({
        conversations,
        rows,
        dated,
        k,
        answerModel,
        answerCache,
        protocolToolDefinitionHash,
        enforceSanity: !args.skipSanityCheck,
        baseline,
        grid: sweepGrid,
        makeServices: (now, grid) =>
          makeBrainServices({
            store: new MemoryStore(openDb(':memory:'), now),
            embedder: queryCachedInner,
            profile,
            ownerSaidWeight: weight,
            reranker,
            settings: grid,
          }),
        onConversation: (convId, done, total) => {
          console.log(`${convId}: ${done}/${total} questions, ${((Date.now() - started) / 1000).toFixed(0)} s`);
        },
      });
    }

    const seconds = (Date.now() - started) / 1000;
    if (sweep.sanityCheck) {
      const sc = sweep.sanityCheck;
      const baseLabel = fmtSetting(baseline);
      if (args.skipSanityCheck) {
        console.log(
          `\nBaseline sanity check (${baseLabel}) skipped via --skip-sanity-check (observed ${sc.matched}/${sc.total} = ${(100 * sc.rate).toFixed(1)}% via ${sc.mode})`,
        );
      } else {
        console.log(
          `\nBaseline sanity check (${baseLabel}): ${sc.matched}/${sc.total} (${(100 * sc.rate).toFixed(1)}%) matched via ${sc.mode} (threshold ${(100 * sc.threshold).toFixed(1)}%)`,
        );
      }
    }
    if (sweep.skipped.noEvidence > 0) {
      console.log(`Skipped ${sweep.skipped.noEvidence} questions without evidence.`);
    }
    console.log('');
    console.log(formatSweepTable(dataset, sweep));
    console.log(`\nCompleted sweep in ${seconds.toFixed(1)} s.`);

    mkdirSync(args.out, { recursive: true });
    const fileTag = args.sweepReserve ? 'replay-sweep-reserve' : 'replay-sweep';
    const outPath = join(args.out, `${fileTag}-${dataset}-${day}.json`);
    writeFileSync(
      outPath,
      JSON.stringify(
        {
          date: day,
          dataset,
          from: args.from,
          embedModel: profile.id,
          reranker: rerank ? RERANK_MODEL : null,
          settings: { dated, k: k ?? null, ownerSaidWeight: weight, sample: args.sample, only: args.only },
          seconds,
          sanityCheckSkipped: args.skipSanityCheck,
          sanityCheck: sweep.sanityCheck,
          skipped: sweep.skipped,
          results: sweep.results.map(({ setting, summary }) => ({
            setting: {
              altPoolWeight: setting.altPoolWeight,
              altRerankMargin: setting.altRerankMargin === Infinity ? 'inf' : setting.altRerankMargin,
              altPoolReserve: setting.altPoolReserve ?? 0,
            },
            summary,
          })),
        },
        null,
        2,
      ),
    );
    console.log(`Wrote ${outPath}`);
    return;
  }

  let run: ReplayRunResult;

  if (dataset === 'longmemeval') {
    const questions = await loadLongMemEval(args.cache);
    const { embedder, stats: embStats } = cachedPassageEmbedder(
      inner,
      join(args.cache, `lme-embeddings-${profile.id}.bin`),
    );
    run = await replayLme({
      questions,
      rows,
      dated,
      k,
      answerModel,
      answerCache,
      protocolToolDefinitionHash,
      enforceSanity: isBaseline && !args.skipSanityCheck,
      makeBrain: (now) => createLmeBrain({ embedder, profile, ownerSaidWeight: weight, reranker, now }),
      onProgress: (done, total) => {
        if (done % 25 === 0 || done === total) {
          const { hits, misses } = embStats();
          console.log(
            `${done}/${total} questions, ${((Date.now() - started) / 1000).toFixed(0)} s, ${hits} cached / ${misses} new embeddings`,
          );
        }
      },
    });
  } else {
    const conversations = parseLocomo(
      (await loadPinnedLocomoFile(
        args.cache,
        'locomo10.json',
        LOCOMO_URL,
        LOCOMO_SHA256,
        `LoCoMo (snap-research/locomo at ${LOCOMO_COMMIT.slice(0, 7)}, CC BY-NC 4.0)`,
      )).toString('utf8'),
    );
    applyAudit(
      conversations,
      (await loadPinnedLocomoFile(
        args.cache,
        'locomo-audit-errors.json',
        LOCOMO_AUDIT_URL,
        LOCOMO_AUDIT_SHA256,
        `the LoCoMo audit (dial481/locomo-audit at ${LOCOMO_AUDIT_COMMIT.slice(0, 7)}, CC BY-NC 4.0)`,
      )).toString('utf8'),
    );
    run = await replayLocomo({
      conversations,
      rows,
      dated,
      k,
      answerModel,
      answerCache,
      protocolToolDefinitionHash,
      enforceSanity: isBaseline && !args.skipSanityCheck,
      makeBrain: (now) => {
        const store = new MemoryStore(openDb(':memory:'), now);
        const service = new MemoryService(store, inner, {
          duplicateThreshold: profile.duplicate,
          minRecallSimilarity: profile.minRecall,
          recallConfidentSimilarity: profile.confident,
          recallWindow: profile.window,
          reranker,
          ownerSaidWeight: weight,
          keywordWeight: profile.keywordWeight,
          rerankPrior: profile.rerankPrior,
          closeFacts: profile.closeFacts,
          altPoolWeight: profile.altPoolWeight,
          altRerankMargin: profile.altRerankMargin,
          altPoolReserve: profile.altPoolReserve,
          keywordPlaces: profile.keywordPlaces,
        });
        return { service };
      },
      onConversation: (convId, done, total) => {
        console.log(`${convId}: ${done}/${total} questions, ${((Date.now() - started) / 1000).toFixed(0)} s`);
      },
    });
  }

  const seconds = (Date.now() - started) / 1000;
  const sc = run.sanityCheck;
  if (isTuned) {
    const mStr = profile.altRerankMargin === Infinity ? 'inf' : String(profile.altRerankMargin);
    console.log(
      `\nTuned replay (altPoolWeight=${profile.altPoolWeight}, altRerankMargin=${mStr}, altPoolReserve=${profile.altPoolReserve}): model+alts matched baseline on ${sc.matched}/${sc.total} (${(100 * sc.rate).toFixed(1)}%)`,
    );
  } else if (args.skipSanityCheck) {
    console.log(
      `\nSanity check SKIPPED via --skip-sanity-check (would have ${sc.rate >= sc.threshold ? 'passed' : 'FAILED'}: ${sc.matched}/${sc.total} = ${(100 * sc.rate).toFixed(1)}% via ${sc.mode}, threshold ${(100 * sc.threshold).toFixed(1)}%)`,
    );
  } else {
    console.log(
      `\nSanity check (model+alts): ${sc.matched}/${sc.total} (${(100 * sc.rate).toFixed(1)}%) matched via ${sc.mode} (threshold ${(100 * sc.threshold).toFixed(1)}%)`,
    );
  }
  if (run.skipped.noEvidence > 0) {
    console.log(`Skipped ${run.skipped.noEvidence} questions without evidence.`);
  }
  console.log('');
  console.log(formatReplayTable(dataset, run.summary));
  console.log(`\nCompleted in ${seconds.toFixed(1)} s.`);

  mkdirSync(args.out, { recursive: true });
  const mTag = profile.altRerankMargin === Infinity ? 'inf' : String(profile.altRerankMargin);
  const rTag = profile.altPoolReserve > 0 ? `-r${profile.altPoolReserve}` : '';
  const suffix = isTuned ? `-w${profile.altPoolWeight}-m${mTag}${rTag}` : '';
  const outPath = join(args.out, `replay-${dataset}-${day}${suffix}.json`);
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        date: day,
        dataset,
        from: args.from,
        embedModel: profile.id,
        reranker: rerank ? RERANK_MODEL : null,
        settings: {
          dated,
          k: k ?? null,
          ownerSaidWeight: weight,
          altPoolWeight: profile.altPoolWeight,
          altRerankMargin: profile.altRerankMargin === Infinity ? 'inf' : profile.altRerankMargin,
          altPoolReserve: profile.altPoolReserve,
          keywordPlaces: profile.keywordPlaces,
          sample: args.sample,
          only: args.only,
        },
        seconds,
        sanityCheckSkipped: args.skipSanityCheck,
        sanityCheck: run.sanityCheck,
        skipped: run.skipped,
        summary: run.summary,
        perQuestion: run.perQuestion,
      },
      null,
      2,
    ),
  );
  console.log(`Wrote ${outPath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    if (err instanceof ReplayMismatchError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}
