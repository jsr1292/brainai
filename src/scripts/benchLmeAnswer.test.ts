import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recallToolDefinitionHash } from '../bench/agent.js';
import { answerCachePath, createOpenRouterClient, type ChatRequest } from '../bench/openrouter.js';
import { MCP_RECALL_DEFAULT, RECALL_BUDGET, selectAssistantRecall } from '../mcp/assistantRecall.js';
import { parseLongMemEval } from '../memory/longmemeval.js';
import { fakeSkKey } from '../testing/fakeSecrets.js';
import { makeService } from '../testing/helpers.js';
import {
  buildLmeProtocol,
  formatLmeAnswerPrompt,
  formatLmeJudgePrompt,
  judgeLmeReply,
  LME_ANSWER_MAX_TOKENS,
  LME_JUDGE_MODEL,
  lmeOutputFilename,
  parseLmeArgs,
  parseLmeJudgeReply,
  resolveLmeAnswerModel,
  runLmeAnswerEval,
  scoreLmeAnswers,
  writeLmeResultFile,
} from './benchLmeAnswer.js';

const TINY_FIXTURE = JSON.stringify([
  {
    question_id: 'q1',
    question_type: 'multi-session',
    question: 'What is the name of the cat adopted by the user?',
    question_date: '2023/06/01 (Thu) 10:00',
    answer: 'Pixel',
    answer_session_ids: ['answer_a'],
    haystack_session_ids: ['noise_1', 'answer_a'],
    haystack_dates: ['2023/05/01 (Mon) 09:00', '2023/05/20 (Sat) 02:21'],
    haystack_sessions: [
      [{ role: 'user', content: 'Give me a recipe for lentil soup.' }, { role: 'assistant', content: 'Boil lentils with onion and carrot.' }],
      [{ role: 'user', content: 'I adopted a grey cat called Pixel last week.', has_answer: true }],
    ],
  },
  {
    question_id: 'q2_abs',
    question_type: 'single-session-user',
    question: 'Which violin teacher does the user have?',
    question_date: '2023/06/01 (Thu) 10:00',
    answer: 'The user did not mention having a violin teacher.',
    answer_session_ids: ['answer_b_abs'],
    haystack_session_ids: ['answer_b_abs'],
    haystack_dates: ['2023/05/02 (Tue) 08:00'],
    haystack_sessions: [[{ role: 'user', content: 'I started learning the piano.', has_answer: true }]],
  },
]);

test('formatLmeAnswerPrompt matches the pinned LongMemEval facts+CoT template verbatim', () => {
  const history = 'User on 2023/05/20 (Sat) 02:21: I adopted a grey cat called Pixel last week.';
  const date = '2023/06/01 (Thu) 10:00';
  const question = 'What is the name of the cat adopted by the user?';
  const got = formatLmeAnswerPrompt(history, date, question);
  const expected =
    'I will give you several facts extracted from history chats between you and a user. '
    + 'Please answer the question based on the relevant facts. '
    + 'Answer the question step by step: first extract all the relevant information, and then reason over the information to get the answer.'
    + `\n\n\nHistory Chats:\n\n${history}\n\nCurrent Date: ${date}\nQuestion: ${question}\nAnswer (step by step):`;
  assert.equal(got, expected);
});

