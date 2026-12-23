import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../bench/openrouter.js';
import { AGENT_HISTORY_PLACEHOLDER, AGENT_SYSTEM_PROMPT, buildRecallAgentTool, hashRecallResults } from '../bench/agent.js';
import { selectAssistantRecall } from '../mcp/assistantRecall.js';
import { applyAudit, parseLocomo, saveConversation } from '../memory/locomo.js';
import { parseLongMemEval, saveLmeQuestion } from '../memory/longmemeval.js';
import { makeService } from '../testing/helpers.js';
import { formatLmeAnswerPrompt, LME_ANSWER_MAX_TOKENS } from './benchLmeAnswer.js';
import { formatLocomoAnswerPrompt } from './benchLocomoAnswer.js';
import {
  assertSanityCheck,
  buildVariantQueries,
  detectDataset,
  formatReplayTable,
  formatSweepTable,
  parseReplayArgs,
  recordedBaseline,
  REPLAY_VARIANTS,
  ReplayMismatchError,
  replayLme,
  replayLocomo,
  scoreLmeEvidence,
  scoreLocomoEvidence,
  SWEEP_GRID,
  sweepLme,
  unionFactIds,
  type AgentAnswerCacheEntry,
  type ReplayInputRow,
} from './benchReplaySearches.js';

const TINY_LME_FIXTURE = JSON.stringify([
  {
    question_id: 'q1',
    question_type: 'multi-session',
    question: 'What are the names of the two pets I adopted?',
    question_date: '2023/06/01 (Thu) 10:00',
    answer: 'Pixel and Mochi',
    answer_session_ids: ['sess_cat', 'sess_dog'],
    haystack_session_ids: ['noise_1', 'sess_cat', 'sess_dog'],
    haystack_dates: ['2023/05/01 (Mon) 09:00', '2023/05/10 (Wed) 10:00', '2023/05/20 (Sat) 14:00'],
    haystack_sessions: [
      [{ role: 'user', content: 'Give me a recipe for lentil soup with carrots.' }],
      [{ role: 'user', content: 'I adopted a grey cat named Pixel.', has_answer: true }],
      [{ role: 'user', content: 'I adopted a brown dog named Mochi.', has_answer: true }],
    ],
  },
  {
    question_id: 'q2',
    question_type: 'single-session-user',
    question: 'Which musical instrument did I start learning?',
    question_date: '2023/06/01 (Thu) 10:00',
    answer: 'violin',
    answer_session_ids: ['sess_music'],
    haystack_session_ids: ['noise_2', 'sess_music'],
    haystack_dates: ['2023/05/02 (Tue) 08:00', '2023/05/15 (Mon) 11:00'],
    haystack_sessions: [
      [{ role: 'user', content: 'The weather in Lisbon is sunny today.' }],
      [{ role: 'user', content: 'I started learning the violin last Tuesday.', has_answer: true }],
    ],
  },
]);

const TINY_LOCOMO_FIXTURE = JSON.stringify([
  {
    sample_id: 'conv-1',
    conversation: {
      speaker_a: 'Ana',
      speaker_b: 'Ben',
      session_1_date_time: '1:56 pm on 8 May, 2023',
      session_1: [
        { speaker: 'Ana', dia_id: 'D1:1', text: 'I adopted a grey cat called Pixel in Porto.' },
        { speaker: 'Ben', dia_id: 'D1:2', text: 'I bought a wooden violin in Braga.' },
      ],
      session_2_date_time: '10:00 am on 20 May, 2023',
      session_2: [
        { speaker: 'Ana', dia_id: 'D2:1', text: 'I also adopted a small terrier called Mochi.' },
      ],
    },
    qa: [
      {
        question: 'Which pets did Ana adopt?',
        answer: 'Pixel and Mochi',
        evidence: ['D1:1', 'D2:1'],
        category: 1,
      },
      {
        question: 'Where did Ben buy his violin?',
        answer: 'Braga',
        evidence: ['D1:1'], // Intentionally wrong so the audit corrects it to D1:2
        category: 4,
      },
    ],
  },
]);

const TINY_LOCOMO_AUDIT = JSON.stringify([
  {
    question_id: 'locomo_0_qa1',
    question: 'Where did Ben buy his violin?',
    error_type: 'WRONG_CITATION',
    correct_evidence: ['D1:2'],
  },
]);

