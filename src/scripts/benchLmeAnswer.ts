/**
 * npm run bench:lme-answer [-- --cache <dir>] [--out <dir>] [--sample <per category>] [--only <id,...>] [--k <n>]
 *   [--rerank on|off] [--dated|--undated] [--answer-model gpt-4o|gpt-4o-mini] [--mode single|agent] [--max-dollars <n>] [--parallel <n>]
 *
 * End-to-end LongMemEval_S answer accuracy benchmark: retrieves facts with BrainAI's MCP recall selection
 * (MCP_RECALL_DEFAULT 12 within RECALL_BUDGET, or --k n), answers using the pinned LongMemEval facts+CoT prompt,
 * and judges using LongMemEval's pinned GPT-4o judge templates.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_HISTORY_PLACEHOLDER,
  recallToolDefinitionHash,
  runRecallAgent,
  type AgentSearchCall,
} from '../bench/agent.js';
import {
  answerCachePath,
  buildUsageBreakdown,
  createOpenRouterClient,
  DEFAULT_MAX_DOLLARS,
  DEFAULT_PARALLEL,
  EmptyReplyError,
  parseMaxDollars,
  readOpenRouterKey,
  runPool,
  type OpenRouterClient,
  type UsageBreakdown,
} from '../bench/openrouter.js';
import { ownerSaidWeight } from '../config.js';
import { MCP_RECALL_DEFAULT, RECALL_BUDGET, selectAssistantRecall } from '../mcp/assistantRecall.js';
import { createLocalEmbedder } from '../memory/embedder.js';
import { profileFor } from '../memory/embeddingProfile.js';
import {
  cachedPassageEmbedder,
  categoryOf,
  createLmeBrain,
  LME_CATEGORIES,
  LME_REVISION,
  LME_SHA256,
  lmeDate,
  loadLongMemEval,
  saveLmeQuestion,
  selectLmeQuestions,
  type LmeQuestion,
} from '../memory/longmemeval.js';
import { createLocalReranker, RERANK_MODEL } from '../memory/reranker.js';
import type { MemoryService } from '../memory/service.js';

export const LME_ANSWER_MODELS: Record<string, string> = {
  // Zep's paper (arXiv 2501.13956, 4.1) answered with gpt-4o-2024-11-20; the judge stays LongMemEval's own gpt-4o-2024-08-06.
  'gpt-4o': 'openai/gpt-4o-2024-11-20',
  'gpt-4o-mini': 'openai/gpt-4o-mini-2024-07-18',
};
export const LME_JUDGE_MODEL = 'openai/gpt-4o-2024-08-06';
/** Upstream LongMemEval run_generation.py default gen_length when cot=true. */
export const LME_ANSWER_MAX_TOKENS = 800;
export const LME_JUDGE_MAX_TOKENS = 10;
export const LME_QUESTION_TYPES = LME_CATEGORIES.filter((c) => c !== 'abstention');

export function resolveLmeAnswerModel(short: string): string {
  const id = LME_ANSWER_MODELS[short];
  if (!id) throw new Error(`--answer-model must be one of ${Object.keys(LME_ANSWER_MODELS).join(', ')}`);
  return id;
}

function fillPlaceholders(template: string, values: string[]): string {
  const parts = template.split('{}');
  if (parts.length - 1 !== values.length) throw new Error('Placeholder count mismatch');
  let out = parts[0]!;
  for (let i = 0; i < values.length; i++) out += values[i]! + parts[i + 1]!;
  return out;
}

// Verbatim from LongMemEval (answer_prompt_template for facts with cot, lines 64–65):
// URL: https://raw.githubusercontent.com/xiaowu0162/LongMemEval/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/generation/run_generation.py
// Commit: 9e0b455f4ef0e2ab8f2e582289761153549043fc
// Licence: MIT, Copyright (c) 2024 Di Wu
export const LME_ANSWER_PROMPT_TEMPLATE =
  'I will give you several facts extracted from history chats between you and a user. Please answer the question based on the relevant facts. Answer the question step by step: first extract all the relevant information, and then reason over the information to get the answer.\n\n\nHistory Chats:\n\n{}\n\nCurrent Date: {}\nQuestion: {}\nAnswer (step by step):';