test('formatLmeJudgePrompt picks the exact pinned template for every category and for _abs', () => {
  const q = 'Q?';
  const a = 'A';
  const r = 'R';

  // Standard 3 categories share template 1
  for (const cat of ['single-session-user', 'single-session-assistant', 'multi-session']) {
    const p = formatLmeJudgePrompt(cat, q, a, r, false);
    assert.equal(
      p,
      `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
    );
  }

  // temporal-reasoning
  assert.equal(
    formatLmeJudgePrompt('temporal-reasoning', q, a, r, false),
    `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  );

  // knowledge-update
  assert.equal(
    formatLmeJudgePrompt('knowledge-update', q, a, r, false),
    `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  );

  // single-session-preference
  assert.equal(
    formatLmeJudgePrompt('single-session-preference', q, a, r, false),
    `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: ${q}\n\nRubric: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  );

  // abstention overrides task type
  assert.equal(
    formatLmeJudgePrompt('single-session-user', q, a, r, true),
    `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${q}\n\nExplanation: ${a}\n\nModel Response: ${r}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`,
  );
});

test('parseLmeJudgeReply accepts "Yes." and rejects "no"', () => {
  assert.equal(parseLmeJudgeReply('Yes.'), true);
  assert.equal(parseLmeJudgeReply('yes'), true);
  assert.equal(parseLmeJudgeReply('  YES, it is correct'), true);
  assert.equal(parseLmeJudgeReply('no'), false);
  assert.equal(parseLmeJudgeReply('No.'), false);
  assert.equal(parseLmeJudgeReply(''), false);
});

test('resolveLmeAnswerModel maps short names to pinned OpenRouter model ids', () => {
  assert.equal(resolveLmeAnswerModel('gpt-4o'), 'openai/gpt-4o-2024-11-20');
  assert.equal(resolveLmeAnswerModel('gpt-4o-mini'), 'openai/gpt-4o-mini-2024-07-18');
  assert.equal(LME_JUDGE_MODEL, 'openai/gpt-4o-2024-08-06');
  assert.throws(() => resolveLmeAnswerModel('other'), /--answer-model/);
});

test('selectAssistantRecall matches MCP default (12 within RECALL_BUDGET, min 8) and honors explicit k override', async () => {
  const { service } = makeService();
  // Save 12 facts of ~950 chars each about "astronomy" (budget 10,000 allows 10 of 950 -> 9,500, the 11th passes it)
  for (let i = 0; i < 12; i++) {
    await service.remember(
      { kind: 'decision', content: `astronomy fact ${i}: ` + 'star '.repeat(185), project: 'lme', allowDuplicate: true, newProject: true },
      { type: 'owner' },
    );
  }
  assert.equal(MCP_RECALL_DEFAULT, 12);
  assert.deepEqual(RECALL_BUDGET, { budget: 10_000, min: 8 });

  const defHits = await selectAssistantRecall(service, { query: 'astronomy', project: 'lme', touch: false, readTime: true });
  assert.equal(defHits.length, 10);

  const explicitHits = await selectAssistantRecall(service, { query: 'astronomy', project: 'lme', limit: 3, touch: false, readTime: true });
  assert.equal(explicitHits.length, 3);
});

test('runLmeAnswerEval runs a fake model over two tiny questions and produces totals', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-answer-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const seenBodies: Record<string, unknown>[] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    seenBodies.push(body);
    const content = String(((body.messages as ChatRequest['messages'])[0] as { content: string }).content);
    let reply: string;
    if (content.includes('Is the model response correct?')) {
      reply = content.includes('Pixel') ? 'Yes.' : 'no';
    } else if (content.includes('Does the model correctly identify the question as unanswerable?')) {
      reply = content.includes('not mentioned') ? 'no' : 'no';
    } else if (content.includes('name of the cat')) {
      reply = 'Step 1: Found Pixel. Answer: Pixel.';
    } else {
      reply = 'I think the teacher is Maria.';
    }
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: reply } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.005 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-lmetest0000000000000000000'),
    cacheFile: answerCachePath(dir, 'lme-unit'),
    fetch: fakeFetch,
    retryBaseMs: 0,
  });

  const questions = parseLongMemEval(TINY_FIXTURE);
  const run = await runLmeAnswerEval({
    questions,
    client,
    answerModel: 'openai/gpt-4o-2024-08-06',
    makeBrain: () => makeService(),
    parallel: 2,
  });

  assert.equal(run.perQuestion.length, 2);
  assert.equal(run.stoppedEarly, null);
  const q1 = run.perQuestion.find((r) => r.id === 'q1')!;
  const q2 = run.perQuestion.find((r) => r.id === 'q2_abs')!;
  assert.equal(q1.category, 'multi-session');
  assert.equal(q1.question, 'What is the name of the cat adopted by the user?');
  assert.equal(q1.goldAnswer, 'Pixel');
  assert.equal(q1.correct, true);
  assert.equal(q1.judgeError, false);
  assert.equal(q1.judgeReply, 'Yes.');
  assert.ok(q1.facts.length > 0 && q1.facts[0]!.rank === 1);
  assert.equal(q2.category, 'abstention');
  assert.equal(q2.question, 'Which violin teacher does the user have?');
  assert.equal(q2.goldAnswer, 'The user did not mention having a violin teacher.');
  assert.equal(q2.correct, false);
  assert.equal(q2.judgeError, false);
  assert.equal(q2.judgeReply, 'no');

  assert.equal(run.totals.overall.questions, 2);
  assert.equal(run.totals.overall.correct, 1);
  assert.equal(run.totals.overall.accuracy, 0.5);
  assert.equal(run.totals.byCategory['multi-session']!.accuracy, 1);
  assert.equal(run.totals.byCategory['abstention']!.accuracy, 0);
  assert.equal(run.totals.taskAveraged, 0.5);
  assert.equal(run.totals.taskAveragedNonAbstention, 1);
  assert.equal(run.totals.tokens.prompt, 400);
  assert.equal(run.totals.tokens.completion, 80);
  assert.ok(Math.abs(run.totals.dollars - 0.02) < 1e-9);

  // Verify answer calls used temp 0, max_tokens 800 (upstream cot gen_length) and judge calls used temp 0, max_tokens 10
  assert.equal(LME_ANSWER_MAX_TOKENS, 800);
  const answerCalls = seenBodies.filter((b) => b.max_tokens === 800);
  const judgeCalls = seenBodies.filter((b) => b.max_tokens === 10);
  assert.equal(answerCalls.length, 2);
  assert.equal(judgeCalls.length, 2);
  assert.ok(judgeCalls.every((b) => b.model === LME_JUDGE_MODEL && b.temperature === 0));
});