test('detectDataset distinguishes LongMemEval_S and LoCoMo by protocol/data block', () => {
  assert.equal(detectDataset({ protocol: { benchmark: 'LongMemEval_S', mode: 'agent' } }), 'longmemeval');
  assert.equal(detectDataset({ data: { variant: 'longmemeval_s_cleaned' }, mode: 'agent' }), 'longmemeval');
  assert.equal(detectDataset({ protocol: { benchmark: 'LoCoMo', mode: 'agent' } }), 'locomo');
  assert.equal(detectDataset({ data: { commit: 'cbfbc1d' }, mode: 'agent' }), 'locomo');
  assert.throws(() => detectDataset({ protocol: { benchmark: 'Other' }, mode: 'agent' }), /dataset/i);
});

test('parseReplayArgs reads options with defaults and requires --from', () => {
  assert.throws(() => parseReplayArgs([]), /--from/);
  assert.deepEqual(parseReplayArgs(['--from', 'in.json']), {
    from: 'in.json',
    cache: 'bench-results/cache',
    out: 'bench-results',
    only: [],
    sample: 0,
    altPoolWeight: undefined,
    altRerankMargin: undefined,
    altPoolReserve: undefined,
    sweep: false,
    sweepReserve: false,
    skipSanityCheck: false,
  });
  assert.deepEqual(
    parseReplayArgs([
      '--from', 'in.json',
      '--cache', '/c',
      '--out', '/o',
      '--only', 'q1,q2',
      '--sample', '5',
      '--alt-pool-weight', '0.25',
      '--alt-rerank-margin', 'inf',
      '--alt-pool-reserve', '3',
    ]),
    {
      from: 'in.json',
      cache: '/c',
      out: '/o',
      only: ['q1', 'q2'],
      sample: 5,
      altPoolWeight: 0.25,
      altRerankMargin: Infinity,
      altPoolReserve: 3,
      sweep: false,
      sweepReserve: false,
      skipSanityCheck: false,
    },
  );
  assert.equal(parseReplayArgs(['--from', 'in.json', '--sweep']).sweep, true);
  assert.equal(parseReplayArgs(['--from', 'in.json', '--sweep-reserve']).sweepReserve, true);
  assert.throws(() => parseReplayArgs(['--from', 'in.json', '--alt-pool-weight', '-1']), /--alt-pool-weight/);
  assert.throws(() => parseReplayArgs(['--from', 'in.json', '--alt-rerank-margin', 'bad']), /--alt-rerank-margin/);
  assert.throws(() => parseReplayArgs(['--from', 'in.json', '--alt-pool-reserve', '1.5']), /--alt-pool-reserve/);
  assert.throws(() => parseReplayArgs(['--from', 'in.json', '--alt-pool-reserve', 'inf']), /--alt-pool-reserve/);
});

test('buildVariantQueries builds all 5 variants as specified in the plan table', () => {
  const plan = buildVariantQueries('What pets did I adopt?', [
    { query: 'adopted pets', altQueries: ['my cat', 'my dog'], factIds: ['f1'] },
    { query: 'terrier dog name', altQueries: ['brown dog'], factIds: ['f2'] },
  ]);
  assert.deepEqual(REPLAY_VARIANTS, ['question', 'question+alts', 'model', 'model+alts', 'all-searches']);
  assert.deepEqual(plan.question, [{ query: 'What pets did I adopt?' }]);
  assert.deepEqual(plan['question+alts'], [
    { query: 'What pets did I adopt?', alt: ['my cat', 'my dog'] },
  ]);
  assert.deepEqual(plan.model, [{ query: 'adopted pets' }]);
  assert.deepEqual(plan['model+alts'], [
    { query: 'adopted pets', alt: ['my cat', 'my dog'] },
  ]);
  assert.deepEqual(plan['all-searches'], [
    { query: 'adopted pets', alt: ['my cat', 'my dog'] },
    { query: 'terrier dog name', alt: ['brown dog'] },
  ]);

  // Without altQueries on first search, alt is omitted
  const noAlt = buildVariantQueries('When?', [{ query: 'date of event', factIds: ['f1'] }]);
  assert.deepEqual(noAlt['question+alts'], [{ query: 'When?' }]);
  assert.deepEqual(noAlt['model+alts'], [{ query: 'date of event' }]);
});

test('unionFactIds preserves order across searches and drops duplicates', () => {
  assert.deepEqual(
    unionFactIds([
      ['a', 'b', 'c'],
      ['b', 'd', 'a'],
      ['e', 'c', 'f'],
    ]),
    ['a', 'b', 'c', 'd', 'e', 'f'],
  );
  assert.deepEqual(unionFactIds([]), []);
});

