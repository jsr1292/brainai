import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeSkKey } from '../testing/fakeSecrets.js';
import {
  answerCachePath,
  BudgetExceededError,
  canonicalJson,
  createOpenRouterClient,
  EmptyReplyError,
  MAX_ATTEMPTS,
  OpenRouterError,
  parseMaxDollars,
  parseRetryAfterMs,
  readOpenRouterKey,
  runPool,
} from './openrouter.js';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'openrouter-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function okResponse(content: string | null, opts: {
  promptTokens?: number;
  completionTokens?: number;
  cost?: number;
  toolCalls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
} = {}): Response {
  return new Response(JSON.stringify({
    choices: [{
      message: {
        role: 'assistant',
        content,
        ...(opts.toolCalls ? { tool_calls: opts.toolCalls } : {}),
      },
    }],
    usage: {
      prompt_tokens: opts.promptTokens ?? 10,
      completion_tokens: opts.completionTokens ?? 5,
      cost: opts.cost ?? 0.001,
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('request body includes provider.data_collection deny, usage.include true, pinned model, and key only in Authorization header', async (t) => {
  const dir = tmpDir(t);
  const key = fakeSkKey('or-v1-testsecretkey1234567890abcdef');
  const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    seen.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return okResponse('hello world', { promptTokens: 42, completionTokens: 7, cost: 0.0025 });
  };

  const client = createOpenRouterClient({
    apiKey: key,
    cacheFile: answerCachePath(dir, 'unit'),
    fetch: fakeFetch,
    retryBaseMs: 0,
  });

  const res = await client.chat({
    model: 'openai/gpt-4o-2024-08-06',
    messages: [{ role: 'user', content: 'What is 2+2?' }],
    temperature: 0,
    maxTokens: 100,
    responseFormat: { type: 'json_object' },
  });

  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(seen[0]!.headers.authorization, `Bearer ${key}`);
  assert.equal(seen[0]!.body.model, 'openai/gpt-4o-2024-08-06');
  assert.deepEqual(seen[0]!.body.provider, { data_collection: 'deny' });
  assert.deepEqual(seen[0]!.body.usage, { include: true });
  assert.equal(seen[0]!.body.temperature, 0);
  assert.equal(seen[0]!.body.max_tokens, 100);
  assert.deepEqual(seen[0]!.body.response_format, { type: 'json_object' });
  assert.equal(res.text, 'hello world');
  assert.deepEqual(res.toolCalls, []);
  assert.deepEqual(res.usage, { promptTokens: 42, completionTokens: 7, cost: 0.0025 });
  assert.equal(client.spent(), 0.0025);
});

test('disk cache hit makes no HTTP request, costs nothing, persists across runs, and never stores the API key', async (t) => {
  const dir = tmpDir(t);
  const key = fakeSkKey('or-v1-neverincache9876543210fedcba');
  const cacheFile = answerCachePath(dir, 'lme');
  let calls = 0;
  const fakeFetch: typeof fetch = async () => {
    calls++;
    return okResponse('cached answer', { promptTokens: 20, completionTokens: 4, cost: 0.01 });
  };

  const first = createOpenRouterClient({ apiKey: key, cacheFile, fetch: fakeFetch, retryBaseMs: 0 });
  const req = {
    model: 'openai/gpt-4o-mini-2024-07-18',
    messages: [{ role: 'user' as const, content: 'SECRET_PROMPT_TEXT_FOR_TEST' }],
    temperature: 0,
    maxTokens: 50,
  };
  const r1 = await first.chat(req);
  assert.equal(calls, 1);
  assert.equal(r1.text, 'cached answer');
  assert.equal(r1.usage.cost, 0.01);

  // Same client: second call hits cache
  const r2 = await first.chat(req);
  assert.equal(calls, 1);
  assert.equal(r2.text, 'cached answer');
  assert.equal(r2.usage.cost, 0);
  assert.equal(first.spent(), 0.01);

  // Fresh client pointing at the same cache file: re-run makes zero requests
  let rerunCalls = 0;
  const second = createOpenRouterClient({
    apiKey: key,
    cacheFile,
    fetch: async () => { rerunCalls++; return okResponse('should not run'); },
    retryBaseMs: 0,
  });
  const r3 = await second.chat(req);
  assert.equal(rerunCalls, 0);
  assert.equal(r3.text, 'cached answer');
  assert.equal(r3.usage.cost, 0);
  assert.equal(second.spent(), 0);

  // Cache file is JSONL and never contains the API key or prompt text
  const raw = readFileSync(cacheFile, 'utf8');
  assert.ok(!raw.includes(key), 'API key must never appear in cache file');
  assert.ok(!raw.includes('SECRET_PROMPT_TEXT_FOR_TEST'), 'prompt text must not appear in cache file');
  const lines = raw.trim().split('\n');
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]!) as { key: string };
  assert.match(entry.key, /^[a-f0-9]{64}$/);
});

test('budget cap stops before sending a new request once spent reaches maxDollars, while cached calls still work', async (t) => {
  const dir = tmpDir(t);
  const cacheFile = answerCachePath(dir, 'budget');
  let calls = 0;
  const fakeFetch: typeof fetch = async () => {
    calls++;
    return okResponse(`reply-${calls}`, { cost: 0.6 });
  };

  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-budgetkey111111111111111111'),
    cacheFile,
    maxDollars: 1.0,
    fetch: fakeFetch,
    retryBaseMs: 0,
  });

  await client.chat({ model: 'm', messages: [{ role: 'user', content: 'q1' }], temperature: 0 });
  assert.equal(calls, 1);
  // 0.6 < 1.0, so q2 starts and pushes total to 1.2 >= 1.0
  await client.chat({ model: 'm', messages: [{ role: 'user', content: 'q2' }], temperature: 0 });
  assert.equal(calls, 2);

  // q3 must stop BEFORE sending any request
  await assert.rejects(
    () => client.chat({ model: 'm', messages: [{ role: 'user', content: 'q3' }], temperature: 0 }),
    (err: unknown) => err instanceof BudgetExceededError && err.spent >= 1.0 && err.maxDollars === 1.0,
  );
  assert.equal(calls, 2);

  // Cached q1 still succeeds with zero network requests even though budget is exhausted
  const cached = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'q1' }], temperature: 0 });
  assert.equal(cached.text, 'reply-1');
  assert.equal(calls, 2);
});

