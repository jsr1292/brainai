/**
 * npm run bench:locomo-answer [-- --cache <dir>] [--out <dir>] [--k <n>] [--rerank on|off] [--dated|--undated]
 *   [--answer-model gpt-4o-mini|gpt-4o] [--mode single|agent] [--max-dollars <n>] [--parallel <n>]
 *
 * End-to-end LoCoMo answer accuracy benchmark (Mem0 v1.0.0 protocol): saves each conversation with saveConversation,
 * retrieves facts with BrainAI's MCP recall selection (MCP_RECALL_DEFAULT 12 within RECALL_BUDGET, or --k n),
 * splits memories by speaker into Mem0's ANSWER_PROMPT, and judges against LoCoMo's original answers (categories 1–4;
 * category 5 skipped) with Mem0's ACCURACY_PROMPT on gpt-4o-mini.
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
import { openDb } from '../db.js';
import { MCP_RECALL_DEFAULT, RECALL_BUDGET, selectAssistantRecall } from '../mcp/assistantRecall.js';
import { createLocalEmbedder } from '../memory/embedder.js';
import { profileFor } from '../memory/embeddingProfile.js';
import {
  CATEGORY_NAMES,
  loadPinnedLocomoFile,
  LOCOMO_COMMIT,
  LOCOMO_SHA256,
  LOCOMO_URL,
  parseLocomo,
  saveConversation,
  type Conversation,
} from '../memory/locomo.js';
import { createLocalReranker, RERANK_MODEL } from '../memory/reranker.js';
import { MemoryService } from '../memory/service.js';
import { MemoryStore } from '../memory/store.js';

export const LOCOMO_ANSWER_MODELS: Record<string, string> = {
  'gpt-4o-mini': 'openai/gpt-4o-mini-2024-07-18',
  'gpt-4o': 'openai/gpt-4o-2024-08-06',
};
export const LOCOMO_JUDGE_MODEL = 'openai/gpt-4o-mini-2024-07-18';
const LOCOMO_SCORED_CATEGORIES = [1, 2, 3, 4] as const;

export function resolveLocomoAnswerModel(short: string): string {
  const id = LOCOMO_ANSWER_MODELS[short];
  if (!id) throw new Error(`--answer-model must be one of ${Object.keys(LOCOMO_ANSWER_MODELS).join(', ')}`);
  return id;
}

function replaceAllLiteral(text: string, needle: string, value: string): string {
  return text.split(needle).join(value);
}

// Verbatim from Mem0 (ANSWER_PROMPT):
// URL: https://raw.githubusercontent.com/mem0ai/mem0/v1.0.0/evaluation/prompts.py
// Commit/Tag: v1.0.0
// Licence: Apache-2.0, Mem0
export const LOCOMO_ANSWER_PROMPT_TEMPLATE =
  '\n    You are an intelligent memory assistant tasked with retrieving accurate information from conversation memories.\n\n    # CONTEXT:\n    You have access to memories from two speakers in a conversation. These memories contain \n    timestamped information that may be relevant to answering the question.\n\n    # INSTRUCTIONS:\n    1. Carefully analyze all provided memories from both speakers\n    2. Pay special attention to the timestamps to determine the answer\n    3. If the question asks about a specific event or fact, look for direct evidence in the memories\n    4. If the memories contain contradictory information, prioritize the most recent memory\n    5. If there is a question about time references (like "last year", "two months ago", etc.), \n       calculate the actual date based on the memory timestamp. For example, if a memory from \n       4 May 2022 mentions "went to India last year," then the trip occurred in 2021.\n    6. Always convert relative time references to specific dates, months, or years. For example, \n       convert "last year" to "2022" or "two months ago" to "March 2023" based on the memory \n       timestamp. Ignore the reference while answering the question.\n    7. Focus only on the content of the memories from both speakers. Do not confuse character \n       names mentioned in memories with the actual users who created those memories.\n    8. The answer should be less than 5-6 words.\n\n    # APPROACH (Think step by step):\n    1. First, examine all memories that contain information related to the question\n    2. Examine the timestamps and content of these memories carefully\n    3. Look for explicit mentions of dates, times, locations, or events that answer the question\n    4. If the answer requires calculation (e.g., converting relative time references), show your work\n    5. Formulate a precise, concise answer based solely on the evidence in the memories\n    6. Double-check that your answer directly addresses the question asked\n    7. Ensure your final answer is specific and avoids vague time references\n\n    Memories for user {{speaker_1_user_id}}:\n\n    {{speaker_1_memories}}\n\n    Memories for user {{speaker_2_user_id}}:\n\n    {{speaker_2_memories}}\n\n    Question: {{question}}\n\n    Answer:\n    ';

export function formatLocomoAnswerPrompt(
  speaker1: string,
  speaker1Memories: string,
  speaker2: string,
  speaker2Memories: string,
  question: string,
): string {
  let out = LOCOMO_ANSWER_PROMPT_TEMPLATE;
  out = replaceAllLiteral(out, '{{speaker_1_user_id}}', speaker1);
  out = replaceAllLiteral(out, '{{speaker_1_memories}}', speaker1Memories);
  out = replaceAllLiteral(out, '{{speaker_2_user_id}}', speaker2);
  out = replaceAllLiteral(out, '{{speaker_2_memories}}', speaker2Memories);
  out = replaceAllLiteral(out, '{{question}}', question);
  return out;
}

// Verbatim from Mem0 (ACCURACY_PROMPT):
// URL: https://raw.githubusercontent.com/mem0ai/mem0/v1.0.0/evaluation/metrics/llm_judge.py
// Commit/Tag: v1.0.0
// Licence: Apache-2.0, Mem0
export const LOCOMO_JUDGE_PROMPT_TEMPLATE =
  '\nYour task is to label an answer to a question as \u2019CORRECT\u2019 or \u2019WRONG\u2019. You will be given the following data:\n    (1) a question (posed by one user to another user), \n    (2) a \u2019gold\u2019 (ground truth) answer, \n    (3) a generated answer\nwhich you will score as CORRECT/WRONG.\n\nThe point of the question is to ask about something one user should know about the other user based on their prior conversations.\nThe gold answer will usually be a concise and short answer that includes the referenced topic, for example:\nQuestion: Do you remember what I got the last time I went to Hawaii?\nGold answer: A shell necklace\nThe generated answer might be much longer, but you should be generous with your grading - as long as it touches on the same topic as the gold answer, it should be counted as CORRECT. \n\nFor time related questions, the gold answer will be a specific date, month, year, etc. The generated answer might be much longer or use relative time references (like "last Tuesday" or "next month"), but you should be generous with your grading - as long as it refers to the same date or time period as the gold answer, it should be counted as CORRECT. Even if the format differs (e.g., "May 7th" vs "7 May"), consider it CORRECT if it\'s the same date.\n\nNow it\'s time for the real question:\nQuestion: {question}\nGold answer: {gold_answer}\nGenerated answer: {generated_answer}\n\nFirst, provide a short (one sentence) explanation of your reasoning, then finish with CORRECT or WRONG. \nDo NOT include both CORRECT and WRONG in your response, or it will break the evaluation script.\n\nJust return the label CORRECT or WRONG in a json format with the key as "label".\n';

export function formatLocomoJudgePrompt(question: string, goldAnswer: string, generatedAnswer: string): string {
  let out = LOCOMO_JUDGE_PROMPT_TEMPLATE;
  out = replaceAllLiteral(out, '{question}', question);
  out = replaceAllLiteral(out, '{gold_answer}', goldAnswer);
  out = replaceAllLiteral(out, '{generated_answer}', generatedAnswer);
  return out;
}

/**
 * Extracts `timestamp: memory` from a LoCoMo fact (`<speaker> on <date>: <text>`), matching Mem0's memory list items.
 * Falls back to the full fact text if the `<speaker> on <date>: ` prefix does not parse.
 */
