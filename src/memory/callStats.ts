import type { Clock } from '../clock.js';
import type { DB } from '../db.js';
import { WEAK_SCORE } from './reranker.js';

/**
 * `cli call-stats [days]`: how the tool calls of the last days went, from the tool-call log. Calls logged before
 * results were recorded count as calls with an unknown result. Reads only.
 */
export interface ToolStats { tool: string; calls: number; refused: number; errors: number; medianMs: number | null; p95Ms: number | null; avgChars: number | null }
export interface CodeCount { tool: string; code: string; count: number }
/** What recall found, from the numbers its calls leave in the log. */
export interface SearchStats {
  searches: number;
  /** Searches that gave no fact at all. */
  empty: number;
  /** Facts in full and facts listed in one line, per search. */
  inFull: number;
  listed: number;
  /** Searches with a reranker score, the median of their best ones, and how many had nothing matching closely (below WEAK_SCORE). */
  scored: number;
  medianBest: number | null;
  weak: number;
  /** Calls that read facts by their ids, and how many facts those were: whether assistants open what was listed. */
  reads: number;
  factsRead: number;
}
export interface CallStats {
  days: number;
  total: number;
  tools: ToolStats[];
  refusals: CodeCount[];
  /** Calls that answered but did not save, or wait for the owner. */
  outcomes: CodeCount[];
  /** remember and update_memory calls with a known result. */
  saves: { refused: number; known: number };
  /** Null when no recall left its numbers (calls logged before they were recorded). */
  search: SearchStats | null;
  unknown: number;
}

interface Row { tool: string; result: string | null; code: string | null; ms: number | null; chars: number | null; facts: number | null; listed: number | null; best: number | null }

/** Nearest rank: the smallest value with at least that share of the values at or below it. */
const percentile = (sorted: number[], share: number): number | null => sorted[Math.ceil(share * sorted.length) - 1] ?? null;

const countCodes = (rows: Row[]): CodeCount[] => {
  const counts = new Map<string, CodeCount>();
  for (const r of rows) {
    const key = `${r.tool} ${r.code}`;
    const c = counts.get(key) ?? { tool: r.tool, code: r.code ?? 'other', count: 0 };
    c.count++;
    counts.set(key, c);
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool) || a.code.localeCompare(b.code));
};

function searchStats(rows: Row[]): SearchStats | null {
  const counted = rows.filter((r) => r.facts !== null);
  if (counted.length === 0) return null;
  const [searches, reads] = [counted.filter((r) => r.listed !== null), counted.filter((r) => r.listed === null)];
  const mean = (of: (r: Row) => number) => (searches.length === 0 ? 0 : Math.round(10 * searches.reduce((n, r) => n + of(r), 0) / searches.length) / 10);
  const best = searches.flatMap((r) => r.best ?? []).sort((a, b) => a - b);
  return {
    searches: searches.length, empty: searches.filter((r) => r.facts === 0).length, inFull: mean((r) => r.facts!), listed: mean((r) => r.listed!),
    scored: best.length, medianBest: percentile(best, 0.5), weak: best.filter((x) => x < WEAK_SCORE).length,
    reads: reads.length, factsRead: reads.reduce((n, r) => n + r.facts!, 0),
  };
}

export function callStats(db: DB, days: number, now: Clock = () => new Date()): CallStats {
  const since = new Date(now().getTime() - days * 86_400_000).toISOString();
  const rows = db.prepare('SELECT tool, result, code, ms, chars, facts, listed, best FROM tool_calls WHERE at >= ?').all(since) as Row[];
  const byTool = new Map<string, Row[]>();
  for (const r of rows) byTool.set(r.tool, [...byTool.get(r.tool) ?? [], r]);
  const tools = [...byTool].map(([tool, calls]): ToolStats => {
    const ms = calls.flatMap((r) => r.ms ?? []).sort((a, b) => a - b);
    const chars = calls.flatMap((r) => r.chars ?? []);
    return {
      tool, calls: calls.length,
      refused: calls.filter((r) => r.result === 'refused').length,
      errors: calls.filter((r) => r.result === 'error').length,
      medianMs: percentile(ms, 0.5), p95Ms: percentile(ms, 0.95),
      avgChars: chars.length === 0 ? null : Math.round(chars.reduce((a, b) => a + b, 0) / chars.length),
    };
  }).sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  const saves = rows.filter((r) => (r.tool === 'remember' || r.tool === 'update_memory') && r.result !== null);
  return {
    days, total: rows.length, tools,
    refusals: countCodes(rows.filter((r) => r.result === 'refused')),
    outcomes: countCodes(rows.filter((r) => r.result === 'ok' && r.code !== null)),
    saves: { refused: saves.filter((r) => r.result === 'refused').length, known: saves.length },
    search: searchStats(rows),
    unknown: rows.filter((r) => r.result === null).length,
  };
}

export function formatCallStats(s: CallStats): string {
  const out = [`Tool calls in the last ${s.days} ${s.days === 1 ? 'day' : 'days'}: ${s.total}`];
  if (s.total === 0) return out[0]!;
  const width = Math.max(4, ...s.tools.map((t) => t.tool.length));
  const line = (name: string, cells: (string | number | null)[]) => `${name.padEnd(width)}${cells.map((c) => String(c ?? '-').padStart(11)).join('')}`;
  out.push('', line('tool', ['calls', 'refused', 'errors', 'median ms', 'p95 ms', 'avg chars']));
  for (const t of s.tools) out.push(line(t.tool, [t.calls, t.refused, t.errors, t.medianMs, t.p95Ms, t.avgChars]));
  const codes = (title: string, list: CodeCount[]) => {
    if (list.length > 0) out.push('', title, ...list.map((c) => `  ${c.tool.padEnd(width)}  ${c.code.padEnd(18)}  ${c.count}`));
  };
  codes('Refusals by tool and code:', s.refusals);
  codes('Answered without saving, or waiting for you:', s.outcomes);
  if (s.saves.known > 0) out.push('', `Saves refused: ${s.saves.refused} of ${s.saves.known} remember and update_memory calls (${Math.round(100 * s.saves.refused / s.saves.known)}%)`);
  if (s.search) {
    const { searches, empty, inFull, listed, scored, medianBest, weak, reads, factsRead } = s.search;
    out.push('');
    if (searches > 0) out.push(`Searches: ${searches}, each giving ${inFull} facts in full and ${listed} more in one line on average; ${empty} found nothing`);
    if (scored > 0) out.push(`Best match: median score ${medianBest}; ${weak} of ${scored} searches had nothing that matched closely (below ${WEAK_SCORE})`);
    out.push(`Facts read by id: ${factsRead}, in ${reads} ${reads === 1 ? 'call' : 'calls'}`);
  }
  if (s.unknown > 0) out.push('', `${s.unknown} ${s.unknown === 1 ? 'call was' : 'calls were'} made before results were recorded, so ${s.unknown === 1 ? 'its result is' : 'their results are'} unknown.`);
  return out.join('\n');
}