test('retries 429 and 5xx up to 6 attempts; non-retryable errors stop immediately with neither key nor prompt text in error', async (t) => {
  const dir = tmpDir(t);
  const key = fakeSkKey('or-v1-secretkeyneverinerror000000');
  const prompt = 'UNIQUE_PROMPT_MARKER_9999';
  assert.equal(MAX_ATTEMPTS, 6);

  // 429, 502, 503, 500, 504, then 200 on 6th attempt -> succeeds
  let attempt = 0;
  const statuses = [429, 502, 503, 500, 504, 200];
  const retryClient = createOpenRouterClient({
    apiKey: key,
    cacheFile: answerCachePath(dir, 'retry-ok'),
    retryBaseMs: 0,
    fetch: async () => {
      const s = statuses[attempt++]!;
      return s === 200 ? okResponse('recovered', { cost: 0.002 }) : new Response(`err ${key} ${prompt}`, { status: s });
    },
  });
  const ok = await retryClient.chat({ model: 'm', messages: [{ role: 'user', content: prompt }], temperature: 0 });
  assert.equal(attempt, 6);
  assert.equal(ok.text, 'recovered');

  // 500 on all 6 attempts -> fails after 6 attempts, key and prompt absent from error
  let fails = 0;
  const fail500 = createOpenRouterClient({
    apiKey: key,
    cacheFile: answerCachePath(dir, 'retry-fail'),
    retryBaseMs: 0,
    fetch: async () => {
      fails++;
      return new Response(`server echoed ${key} and ${prompt}`, { status: 500 });
    },
  });
  await assert.rejects(
    () => fail500.chat({ model: 'm', messages: [{ role: 'user', content: prompt }], temperature: 0 }),
    (err: unknown) => {
      assert.ok(err instanceof OpenRouterError);
      assert.ok(!err.message.includes(key), 'key leaked into 500 error');
      assert.ok(!err.message.includes(prompt), 'prompt leaked into 500 error');
      assert.match(err.message, /500/);
      return true;
    },
  );
  assert.equal(fails, 6);

  // 400 -> stops immediately (1 attempt), key and prompt absent from error
  let bad = 0;
  const fail400 = createOpenRouterClient({
    apiKey: key,
    cacheFile: answerCachePath(dir, 'bad-400'),
    retryBaseMs: 0,
    fetch: async () => {
      bad++;
      return new Response(`invalid request with ${key} and ${prompt}`, { status: 400 });
    },
  });
  await assert.rejects(
    () => fail400.chat({ model: 'm', messages: [{ role: 'user', content: prompt }], temperature: 0 }),
    (err: unknown) => {
      assert.ok(err instanceof OpenRouterError);
      assert.ok(!err.message.includes(key), 'key leaked into 400 error');
      assert.ok(!err.message.includes(prompt), 'prompt leaked into 400 error');
      assert.match(err.message, /400/);
      return true;
    },
  );
  assert.equal(bad, 1);
});

