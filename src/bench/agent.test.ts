import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerCachePath, createOpenRouterClient, type ChatMessage } from './openrouter.js';
import {
  AGENT_HISTORY_PLACEHOLDER,
  AGENT_MAX_CALLS,
  AGENT_SYSTEM_PROMPT,
  buildRecallAgentTool,
  hashRecallResults,
  recallToolDefinitionHash,
  runRecallAgent,
} from './agent.js';
import { RECALL_ALT_QUERIES_DESCRIPTION, RECALL_QUERY_DESCRIPTION, RECALL_TOOL_DESCRIPTION } from '../mcp/server.js';
import { fakeSkKey } from '../testing/fakeSecrets.js';
import { makeService } from '../testing/helpers.js';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('buildRecallAgentTool imports descriptions directly from src/mcp/server.ts', () => {
  const tool = buildRecallAgentTool();
  assert.equal(tool.type, 'function');
  assert.equal(tool.function.name, 'recall');
  assert.equal(tool.function.description, RECALL_TOOL_DESCRIPTION);
  const props = tool.function.parameters.properties as Record<string, { description?: string }>;
  assert.equal(props.query!.description, RECALL_QUERY_DESCRIPTION);
  assert.equal(props.alt_queries!.description, RECALL_ALT_QUERIES_DESCRIPTION);
  assert.equal(AGENT_SYSTEM_PROMPT, "Use the recall tool to search the user's memory before answering. You may search up to 3 times.");
  assert.equal(AGENT_HISTORY_PLACEHOLDER, '(use the recall tool)');
  assert.equal(AGENT_MAX_CALLS, 3);
});

test('runRecallAgent executes two recall calls then answers, recording queries and returned fact ids', async (t) => {
  const dir = tmpDir(t);
  const { service } = makeService();
  const saved1 = await service.remember(
    { kind: 'decision', content: 'User on 2023/05/01: I adopted a grey cat called Pixel.', project: 'p', allowDuplicate: true, newProject: true },
    { type: 'owner' },
  );
  const saved2 = await service.remember(
    { kind: 'decision', content: 'User on 2023/05/10: Pixel eats salmon kibble every morning.', project: 'p', allowDuplicate: true, newProject: true },
    { type: 'owner' },
  );
  assert.equal(saved1.status, 'saved');
  assert.equal(saved2.status, 'saved');

  const seenBodies: Record<string, unknown>[] = [];
  let turn = 0;
  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-agenttest1111111111111111'),
    cacheFile: answerCachePath(dir, 'agent-two'),
    retryBaseMs: 0,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seenBodies.push(body);
      turn++;
      if (turn === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'recall', arguments: JSON.stringify({ query: 'cat name' }) } }],
            },
          }],
          usage: { prompt_tokens: 40, completion_tokens: 15, cost: 0.001 },
        }), { status: 200 });
      }
      if (turn === 2) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'c2',
                type: 'function',
                function: { name: 'recall', arguments: JSON.stringify({ query: 'what does Pixel eat', alt_queries: ['Pixel food salmon'] }) },
              }],
            },
          }],
          usage: { prompt_tokens: 70, completion_tokens: 18, cost: 0.001 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Pixel eats salmon kibble.' } }],
        usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.001 },
      }), { status: 200 });
    },
  });

  const out = await runRecallAgent({
    client,
    model: 'openai/gpt-4o-2024-08-06',
    userPrompt: 'History:\n(use the recall tool)\nQuestion: What does the cat eat?',
    temperature: 0,
    maxTokens: 1000,
    service,
    project: 'p',
  });

  assert.equal(turn, 3);
  assert.equal(out.answer, 'Pixel eats salmon kibble.');
  assert.equal(out.searches.length, 2);
  assert.equal(out.searches[0]!.query, 'cat name');
  assert.ok(out.searches[0]!.factIds.includes(saved1.memory.id));
  assert.match(out.searches[0]!.resultHash ?? '', /^[0-9a-f]{64}$/);
  assert.equal(out.searches[1]!.query, 'what does Pixel eat');
  assert.deepEqual(out.searches[1]!.altQueries, ['Pixel food salmon']);
  assert.ok(out.searches[1]!.factIds.includes(saved2.memory.id));
  assert.match(out.searches[1]!.resultHash ?? '', /^[0-9a-f]{64}$/);
  assert.notEqual(hashRecallResults(['a', 'b']), hashRecallResults(['b', 'a']));
  assert.match(recallToolDefinitionHash(), /^[0-9a-f]{64}$/);
  const altTool = buildRecallAgentTool();
  altTool.function.description += ' extra';
  assert.notEqual(recallToolDefinitionHash(), recallToolDefinitionHash(altTool));

  // First turn sent system prompt + user prompt + recall tool
  const firstMessages = seenBodies[0]!.messages as ChatMessage[];
  assert.equal(firstMessages[0]!.role, 'system');
  assert.equal(firstMessages[0]!.content, AGENT_SYSTEM_PROMPT);
  assert.ok(Array.isArray(seenBodies[0]!.tools) && (seenBodies[0]!.tools as unknown[]).length === 1);
  // Tool output from turn 1 was sent back to turn 2
  const secondMessages = seenBodies[1]!.messages as ChatMessage[];
  const toolMsg = secondMessages.find((m) => m.role === 'tool') as { content: string } | undefined;
  assert.ok(toolMsg && toolMsg.content.includes('Pixel'));
});

test('runRecallAgent does not offer tools on the 4th turn after 3 recall calls', async (t) => {
  const dir = tmpDir(t);
  const { service } = makeService();
  await service.remember(
    { kind: 'decision', content: 'Ana on 8 May, 2023: I live in Lisbon.', project: 'p', allowDuplicate: true, newProject: true },
    { type: 'owner' },
  );

  const hadTools: boolean[] = [];
  let turn = 0;
  const client = createOpenRouterClient({
    apiKey: fakeSkKey('or-v1-agentcap22222222222222222'),
    cacheFile: answerCachePath(dir, 'agent-cap'),
    retryBaseMs: 0,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      hadTools.push(Array.isArray(body.tools) && body.tools.length > 0);
      turn++;
      if (turn <= 3) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: `c${turn}`, type: 'function', function: { name: 'recall', arguments: JSON.stringify({ query: `search ${turn}` }) } }],
            },
          }],
          usage: { prompt_tokens: 30, completion_tokens: 10, cost: 0.001 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Lisbon' } }],
        usage: { prompt_tokens: 60, completion_tokens: 5, cost: 0.001 },
      }), { status: 200 });
    },
  });

  const out = await runRecallAgent({
    client,
    model: 'openai/gpt-4o-mini-2024-07-18',
    userPrompt: 'Where does Ana live?',
    temperature: 0,
    service,
    project: 'p',
  });

  assert.equal(turn, 4);
  assert.deepEqual(hadTools, [true, true, true, false]);
  assert.equal(out.searches.length, 3);
  assert.equal(out.answer, 'Lisbon');
});
