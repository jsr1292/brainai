/*
 * What recall gives an assistant: the best facts in full, then the next ones in one line each, to open if needed. One
 * place for it, so the recall tool, the recall test and the answer benchmarks cannot drift.
 *
 * Measured on 2026-12-22 with 89 real searches (234 facts needed): what recall gave before (up to 12 facts within 8,000
 * characters, or the assistant's own smaller limit) held 77% of the needed facts; these 25 hold 96%.
 */
import { WEAK_SCORE } from '../memory/reranker.js';
import type { Memory } from '../memory/types.js';
import type { MemoryService, RecallRow } from '../memory/service.js';
import { packByBudget } from './budget.js';

/** B9: without a limit, up to 12 facts in full within about 1,900 words, never fewer than 8. */
export const MCP_RECALL_DEFAULT = 12;
export const RECALL_BUDGET = { budget: 10_000, min: 8 };
/** The facts of one recall, those in full included; the others are listed in one line each. */
export const RECALL_REACH = 25;
/** How much of a fact its line shows. */
export const RECALL_LINE = 120;
/** At most this many page sections in a recall. */
export const PAGE_HITS = 5;

export type AssistantAsk = Omit<Parameters<MemoryService['recall']>[0], 'prefer' | 'reach' | 'fit'>;

/**
 * Asking for a roadmap or the profile asks for that very text (to read it, or to change it): only that kind is searched
 * and nothing is listed after it. Asking for decisions or a status puts those first: what answers the question is often
 * the decision that changed the status, or the roadmap.
 */
export const exactKind = (kind: string | undefined): boolean => kind === 'roadmap' || kind === 'profile';

/**
 * `full`: an explicit limit keeps that many facts whatever their size; without one they stop at RECALL_BUDGET. Replaced
 * facts, when asked for, follow them and never count. `more`: the next ones, best first, up to RECALL_REACH in all.
 */
export async function assistantRecall(service: MemoryService, q: AssistantAsk): Promise<{ full: RecallRow[]; more: RecallRow[] }> {
  const fit = (facts: RecallRow[]) => packByBudget(facts, (r) => r.memory.content.length + (r.memory.sourceNote?.length ?? 0), RECALL_BUDGET).length;
  const found = await service.recall({
    ...q, limit: q.limit ?? MCP_RECALL_DEFAULT, ...(q.limit === undefined ? { fit } : {}),
    ...(exactKind(q.kind) ? {} : { kind: undefined, prefer: q.kind, reach: RECALL_REACH }),
  });
  return { full: found.filter((r) => !r.more), more: found.filter((r) => r.more) };
}

/** The facts an assistant gets in full: what the answer benchmarks answer from. */
export async function selectAssistantRecall(service: MemoryService, q: AssistantAsk): Promise<RecallRow[]> {
  return (await assistantRecall(service, q)).full;
}

/**
 * B6: whether to say that nothing matches the question closely (`best`: the reranker's best score, null when it did not
 * run). No answer is hidden on it: real and unrelated questions overlap. Never said of a roadmap, a status or the profile
 * asked for by kind: that is what was asked for, however its text scores.
 */
export const weakMatch = (kind: string | undefined, best: number | null, given: number): boolean =>
  given > 0 && best !== null && best < WEAK_SCORE && !exactKind(kind) && kind !== 'summary';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/**
 * A fact's id as recall's list shows it: its first 8 characters, which `ids` takes (MemoryService.byIdOrShort), and plainly
 * not a whole id. Whole ids were a third of the list's length.
 */
export const shortId = (id: string): string => (UUID.test(id) ? `${id.slice(0, 8)}…` : id);

const WHAT: Partial<Record<Memory['kind'], string>> = { summary: ' (status)', roadmap: ' (roadmap)', profile: ' (profile)' };

/** A fact in one line: its short id, its project, what it is unless a decision, and its first words, without the project's name said twice. */
export function factLine(m: Pick<Memory, 'id' | 'kind' | 'project' | 'content'>, marks: string[] = []): string {
  const text = m.content.replace(/\s+/g, ' ').trim();
  const named = m.project !== null && text.toLowerCase().startsWith(m.project.toLowerCase()) && !/^[\p{L}\p{N}]/u.test(text.slice(m.project.length));
  const words = firstWords(named ? text.slice(m.project!.length).replace(/^[\s:,.;—-]+/, '') : text, RECALL_LINE);
  return `${shortId(m.id)} ${m.project ?? 'no project'}${WHAT[m.kind] ?? ''}: ${words}${marks.map((mark) => ` [${mark}]`).join('')}`;
}

/** The start of a text, cut at a space. */
function firstWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  // No half of a character made of two units, when there is no space to cut at.
  return `${(space > max / 2 ? cut.slice(0, space) : cut.replace(/[\uD800-\uDBFF]$/, '')).trimEnd()}…`;
}
