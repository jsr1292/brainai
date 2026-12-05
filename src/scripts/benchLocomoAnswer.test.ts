import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recallToolDefinitionHash } from '../bench/agent.js';
import { answerCachePath, createOpenRouterClient, type ChatRequest } from '../bench/openrouter.js';
import { parseLocomo, saveConversation } from '../memory/locomo.js';
import { fakeSkKey } from '../testing/fakeSecrets.js';
import { makeService } from '../testing/helpers.js';
import {
  buildLocomoProtocol,
  formatLocomoAnswerPrompt,
  formatLocomoJudgePrompt,
  formatLocomoMemoryItem,
  LOCOMO_ANSWER_PROMPT_TEMPLATE,
  LOCOMO_JUDGE_MODEL,
  LOCOMO_JUDGE_PROMPT_TEMPLATE,
  locomoOutputFilename,
  parseLocomoArgs,
  parseLocomoJudgeReply,
  pythonJsonDumps,
  resolveLocomoAnswerModel,
  runLocomoAnswerEval,
  splitMemoriesBySpeaker,
  writeLocomoResultFile,
} from './benchLocomoAnswer.js';

const TINY_LOCOMO = JSON.stringify([{
  sample_id: 'conv-1',
  conversation: {
    speaker_a: 'Ana',
    speaker_b: 'Ben',
    session_1_date_time: '1:56 pm on 8 May, 2023',
    session_1: [
      { speaker: 'Ana', dia_id: 'D1:1', text: 'I adopted a grey cat called Pixel in 2022.' },
      { speaker: 'Ben', dia_id: 'D1:2', text: 'Lovely! I started learning the violin in Porto.' },
    ],
    session_2_date_time: '10:00 am on 20 May, 2023',
    session_2: [
      { speaker: 'Ana', dia_id: 'D2:1', text: 'Pixel loves sleeping on the sofa.' },
    ],
  },
  qa: [
    { question: 'What is the name of the cat Ana adopted?', answer: 'Pixel', evidence: ['D1:1'], category: 4 },
    { question: 'What year did Ana adopt Pixel?', answer: 2022, evidence: ['D1:1'], category: 2 },
    { question: 'Where did Ben start learning the violin?', answer: 'Porto', evidence: [], category: 3 },
    { question: 'What instrument did Ana learn?', answer: 'none', evidence: [], category: 5, adversarial_answer: 'violin' },
  ],
}]);

test('parseLocomo stringifies numeric answers and captures conversation speakers', () => {
  const [c] = parseLocomo(TINY_LOCOMO);
  assert.deepEqual(c!.speakers, ['Ana', 'Ben']);
  assert.equal(c!.qa[0]!.answer, 'Pixel');
  assert.equal(c!.qa[1]!.answer, '2022');
  assert.equal(typeof c!.qa[1]!.answer, 'string');
});

test('saveConversation saves turns separately from asking', async () => {
  const [c] = parseLocomo(TINY_LOCOMO);
  const { service, store } = makeService();
  const res = await saveConversation(c!, service);
  assert.equal(res.saved, 3);
  assert.equal(res.unsaved, 0);
  assert.equal(store.list({ limit: -1 }).length, 3);
  assert.equal(res.diaOf.size, 3);
});

test('formatLocomoAnswerPrompt and formatLocomoJudgePrompt fill the pinned Mem0 v1.0.0 templates verbatim', () => {
  const answer = formatLocomoAnswerPrompt(
    'Ana',
    'Ana on 8 May, 2023: I adopted Pixel.',
    'Ben',
    'Ben on 8 May, 2023: I play violin.',
    'What is the cat called?',
  );
  assert.ok(LOCOMO_ANSWER_PROMPT_TEMPLATE.includes('The answer should be less than 5-6 words.'));
  assert.ok(answer.includes('Memories for user Ana:\n\n    Ana on 8 May, 2023: I adopted Pixel.'));
  assert.ok(answer.includes('Memories for user Ben:\n\n    Ben on 8 May, 2023: I play violin.'));
  assert.ok(answer.includes('Question: What is the cat called?'));
  assert.ok(!answer.includes('{{'));

  const judge = formatLocomoJudgePrompt('How much?', '$50', 'It cost $50.');
  assert.ok(LOCOMO_JUDGE_PROMPT_TEMPLATE.includes('’CORRECT’ or ’WRONG’'));
  assert.ok(judge.includes('Question: How much?\nGold answer: $50\nGenerated answer: It cost $50.'));
  assert.ok(!judge.includes('{question}'));
  assert.ok(!judge.includes('{gold_answer}'));
  assert.ok(!judge.includes('{generated_answer}'));
});