test('parallel limits concurrent in-flight requests and parses toolCalls', async (t) => {
  const dir = tmpDir(t);
  let inFlight = 0;
  let maxSeen = 0;
  const fakeFetch: typeof fetch = async () => {
    inFlight++;
    maxSeen = Math.max(maxSeen, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    inFlight--;
    return okResponse(null, {
      cost: 0.001,
      toolCalls: [{ id: 'tc_1', type: 'function', function: { name: 'recall', arguments: '{"query":"cat"}' } }],
    });
  };

  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-parallelkey222222222222222'),
    cacheFile: answerCachePath(dir, 'parallel'),
    parallel: 2,
    fetch: fakeFetch,
    retryBaseMs: 0,
  });

  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      client.chat({
        model: 'm',
        messages: [{ role: 'user', content: `q-${i}` }],
        temperature: 0,
        tools: [{ type: 'function', function: { name: 'recall', description: 'd', parameters: { type: 'object' } } }],
      }),
    ),
  );

  assert.equal(maxSeen, 2);
  assert.equal(results.length, 6);
  assert.deepEqual(results[0]!.toolCalls, [{ id: 'tc_1', name: 'recall', arguments: '{"query":"cat"}' }]);
  assert.equal(results[0]!.text, '');
});

test('readOpenRouterKey reads OPENROUTER_KEY_FILE or defaults to ~/.config/brainai/openrouter-key', (t) => {
  const dir = tmpDir(t);
  const keyFile = join(dir, 'key');
  const key = fakeSkKey('or-v1-fromfile33333333333333333');
  writeFileSync(keyFile, `  ${key}\n`);
  assert.equal(readOpenRouterKey({ OPENROUTER_KEY_FILE: keyFile }), key);

  const emptyFile = join(dir, 'empty');
  writeFileSync(emptyFile, '   \n');
  assert.throws(() => readOpenRouterKey({ OPENROUTER_KEY_FILE: emptyFile }), /empty/i);
  assert.throws(() => readOpenRouterKey({ OPENROUTER_KEY_FILE: join(dir, 'missing') }), /not found|Cannot read/i);
});

test('canonicalJson sorts keys recursively and runPool stops cleanly on BudgetExceededError or fatalError keeping completed results', async () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');

  const done: number[] = [];
  const res = await runPool([1, 2, 3, 4, 5], 1, async (n) => {
    if (n === 3) throw new BudgetExceededError(2.0, 2.0);
    done.push(n);
    return n * 10;
  });
  assert.deepEqual(done, [1, 2]);
  assert.deepEqual(res.results, [10, 20]);
  assert.ok(res.stoppedByBudget instanceof BudgetExceededError);
  assert.equal(res.fatalError, null);

  const fatalRes = await runPool([1, 2, 3, 4], 1, async (n) => {
    if (n === 3) throw new OpenRouterError('OpenRouter request failed with HTTP 400', 400);
    return n * 10;
  });
  assert.deepEqual(fatalRes.results, [10, 20]);
  assert.equal(fatalRes.stoppedByBudget, null);
  assert.ok(fatalRes.fatalError instanceof OpenRouterError);
});