test('scoreLmeEvidence scores any-turn (has_answer) and all-sessions accurately', () => {
  const byId = new Map([
    ['f-noise', { text: 'soup', sessionId: 'noise_1', turn: 0, hasAnswer: false, date: '' }],
    ['f-s1-noans', { text: 'intro', sessionId: 'sess_1', turn: 0, hasAnswer: false, date: '' }],
    ['f-s1-ans', { text: 'cat', sessionId: 'sess_1', turn: 1, hasAnswer: true, date: '' }],
    ['f-s2-ans', { text: 'dog', sessionId: 'sess_2', turn: 0, hasAnswer: true, date: '' }],
  ]);

  assert.deepEqual(scoreLmeEvidence(['f-noise'], byId, ['sess_1', 'sess_2']), { any: false, all: false });
  // Only one of two answer sessions covered -> any-turn true, all-sessions false
  assert.deepEqual(scoreLmeEvidence(['f-s1-ans'], byId, ['sess_1', 'sess_2']), { any: true, all: false });
  // Both sessions covered, even if one via non-hasAnswer turn -> all-sessions true
  assert.deepEqual(scoreLmeEvidence(['f-s1-noans', 'f-s2-ans'], byId, ['sess_1', 'sess_2']), { any: true, all: true });
  // Both sessions covered, neither hasAnswer -> any-turn false, all-sessions true
  assert.deepEqual(scoreLmeEvidence(['f-s1-noans'], byId, ['sess_1']), { any: false, all: true });
});

test('scoreLocomoEvidence scores any and all audited evidence turns accurately', () => {
  const diaOf = new Map<string, string[]>([
    ['f1', ['D1:1']],
    ['f2', ['D1:2']],
    ['f3', ['D2:1']],
  ]);

  assert.deepEqual(scoreLocomoEvidence(['f2'], diaOf, ['D1:1', 'D2:1']), { any: false, all: false });
  assert.deepEqual(scoreLocomoEvidence(['f1', 'f2'], diaOf, ['D1:1', 'D2:1']), { any: true, all: false });
  assert.deepEqual(scoreLocomoEvidence(['f3', 'f1'], diaOf, ['D1:1', 'D2:1']), { any: true, all: true });
  assert.deepEqual(scoreLocomoEvidence(['f1'], diaOf, []), { any: false, all: false });
});

test('assertSanityCheck enforces the 95% threshold and fails loudly on mismatch', () => {
  assert.doesNotThrow(() =>
    assertSanityCheck({ matched: 19, total: 20, rate: 0.95, threshold: 0.95, mode: 'fact-ids', mismatchedIds: ['q20'] }),
  );
  assert.throws(
    () =>
      assertSanityCheck({
        matched: 18,
        total: 20,
        rate: 0.9,
        threshold: 0.95,
        mode: 'fact-ids',
        mismatchedIds: ['q19', 'q20'],
      }),
    (err: unknown) => err instanceof ReplayMismatchError && /90\.0%/.test(err.message) && /95\.0%/.test(err.message),
  );
});