export function formatLocomoMemoryItem(fact: string, speaker: string): string {
  const trimmed = fact.trimStart();
  const prefix = `${speaker} on `;
  if (trimmed.startsWith(prefix)) {
    const rest = trimmed.slice(prefix.length);
    const sep = rest.indexOf(': ');
    if (sep > 0) {
      const timestamp = rest.slice(0, sep);
      const memory = rest.slice(sep + 2);
      return `${timestamp}: ${memory}`;
    }
  }
  return fact;
}

function pyJsonString(s: string): string {
  return JSON.stringify(s).replace(/[\u007f-\uffff]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * Serializes JSON identically to Python's `json.dumps(value, indent=indent, ensure_ascii=True)`:
 * non-ASCII (and DEL) escaped as lowercase `\uXXXX`, `': '` key separator, `', '` item separator when compact
 * and `',\n'` with `indent`-space indentation when indented, empty `[]`/`{}` kept inline.
 */
export function pythonJsonDumps(value: unknown, indent?: number): string {
  const render = (v: unknown, level: number): string => {
    if (v === null) return 'null';
    if (typeof v === 'string') return pyJsonString(v);
    if (typeof v === 'number' || typeof v === 'boolean') return JSON.stringify(v);
    if (Array.isArray(v)) {
      if (v.length === 0) return '[]';
      if (indent === undefined) return `[${v.map((x) => render(x, level + 1)).join(', ')}]`;
      const pad = ' '.repeat(indent * (level + 1));
      const closePad = ' '.repeat(indent * level);
      return `[\n${v.map((x) => `${pad}${render(x, level + 1)}`).join(',\n')}\n${closePad}]`;
    }
    if (typeof v === 'object') {
      const entries = Object.entries(v as Record<string, unknown>).filter(([, val]) => val !== undefined);
      if (entries.length === 0) return '{}';
      if (indent === undefined) {
        return `{${entries.map(([k, val]) => `${pyJsonString(k)}: ${render(val, level + 1)}`).join(', ')}}`;
      }
      const pad = ' '.repeat(indent * (level + 1));
      const closePad = ' '.repeat(indent * level);
      return `{\n${entries.map(([k, val]) => `${pad}${pyJsonString(k)}: ${render(val, level + 1)}`).join(',\n')}\n${closePad}}`;
    }
    return 'null';
  };
  return render(value, 0);
}

/** Splits recalled LoCoMo fact lines (each starting with `<speaker> on <date>: ...`) into the two speaker lists in order. */
export function splitMemoriesBySpeaker(facts: string[], speakers: [string, string]): { speaker1: string[]; speaker2: string[] } {
  const [s1, s2] = speakers;
  const speaker1: string[] = [];
  const speaker2: string[] = [];
  const ordered: { name: string; target: string[] }[] = [
    { name: s1, target: speaker1 },
    { name: s2, target: speaker2 },
  ].sort((a, b) => b.name.length - a.name.length);

  for (const fact of facts) {
    const trimmed = fact.trimStart();
    let placed = false;
    for (const sp of ordered) {
      if (trimmed.startsWith(`${sp.name} on `) || trimmed.startsWith(`${sp.name}:`) || trimmed.startsWith(`${sp.name} `)) {
        sp.target.push(fact);
        placed = true;
        break;
      }
    }
    if (!placed) speaker1.push(fact);
  }
  return { speaker1, speaker2 };
}

function extractJsonText(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) return fenced[1]!.trim();
  return trimmed;
}

/** Parses Mem0's JSON judge reply: CORRECT -> true, WRONG -> false, malformed/unexpected -> WRONG + judgeError. */
export function parseLocomoJudgeReply(reply: string): { correct: boolean; judgeError: boolean } {
  try {
    const parsed = JSON.parse(extractJsonText(reply)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return { correct: false, judgeError: true };
    if (parsed.label === 'CORRECT') return { correct: true, judgeError: false };
    if (parsed.label === 'WRONG') return { correct: false, judgeError: false };
    return { correct: false, judgeError: true };
  } catch {
    return { correct: false, judgeError: true };
  }
}

export const MEM0_PROMPT_TAG = 'v1.0.0';
export const LOCOMO_ANSWER_PROMPT_URL = `https://raw.githubusercontent.com/mem0ai/mem0/${MEM0_PROMPT_TAG}/evaluation/prompts.py`;
export const LOCOMO_JUDGE_PROMPT_URL = `https://raw.githubusercontent.com/mem0ai/mem0/${MEM0_PROMPT_TAG}/evaluation/metrics/llm_judge.py`;

export interface LocomoProtocol {
  benchmark: 'LoCoMo';
  mode: 'single' | 'agent';
  answers: 'original';
  prompts: {
    answer: { source: string; commit: string; template: string };
    judge: { source: string; commit: string; template: string };
  };
  models: { answer: string; judge: string };
  maxTokens: { answer: null; judge: null };
  roles: { answer: string[]; judge: string[] };
  formatting: string;
  dated: boolean;
  retrieval:
    | { selection: 'top-k'; k: number }
    | { selection: 'mcp-assistant-default'; limit: number; budget: { budget: number; min: number } };
  toolDefinitionHash?: string;
  knownDeviations: string[];
}

export function buildLocomoProtocol(opts: {
  mode: 'single' | 'agent';
  answerModel: string;
  judgeModel: string;
  dated: boolean;
  k?: number;
}): LocomoProtocol {
  return {
    benchmark: 'LoCoMo',
    mode: opts.mode,
    answers: 'original',
    prompts: {
      answer: {
        source: LOCOMO_ANSWER_PROMPT_URL,
        commit: MEM0_PROMPT_TAG,
        template: 'ANSWER_PROMPT',
      },
      judge: {
        source: LOCOMO_JUDGE_PROMPT_URL,
        commit: MEM0_PROMPT_TAG,
        template: 'ACCURACY_PROMPT',
      },
    },
    models: { answer: opts.answerModel, judge: opts.judgeModel },
    maxTokens: { answer: null, judge: null },
    roles: {
      answer: opts.mode === 'agent' ? ['system', 'user', 'assistant', 'tool'] : ['system'],
      judge: ['user'],
    },
    formatting: opts.mode === 'agent'
      ? 'recall tool returns facts in recall order, one per line; initial prompt replaces speaker memory lists with "(use the recall tool)"'
      : 'per-speaker Python json.dumps(list, indent=4, ensure_ascii=True) of "timestamp: memory" strings in recall order',
    dated: opts.dated,
    retrieval: opts.k !== undefined
      ? { selection: 'top-k', k: opts.k }
      : { selection: 'mcp-assistant-default', limit: MCP_RECALL_DEFAULT, budget: RECALL_BUDGET },
    ...(opts.mode === 'agent' ? { toolDefinitionHash: recallToolDefinitionHash() } : {}),
    knownDeviations: [
      'Each conversation turn is stored verbatim as a fact (no LLM fact extraction/summarisation step as in Mem0).',
      ...(opts.mode === 'agent'
        ? ['Agent mode (multi-turn recall tool use, up to 3 calls) is not part of any published Mem0/LoCoMo protocol; results are not comparable to single-shot scores.']
        : []),
    ],
  };
}

export function locomoOutputFilename(opts: {
  day: string;
  answerModelShort: string;
  mode: 'single' | 'agent';
  partial: boolean;
}): string {
  return `locomo-answer-${opts.day}-${opts.answerModelShort}${opts.mode === 'agent' ? '-agent' : ''}${opts.partial ? '-partial' : ''}.json`;
}

export function writeLocomoResultFile(opts: {
  outDir: string;
  day: string;
  answerModelShort: string;
  mode: 'single' | 'agent';
  payload: Record<string, unknown> & { stoppedEarly: string | null };
}): string {
  mkdirSync(opts.outDir, { recursive: true });
  const outPath = join(
    opts.outDir,
    locomoOutputFilename({
      day: opts.day,
      answerModelShort: opts.answerModelShort,
      mode: opts.mode,
      partial: opts.payload.stoppedEarly !== null,
    }),
  );
  writeFileSync(outPath, JSON.stringify(opts.payload, null, 2));
  return outPath;
}

export interface LocomoCategoryAccuracy {
  questions: number;
  correct: number;
  accuracy: number;
}

export interface LocomoAnswerTotals {
  overall: LocomoCategoryAccuracy;
  byCategory: Record<string, LocomoCategoryAccuracy>;
  answerErrors: number;
  judgeErrors: number;
  tokens: { prompt: number; completion: number; total: number };
  dollars: number;
  usage: UsageBreakdown;
}

export interface LocomoAnswerRow {
  id: string;
  category: number;
  categoryName: string;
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

export function scoreLocomoAnswers(
  rows: { category: number; correct: boolean; judgeError: boolean; error?: string }[],
): Omit<LocomoAnswerTotals, 'tokens' | 'dollars' | 'usage'> {
  const agg = (rs: { correct: boolean }[]): LocomoCategoryAccuracy => {
    const questions = rs.length;
    const correct = rs.filter((r) => r.correct).length;
    return { questions, correct, accuracy: questions === 0 ? 0 : correct / questions };
  };
  const byCategory: Record<string, LocomoCategoryAccuracy> = {};
  for (const cat of LOCOMO_SCORED_CATEGORIES) {
    const rs = rows.filter((r) => r.category === cat);
    if (rs.length > 0) byCategory[CATEGORY_NAMES[cat]!] = agg(rs);
  }
  return {
    overall: agg(rows),
    byCategory,
    answerErrors: rows.filter((r) => r.error !== undefined && !r.judgeError).length,
    judgeErrors: rows.filter((r) => r.judgeError).length,
  };
}

export interface RunLocomoAnswerEvalOptions {
  conversations: Conversation[];
  client: OpenRouterClient;
  answerModel: string;
  judgeModel?: string;
  mode?: 'single' | 'agent';
  k?: number;
  dated?: boolean;
  parallel?: number;
  project?: string;
  makeBrain: (now: () => Date) => { service: MemoryService };
  onConversation?: (convId: string, saved: number, done: number, total: number) => void;
}

export interface RunLocomoAnswerEvalResult {
  perQuestion: LocomoAnswerRow[];
  totals: LocomoAnswerTotals;
  turns: number;
  skipped: { adversarial: number; unsaved: number };
  stoppedEarly: string | null;
  stoppedByError: boolean;
}

export async function runLocomoAnswerEval(opts: RunLocomoAnswerEvalOptions): Promise<RunLocomoAnswerEvalResult> {
  const judgeModel = opts.judgeModel ?? LOCOMO_JUDGE_MODEL;
  const mode = opts.mode ?? 'single';
  const dated = opts.dated ?? true;
  const project = opts.project ?? 'locomo';
  const parallel = opts.parallel ?? DEFAULT_PARALLEL;
  const allRows: LocomoAnswerRow[] = [];
  let turns = 0;
  const skipped = { adversarial: 0, unsaved: 0 };
  const totalAnswerable = opts.conversations.reduce(
    (sum, c) => sum + c.qa.filter((q) => q.category !== 5).length,
    0,
  );
  let stoppedEarly: string | null = null;
  let stoppedByError = false;

  for (const c of opts.conversations) {
    let at: Date | null = null;
    let setDate: ((d: Date | null) => void) | undefined;
    try {
      const { service } = opts.makeBrain(() => at ?? new Date());
      setDate = dated ? (d: Date | null) => { at = d; } : undefined;
      const saved = await saveConversation(c, service, { project, dated: setDate });
      turns += saved.saved;
      skipped.unsaved += saved.unsaved;
      if (setDate && saved.lastDate) setDate(new Date(saved.lastDate.getTime() + 86_400_000));

      const answerable = c.qa.filter((q) => {
        if (q.category === 5) { skipped.adversarial++; return false; }
        return true;
      });

      const { results, stoppedByBudget, fatalError } = await runPool(answerable, parallel, async (q) => {
        let answer = '';
        let facts: { id: string; rank: number }[] = [];
        let searches: AgentSearchCall[] | undefined;
        let error: string | undefined;

        try {
          if (mode === 'agent') {
            const userPrompt = formatLocomoAnswerPrompt(
              c.speakers[0],
              AGENT_HISTORY_PLACEHOLDER,
              c.speakers[1],
              AGENT_HISTORY_PLACEHOLDER,
              q.question,
            );
            const agentRes = await runRecallAgent({
              client: opts.client,
              model: opts.answerModel,
              userPrompt,
              temperature: 0,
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
            const { speaker1, speaker2 } = splitMemoriesBySpeaker(hits.map((h) => h.memory.content), c.speakers);
            const speaker1Json = pythonJsonDumps(speaker1.map((f) => formatLocomoMemoryItem(f, c.speakers[0])), 4);
            const speaker2Json = pythonJsonDumps(speaker2.map((f) => formatLocomoMemoryItem(f, c.speakers[1])), 4);
            const answerPrompt = formatLocomoAnswerPrompt(
              c.speakers[0],
              speaker1Json,
              c.speakers[1],
              speaker2Json,
              q.question,
            );
            // Mem0 v1.0.0 evaluation/src/memzero/search.py sends ANSWER_PROMPT as role "system", temperature 0, no max_tokens.
            const answerRes = await opts.client.chat({
              model: opts.answerModel,
              messages: [{ role: 'system', content: answerPrompt }],
              temperature: 0,
            });
            answer = answerRes.text.trim();
          }
        } catch (err) {
          if (err instanceof EmptyReplyError) {
            error = err.message;
          } else {
            throw err;
          }
        }

        if (error !== undefined) {
          return {
            id: q.id,
            category: q.category,
            categoryName: CATEGORY_NAMES[q.category] ?? String(q.category),
            question: q.question,
            goldAnswer: q.answer,
            facts,
            ...(searches !== undefined ? { searches } : {}),
            answer: '',
            judgeReply: '',
            correct: false,
            judgeError: false,
            error,
          } satisfies LocomoAnswerRow;
        }

        const judgePrompt = formatLocomoJudgePrompt(q.question, q.answer, answer);
        let judgeReply = '';
        let correct = false;
        let judgeError = false;
        try {
          const judgeRes = await opts.client.chat({
            model: judgeModel,
            messages: [{ role: 'user', content: judgePrompt }],
            temperature: 0,
            responseFormat: { type: 'json_object' },
          });
          judgeReply = judgeRes.text.trim();
          const parsed = parseLocomoJudgeReply(judgeReply);
          correct = parsed.correct;
          judgeError = parsed.judgeError;
        } catch (err) {
          if (err instanceof EmptyReplyError) {
            judgeError = true;
            error = err.message;
          } else {
            throw err;
          }
        }

        return {
          id: q.id,
          category: q.category,
          categoryName: CATEGORY_NAMES[q.category] ?? String(q.category),
          question: q.question,
          goldAnswer: q.answer,
          facts,
          ...(searches !== undefined ? { searches } : {}),
          answer,
          judgeReply,
          correct,
          judgeError,
          ...(error !== undefined ? { error } : {}),
        } satisfies LocomoAnswerRow;
      });

      setDate?.(null);
      allRows.push(...results);
      opts.onConversation?.(c.id, saved.saved, allRows.length, totalAnswerable);

      if (stoppedByBudget) {
        stoppedEarly = stoppedByBudget.message;
        break;
      }
      if (fatalError) {
        stoppedEarly = fatalError.message;
        stoppedByError = true;
        break;
      }
    } catch (err) {
      setDate?.(null);
      stoppedEarly = err instanceof Error ? err.message : String(err);
      stoppedByError = true;
      break;
    }
  }

  const stats = opts.client.stats();
  const scores = scoreLocomoAnswers(allRows);
  const usage = buildUsageBreakdown(stats);
  const totals: LocomoAnswerTotals = {
    ...scores,
    tokens: {
      prompt: stats.promptTokens,
      completion: stats.completionTokens,
      total: stats.promptTokens + stats.completionTokens,
    },
    dollars: stats.dollars,
    usage,
  };

  return { perQuestion: allRows, totals, turns, skipped, stoppedEarly, stoppedByError };
}

export interface LocomoCliArgs {
  cache: string;
  out: string;
  k?: number;
  rerank: boolean;
  dated: boolean;
  answerModelShort: string;
  answerModel: string;
  mode: 'single' | 'agent';
  maxDollars: number;
  parallel: number;
}

export function parseLocomoArgs(argv: string[]): LocomoCliArgs {
  const arg = (name: string, fallback: string) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
  };
  if (argv.includes('--pack')) {
    throw new Error('--pack is not supported in bench:locomo-answer: speaker split requires one turn per fact.');
  }
  if (argv.includes('--dated') && argv.includes('--undated')) {
    throw new Error('Cannot pass both --dated and --undated');
  }
  const cache = arg('--cache', 'bench-results/cache');
  const out = arg('--out', 'bench-results');
  const kRaw = arg('--k', '');
  const k = kRaw ? Math.min(20, Math.max(1, Number(kRaw) || 1)) : undefined;
  const rerankArg = arg('--rerank', 'on');
  if (rerankArg !== 'on' && rerankArg !== 'off') throw new Error('--rerank must be on or off');
  const rerank = rerankArg === 'on';
  const dated = !argv.includes('--undated');
  const answerModelShort = arg('--answer-model', 'gpt-4o-mini');
  const answerModel = resolveLocomoAnswerModel(answerModelShort);
  const modeArg = arg('--mode', 'single');
  if (modeArg !== 'single' && modeArg !== 'agent') throw new Error('--mode must be single or agent');
  const mode: 'single' | 'agent' = modeArg;
  const maxDollarsIdx = argv.indexOf('--max-dollars');
  const maxDollars = parseMaxDollars(maxDollarsIdx >= 0 ? (argv[maxDollarsIdx + 1] ?? '') : undefined, DEFAULT_MAX_DOLLARS);
  const parallel = Math.max(1, Number(arg('--parallel', String(DEFAULT_PARALLEL))) || DEFAULT_PARALLEL);
  return { cache, out, k, rerank, dated, answerModelShort, answerModel, mode, maxDollars, parallel };
}

async function main(): Promise<void> {
  const { cache, out, k, rerank, dated, answerModelShort, answerModel, mode, maxDollars, parallel } =
    parseLocomoArgs(process.argv.slice(2));

  const apiKey = readOpenRouterKey();
  const conversations = parseLocomo(
    (await loadPinnedLocomoFile(
      cache,
      'locomo10.json',
      LOCOMO_URL,
      LOCOMO_SHA256,
      `LoCoMo (snap-research/locomo at ${LOCOMO_COMMIT.slice(0, 7)}, CC BY-NC 4.0)`,
    )).toString('utf8'),
  );

  const profile = profileFor(process.env.EMBED_MODEL);
  const weight = ownerSaidWeight(process.env.OWNER_SAID_WEIGHT) ?? profile.ownerSaidWeight;
  const embedder = await createLocalEmbedder({ modelDir: process.env.MODEL_DIR ?? './models', allowRemote: false, model: profile });
  const reranker = rerank ? await createLocalReranker({ modelDir: process.env.MODEL_DIR ?? './models', allowRemote: false }) : undefined;

  const client = createOpenRouterClient({
    apiKey,
    cacheFile: answerCachePath(cache, `locomo-${answerModelShort}${mode === 'agent' ? '-agent' : ''}`),
    maxDollars,
    parallel,
  });

  const started = Date.now();
  const totalAnswerable = conversations.reduce((sum, c) => sum + c.qa.filter((q) => q.category !== 5).length, 0);
  let run: RunLocomoAnswerEvalResult;
  try {
    run = await runLocomoAnswerEval({
      conversations,
      client,
      answerModel,
      mode,
      k,
      dated,
      parallel,
      makeBrain: (now) => {
        const store = new MemoryStore(openDb(':memory:'), now);
        const service = new MemoryService(store, embedder, {
          duplicateThreshold: profile.duplicate,
          minRecallSimilarity: profile.minRecall,
          recallConfidentSimilarity: profile.confident,
          recallWindow: profile.window,
          reranker,
          ownerSaidWeight: weight,
          keywordWeight: profile.keywordWeight,
          rerankPrior: profile.rerankPrior,
          closeFacts: profile.closeFacts,
          // As the server's brain (memoryCutOffs): the assistant's extra phrasings weigh what the profile says.
          altPoolWeight: profile.altPoolWeight,
          altRerankMargin: profile.altRerankMargin,
          altPoolReserve: profile.altPoolReserve,
          keywordPlaces: profile.keywordPlaces,
        });
        return { service };
      },
      onConversation: (convId, saved, done, total) => {
        const s = client.stats();
        console.log(`${convId}: ${saved} turns, ${done}/${total} questions, $${s.dollars.toFixed(4)} (${s.requests} req / ${s.cacheHits} cached)`);
      },
    });
  } catch (err) {
    const stats = client.stats();
    const reason = err instanceof Error ? err.message : String(err);
    run = {
      perQuestion: [],
      totals: {
        ...scoreLocomoAnswers([]),
        tokens: { prompt: stats.promptTokens, completion: stats.completionTokens, total: stats.promptTokens + stats.completionTokens },
        dollars: stats.dollars,
        usage: buildUsageBreakdown(stats),
      },
      turns: 0,
      skipped: { adversarial: 0, unsaved: 0 },
      stoppedEarly: reason,
      stoppedByError: true,
    };
  }
  const seconds = (Date.now() - started) / 1000;

  const pct = (x: number) => `${(100 * x).toFixed(1)}%`.padStart(6);
  const row = (name: string, s: LocomoCategoryAccuracy) =>
    `${name.padEnd(14)} ${String(s.questions).padStart(5)}  ${String(s.correct).padStart(7)}  ${pct(s.accuracy)}`;

  const modeNote = mode === 'agent' ? ', AGENT MODE (up to 3 recall calls — separate from comparable single-shot numbers)' : '';
  console.log(`\nLoCoMo end-to-end answers (${answerModelShort}, judge gpt-4o-mini, original answers${modeNote}, retrieval ${k !== undefined ? `top ${k}` : `assistant default <=${MCP_RECALL_DEFAULT} within ${RECALL_BUDGET.budget} chars`}, reranker ${rerank ? 'on' : 'off'}, ${dated ? 'dated' : 'undated'}, ${seconds.toFixed(0)} s)`);
  console.log(`${'category'.padEnd(14)} ${'qs'.padStart(5)}  ${'correct'.padStart(7)}  ${'acc'.padStart(6)}`);
  for (const cat of LOCOMO_SCORED_CATEGORIES) {
    const name = CATEGORY_NAMES[cat]!;
    if (run.totals.byCategory[name]) console.log(row(name, run.totals.byCategory[name]!));
  }
  console.log(row('overall', run.totals.overall));
  console.log(`Skipped: ${run.skipped.adversarial} adversarial (category 5), ${run.skipped.unsaved} turns not saved. Answer errors: ${run.totals.answerErrors}. Judge errors: ${run.totals.judgeErrors}.`);
  const u = run.totals.usage;
  console.log(`This run: ${u.thisRun.promptTokens} prompt + ${u.thisRun.completionTokens} completion = ${u.thisRun.totalTokens} tokens, $${u.thisRun.dollars.toFixed(4)} (${u.thisRun.requests} req). Total incl. cache: ${u.totalIncludingCache.totalTokens} tokens, $${u.totalIncludingCache.dollars.toFixed(4)} (${u.cached.hits} cached).`);
  if (run.stoppedEarly !== null) {
    console.log(`Stopped early: ${run.stoppedEarly} (${run.perQuestion.length}/${totalAnswerable} questions completed).`);
  }

  const day = new Date().toISOString().slice(0, 10);
  const protocol = buildLocomoProtocol({ mode, answerModel, judgeModel: LOCOMO_JUDGE_MODEL, dated, k });
  const outPath = writeLocomoResultFile({
    outDir: out,
    day,
    answerModelShort,
    mode,
    payload: {
      date: day,
      mode,
      protocol,
      data: { commit: LOCOMO_COMMIT, sha256: LOCOMO_SHA256 },
      answers: 'original',
      embedModel: profile.id,
      reranker: rerank ? RERANK_MODEL : null,
      answerModel,
      judgeModel: LOCOMO_JUDGE_MODEL,
      settings: {
        ...profile,
        ownerSaidWeight: weight,
        altPoolWeight: profile.altPoolWeight,
        altRerankMargin: profile.altRerankMargin === Infinity ? 'inf' : profile.altRerankMargin,
        altPoolReserve: profile.altPoolReserve,
        k: k ?? null,
        recallDefault: MCP_RECALL_DEFAULT,
        recallBudget: RECALL_BUDGET,
        dated,
        maxDollars,
        parallel,
      },
      seconds,
      turns: run.turns,
      skipped: run.skipped,
      completed: run.perQuestion.length,
      totalQuestions: totalAnswerable,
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