test('scoreLmeAnswers computes official byType (with abstention inside its type), taskAveragedByType, abstention extra, and split byCategory', () => {
  const s = scoreLmeAnswers([
    { id: '1', type: 'multi-session', category: 'multi-session', abstention: false, correct: true },
    { id: '2', type: 'multi-session', category: 'multi-session', abstention: false, correct: true },
    { id: '3', type: 'temporal-reasoning', category: 'temporal-reasoning', abstention: false, correct: false },
    { id: '4_abs', type: 'temporal-reasoning', category: 'abstention', abstention: true, correct: true },
  ]);
  assert.equal(s.overall.accuracy, 0.75);
  // Official byType keeps q4_abs inside temporal-reasoning (1/2 = 0.5)
  assert.equal(s.byType['multi-session']!.accuracy, 1);
  assert.equal(s.byType['multi-session']!.questions, 2);
  assert.equal(s.byType['temporal-reasoning']!.accuracy, 0.5);
  assert.equal(s.byType['temporal-reasoning']!.questions, 2);
  assert.equal(s.byType['abstention'], undefined);
  assert.equal(s.taskAveragedByType, 0.75); // mean(1, 0.5)
  assert.deepEqual(s.abstention, { questions: 1, correct: 1, accuracy: 1 });
  // Split byCategory keeps abstention separate
  assert.equal(s.byCategory['multi-session']!.accuracy, 1);
  assert.equal(s.byCategory['temporal-reasoning']!.accuracy, 0);
  assert.equal(s.byCategory['abstention']!.accuracy, 1);
  assert.ok(Math.abs(s.taskAveraged - (1 + 0 + 1) / 3) < 1e-9);
  assert.equal(s.taskAveragedNonAbstention, 0.5);
});

test('parseLmeArgs defaults dated to true, turns it off with --undated, and parses --max-dollars 0 as 0', () => {
  assert.equal(parseLmeArgs([]).dated, true);
  assert.equal(parseLmeArgs(['--dated']).dated, true);
  assert.equal(parseLmeArgs(['--undated']).dated, false);
  assert.equal(parseLmeArgs(['--max-dollars', '0']).maxDollars, 0);
  assert.throws(() => parseLmeArgs(['--max-dollars', 'nope']), /--max-dollars/);
});