test('replayLme replays variants on a 2-question fixture and verifies Turn 1 cache-hash sanity check', async () => {
  const questions = parseLongMemEval(TINY_LME_FIXTURE);
  const answerModel = 'openai/gpt-4o-mini-2024-07-18';
  const tool = buildRecallAgentTool();
  const keyOf = (body: Record<string, unknown>) =>
    createHash('sha256').update(canonicalJson(body)).digest('hex');

  // Build an OpenRouter answer cache reflecting an earlier run with different random UUIDs
  const answerCache = new Map<string, AgentAnswerCacheEntry>();
  const rows: ReplayInputRow[] = [];

  for (const [idx, q] of questions.entries()) {
    const firstQuery = idx === 0 ? 'grey cat Pixel' : 'violin musical instrument';
    const firstAlts = idx === 0 ? ['adopted cat'] : ['learning violin'];
    const secondSearch = idx === 0 ? { query: 'brown dog Mochi', altQueries: ['adopted dog'] } : null;

    // Simulate the earlier run's fresh brain (produces random UUIDs)
    const { service } = makeService();
    await saveLmeQuestion(q, service, { project: 'lme' });
    const hits1 = await selectAssistantRecall(service, {
      query: firstQuery,
      alt: firstAlts,
      project: 'lme',
      touch: false,
      readTime: true,
    });
    const hits2 = secondSearch
      ? await selectAssistantRecall(service, {
          query: secondSearch.query,
          alt: secondSearch.altQueries,
          project: 'lme',
          touch: false,
          readTime: true,
        })
      : [];

    const userPrompt = formatLmeAnswerPrompt(AGENT_HISTORY_PLACEHOLDER, q.questionDate, q.question);
    const turn0Msgs = [
      { role: 'system' as const, content: AGENT_SYSTEM_PROMPT },
      { role: 'user' as const, content: userPrompt },
    ];
    const k0 = keyOf({
      model: answerModel,
      messages: turn0Msgs,
      temperature: 0,
      max_tokens: LME_ANSWER_MAX_TOKENS,
      tools: [tool],
      provider: { data_collection: 'deny' },
      usage: { include: true },
    });
    const tcArgs = JSON.stringify({ query: firstQuery, alt_queries: firstAlts });
    const tcId = `call_${idx}`;
    answerCache.set(k0, {
      key: k0,
      text: '',
      toolCalls: [{ id: tcId, name: 'recall', arguments: tcArgs }],
    });

    const turn1Msgs = [
      ...turn0Msgs,
      {
        role: 'assistant' as const,
        content: null,
        tool_calls: [{ id: tcId, type: 'function' as const, function: { name: 'recall', arguments: tcArgs } }],
      },
      {
        role: 'tool' as const,
        tool_call_id: tcId,
        content: hits1.length > 0 ? hits1.map((h) => h.memory.content).join('\n') : '(no matching facts)',
      },
    ];
    const k1 = keyOf({
      model: answerModel,
      messages: turn1Msgs,
      temperature: 0,
      max_tokens: LME_ANSWER_MAX_TOKENS,
      tools: [tool],
      provider: { data_collection: 'deny' },
      usage: { include: true },
    });
    answerCache.set(k1, { key: k1, text: 'done', toolCalls: [] });

    rows.push({
      id: q.id,
      type: q.type,
      question: q.question,
      searches: [
        { query: firstQuery, altQueries: firstAlts, factIds: hits1.map((h) => h.memory.id) },
        ...(secondSearch ? [{ ...secondSearch, factIds: hits2.map((h) => h.memory.id) }] : []),
      ],
    });
  }

  // Replaying with fresh brains (new random UUIDs!) succeeds via Turn 1 cache-hash verification
  const result = await replayLme({
    questions,
    rows,
    dated: false,
    answerModel,
    answerCache,
    makeBrain: (now) => makeService({ now }),
  });

  assert.equal(result.sanityCheck.matched, 2);
  assert.equal(result.sanityCheck.total, 2);
  assert.equal(result.sanityCheck.rate, 1);
  assert.equal(result.perQuestion.length, 2);
  assert.equal(result.perQuestion[0]!.category, 'multi-session');
  assert.equal(result.perQuestion[0]!.variants['all-searches'].all, true);
  assert.equal(result.perQuestion[1]!.variants['model+alts'].any, true);
  assert.equal(result.perQuestion[1]!.variants['model+alts'].all, true);

  const table = formatReplayTable('longmemeval', result.summary);
  assert.ok(table.includes('multi-session'));
  assert.ok(table.includes('single-session-user'));
  assert.ok(table.includes('all'));

  // Without answerCache (so random UUIDs mismatch), sanity check fails loudly
  await assert.rejects(
    () =>
      replayLme({
        questions,
        rows,
        dated: false,
        answerModel,
        makeBrain: (now) => makeService({ now }),
      }),
    ReplayMismatchError,
  );
});

