/*
 * The harder half of `cli recall-test`: real searches asked again as the assistant asked them, and page sections asked
 * for by what they say. The questions in recallTest.ts are answered by any one of their facts, and nearly all of them
 * are found, so they no longer show whether a change helps. A search here lists every fact it needed, and each counts:
 * given in full, listed in one line, or out of reach. Reads only: nothing is marked as recalled.
 */
import type { MemoryService } from '../memory/service.js';
import { KINDS, type Kind, type Memory } from '../memory/types.js';
import { isDay } from '../memory/timeRange.js';
import { parseCases, type RecallCase } from '../memory/recallTest.js';
import type { PageService } from '../pages/service.js';
import { assistantRecall, PAGE_HITS } from './assistantRecall.js';

/** A real search with the assistant's own settings, and all the facts it needed. */
export interface SearchCase {
  q: string; needs: string[]; project?: string; kind?: Kind; limit?: number; since?: string; until?: string; replaced?: boolean; alt?: string[]; tags?: string[];
}
/** A question that one section of a page answers: the page's id and the section's anchor. */
export interface SectionCase { q: string; page: string; section: string; alt?: string[]; tags?: string[] }
export interface TestFile { questions: RecallCase[]; searches: SearchCase[]; sections: SectionCase[] }

/** Reads a question file: entries with `expect` (any one of those facts), `needs` (all of them) or `page` and `section`, in any mix. */
export function parseTestFile(json: string): TestFile {
  let data: unknown;
  try { data = JSON.parse(json); } catch { throw new Error('The question file is not valid JSON'); }
  const out: TestFile = { questions: [], searches: [], sections: [] };
  if (!Array.isArray(data)) { out.questions = parseCases(json); return out; }
  data.forEach((raw: unknown, i) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const bad = (field: string) => new Error(`Question ${i + 1} needs ${field}`);
    const texts = (x: unknown): x is string[] => Array.isArray(x) && x.every((t) => typeof t === 'string');
    if (o.needs === undefined && o.page === undefined) {
      try { out.questions.push(...parseCases(JSON.stringify([raw]))); } catch (e) { throw new Error((e as Error).message.replace(/^Question 1 /, `Question ${i + 1} `)); }
      return;
    }
    if (typeof o.q !== 'string' || o.q.trim() === '') throw bad('a non-empty "q"');
    for (const field of ['alt', 'tags']) if (o[field] !== undefined && !texts(o[field])) throw bad(`"${field}" to be a list of text`);
    const common = { q: o.q, ...(o.alt !== undefined ? { alt: o.alt as string[] } : {}), ...(o.tags !== undefined ? { tags: o.tags as string[] } : {}) };
    if (o.page !== undefined) {
      if (typeof o.page !== 'string' || typeof o.section !== 'string') throw bad('a "page" id and the "section" of it');
      out.sections.push({ ...common, page: o.page, section: o.section });
      return;
    }
    if (!texts(o.needs) || o.needs.length === 0) throw bad('a "needs" list of memory ids');
    if (o.project !== undefined && typeof o.project !== 'string') throw bad('"project" to be text');
    if (o.kind !== undefined && !KINDS.includes(o.kind as Kind)) throw bad(`"kind" to be one of ${KINDS.join(', ')}`);
    if (o.limit !== undefined && !(Number.isInteger(o.limit) && (o.limit as number) >= 1 && (o.limit as number) <= 20)) throw bad('"limit" to be a whole number from 1 to 20');
    if (o.replaced !== undefined && typeof o.replaced !== 'boolean') throw bad('"replaced" to be true or false');
    for (const field of ['since', 'until']) if (o[field] !== undefined && !(typeof o[field] === 'string' && isDay(o[field] as string))) throw bad(`"${field}" to be a date, YYYY-MM-DD`);
    const { project, kind, limit, since, until, replaced } = o as Omit<SearchCase, 'q' | 'needs'>;
    out.searches.push({ ...common, needs: [...new Set(o.needs)], ...Object.fromEntries(Object.entries({ project, kind, limit, since, until, replaced }).filter(([, v]) => v !== undefined)) });
  });
  return out;
}