test('splitMemoriesBySpeaker separates facts by speaker prefix while preserving recall order', () => {
  const facts = [
    'Ana on 8 May, 2023: first Ana fact',
    'Ben on 8 May, 2023: first Ben fact',
    'Ana on 20 May, 2023: second Ana fact',
    'Ben on 20 May, 2023: second Ben fact',
  ];
  const split = splitMemoriesBySpeaker(facts, ['Ana', 'Ben']);
  assert.deepEqual(split.speaker1, [
    'Ana on 8 May, 2023: first Ana fact',
    'Ana on 20 May, 2023: second Ana fact',
  ]);
  assert.deepEqual(split.speaker2, [
    'Ben on 8 May, 2023: first Ben fact',
    'Ben on 20 May, 2023: second Ben fact',
  ]);
});

test('parseLocomoJudgeReply handles CORRECT, WRONG, fenced JSON, and malformed replies', () => {
  assert.deepEqual(parseLocomoJudgeReply('{"label": "CORRECT"}'), { correct: true, judgeError: false });
  assert.deepEqual(parseLocomoJudgeReply('{"label": "WRONG"}'), { correct: false, judgeError: false });
  assert.deepEqual(parseLocomoJudgeReply('```json\n{"label": "CORRECT"}\n```'), { correct: true, judgeError: false });
  assert.deepEqual(parseLocomoJudgeReply('not json at all'), { correct: false, judgeError: true });
  assert.deepEqual(parseLocomoJudgeReply('{"label": "MAYBE"}'), { correct: false, judgeError: true });
  assert.deepEqual(parseLocomoJudgeReply('{}'), { correct: false, judgeError: true });
});

test('resolveLocomoAnswerModel defaults to gpt-4o-mini and pins model ids', () => {
  assert.equal(resolveLocomoAnswerModel('gpt-4o-mini'), 'openai/gpt-4o-mini-2024-07-18');
  assert.equal(resolveLocomoAnswerModel('gpt-4o'), 'openai/gpt-4o-2024-08-06');
  assert.equal(LOCOMO_JUDGE_MODEL, 'openai/gpt-4o-mini-2024-07-18');
  assert.throws(() => resolveLocomoAnswerModel('bad'), /--answer-model/);
});

