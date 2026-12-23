/**
 * Shared agent-mode recall loop for end-to-end answer benchmarks (Task 4).
 *
 * Gives the answering model a single `recall` tool (descriptions imported directly from src/mcp/server.ts), allows up
 * to 3 searches (each running real selectAssistantRecall), and omits tools on the 4th turn so the model must answer.
 */
import { createHash } from 'node:crypto';
import {
  RECALL_ALT_QUERIES_DESCRIPTION,
  RECALL_QUERY_DESCRIPTION,
  RECALL_TOOL_DESCRIPTION,
} from '../mcp/server.js';
import { selectAssistantRecall } from '../mcp/assistantRecall.js';
import type { MemoryService } from '../memory/service.js';
import { canonicalJson, type ChatMessage, type OpenRouterClient, type ToolDefinition } from './openrouter.js';

export const AGENT_SYSTEM_PROMPT =
  "Use the recall tool to search the user's memory before answering. You may search up to 3 times.";
export const AGENT_HISTORY_PLACEHOLDER = '(use the recall tool)';
export const AGENT_MAX_CALLS = 3;

export function buildRecallAgentTool(): ToolDefinition {
  return {
    type: 'function',
    function: {
      name: 'recall',
      description: RECALL_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: RECALL_QUERY_DESCRIPTION },
          alt_queries: {
            type: 'array',
            items: { type: 'string' },
            description: RECALL_ALT_QUERIES_DESCRIPTION,
          },
        },
        required: ['query'],
      },
    },
  };
}

/** SHA-256 hex digest of the returned facts' content in order. */
export function hashRecallResults(contents: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(contents)).digest('hex');
}

/** SHA-256 hex digest of the canonical recall tool definition (detects tool wording changes across runs). */
export function recallToolDefinitionHash(tool: ToolDefinition = buildRecallAgentTool()): string {
  return createHash('sha256').update(canonicalJson(tool)).digest('hex');
}

export interface AgentSearchCall {
  query: string;
  altQueries?: string[];
  factIds: string[];
  resultHash?: string;
}

export interface RunRecallAgentOptions {
  client: OpenRouterClient;
  model: string;
  userPrompt: string;
  temperature: number;
  maxTokens?: number;
  service: MemoryService;
  project: string;
  k?: number;
  maxCalls?: number;
}

export interface RunRecallAgentResult {
  answer: string;
  searches: AgentSearchCall[];
}

export async function runRecallAgent(opts: RunRecallAgentOptions): Promise<RunRecallAgentResult> {
  const maxCalls = opts.maxCalls ?? AGENT_MAX_CALLS;
  const tool = buildRecallAgentTool();
  const messages: ChatMessage[] = [
    { role: 'system', content: AGENT_SYSTEM_PROMPT },
    { role: 'user', content: opts.userPrompt },
  ];
  const searches: AgentSearchCall[] = [];

  for (let turn = 0; turn <= maxCalls; turn++) {
    const allowTools = turn < maxCalls && searches.length < maxCalls;
    const res = await opts.client.chat({
      model: opts.model,
      messages,
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
      ...(allowTools ? { tools: [tool] } : {}),
    });

    if (!allowTools || res.toolCalls.length === 0) {
      return { answer: res.text.trim(), searches };
    }

    messages.push({
      role: 'assistant',
      content: res.text || null,
      tool_calls: res.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      })),
    });

    for (const tc of res.toolCalls) {
      if (tc.name !== 'recall') {
        messages.push({ role: 'tool', tool_call_id: tc.id, content: `Unknown tool: ${tc.name}` });
        continue;
      }
      if (searches.length >= maxCalls) {
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: `Search limit reached (${maxCalls}). Please answer now using the facts you have.`,
        });
        continue;
      }

      let query = '';
      let altQueries: string[] | undefined;
      try {
        const parsed = JSON.parse(tc.arguments) as Record<string, unknown>;
        if (typeof parsed.query === 'string') query = parsed.query.trim();
        if (Array.isArray(parsed.alt_queries)) {
          const cleaned = parsed.alt_queries.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
          if (cleaned.length > 0) altQueries = cleaned;
        }
      } catch {
        // Malformed tool JSON handled below as missing query.
      }

      if (!query) {
        messages.push({ role: 'tool', tool_call_id: tc.id, content: 'Error: query is required.' });
        continue;
      }

      const hits = await selectAssistantRecall(opts.service, {
        query,
        alt: altQueries,
        project: opts.project,
        limit: opts.k,
        touch: false,
        readTime: true,
      });
      searches.push({
        query,
        ...(altQueries ? { altQueries } : {}),
        factIds: hits.map((h) => h.memory.id),
        resultHash: hashRecallResults(hits.map((h) => h.memory.content)),
      });
      const content = hits.length > 0 ? hits.map((h) => h.memory.content).join('\n') : '(no matching facts)';
      messages.push({ role: 'tool', tool_call_id: tc.id, content });
    }
  }

  return { answer: '', searches };
}