export interface SearchResult { q: string; tags: string[]; needed: number; inFull: number; withinReach: number; missing: Memory[] }
export interface SearchSummary {
  searches: number; needed: number;
  /** Needed facts given in full, and those with the ones listed in one line. */
  inFull: number; withinReach: number;
  /** Searches with every needed fact in full, every one within reach, and none at all. */
  allInFull: number; allWithinReach: number; none: number;
}
export interface SearchReport { results: SearchResult[]; stale: { q: string; ids: string[] }[]; summary: SearchSummary; byTag: Record<string, SearchSummary> }

const summarise = (rows: SearchResult[]): SearchSummary => ({
  searches: rows.length, needed: rows.reduce((n, r) => n + r.needed, 0),
  inFull: rows.reduce((n, r) => n + r.inFull, 0), withinReach: rows.reduce((n, r) => n + r.withinReach, 0),
  allInFull: rows.filter((r) => r.inFull === r.needed).length, allWithinReach: rows.filter((r) => r.withinReach === r.needed).length, none: rows.filter((r) => r.withinReach === 0).length,
});
const byTags = <R extends { tags: string[] }, S>(rows: R[], of: (rows: R[]) => S): Record<string, S> =>
  Object.fromEntries([...new Set(rows.flatMap((r) => r.tags))].sort().map((tag) => [tag, of(rows.filter((r) => r.tags.includes(tag)))]));

export async function runSearchTest(service: MemoryService, cases: SearchCase[], opts: { alt?: boolean } = {}): Promise<SearchReport> {
  const results: SearchResult[] = [];
  const stale: SearchReport['stale'] = [];
  for (const c of cases) {
    // A fact deleted since the search was made is no longer needed.
    const needs = c.needs.map((id) => service.get(id)).filter((m): m is Memory => m !== undefined && !m.deletedAt);
    if (needs.length === 0) { stale.push({ q: c.q, ids: c.needs }); continue; }
    const { full, more } = await assistantRecall(service, {
      query: c.q, project: c.project, kind: c.kind, limit: c.limit, alt: opts.alt === false ? undefined : c.alt, touch: false, readTime: true,
      replaced: c.replaced ? 'include' : 'hide', range: c.since || c.until ? { from: c.since, to: c.until, strict: true } : undefined,
    });
    const [given, listed] = [full, more].map((rows) => new Set(rows.map((r) => r.memory.id)));
    const inFull = needs.filter((m) => given!.has(m.id)).length;
    const missing = needs.filter((m) => !given!.has(m.id) && !listed!.has(m.id));
    results.push({ q: c.q, tags: c.tags ?? [], needed: needs.length, inFull, withinReach: needs.length - missing.length, missing });
  }
  return { results, stale, summary: summarise(results), byTag: byTags(results, summarise) };
}

export interface SectionResult { q: string; tags: string[]; /** 1-based; null when it was not among the sections shown. */ rank: number | null; name: string }
export interface SectionSummary { questions: number; first: number; top3: number; shown: number }
export interface SectionReport { results: SectionResult[]; stale: { q: string; ids: string[] }[]; summary: SectionSummary; byTag: Record<string, SectionSummary> }

const summariseSections = (rows: SectionResult[]): SectionSummary => {
  const within = (k: number) => rows.filter((r) => r.rank !== null && r.rank <= k).length;
  return { questions: rows.length, first: within(1), top3: within(3), shown: within(PAGE_HITS) };
};