test('runLocomoAnswerEval evaluates categories 1-4, skips category 5, counts judge errors and totals', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'locomo-answer-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const seenBodies: Record<string, unknown>[] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    seenBodies.push(body);
    const content = String(((body.messages as ChatRequest['messages'])[0] as { content: string }).content);
    let reply: string;
    if (body.response_format) {
      if (content.includes('Gold answer: Pixel')) reply = '{"label": "CORRECT"}';
      else if (content.includes('Gold answer: 2022')) reply = '{"label": "WRONG"}';
      else reply = 'BROKEN_JSON';
    } else {
      reply = content.includes('name of the cat') ? 'Pixel' : '2021';
    }
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: reply } }],
      usage: { prompt_tokens: 50, completion_tokens: 10, cost: 0.001 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-locomotest000000000000000'),
    cacheFile: answerCachePath(dir, 'locomo-unit'),
    fetch: fakeFetch,
    retryBaseMs: 0,
  });

  const conversations = parseLocomo(TINY_LOCOMO);
  const run = await runLocomoAnswerEval({
    conversations,
    client,
    answerModel: 'openai/gpt-4o-mini-2024-07-18',
    makeBrain: () => makeService(),
    parallel: 2,
  });

  // 3 questions in categories 1-4 evaluated; 1 category-5 question skipped
  assert.equal(run.perQuestion.length, 3);
  assert.equal(run.perQuestion[0]!.question, 'What is the name of the cat Ana adopted?');
  assert.equal(run.perQuestion[0]!.goldAnswer, 'Pixel');
  assert.equal(run.perQuestion[1]!.goldAnswer, '2022');
  assert.equal(run.skipped.adversarial, 1);
  assert.equal(run.stoppedEarly, null);

  assert.equal(run.totals.overall.questions, 3);
  assert.equal(run.totals.overall.correct, 1);
  assert.ok(Math.abs(run.totals.overall.accuracy - 1 / 3) < 1e-9);
  assert.equal(run.totals.byCategory['single-hop']!.accuracy, 1);
  assert.equal(run.totals.byCategory['temporal']!.accuracy, 0);
  assert.equal(run.totals.byCategory['open-domain']!.accuracy, 0);
  assert.equal(run.totals.judgeErrors, 1);
  assert.equal(run.totals.tokens.prompt, 300);
  assert.equal(run.totals.tokens.completion, 60);
  assert.ok(Math.abs(run.totals.dollars - 0.006) < 1e-9);

  // Judge requests used response_format json_object and gpt-4o-mini
  const judgeReqs = seenBodies.filter((b) => b.response_format !== undefined);
  assert.equal(judgeReqs.length, 3);
  assert.ok(judgeReqs.every((b) => b.model === LOCOMO_JUDGE_MODEL && b.temperature === 0));

  // Single-mode answer requests use role 'system', temperature 0, no max_tokens, and Python json.dumps memory lists
  const answerReqs = seenBodies.filter((b) => b.response_format === undefined);
  assert.equal(answerReqs.length, 3);
  for (const req of answerReqs) {
    const msgs = req.messages as { role: string; content: string }[];
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.role, 'system');
    assert.equal(req.temperature, 0);
    assert.equal(req.max_tokens, undefined);
    assert.ok(msgs[0]!.content.includes('    [\n    "8 May, 2023: ') || msgs[0]!.content.includes('    []'));
  }
});

test('formatLocomoMemoryItem and pythonJsonDumps match Mem0 Python json.dumps(list, indent=4) with accents and quotes', () => {
  assert.equal(
    formatLocomoMemoryItem('Ana on 8 May, 2023: Visited a café called "Sol".', 'Ana'),
    '8 May, 2023: Visited a café called "Sol".',
  );
  assert.equal(
    formatLocomoMemoryItem('Unprefixed memory text', 'Ana'),
    'Unprefixed memory text',
  );
  assert.equal(pythonJsonDumps([], 4), '[]');
  assert.equal(
    pythonJsonDumps(['8 May, 2023: Visited a café called "Sol".', '20 May, 2023: Hi'], 4),
    '[\n    "8 May, 2023: Visited a caf\\u00e9 called \\"Sol\\".",\n    "20 May, 2023: Hi"\n]',
  );
  assert.equal(pythonJsonDumps({ a: 1, b: 'café' }), '{"a": 1, "b": "caf\\u00e9"}');
});

test('parseLocomoArgs defaults dated to true, supports --undated, parses --max-dollars 0, and refuses --pack', () => {
  assert.equal(parseLocomoArgs([]).dated, true);
  assert.equal(parseLocomoArgs(['--dated']).dated, true);
  assert.equal(parseLocomoArgs(['--undated']).dated, false);
  assert.equal(parseLocomoArgs(['--max-dollars', '0']).maxDollars, 0);
  assert.throws(() => parseLocomoArgs(['--max-dollars', 'NaN']), /--max-dollars/);
  assert.throws(() => parseLocomoArgs(['--pack', '500']), /--pack.*one turn per fact|speaker split/i);
  assert.throws(() => parseLocomoArgs(['--pack']), /--pack.*one turn per fact|speaker split/i);
});