test('replayLocomo replays variants on a 2-question fixture with audited evidence and checks sanity', async () => {
  const conversations = parseLocomo(TINY_LOCOMO_FIXTURE);
  applyAudit(conversations, TINY_LOCOMO_AUDIT);
  const conv = conversations[0]!;

  const answerModel = 'openai/gpt-4o-mini-2024-07-18';
  const tool = buildRecallAgentTool();
  const keyOf = (body: Record<string, unknown>) =>
    createHash('sha256').update(canonicalJson(body)).digest('hex');
  const answerCache = new Map<string, AgentAnswerCacheEntry>();
  const rows: ReplayInputRow[] = [];

  const earlier = makeService();
  await saveConversation(conv, earlier.service, { project: 'locomo' });

  for (const [idx, q] of conv.qa.entries()) {
    const firstQuery = idx === 0 ? 'Ana adopted cat Pixel' : 'Ben bought violin Braga';
    const secondSearch = idx === 0 ? { query: 'Ana adopted terrier Mochi' } : null;
    const hits1 = await selectAssistantRecall(earlier.service, {
      query: firstQuery,
      project: 'locomo',
      touch: false,
      readTime: true,
    });
    const hits2 = secondSearch
      ? await selectAssistantRecall(earlier.service, {
          query: secondSearch.query,
          project: 'locomo',
          touch: false,
          readTime: true,
        })
      : [];

    const userPrompt = formatLocomoAnswerPrompt(
      conv.speakers[0],
      AGENT_HISTORY_PLACEHOLDER,
      conv.speakers[1],
      AGENT_HISTORY_PLACEHOLDER,
      q.question,
    );
    const turn0Msgs = [
      { role: 'system' as const, content: AGENT_SYSTEM_PROMPT },
      { role: 'user' as const, content: userPrompt },
    ];
    const k0 = keyOf({
      model: answerModel,
      messages: turn0Msgs,
      temperature: 0,
      tools: [tool],
      provider: { data_collection: 'deny' },
      usage: { include: true },
    });
    const tcArgs = JSON.stringify({ query: firstQuery });
    const tcId = `loc_call_${idx}`;
    answerCache.set(k0, {
      key: k0,
      text: '',
      toolCalls: [{ id: tcId, name: 'recall', arguments: tcArgs }],
    });
    const turn1Msgs = [
      ...turn0Msgs,
      {
        role: 'assistant' as const,
        content: null,
        tool_calls: [{ id: tcId, type: 'function' as const, function: { name: 'recall', arguments: tcArgs } }],
      },
      {
        role: 'tool' as const,
        tool_call_id: tcId,
        content: hits1.length > 0 ? hits1.map((h) => h.memory.content).join('\n') : '(no matching facts)',
      },
    ];
    const k1 = keyOf({
      model: answerModel,
      messages: turn1Msgs,
      temperature: 0,
      tools: [tool],
      provider: { data_collection: 'deny' },
      usage: { include: true },
    });
    answerCache.set(k1, { key: k1, text: 'done', toolCalls: [] });

    rows.push({
      id: q.id,
      category: q.category,
      question: q.question,
      searches: [
        { query: firstQuery, factIds: hits1.map((h) => h.memory.id) },
        ...(secondSearch ? [{ ...secondSearch, factIds: hits2.map((h) => h.memory.id) }] : []),
      ],
    });
  }

  const result = await replayLocomo({
    conversations,
    rows,
    dated: false,
    answerModel,
    answerCache,
    makeBrain: (now) => makeService({ now }),
  });

  assert.equal(result.sanityCheck.matched, 2);
  assert.equal(result.sanityCheck.total, 2);
  assert.equal(result.perQuestion.length, 2);
  // Audited evidence for qa1 is D1:2 (Ben's violin in Braga), which model found!
  const qa1 = result.perQuestion.find((r) => r.id === 'conv-1:1')!;
  assert.equal(qa1.category, 'single-hop');
  assert.equal(qa1.variants['model+alts'].any, true);
  assert.equal(qa1.variants['model+alts'].all, true);

  // Tampering with recorded length triggers ReplayMismatchError loudly
  const brokenRows = rows.map((r) => ({
    ...r,
    searches: r.searches.map((s, i) => (i === 0 ? { ...s, factIds: [] } : s)),
  }));
  await assert.rejects(
    () =>
      replayLocomo({
        conversations,
        rows: brokenRows,
        dated: false,
        answerModel,
        answerCache,
        makeBrain: (now) => makeService({ now }),
      }),
    ReplayMismatchError,
  );
});