export function formatLmeAnswerPrompt(history: string, questionDate: string, question: string): string {
  return fillPlaceholders(LME_ANSWER_PROMPT_TEMPLATE, [history, questionDate, question]);
}

// Verbatim from LongMemEval (get_anscheck_prompt, all five templates):
// URL: https://raw.githubusercontent.com/xiaowu0162/LongMemEval/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/evaluation/evaluate_qa.py
// Commit: 9e0b455f4ef0e2ab8f2e582289761153549043fc
// Licence: MIT, Copyright (c) 2024 Di Wu
export const LME_JUDGE_TEMPLATES = {
  standard:
    'I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.',
  temporal:
    "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.",
  knowledgeUpdate:
    'I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.',
  preference:
    "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: {}\n\nRubric: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.",
  abstention:
    'I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: {}\n\nExplanation: {}\n\nModel Response: {}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.',
} as const;

export function formatLmeJudgePrompt(task: string, question: string, answer: string, response: string, abstention: boolean): string {
  if (abstention) return fillPlaceholders(LME_JUDGE_TEMPLATES.abstention, [question, answer, response]);
  if (task === 'single-session-user' || task === 'single-session-assistant' || task === 'multi-session') {
    return fillPlaceholders(LME_JUDGE_TEMPLATES.standard, [question, answer, response]);
  }
  if (task === 'temporal-reasoning') return fillPlaceholders(LME_JUDGE_TEMPLATES.temporal, [question, answer, response]);
  if (task === 'knowledge-update') return fillPlaceholders(LME_JUDGE_TEMPLATES.knowledgeUpdate, [question, answer, response]);
  if (task === 'single-session-preference') return fillPlaceholders(LME_JUDGE_TEMPLATES.preference, [question, answer, response]);
  throw new Error(`Unsupported LongMemEval task type: ${task}`);
}

/** Matches LongMemEval's evaluate_qa.py: `'yes' in eval_response.lower()`. */
export function parseLmeJudgeReply(reply: string): boolean {
  return reply.toLowerCase().includes('yes');
}

/** Evaluates a LongMemEval judge reply and flags replies containing neither "yes" nor "no" as judge errors. */
export function judgeLmeReply(reply: string): { correct: boolean; judgeError: boolean } {
  const low = reply.toLowerCase();
  const hasYes = low.includes('yes');
  const hasNo = low.includes('no');
  return { correct: hasYes, judgeError: !hasYes && !hasNo };
}

export const LME_PROMPT_COMMIT = '9e0b455f4ef0e2ab8f2e582289761153549043fc';
export const LME_ANSWER_PROMPT_URL = `https://raw.githubusercontent.com/xiaowu0162/LongMemEval/${LME_PROMPT_COMMIT}/src/generation/run_generation.py`;
export const LME_JUDGE_PROMPT_URL = `https://raw.githubusercontent.com/xiaowu0162/LongMemEval/${LME_PROMPT_COMMIT}/src/evaluation/evaluate_qa.py`;

export interface LmeProtocol {
  benchmark: 'LongMemEval_S';
  mode: 'single' | 'agent';
  prompts: {
    answer: { source: string; commit: string; template: string };
    judge: { source: string; commit: string; template: string };
  };
  models: { answer: string; judge: string };
  maxTokens: { answer: number; judge: number };
  roles: { answer: string[]; judge: string[] };
  formatting: string;
  dated: boolean;
  retrieval:
    | { selection: 'top-k'; k: number }
    | { selection: 'mcp-assistant-default'; limit: number; budget: { budget: number; min: number } };
  toolDefinitionHash?: string;
  knownDeviations: string[];
}