test('runLocomoAnswerEval counts empty-reply failures per question and reports thisRun + totalIncludingCache usage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'locomo-empty-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cacheFile = answerCachePath(dir, 'locomo-empty-usage');

  const fakeFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const content = String(((body.messages as ChatRequest['messages'])[0] as { content: string }).content);
    if (body.response_format) {
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '{"label": "CORRECT"}' } }],
        usage: { prompt_tokens: 30, completion_tokens: 5, cost: 0.001 },
      }), { status: 200 });
    }
    if (content.includes('What year')) {
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'error' }],
        usage: { prompt_tokens: 10, completion_tokens: 0, cost: 0.0001 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'Pixel' } }],
      usage: { prompt_tokens: 50, completion_tokens: 4, cost: 0.002 },
    }), { status: 200 });
  };

  const [conv] = parseLocomo(TINY_LOCOMO);
  const twoQs = { ...conv!, qa: [conv!.qa[0]!, conv!.qa[1]!] };
  const client1 = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-locomoempty1111111111111'),
    cacheFile,
    fetch: fakeFetch,
    retryBaseMs: 0,
  });
  const run1 = await runLocomoAnswerEval({
    conversations: [twoQs],
    client: client1,
    answerModel: 'openai/gpt-4o-mini-2024-07-18',
    makeBrain: () => makeService(),
    parallel: 1,
  });
  assert.equal(run1.perQuestion.length, 2);
  assert.equal(run1.perQuestion[0]!.correct, true);
  assert.equal(run1.perQuestion[1]!.correct, false);
  assert.ok(run1.perQuestion[1]!.error);
  assert.equal(run1.totals.answerErrors, 1);

  // Re-run q0 from cache
  const client2 = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-locomoempty1111111111111'),
    cacheFile,
    fetch: async () => { throw new Error('must not fetch'); },
    retryBaseMs: 0,
  });
  const oneQ = { ...conv!, qa: [conv!.qa[0]!] };
  const run2 = await runLocomoAnswerEval({
    conversations: [oneQ],
    client: client2,
    answerModel: 'openai/gpt-4o-mini-2024-07-18',
    makeBrain: () => makeService(),
    parallel: 1,
  });
  assert.equal(run2.totals.usage.thisRun.dollars, 0);
  assert.ok(Math.abs(run2.totals.usage.totalIncludingCache.dollars - 0.003) < 1e-9);
  assert.equal(run2.totals.usage.totalIncludingCache.promptTokens, 80);
  assert.equal(run2.totals.usage.totalIncludingCache.completionTokens, 9);
});

test('runLocomoAnswerEval in agent mode runs recall calls, enforces 3-call cap, and judges answer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'locomo-agent-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const hadTools: boolean[] = [];
  let firstUserPrompt = '';
  let turn = 0;
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (body.response_format) {
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '{"label": "CORRECT"}' } }],
        usage: { prompt_tokens: 40, completion_tokens: 5, cost: 0.001 },
      }), { status: 200 });
    }
    if (!firstUserPrompt) {
      firstUserPrompt = ((body.messages as { role: string; content: string }[])[1]!).content;
    }
    hadTools.push(Array.isArray(body.tools) && body.tools.length > 0);
    turn++;
    if (turn <= 3) {
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: `l${turn}`, type: 'function', function: { name: 'recall', arguments: JSON.stringify({ query: `cat query ${turn}` }) } }],
          },
        }],
        usage: { prompt_tokens: 60, completion_tokens: 12, cost: 0.001 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'Pixel' } }],
      usage: { prompt_tokens: 90, completion_tokens: 4, cost: 0.001 },
    }), { status: 200 });
  };

  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-locomoagent00000000000000'),
    cacheFile: answerCachePath(dir, 'locomo-agent-unit'),
    fetch: fakeFetch,
    retryBaseMs: 0,
  });

  const [conv] = parseLocomo(TINY_LOCOMO);
  const oneQuestionConv = { ...conv!, qa: [conv!.qa[0]!] };
  const run = await runLocomoAnswerEval({
    conversations: [oneQuestionConv],
    client,
    answerModel: 'openai/gpt-4o-mini-2024-07-18',
    mode: 'agent',
    makeBrain: () => makeService(),
    parallel: 1,
  });

  assert.equal(run.perQuestion.length, 1);
  assert.equal(run.perQuestion[0]!.correct, true);
  assert.equal(run.perQuestion[0]!.searches?.length, 3);
  assert.deepEqual(hadTools, [true, true, true, false]);
  assert.ok(firstUserPrompt.includes('Memories for user Ana:\n\n    (use the recall tool)'));
  assert.ok(firstUserPrompt.includes('Memories for user Ben:\n\n    (use the recall tool)'));
});