export async function runSectionTest(service: MemoryService, pages: PageService, cases: SectionCase[], opts: { alt?: boolean } = {}): Promise<SectionReport> {
  const results: SectionResult[] = [];
  const stale: SectionReport['stale'] = [];
  for (const c of cases) {
    const page = pages.get(c.page);
    const section = page && page.deletedAt === null ? pages.sections(page.id).find((s) => s.anchor === c.section) : undefined;
    if (!page || !section) { stale.push({ q: c.q, ids: [`${c.page} ${c.section}`] }); continue; }
    const phrasings = [];
    for (const text of opts.alt === false ? [] : c.alt ?? []) phrasings.push({ text, vector: await pages.embedQuery(text), extra: true });
    const shown = await pages.recallSections({ text: c.q, vector: await pages.embedQuery(c.q), limit: PAGE_HITS, minSimilarity: service.recallFloor(), phrasings });
    const i = shown.findIndex((h) => h.page.id === c.page && h.anchor === c.section);
    results.push({ q: c.q, tags: c.tags ?? [], rank: i === -1 ? null : i + 1, name: section.heading === '' ? page.title : `${page.title} — ${section.heading}` });
  }
  return { results, stale, summary: summariseSections(results), byTag: byTags(results, summariseSections) };
}

const pct = (n: number, of: number) => `${Math.round((n / Math.max(of, 1)) * 100)}%`;
const cut = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n)}…` : s);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const gone = (stale: { q: string; ids: string[] }[], what: string) => (stale.length === 0 ? []
  : ['', `${what} no longer exist for ${count(stale.length, 'question')}:`, ...stale.map((s) => `  "${s.q}" (${s.ids.join(', ')})`)]);

/** The scores, then every search that a needed fact stayed out of reach of, with that fact. */
export function formatSearchReport(r: SearchReport): string {
  const line = (s: SearchSummary) => `in full ${pct(s.inFull, s.needed)}, within reach ${pct(s.withinReach, s.needed)}`;
  const s = r.summary;
  const lines = [
    `Real searches: ${s.searches}, which needed ${count(s.needed, 'fact')}`,
    `  Given in full:    ${s.inFull} (${pct(s.inFull, s.needed)}); every one for ${count(s.allInFull, 'search', 'searches')} (${pct(s.allInFull, s.searches)})`,
    `  Within reach:     ${s.withinReach} (${pct(s.withinReach, s.needed)}), those listed in one line included; every one for ${count(s.allWithinReach, 'search', 'searches')} (${pct(s.allWithinReach, s.searches)})`,
    `  None within reach: ${count(s.none, 'search', 'searches')}`,
  ];
  const tags = Object.entries(r.byTag);
  if (tags.length > 0) lines.push('', 'By type:', ...tags.map(([tag, t]) => `  ${tag}: ${count(t.searches, 'search', 'searches')}, ${line(t)}`));
  const short = r.results.filter((x) => x.missing.length > 0);
  if (short.length > 0) {
    lines.push('', 'Out of reach:');
    for (const x of short) lines.push(`  "${x.q}": ${x.missing.length} of ${x.needed}`, ...x.missing.map((m) => `      ${cut(m.content)}`));
  }
  return [...lines, ...gone(r.stale, 'Needed facts')].join('\n');
}

export function formatSectionReport(r: SectionReport): string {
  const line = (s: SectionSummary) => `first ${pct(s.first, s.questions)}, top 3 ${pct(s.top3, s.questions)}, shown ${pct(s.shown, s.questions)}`;
  const s = r.summary;
  const lines = [
    `Page sections: ${count(s.questions, 'question')}, ${PAGE_HITS} sections shown each`,
    `  Right one first:  ${s.first} (${pct(s.first, s.questions)})`,
    `  In the top 3:     ${s.top3} (${pct(s.top3, s.questions)})`,
    `  Shown:            ${s.shown} (${pct(s.shown, s.questions)})`,
  ];
  const tags = Object.entries(r.byTag);
  if (tags.length > 0) lines.push('', 'By type:', ...tags.map(([tag, t]) => `  ${tag}: ${count(t.questions, 'question')}, ${line(t)}`));
  const missed = r.results.filter((x) => x.rank === null);
  if (missed.length > 0) lines.push('', 'Not shown:', ...missed.map((x) => `  "${x.q}": ${x.name}`));
  return [...lines, ...gone(r.stale, 'Page sections')].join('\n');
}