export function buildLmeProtocol(opts: {
  mode: 'single' | 'agent';
  answerModel: string;
  judgeModel: string;
  dated: boolean;
  k?: number;
}): LmeProtocol {
  return {
    benchmark: 'LongMemEval_S',
    mode: opts.mode,
    prompts: {
      answer: {
        source: LME_ANSWER_PROMPT_URL,
        commit: LME_PROMPT_COMMIT,
        template: 'answer_prompt_template (facts + cot, lines 64-65)',
      },
      judge: {
        source: LME_JUDGE_PROMPT_URL,
        commit: LME_PROMPT_COMMIT,
        template: 'get_anscheck_prompt (all 5 templates)',
      },
    },
    models: { answer: opts.answerModel, judge: opts.judgeModel },
    maxTokens: { answer: LME_ANSWER_MAX_TOKENS, judge: LME_JUDGE_MAX_TOKENS },
    roles: {
      answer: opts.mode === 'agent' ? ['system', 'user', 'assistant', 'tool'] : ['user'],
      judge: ['user'],
    },
    formatting: opts.mode === 'agent'
      ? 'recall tool returns facts in recall order, one per line; initial prompt replaces history with "(use the recall tool)"'
      : 'facts in recall order, one per line ("Speaker on date: content")',
    dated: opts.dated,
    retrieval: opts.k !== undefined
      ? { selection: 'top-k', k: opts.k }
      : { selection: 'mcp-assistant-default', limit: MCP_RECALL_DEFAULT, budget: RECALL_BUDGET },
    ...(opts.mode === 'agent' ? { toolDefinitionHash: recallToolDefinitionHash() } : {}),
    knownDeviations: [
      'Facts are passed in recall order, one per line, rather than grouped/sorted into session blocks as in upstream LongMemEval.',
      ...(opts.mode === 'agent'
        ? ['Agent mode (multi-turn recall tool use, up to 3 calls) is not part of any published LongMemEval protocol; results are not comparable to single-shot scores.']
        : []),
    ],
  };
}

export function lmeOutputFilename(opts: {
  day: string;
  scope: string;
  answerModelShort: string;
  mode: 'single' | 'agent';
  partial: boolean;
}): string {
  return `lme-answer-${opts.day}-${opts.scope}-${opts.answerModelShort}${opts.mode === 'agent' ? '-agent' : ''}${opts.partial ? '-partial' : ''}.json`;
}

export function writeLmeResultFile(opts: {
  outDir: string;
  day: string;
  scope: string;
  answerModelShort: string;
  mode: 'single' | 'agent';
  payload: Record<string, unknown> & { stoppedEarly: string | null };
}): string {
  mkdirSync(opts.outDir, { recursive: true });
  const outPath = join(
    opts.outDir,
    lmeOutputFilename({
      day: opts.day,
      scope: opts.scope,
      answerModelShort: opts.answerModelShort,
      mode: opts.mode,
      partial: opts.payload.stoppedEarly !== null,
    }),
  );
  writeFileSync(outPath, JSON.stringify(opts.payload, null, 2));
  return outPath;
}

export interface LmeCategoryAccuracy {
  questions: number;
  correct: number;
  accuracy: number;
}

export interface LmeAnswerTotals {
  overall: LmeCategoryAccuracy;
  /** Official LongMemEval grouping by question_type (abstention questions stay inside their type). */
  byType: Record<string, LmeCategoryAccuracy>;
  /** Official LongMemEval task-averaged accuracy: mean of the accuracies in byType. */
  taskAveragedByType: number;
  /** Extra clearly labelled accuracy over abstention (_abs) questions alone; null if none were evaluated. */
  abstention: LmeCategoryAccuracy | null;
  /** BrainAI split grouping with abstention separated as its own category. */
  byCategory: Record<string, LmeCategoryAccuracy>;
  /** Mean of the present category accuracies across the 6 task categories plus abstention. */
  taskAveraged: number;
  /** Mean of the present non-abstention category accuracies (the 6 LongMemEval question types). */
  taskAveragedNonAbstention: number;
  answerErrors: number;
  judgeErrors: number;
  tokens: { prompt: number; completion: number; total: number };
  dollars: number;
  usage: UsageBreakdown;
}

export interface LmeAnswerRow {
  id: string;
  type: string;
  category: string;
  abstention: boolean;
  question: string;
  goldAnswer: string;
  facts: { id: string; rank: number }[];
  searches?: AgentSearchCall[];
  answer: string;
  judgeReply: string;
  correct: boolean;
  judgeError: boolean;
  error?: string;
}

