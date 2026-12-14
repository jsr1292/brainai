import { createHash } from 'node:crypto';
import type { IdMap, Observation, RowObservation, TimeRange } from './types.js';

interface Reference { id: string }
interface MemoryRow {
  id: string;
  project?: string | null;
  replaced_by?: Reference;
  current?: Reference | null;
  replacement_deleted?: boolean;
  level?: string;
  from?: string;
  distance?: number;
  in_range?: boolean;
  newer_status?: Reference;
  replaces?: Reference[];
  disagrees_with?: Reference[];
  may_conflict_with?: string[];
}

interface PageHit { page_id: string; project?: string | null; section: string }

function block(text: string, tag: string): string | undefined {
  const start = `<${tag}>\n`;
  const at = text.indexOf(start);
  if (at === -1) return undefined;
  const end = text.indexOf(`\n</${tag}>`, at);
  if (end === -1) throw new Error(`request-failed: unterminated ${tag} block`);
  return text.slice(at + start.length, end);
}

/** Compiles transport IDs once per pass. The adapter can add IDs after a freshness edit. */
export function createObserver(idMap: IdMap): (replyText: string) => Observation {
  const reverse = new Map<string, string>();
  let mapped = -1;
  return (replyText) => {
    if (mapped !== idMap.size) {
      reverse.clear();
      for (const [logical, real] of idMap) reverse.set(real, logical);
      mapped = idMap.size;
    }
    const normalized = new Map<string, string>();
    const logical = (id: string, prefix: string): string => {
      const result = reverse.get(id);
      if (!result?.startsWith(prefix)) throw new Error(`unknown-id: ${id}`);
      normalized.set(id, result);
      return result;
    };
    const fact = (id: string) => logical(id, 'f:');
    const memories = block(replyText, 'memories');
    if (memories === undefined) throw new Error('request-failed: recall reply has no memories block');
    const data = JSON.parse(memories) as MemoryRow[] | { facts: MemoryRow[]; not_found?: string[] };
    const rows = (Array.isArray(data) ? data : data.facts).map((row): RowObservation => {
      if (row.project != null) logical(row.project, 'proj:');
      return {
        id: fact(row.id),
        ...(row.replaced_by && { replacedBy: fact(row.replaced_by.id) }),
        ...(row.current !== undefined && { current: row.current && fact(row.current.id) }),
        ...(row.replacement_deleted !== undefined && { replacementDeleted: row.replacement_deleted }),
        ...(row.level !== undefined && { level: row.level }),
        ...(row.from !== undefined && { from: logical(row.from, 'proj:') }),
        ...(row.distance !== undefined && { distance: row.distance }),
        ...(row.in_range !== undefined && { inRange: row.in_range }),
        ...(row.newer_status && { newerStatus: fact(row.newer_status.id) }),
        ...(row.replaces && { replaces: row.replaces.map((x) => fact(x.id)) }),
        ...(row.disagrees_with && { disagreesWith: row.disagrees_with.map((x) => fact(x.id)) }),
        ...(row.may_conflict_with && { mayConflictWith: row.may_conflict_with.map(fact) }),
      };
    });
    const pages = JSON.parse(block(replyText, 'pages') ?? '[]') as PageHit[];
    const pageHits = pages.map((hit) => {
      if (hit.project != null) logical(hit.project, 'proj:');
      const page = logical(hit.page_id, 'p:');
      const section = logical(`${hit.page_id}#${hit.section}`, 'p:');
      if (!section.startsWith(`${page}#`)) throw new Error(`unknown-id: ${section}`);
      return section;
    });
    const notFound = Array.isArray(data) ? [] : (data.not_found ?? []).map(fact);
    const lead = replyText.slice(0, replyText.indexOf('<memories>\n'));
    const range = /^time_range: (.+)$/m.exec(lead);
    // IDs in the wire format are JSON strings. Preserve all surrounding formatting when hashing.
    const normalizedText = replyText.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) => {
      const replacement = normalized.get(quoted.slice(1, -1));
      return replacement === undefined ? quoted : JSON.stringify(replacement);
    });
    return {
      factIds: rows.map((row) => row.id), pageHits, rows, notFound,
      flags: {
        weak: lead.includes('None of these facts matches the question closely'),
        timeRange: range ? JSON.parse(range[1]) as TimeRange : null,
        fellBack: lead.includes('Fewer than 3 facts in that range matched'),
        nearestWins: /nearest project wins|gana el proyecto más cercano/.test(lead),
        notSettled: lead.includes('the owner has not settled yet'),
        saveNudge: lead.includes('When this turn reaches a decision or finishes a step of work, save it in the same turn'),
      },
      bytes: Buffer.byteLength(replyText),
      textHash: createHash('sha256').update(normalizedText).digest('hex'),
    };
  };
}

export function observe(replyText: string, idMap: IdMap): Observation {
  return createObserver(idMap)(replyText);
}