test('retries HTTP 200 with error body, no choices, or unparsable JSON like 5xx', async (t) => {
  const dir = tmpDir(t);
  let attempt = 0;
  const bodies = [
    'not-json{{{',
    JSON.stringify({ error: { message: 'upstream overloaded' } }),
    JSON.stringify({ choices: [] }),
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'finally ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 3, cost: 0.001 },
    }),
  ];
  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-retry200err11111111111111'),
    cacheFile: answerCachePath(dir, 'retry200'),
    retryBaseMs: 0,
    fetch: async () => new Response(bodies[attempt++]!, { status: 200 }),
  });

  const res = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 0 });
  assert.equal(attempt, 4);
  assert.equal(res.text, 'finally ok');
});

test('never caches empty reply (no text, no toolCalls) or finish_reason error; retries then throws EmptyReplyError', async (t) => {
  const dir = tmpDir(t);
  const cacheFile = answerCachePath(dir, 'empty-reply');

  // Empty reply on attempt 1, finish_reason: 'error' on attempt 2, good reply on attempt 3 -> succeeds & caches good reply
  let attempt = 0;
  const responses = [
    new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '   ' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 0, cost: 0.001 },
    }), { status: 200 }),
    new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'partial' }, finish_reason: 'error' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.001 },
    }), { status: 200 }),
    okResponse('real answer', { cost: 0.001 }),
  ];
  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-emptytest111111111111111'),
    cacheFile,
    retryBaseMs: 0,
    fetch: async () => responses[attempt++]!,
  });
  const ok = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'q-ok' }], temperature: 0 });
  assert.equal(attempt, 3);
  assert.equal(ok.text, 'real answer');

  // Always empty across all 6 attempts -> throws EmptyReplyError and writes nothing to cache for that key
  let emptyAttempts = 0;
  const failCache = answerCachePath(dir, 'empty-fail');
  const failClient = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-emptytest222222222222222'),
    cacheFile: failCache,
    retryBaseMs: 0,
    fetch: async () => {
      emptyAttempts++;
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 0, cost: 0.0005 },
      }), { status: 200 });
    },
  });
  await assert.rejects(
    () => failClient.chat({ model: 'm', messages: [{ role: 'user', content: 'q-empty' }], temperature: 0 }),
    (err: unknown) => err instanceof EmptyReplyError,
  );
  assert.equal(emptyAttempts, 6);
  // Cache file was never created for the empty failure
  assert.throws(() => readFileSync(failCache, 'utf8'));
});

test('honours Retry-After (seconds and HTTP date, capped at 60s) on 429/503 and applies jitter to backoff', async (t) => {
  const dir = tmpDir(t);
  const now = Date.UTC(2026, 11, 4, 20, 0, 0);
  assert.equal(parseRetryAfterMs('5', now), 5000);
  assert.equal(parseRetryAfterMs('120', now), 60_000);
  assert.equal(parseRetryAfterMs(new Date(now + 12_000).toUTCString(), now), 12_000);
  assert.equal(parseRetryAfterMs(new Date(now + 300_000).toUTCString(), now), 60_000);
  assert.equal(parseRetryAfterMs('garbage', now), null);

  const slept: number[] = [];
  let attempt = 0;
  const responses = [
    new Response('rate limited', { status: 429, headers: { 'retry-after': '7' } }),
    new Response('unavailable', { status: 503, headers: { 'retry-after': new Date(now + 90_000).toUTCString() } }),
    new Response('server err', { status: 500 }),
    okResponse('ok after delays', { cost: 0.001 }),
  ];
  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-retryafter11111111111111'),
    cacheFile: answerCachePath(dir, 'retry-after'),
    retryBaseMs: 1000,
    now: () => now,
    random: () => 0.5, // deterministic jitter factor
    sleep: async (ms) => { slept.push(ms); },
    fetch: async () => responses[attempt++]!,
  });

  const res = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 0 });
  assert.equal(res.text, 'ok after delays');
  assert.equal(slept.length, 3);
  assert.equal(slept[0], 7000);
  assert.equal(slept[1], 60_000);
  // Attempt 3 had no Retry-After -> exponential 1000 * 2^2 = 4000 with jitter (0.5 + 0.5*0.5 = 0.75 -> 3000)
  assert.ok(slept[2]! >= 2000 && slept[2]! <= 4000 && slept[2] !== 4000, `expected jittered delay, got ${slept[2]}`);
});