test('LoCoMo catches fatal errors keeping partial results, writes -partial filename and protocol block', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'locomo-groupc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(
    locomoOutputFilename({ day: '2026-12-04', answerModelShort: 'gpt-4o-mini', mode: 'single', partial: false }),
    'locomo-answer-2026-12-04-gpt-4o-mini.json',
  );
  assert.equal(
    locomoOutputFilename({ day: '2026-12-04', answerModelShort: 'gpt-4o-mini', mode: 'agent', partial: true }),
    'locomo-answer-2026-12-04-gpt-4o-mini-agent-partial.json',
  );

  // Q1 succeeds, Q2 hits fatal HTTP 400
  let ansCalls = 0;
  const fakeFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (body.response_format) {
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '{"label": "CORRECT"}' } }],
        usage: { prompt_tokens: 20, completion_tokens: 4, cost: 0.001 },
      }), { status: 200 });
    }
    ansCalls++;
    if (ansCalls === 2) return new Response('bad request', { status: 400 });
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'Pixel' } }],
      usage: { prompt_tokens: 40, completion_tokens: 4, cost: 0.001 },
    }), { status: 200 });
  };

  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-locomogroupc11111111111'),
    cacheFile: answerCachePath(dir, 'locomo-groupc'),
    fetch: fakeFetch,
    retryBaseMs: 0,
  });

  const [conv] = parseLocomo(TINY_LOCOMO);
  const run = await runLocomoAnswerEval({
    conversations: [conv!],
    client,
    answerModel: 'openai/gpt-4o-mini-2024-07-18',
    makeBrain: () => makeService(),
    parallel: 1,
  });

  assert.equal(run.perQuestion.length, 1);
  assert.equal(run.perQuestion[0]!.question, 'What is the name of the cat Ana adopted?');
  assert.equal(run.perQuestion[0]!.goldAnswer, 'Pixel');
  assert.equal(typeof run.stoppedEarly, 'string');
  assert.match(run.stoppedEarly!, /400/);

  const protocol = buildLocomoProtocol({
    mode: 'single',
    answerModel: 'openai/gpt-4o-mini-2024-07-18',
    judgeModel: LOCOMO_JUDGE_MODEL,
    dated: true,
    k: undefined,
  });
  assert.deepEqual(protocol.roles.answer, ['system']);
  assert.equal(protocol.prompts.answer.commit, 'v1.0.0');
  assert.equal(protocol.dated, true);
  assert.equal(protocol.toolDefinitionHash, undefined);
  const agentProtocol = buildLocomoProtocol({
    mode: 'agent',
    answerModel: 'openai/gpt-4o-mini-2024-07-18',
    judgeModel: LOCOMO_JUDGE_MODEL,
    dated: true,
    k: undefined,
  });
  assert.equal(agentProtocol.toolDefinitionHash, recallToolDefinitionHash());

  const outPath = writeLocomoResultFile({
    outDir: dir,
    day: '2026-12-04',
    answerModelShort: 'gpt-4o-mini',
    mode: 'single',
    payload: { stoppedEarly: run.stoppedEarly, protocol, totals: run.totals, perQuestion: run.perQuestion },
  });
  assert.ok(outPath.endsWith('locomo-answer-2026-12-04-gpt-4o-mini-partial.json'));
  const written = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>;
  assert.equal(written.stoppedEarly, run.stoppedEarly);
  assert.ok(written.protocol);
});