export function scoreLmeAnswers(
  rows: { id: string; type: string; category: string; abstention: boolean; correct: boolean; judgeError?: boolean; error?: string }[],
): Omit<LmeAnswerTotals, 'tokens' | 'dollars' | 'usage'> {
  const agg = (rs: { correct: boolean }[]): LmeCategoryAccuracy => {
    const questions = rs.length;
    const correct = rs.filter((r) => r.correct).length;
    return { questions, correct, accuracy: questions === 0 ? 0 : correct / questions };
  };
  const byType: Record<string, LmeCategoryAccuracy> = {};
  const seenTypes = new Set<string>(LME_QUESTION_TYPES);
  for (const r of rows) seenTypes.add(r.type);
  for (const t of seenTypes) {
    const rs = rows.filter((r) => r.type === t);
    if (rs.length > 0) byType[t] = agg(rs);
  }
  const absRows = rows.filter((r) => r.abstention);
  const abstention = absRows.length > 0 ? agg(absRows) : null;

  const byCategory: Record<string, LmeCategoryAccuracy> = {};
  for (const c of LME_CATEGORIES) {
    const rs = rows.filter((r) => r.category === c);
    if (rs.length > 0) byCategory[c] = agg(rs);
  }
  const allCats = Object.values(byCategory);
  const nonAbsCats = Object.entries(byCategory).filter(([k]) => k !== 'abstention').map(([, v]) => v);
  const mean = (xs: LmeCategoryAccuracy[]) => (xs.length === 0 ? 0 : xs.reduce((a, x) => a + x.accuracy, 0) / xs.length);
  return {
    overall: agg(rows),
    byType,
    taskAveragedByType: mean(Object.values(byType)),
    abstention,
    byCategory,
    taskAveraged: mean(allCats),
    taskAveragedNonAbstention: mean(nonAbsCats),
    answerErrors: rows.filter((r) => r.error !== undefined && !r.judgeError).length,
    judgeErrors: rows.filter((r) => r.judgeError === true).length,
  };
}

export interface RunLmeAnswerEvalOptions {
  questions: LmeQuestion[];
  client: OpenRouterClient;
  answerModel: string;
  judgeModel?: string;
  mode?: 'single' | 'agent';
  k?: number;
  dated?: boolean;
  parallel?: number;
  project?: string;
  makeBrain: (now: () => Date) => { service: MemoryService };
  onProgress?: (done: number, total: number) => void;
}

export interface RunLmeAnswerEvalResult {
  perQuestion: LmeAnswerRow[];
  totals: LmeAnswerTotals;
  saved: number;
  unsaved: number;
  stoppedEarly: string | null;
  stoppedByError: boolean;
}