test('runLmeAnswerEval counts empty-reply failures per question without stopping and reports thisRun + totalIncludingCache usage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-empty-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cacheFile = answerCachePath(dir, 'lme-empty-usage');

  const fakeFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const content = String(((body.messages as ChatRequest['messages'])[0] as { content: string }).content);
    if (body.max_tokens === 10) {
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Yes.' } }],
        usage: { prompt_tokens: 40, completion_tokens: 2, cost: 0.001 },
      }), { status: 200 });
    }
    if (content.includes('violin teacher')) {
      // Always returns empty -> fails after retries, must NOT be cached
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 0, cost: 0.0001 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'Pixel.' } }],
      usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.004 },
    }), { status: 200 });
  };

  const questions = parseLongMemEval(TINY_FIXTURE);
  const client1 = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-lmeempty1111111111111111'),
    cacheFile,
    fetch: fakeFetch,
    retryBaseMs: 0,
  });
  const run1 = await runLmeAnswerEval({
    questions,
    client: client1,
    answerModel: 'openai/gpt-4o-2024-08-06',
    makeBrain: () => makeService(),
    parallel: 1,
  });

  assert.equal(run1.perQuestion.length, 2);
  const q1 = run1.perQuestion.find((r) => r.id === 'q1')!;
  const q2 = run1.perQuestion.find((r) => r.id === 'q2_abs')!;
  assert.equal(q1.correct, true);
  assert.equal(q2.correct, false);
  assert.ok(q2.error && /empty/i.test(q2.error));
  assert.equal(run1.totals.answerErrors, 1);

  // Re-run only q1 from cache: thisRun is 0, totalIncludingCache has q1's cached usage
  const client2 = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-lmeempty1111111111111111'),
    cacheFile,
    fetch: async () => { throw new Error('must not call network for cached q1'); },
    retryBaseMs: 0,
  });
  const run2 = await runLmeAnswerEval({
    questions: [questions[0]!],
    client: client2,
    answerModel: 'openai/gpt-4o-2024-08-06',
    makeBrain: () => makeService(),
    parallel: 1,
  });
  assert.equal(run2.totals.usage.thisRun.dollars, 0);
  assert.equal(run2.totals.usage.thisRun.totalTokens, 0);
  assert.ok(Math.abs(run2.totals.usage.totalIncludingCache.dollars - 0.005) < 1e-9);
  assert.equal(run2.totals.usage.totalIncludingCache.promptTokens, 140);
  assert.equal(run2.totals.usage.totalIncludingCache.completionTokens, 12);
});

test('runLmeAnswerEval in agent mode lets the model call recall twice then judges its answer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-agent-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const seenAnswerBodies: Record<string, unknown>[] = [];
  let answerTurn = 0;
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const msgs = body.messages as { role: string; content: string }[];
    if (body.max_tokens === 10) {
      // Judge call
      const text = msgs[0]!.content;
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: text.includes('Pixel') ? 'Yes.' : 'no' } }],
        usage: { prompt_tokens: 50, completion_tokens: 2, cost: 0.001 },
      }), { status: 200 });
    }
    seenAnswerBodies.push(body);
    answerTurn++;
    if (answerTurn === 1) {
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'recall', arguments: JSON.stringify({ query: 'adopted pet' }) } }],
          },
        }],
        usage: { prompt_tokens: 80, completion_tokens: 15, cost: 0.002 },
      }), { status: 200 });
    }
    if (answerTurn === 2) {
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'recall', arguments: JSON.stringify({ query: 'grey cat Pixel' }) } }],
          },
        }],
        usage: { prompt_tokens: 120, completion_tokens: 15, cost: 0.002 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'The cat is named Pixel.' } }],
      usage: { prompt_tokens: 150, completion_tokens: 10, cost: 0.002 },
    }), { status: 200 });
  };

  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-lmeagent00000000000000000'),
    cacheFile: answerCachePath(dir, 'lme-agent-unit'),
    fetch: fakeFetch,
    retryBaseMs: 0,
  });

  const [q1] = parseLongMemEval(TINY_FIXTURE);
  const run = await runLmeAnswerEval({
    questions: [q1!],
    client,
    answerModel: 'openai/gpt-4o-2024-08-06',
    mode: 'agent',
    makeBrain: () => makeService(),
    parallel: 1,
  });

  assert.equal(run.perQuestion.length, 1);
  const row = run.perQuestion[0]!;
  assert.equal(row.correct, true);
  assert.equal(row.answer, 'The cat is named Pixel.');
  assert.equal(row.searches?.length, 2);
  assert.equal(row.searches![0]!.query, 'adopted pet');
  assert.equal(row.searches![1]!.query, 'grey cat Pixel');
  assert.ok(row.searches![1]!.factIds.length > 0);
  // First prompt replaced history with "(use the recall tool)"
  const firstUserMsg = (seenAnswerBodies[0]!.messages as { role: string; content: string }[])[1]!.content;
  assert.ok(firstUserMsg.includes('History Chats:\n\n(use the recall tool)\n\nCurrent Date:'));
});