test('in-flight deduplication shares one HTTP request for identical concurrent calls', async (t) => {
  const dir = tmpDir(t);
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-dedup1111111111111111111'),
    cacheFile: answerCachePath(dir, 'dedup'),
    retryBaseMs: 0,
    fetch: async () => {
      calls++;
      await gate;
      return okResponse('shared reply', { promptTokens: 30, completionTokens: 6, cost: 0.004 });
    },
  });

  const req = { model: 'm', messages: [{ role: 'user' as const, content: 'same question' }], temperature: 0 };
  const p1 = client.chat(req);
  const p2 = client.chat(req);
  const p3 = client.chat(req);
  release();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(calls, 1);
  assert.equal(r1.text, 'shared reply');
  assert.equal(r2.text, 'shared reply');
  assert.equal(r3.text, 'shared reply');
  assert.equal(client.spent(), 0.004);
  assert.equal(client.stats().requests, 1);
});

test('uncached reply without numeric usage.cost stops the run with a plain message; parseMaxDollars accepts 0', async (t) => {
  const dir = tmpDir(t);
  assert.equal(parseMaxDollars('0'), 0);
  assert.equal(parseMaxDollars('1.5'), 1.5);
  assert.equal(parseMaxDollars(undefined), 2);
  assert.throws(() => parseMaxDollars('abc'), /--max-dollars/);
  assert.throws(() => parseMaxDollars('-1'), /--max-dollars/);

  let attempts = 0;
  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-nocost111111111111111111'),
    cacheFile: answerCachePath(dir, 'no-cost'),
    retryBaseMs: 0,
    fetch: async () => {
      attempts++;
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'hi' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200 });
    },
  });
  await assert.rejects(
    () => client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 0 }),
    (err: unknown) => err instanceof OpenRouterError && /usage\.cost/i.test(err.message),
  );
  // Stops immediately without retrying unbilled requests
  assert.equal(attempts, 1);

  // maxDollars = 0 blocks uncached requests immediately
  let sent = 0;
  const zeroBudget = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-zerobudget11111111111111'),
    cacheFile: answerCachePath(dir, 'zero-budget'),
    maxDollars: 0,
    retryBaseMs: 0,
    fetch: async () => { sent++; return okResponse('never', { cost: 0.001 }); },
  });
  await assert.rejects(
    () => zeroBudget.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 0 }),
    (err: unknown) => err instanceof BudgetExceededError && err.maxDollars === 0,
  );
  assert.equal(sent, 0);
});

test('cache hits accumulate cachedPromptTokens, cachedCompletionTokens, and cachedDollars in stats()', async (t) => {
  const dir = tmpDir(t);
  const cacheFile = answerCachePath(dir, 'cached-stats');
  const key = fakeSkKey('or-v1-cachedstats1111111111111');
  const first = createOpenRouterClient({
    apiKey: key,
    cacheFile,
    retryBaseMs: 0,
    fetch: async () => okResponse('ans', { promptTokens: 120, completionTokens: 30, cost: 0.015 }),
  });
  const req = { model: 'm', messages: [{ role: 'user' as const, content: 'q' }], temperature: 0 };
  await first.chat(req);
  assert.deepEqual(first.stats(), {
    requests: 1,
    cacheHits: 0,
    promptTokens: 120,
    completionTokens: 30,
    dollars: 0.015,
    cachedPromptTokens: 0,
    cachedCompletionTokens: 0,
    cachedDollars: 0,
  });

  // Second run loads from disk cache
  const second = createOpenRouterClient({
    apiKey: key,
    cacheFile,
    retryBaseMs: 0,
    fetch: async () => { throw new Error('must not fetch'); },
  });
  await second.chat(req);
  assert.deepEqual(second.stats(), {
    requests: 0,
    cacheHits: 1,
    promptTokens: 0,
    completionTokens: 0,
    dollars: 0,
    cachedPromptTokens: 120,
    cachedCompletionTokens: 30,
    cachedDollars: 0.015,
  });
});