export async function runLmeAnswerEval(opts: RunLmeAnswerEvalOptions): Promise<RunLmeAnswerEvalResult> {
  const judgeModel = opts.judgeModel ?? LME_JUDGE_MODEL;
  const mode = opts.mode ?? 'single';
  const dated = opts.dated ?? true;
  const project = opts.project ?? 'lme';
  const parallel = opts.parallel ?? DEFAULT_PARALLEL;
  let saved = 0;
  let unsaved = 0;
  let completed = 0;

  const { results, stoppedByBudget, fatalError } = await runPool(opts.questions, parallel, async (q) => {
    let at: Date | null = null;
    const { service } = opts.makeBrain(() => at ?? new Date());
    const setDate = dated ? (d: Date | null) => { at = d; } : undefined;
    const stored = await saveLmeQuestion(q, service, { dated: setDate, project });
    saved += stored.byId.size;
    unsaved += stored.unsaved;

    if (setDate) setDate(lmeDate(q.questionDate));
    const abstention = q.id.endsWith('_abs');
    let answer = '';
    let facts: { id: string; rank: number }[] = [];
    let searches: AgentSearchCall[] | undefined;
    let error: string | undefined;

    try {
      if (mode === 'agent') {
        const userPrompt = formatLmeAnswerPrompt(AGENT_HISTORY_PLACEHOLDER, q.questionDate, q.question);
        const agentRes = await runRecallAgent({
          client: opts.client,
          model: opts.answerModel,
          userPrompt,
          temperature: 0,
          maxTokens: LME_ANSWER_MAX_TOKENS,
          service,
          project,
          k: opts.k,
        });
        answer = agentRes.answer;
        searches = agentRes.searches;
        const seen = new Set<string>();
        facts = [];
        for (const s of searches) {
          for (const id of s.factIds) {
            if (!seen.has(id)) {
              seen.add(id);
              facts.push({ id, rank: facts.length + 1 });
            }
          }
        }
      } else {
        const hits = await selectAssistantRecall(service, {
          query: q.question,
          project,
          limit: opts.k,
          touch: false,
          readTime: true,
        });
        facts = hits.map((h, idx) => ({ id: h.memory.id, rank: idx + 1 }));
        const history = hits.map((h) => h.memory.content).join('\n');
        const answerPrompt = formatLmeAnswerPrompt(history, q.questionDate, q.question);
        const answerRes = await opts.client.chat({
          model: opts.answerModel,
          messages: [{ role: 'user', content: answerPrompt }],
          temperature: 0,
          maxTokens: LME_ANSWER_MAX_TOKENS,
        });
        answer = answerRes.text.trim();
      }
    } catch (err) {
      if (err instanceof EmptyReplyError) {
        error = err.message;
      } else {
        setDate?.(null);
        throw err;
      }
    }
    setDate?.(null);

    if (error !== undefined) {
      completed++;
      opts.onProgress?.(completed, opts.questions.length);
      return {
        id: q.id,
        type: q.type,
        category: categoryOf(q),
        abstention,
        question: q.question,
        goldAnswer: q.answer,
        facts,
        ...(searches !== undefined ? { searches } : {}),
        answer: '',
        judgeReply: '',
        correct: false,
        judgeError: false,
        error,
      } satisfies LmeAnswerRow;
    }

    const judgePrompt = formatLmeJudgePrompt(q.type, q.question, q.answer, answer, abstention);
    let judgeReply = '';
    let correct = false;
    let judgeError = false;
    try {
      const judgeRes = await opts.client.chat({
        model: judgeModel,
        messages: [{ role: 'user', content: judgePrompt }],
        temperature: 0,
        maxTokens: LME_JUDGE_MAX_TOKENS,
      });
      judgeReply = judgeRes.text.trim();
      const judged = judgeLmeReply(judgeReply);
      correct = judged.correct;
      judgeError = judged.judgeError;
    } catch (err) {
      if (err instanceof EmptyReplyError) {
        judgeError = true;
        error = err.message;
      } else {
        throw err;
      }
    }

    completed++;
    opts.onProgress?.(completed, opts.questions.length);

    return {
      id: q.id,
      type: q.type,
      category: categoryOf(q),
      abstention,
      question: q.question,
      goldAnswer: q.answer,
      facts,
      ...(searches !== undefined ? { searches } : {}),
      answer,
      judgeReply,
      correct,
      judgeError,
      ...(error !== undefined ? { error } : {}),
    } satisfies LmeAnswerRow;
  });

  const stats = opts.client.stats();
  const scores = scoreLmeAnswers(results);
  const usage = buildUsageBreakdown(stats);
  const totals: LmeAnswerTotals = {
    ...scores,
    tokens: {
      prompt: stats.promptTokens,
      completion: stats.completionTokens,
      total: stats.promptTokens + stats.completionTokens,
    },
    dollars: stats.dollars,
    usage,
  };
  const stoppedEarly = stoppedByBudget
    ? stoppedByBudget.message
    : fatalError
      ? fatalError.message
      : null;

  return {
    perQuestion: results,
    totals,
    saved,
    unsaved,
    stoppedEarly,
    stoppedByError: stoppedByBudget === null && fatalError !== null,
  };
}

export interface LmeCliArgs {
  cache: string;
  out: string;
  sample: number;
  only: string[];
  k?: number;
  rerank: boolean;
  dated: boolean;
  answerModelShort: string;
  answerModel: string;
  mode: 'single' | 'agent';
  maxDollars: number;
  parallel: number;
}