test('LongMemEval tracks judgeErrors (neither yes nor no), catches fatal errors keeping partial results, writes -partial filename and protocol block', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-groupc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(judgeLmeReply('Yes.'), { correct: true, judgeError: false });
  assert.deepEqual(judgeLmeReply('No.'), { correct: false, judgeError: false });
  assert.deepEqual(judgeLmeReply('maybe unclear'), { correct: false, judgeError: true });

  assert.equal(
    lmeOutputFilename({ day: '2026-12-04', scope: 'sample5', answerModelShort: 'gpt-4o', mode: 'single', partial: false }),
    'lme-answer-2026-12-04-sample5-gpt-4o.json',
  );
  assert.equal(
    lmeOutputFilename({ day: '2026-12-04', scope: 'full', answerModelShort: 'gpt-4o', mode: 'agent', partial: true }),
    'lme-answer-2026-12-04-full-gpt-4o-agent-partial.json',
  );

  // Q1 succeeds with ambiguous judge reply ("maybe" -> judgeError), Q2 hits fatal HTTP 400
  let qCount = 0;
  const fakeFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (body.max_tokens === 10) {
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ambiguous' } }],
        usage: { prompt_tokens: 20, completion_tokens: 2, cost: 0.001 },
      }), { status: 200 });
    }
    qCount++;
    if (qCount === 2) return new Response('bad request', { status: 400 });
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'Pixel.' } }],
      usage: { prompt_tokens: 50, completion_tokens: 5, cost: 0.002 },
    }), { status: 200 });
  };

  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-lmegroupc11111111111111'),
    cacheFile: answerCachePath(dir, 'lme-groupc'),
    fetch: fakeFetch,
    retryBaseMs: 0,
  });

  const questions = parseLongMemEval(TINY_FIXTURE);
  const run = await runLmeAnswerEval({
    questions,
    client,
    answerModel: 'openai/gpt-4o-2024-08-06',
    makeBrain: () => makeService(),
    parallel: 1,
  });

  assert.equal(run.perQuestion.length, 1);
  assert.equal(run.perQuestion[0]!.judgeError, true);
  assert.equal(run.totals.judgeErrors, 1);
  assert.equal(typeof run.stoppedEarly, 'string');
  assert.match(run.stoppedEarly!, /400/);

  const protocol = buildLmeProtocol({
    mode: 'agent',
    answerModel: 'openai/gpt-4o-2024-08-06',
    judgeModel: LME_JUDGE_MODEL,
    dated: true,
    k: undefined,
  });
  assert.equal(protocol.maxTokens.answer, 800);
  assert.equal(protocol.dated, true);
  assert.ok(protocol.prompts.answer.commit === '9e0b455f4ef0e2ab8f2e582289761153549043fc');
  assert.ok(protocol.knownDeviations.some((d) => /recall order/i.test(d)));
  assert.ok(protocol.knownDeviations.some((d) => /agent mode/i.test(d)));
  assert.equal(protocol.toolDefinitionHash, recallToolDefinitionHash());
  const singleProtocol = buildLmeProtocol({
    mode: 'single',
    answerModel: 'openai/gpt-4o-2024-08-06',
    judgeModel: LME_JUDGE_MODEL,
    dated: true,
    k: undefined,
  });
  assert.equal(singleProtocol.toolDefinitionHash, undefined);

  const outPath = writeLmeResultFile({
    outDir: dir,
    day: '2026-12-04',
    scope: 'sample1',
    answerModelShort: 'gpt-4o',
    mode: 'single',
    payload: { stoppedEarly: run.stoppedEarly, protocol, totals: run.totals, perQuestion: run.perQuestion },
  });
  assert.ok(outPath.endsWith('lme-answer-2026-12-04-sample1-gpt-4o-partial.json'));
  const written = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>;
  assert.equal(written.stoppedEarly, run.stoppedEarly);
  assert.ok(written.protocol);
});