test('sweepLme evaluates the grid on a shared brain per question and formats the sweep table', async () => {
  const { openDb } = await import('../db.js');
  const { createFakeEmbedder } = await import('../memory/fakeEmbedder.js');
  const { MemoryService } = await import('../memory/service.js');
  const { MemoryStore } = await import('../memory/store.js');

  const questions = parseLongMemEval(TINY_LME_FIXTURE);
  const rows: ReplayInputRow[] = questions.map((q) => ({
    id: q.id,
    type: q.type,
    question: q.question,
    searches: [{ query: q.question, altQueries: ['lentil soup recipe'], factIds: [] }],
  }));

  const grid = [
    { altPoolWeight: 0.5, altRerankMargin: 1 },
    { altPoolWeight: 0, altRerankMargin: Infinity },
  ];
  assert.equal(SWEEP_GRID.length, 13);

  const sweep = await sweepLme({
    questions,
    rows,
    dated: false,
    grid,
    makeServices: (now, g) => {
      const store = new MemoryStore(openDb(':memory:'), now);
      const embedder = createFakeEmbedder();
      return g.map(
        (s) =>
          new MemoryService(store, embedder, {
            duplicateThreshold: 0.99,
            minRecallSimilarity: 0.2,
            recallConfidentSimilarity: 0.2,
            altPoolWeight: s.altPoolWeight,
            altRerankMargin: s.altRerankMargin,
          }),
      );
    },
  });

  assert.equal(sweep.results.length, 2);
  const table = formatSweepTable('longmemeval', sweep);
  assert.ok(table.includes('w=0.5, m=1'));
  assert.ok(table.includes('w=0, m=inf'));
});

test('recordedBaseline reads recorded alt settings and defaults to 1/0/0 when absent', () => {
  assert.deepEqual(recordedBaseline(undefined), { altPoolWeight: 1, altRerankMargin: 0, altPoolReserve: 0 });
  assert.deepEqual(recordedBaseline({}), { altPoolWeight: 1, altRerankMargin: 0, altPoolReserve: 0 });
  assert.deepEqual(
    recordedBaseline({ altPoolWeight: 0.25, altRerankMargin: 1, altPoolReserve: 3 }),
    { altPoolWeight: 0.25, altRerankMargin: 1, altPoolReserve: 3 },
  );
  assert.deepEqual(
    recordedBaseline({ altPoolWeight: 0, altRerankMargin: 'inf', altPoolReserve: 0 }),
    { altPoolWeight: 0, altRerankMargin: Infinity, altPoolReserve: 0 },
  );
});

test('replayLme compares resultHash directly without answerCache, detects tool-definition changes on cache fallback, and fails on 0 checked questions', async () => {
  const questions = parseLongMemEval(TINY_LME_FIXTURE);
  const rowsWithHash: ReplayInputRow[] = [];
  for (const q of questions) {
    const { service } = makeService();
    await saveLmeQuestion(q, service, { project: 'lme' });
    const hits = await selectAssistantRecall(service, { query: q.question, project: 'lme', touch: false, readTime: true });
    rowsWithHash.push({
      id: q.id,
      type: q.type,
      question: q.question,
      searches: [{
        query: q.question,
        factIds: hits.map((h) => h.memory.id),
        resultHash: hashRecallResults(hits.map((h) => h.memory.content)),
      }],
    });
  }

  // With resultHash present: passes WITHOUT answerCache and even if protocolToolDefinitionHash differs!
  const direct = await replayLme({
    questions,
    rows: rowsWithHash,
    dated: false,
    protocolToolDefinitionHash: '0'.repeat(64),
    makeBrain: (now) => makeService({ now }),
  });
  assert.equal(direct.sanityCheck.mode, 'result-hash');
  assert.equal(direct.sanityCheck.matched, 2);
  assert.equal(direct.sanityCheck.rate, 1);

  // Without resultHash, a mismatched protocolToolDefinitionHash fails immediately with a clear message
  const rowsNoHash = rowsWithHash.map((r) => ({
    ...r,
    searches: r.searches.map(({ resultHash: _ignored, ...rest }) => rest),
  }));
  await assert.rejects(
    () =>
      replayLme({
        questions,
        rows: rowsNoHash,
        dated: false,
        protocolToolDefinitionHash: '0'.repeat(64),
        makeBrain: (now) => makeService({ now }),
      }),
    /tool definition changed since this run/i,
  );

  // Empty check (0 questions checked, including rows with missing searches) fails instead of passing as 100%
  const rowsEmpty = questions.map((q) => ({ id: q.id, type: q.type, question: q.question } as unknown as ReplayInputRow));
  await assert.rejects(
    () =>
      replayLme({
        questions,
        rows: rowsEmpty,
        dated: false,
        makeBrain: (now) => makeService({ now }),
      }),
    ReplayMismatchError,
  );
  assert.throws(
    () => assertSanityCheck({ matched: 0, total: 0, rate: 0, threshold: 0.95, mode: 'fact-ids', mismatchedIds: [] }),
    ReplayMismatchError,
  );
});