export function parseLmeArgs(argv: string[]): LmeCliArgs {
  const arg = (name: string, fallback: string) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
  };
  if (argv.includes('--dated') && argv.includes('--undated')) {
    throw new Error('Cannot pass both --dated and --undated');
  }
  const cache = arg('--cache', 'bench-results/cache');
  const out = arg('--out', 'bench-results');
  const sample = Math.max(0, Number(arg('--sample', '0')) || 0);
  const only = arg('--only', '').split(',').filter(Boolean);
  const kRaw = arg('--k', '');
  const k = kRaw ? Math.min(20, Math.max(1, Number(kRaw) || 1)) : undefined;
  const rerankArg = arg('--rerank', 'on');
  if (rerankArg !== 'on' && rerankArg !== 'off') throw new Error('--rerank must be on or off');
  const rerank = rerankArg === 'on';
  const dated = !argv.includes('--undated');
  const answerModelShort = arg('--answer-model', 'gpt-4o');
  const answerModel = resolveLmeAnswerModel(answerModelShort);
  const modeArg = arg('--mode', 'single');
  if (modeArg !== 'single' && modeArg !== 'agent') throw new Error('--mode must be single or agent');
  const mode: 'single' | 'agent' = modeArg;
  const maxDollarsIdx = argv.indexOf('--max-dollars');
  const maxDollars = parseMaxDollars(maxDollarsIdx >= 0 ? (argv[maxDollarsIdx + 1] ?? '') : undefined, DEFAULT_MAX_DOLLARS);
  const parallel = Math.max(1, Number(arg('--parallel', String(DEFAULT_PARALLEL))) || DEFAULT_PARALLEL);
  return { cache, out, sample, only, k, rerank, dated, answerModelShort, answerModel, mode, maxDollars, parallel };
}

async function main(): Promise<void> {
  const { cache, out, sample, only, k, rerank, dated, answerModelShort, answerModel, mode, maxDollars, parallel } =
    parseLmeArgs(process.argv.slice(2));

  const apiKey = readOpenRouterKey();
  const questions = selectLmeQuestions(await loadLongMemEval(cache), { only, sample });

  const profile = profileFor(process.env.EMBED_MODEL);
  const weight = ownerSaidWeight(process.env.OWNER_SAID_WEIGHT) ?? profile.ownerSaidWeight;
  const inner = await createLocalEmbedder({ modelDir: process.env.MODEL_DIR ?? './models', allowRemote: false, model: profile });
  const { embedder, stats: embStats } = cachedPassageEmbedder(inner, join(cache, `lme-embeddings-${profile.id}.bin`));
  const reranker = rerank ? await createLocalReranker({ modelDir: process.env.MODEL_DIR ?? './models', allowRemote: false }) : undefined;

  const client = createOpenRouterClient({
    apiKey,
    cacheFile: answerCachePath(cache, `lme-${answerModelShort}${mode === 'agent' ? '-agent' : ''}`),
    maxDollars,
    parallel,
  });

  const started = Date.now();
  let run: RunLmeAnswerEvalResult;
  try {
    run = await runLmeAnswerEval({
      questions,
      client,
      answerModel,
      mode,
      k,
      dated,
      parallel,
      makeBrain: (now) => createLmeBrain({ embedder, profile, ownerSaidWeight: weight, reranker, now }),
      onProgress: (done, total) => {
        if (done % 10 === 0 || done === total) {
          const { hits, misses } = embStats();
          const s = client.stats();
          console.log(`${done}/${total} questions, ${((Date.now() - started) / 1000).toFixed(0)} s, ${hits} cached / ${misses} new embeddings, $${s.dollars.toFixed(4)} (${s.requests} req / ${s.cacheHits} cached)`);
        }
      },
    });
  } catch (err) {
    const stats = client.stats();
    const reason = err instanceof Error ? err.message : String(err);
    run = {
      perQuestion: [],
      totals: {
        ...scoreLmeAnswers([]),
        tokens: { prompt: stats.promptTokens, completion: stats.completionTokens, total: stats.promptTokens + stats.completionTokens },
        dollars: stats.dollars,
        usage: buildUsageBreakdown(stats),
      },
      saved: 0,
      unsaved: 0,
      stoppedEarly: reason,
      stoppedByError: true,
    };
  }
  const seconds = (Date.now() - started) / 1000;

  const pct = (x: number) => `${(100 * x).toFixed(1)}%`.padStart(6);
  const row = (name: string, s: LmeCategoryAccuracy) =>
    `${name.padEnd(26)} ${String(s.questions).padStart(4)}  ${String(s.correct).padStart(7)}  ${pct(s.accuracy)}`;

  const modeNote = mode === 'agent' ? ', AGENT MODE (up to 3 recall calls — separate from comparable single-shot numbers)' : '';
  console.log(`\nLongMemEval_S end-to-end answers (${answerModelShort}, judge gpt-4o${modeNote}, retrieval ${k !== undefined ? `top ${k}` : `assistant default <=${MCP_RECALL_DEFAULT} within ${RECALL_BUDGET.budget} chars`}, reranker ${rerank ? 'on' : 'off'}, ${dated ? 'dated' : 'undated'}, ${seconds.toFixed(0)} s)`);
  console.log('\nOfficial LongMemEval grouping (by question_type, abstention inside its type):');
  console.log(`${'question_type'.padEnd(26)} ${'qs'.padStart(4)}  ${'correct'.padStart(7)}  ${'acc'.padStart(6)}`);
  for (const [t, s] of Object.entries(run.totals.byType)) console.log(row(t, s));
  console.log(row('overall', run.totals.overall));
  console.log(`${'task-averaged (byType)'.padEnd(26)} ${''.padStart(4)}  ${''.padStart(7)}  ${pct(run.totals.taskAveragedByType)}`);
  if (run.totals.abstention) console.log(row('abstention (extra)', run.totals.abstention));

  console.log('\nSplit grouping (abstention separated as its own category):');
  console.log(`${'category'.padEnd(26)} ${'qs'.padStart(4)}  ${'correct'.padStart(7)}  ${'acc'.padStart(6)}`);
  for (const c of LME_CATEGORIES) if (run.totals.byCategory[c]) console.log(row(c, run.totals.byCategory[c]!));
  console.log(row('overall', run.totals.overall));
  console.log(`${'task-averaged (all)'.padEnd(26)} ${''.padStart(4)}  ${''.padStart(7)}  ${pct(run.totals.taskAveraged)}`);
  console.log(`${'task-averaged (6 non-abs)'.padEnd(26)} ${''.padStart(4)}  ${''.padStart(7)}  ${pct(run.totals.taskAveragedNonAbstention)}`);
  const u = run.totals.usage;
  console.log(`This run: ${u.thisRun.promptTokens} prompt + ${u.thisRun.completionTokens} completion = ${u.thisRun.totalTokens} tokens, $${u.thisRun.dollars.toFixed(4)} (${u.thisRun.requests} req). Total incl. cache: ${u.totalIncludingCache.totalTokens} tokens, $${u.totalIncludingCache.dollars.toFixed(4)} (${u.cached.hits} cached). Answer errors: ${run.totals.answerErrors}. Judge errors: ${run.totals.judgeErrors}. ${run.unsaved} facts not saved.`);
  if (run.stoppedEarly !== null) {
    console.log(`Stopped early: ${run.stoppedEarly} (${run.perQuestion.length}/${questions.length} questions completed).`);
  }

  const day = new Date().toISOString().slice(0, 10);
  const scope = sample ? `sample${sample}` : only.length ? 'only' : 'full';
  const protocol = buildLmeProtocol({ mode, answerModel, judgeModel: LME_JUDGE_MODEL, dated, k });
  const outPath = writeLmeResultFile({
    outDir: out,
    day,
    scope,
    answerModelShort,
    mode,
    payload: {
      date: day,
      mode,
      protocol,
      data: { variant: 'longmemeval_s_cleaned', revision: LME_REVISION, sha256: LME_SHA256 },
      embedModel: profile.id,
      reranker: rerank ? RERANK_MODEL : null,
      answerModel,
      judgeModel: LME_JUDGE_MODEL,
      settings: {
        ...profile,
        ownerSaidWeight: weight,
        altPoolWeight: profile.altPoolWeight,
        altRerankMargin: profile.altRerankMargin === Infinity ? 'inf' : profile.altRerankMargin,
        altPoolReserve: profile.altPoolReserve,
        k: k ?? null,
        recallDefault: MCP_RECALL_DEFAULT,
        recallBudget: RECALL_BUDGET,
        sample,
        dated,
        maxDollars,
        parallel,
      },
      seconds,
      facts: run.saved,
      unsaved: run.unsaved,
      completed: run.perQuestion.length,
      totalQuestions: questions.length,
      stoppedEarly: run.stoppedEarly,
      totals: run.totals,
      perQuestion: run.perQuestion,
    },
  });
  console.log(`Wrote ${outPath}`);
  if (run.stoppedByError) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
