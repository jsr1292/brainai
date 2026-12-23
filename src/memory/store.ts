import { randomUUID } from 'node:crypto';
import type { Clock } from '../clock.js';
import type { DB } from '../db.js';
import type { CallOutcome } from '../mcp/callLog.js';
import { isDay } from './timeRange.js';
import { isSource, MAX_SOURCE_BY, MAX_SOURCE_NOTE, metaOf } from './factMeta.js';
import { SupersessionStore } from './supersessions.js';
import { EdgeStore } from './edges.js';
import { EdgeSuggestionStore } from './edgeSuggestions.js';
import { DisagreementStore } from './disagreements.js';
import { activityWhyCode, activityWhyNot, type ActivityWhy } from './activityWhy.js';
import { activityAssistants, assistantActivity, deleteUndoable, replacementUndoable, savedUndoable, updateUndoable } from './assistantActivity.js';
import { OWNER_LABEL, type FactMeta, type HistoryEntry, type Kind, type Memory, type Source, type Suggestion } from './types.js';
import { words } from './words.js';
import type { ProjectScope } from './projectScope.js';
import type { ProjectStateName } from '../projects/types.js';
import { MAX_NICKNAMES } from '../projects/store.js';

export interface MemoryRow {
  id: string; kind: Kind; content: string; project: string | null; tags: string; keys: string;
  created_at: string; created_by: string; updated_at: string; updated_by: string;
  last_recalled_at: string | null; deleted_at: string | null; deleted_by?: string | null;
  valid_until: string | null; source: Source | null; source_note: string | null; source_by: string | null;
}
export interface HistoryRow {
  id: number; memory_id: string; action: HistoryEntry['action']; content: string; project: string | null;
  tags: string; changed_at: string; changed_by: string;
  valid_until: string | null; source: Source | null; source_note: string | null; source_by: string | null;
}
interface SuggestionRow {
  id: string; action: Suggestion['action']; memory_id: string | null; content: string | null; tags: string;
  kind: Kind; project: string | null; reason: string | null;
  suggested_at: string; suggested_by: string; status: Suggestion['status']; supersedes: string; deleted_match: string | null; keys: string | null;
  valid_until: string | null; source: Source | '' | null; source_note: string | null; source_by: string | null;
  harvest_batch: string | null; harvest_label: string | null; similar_id: string | null;
  resolved_at: string | null; resolved_by: 'owner' | 'timer'; result_memory_id: string | null; waiting_since: string | null; owner_touched: number; vector?: Buffer | null;
}

const toBlob = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
/** SQLite already copied the blob into an owned Buffer. Never expose neighbouring bytes of a pooled view. */
export const embeddingFromBlob = (b: Buffer): Float32Array =>
  new Float32Array(b.byteLength === b.buffer.byteLength ? b.buffer : b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/** What a stored row says, trusted no further than its shape: a restored or hand-edited database can hold anything. */
const cleanDay = (v: unknown): string | null => (typeof v === 'string' && isDay(v) ? v : null);
const cleanSource = (v: unknown): Source | null => (isSource(v) ? v : null);
const cleanBy = (v: unknown): string | null => (typeof v === 'string' && v !== '' && v.length <= MAX_SOURCE_BY ? v : null);
const cleanNote = (v: unknown): string | null => (typeof v === 'string' && v !== '' && v.length <= MAX_SOURCE_NOTE ? v : null);
const rowMeta = (r: { valid_until: unknown; source: unknown; source_note: unknown; source_by: unknown }) => {
  const source = cleanSource(r.source);
  return { validUntil: cleanDay(r.valid_until), source, sourceNote: source === null ? null : cleanNote(r.source_note), sourceBy: source === null ? null : cleanBy(r.source_by) };
};

/**
 * A fact retired because its decision moved onto a page (tidy, move_to_page) is deleted with `deleted_by` set to this prefix
 * plus "<page> › <section>" instead of 'owner': it is gone from recall like any deleted fact and Undo restores it, but
 * forgetting-that-sticks (deletedEmbeddings: deleted_by = 'owner') does not count it as the owner forgetting it.
 */
export const MOVED_PREFIX = 'moved-to-page:';
/** deleted_by of a fact removed by an Undo (an approval or a merge taken back): not a deletion the owner chose. */
export const UNDONE_MARK = 'undo';

/** All fields consumed by toMemory, without copying the embedding for every result. */
const MEMORY_COLUMNS = 'id, kind, content, project, tags, keys, created_at, created_by, updated_at, updated_by, last_recalled_at, deleted_at, deleted_by, valid_until, source, source_note, source_by';

export const toMemory = (r: MemoryRow): Memory => ({
  id: r.id, kind: r.kind, content: r.content, project: r.project, tags: JSON.parse(r.tags) as string[], keys: r.keys ?? '',
  createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, updatedBy: r.updated_by,
  lastRecalledAt: r.last_recalled_at, deletedAt: r.deleted_at,
  movedTo: r.deleted_at !== null && typeof r.deleted_by === 'string' && r.deleted_by.startsWith(MOVED_PREFIX) ? r.deleted_by.slice(MOVED_PREFIX.length) : null,
  ...rowMeta(r),
});
export const toHistory = (r: HistoryRow): HistoryEntry => ({
  id: r.id, memoryId: r.memory_id, action: r.action, content: r.content, project: r.project,
  tags: JSON.parse(r.tags) as string[], changedAt: r.changed_at, changedBy: r.changed_by,
  ...rowMeta(r),
});
const toSuggestion = (r: SuggestionRow): Suggestion => ({
  // A held update that left the text (content NULL) or the tags (stored as JSON null) out is resolved to the fact's own by
  // MemoryStore.resolveHeld; until then the tags read as none.
  id: r.id, action: r.action, memoryId: r.memory_id, content: r.content, tags: (JSON.parse(r.tags) as string[] | null) ?? [],
  kind: r.kind, project: r.project, reason: r.reason, suggestedAt: r.suggested_at, suggestedBy: r.suggested_by, status: r.status,
  supersedes: JSON.parse(r.supersedes ?? '[]') as string[], deletedMatch: r.deleted_match ?? null, keys: r.keys ?? null,
  // A held save: null = none given, '' = clear it.
  validUntil: r.valid_until === '' ? '' : cleanDay(r.valid_until),
  source: r.source === '' ? '' : cleanSource(r.source),
  sourceNote: r.source_note === '' ? '' : cleanNote(r.source_note),
  sourceBy: cleanBy(r.source_by),
  harvest: r.harvest_batch ? { batch: r.harvest_batch, label: r.harvest_label ?? '' } : null,
  similarId: r.similar_id ?? null,
  waitingSince: r.waiting_since ?? r.suggested_at, resolvedAt: r.resolved_at ?? null, resolvedBy: r.resolved_by ?? 'owner', resultMemoryId: r.result_memory_id ?? null, ownerTouched: (r.owner_touched ?? 0) === 1,
});

/**
 * Replaced facts (section 16): 'hide' (the default) leaves them out, 'only' keeps just them, 'include' keeps both. A
 * fact is replaced while it has a supersessions row with undone_at NULL.
 */
export type ReplacedFilter = 'hide' | 'only' | 'include';

/** `projects` limits to memories of those projects and their sub-projects, as a grant covers them (none: nothing matches), never profile memories. */
export interface Filter { kind?: Kind; project?: string; projects?: string[]; replaced?: ReplacedFilter;
  /** A project's tree (see projectScope.ts): the names in `exact`, or starting with `prefix`. Applies together with `projects`. */
  scope?: ProjectScope }

/** The condition that the memories row named `alias` is replaced, always written against `<alias>.id`. */
export const replacedSql = (alias: string): string =>
  `EXISTS (SELECT 1 FROM supersessions s WHERE s.old_id = ${alias}.id AND s.undone_at IS NULL)`;

/** SQL equivalent of isStatus for a memories row aliased to m. */
const STATUS_SQL = `(m.kind = 'summary' OR
  (m.kind = 'decision' AND EXISTS (SELECT 1 FROM json_each(m.tags) j WHERE j.value = 'status')))`;

export function filterSql(f: Filter, alias: string): { sql: string; params: string[] } {
  const p = `${alias}.`;
  let sql = '';
  const params: string[] = [];
  if (f.kind) { sql += ` AND ${p}kind = ?`; params.push(f.kind); }
  if (f.project) { sql += ` AND ${p}project = ?`; params.push(f.project); }
  if (f.projects) {
    // Each granted name covers itself and its descendants (never its ancestors); substr, not LIKE: a name needs no escaping.
    const parts = f.projects.flatMap((g) => [`${p}project = ?`, `substr(${p}project, 1, ${g.length + 1}) = ?`]);
    sql += f.projects.length === 0 ? ' AND 0' : ` AND (${parts.join(' OR ')}) AND ${p}kind != 'profile'`;
    params.push(...f.projects.flatMap((g) => [g, `${g}/`]));
  }
  if (f.scope) {
    const { exact, prefix } = f.scope;
    // substr, not LIKE: a project name never needs escaping.
    const parts = [...(exact.length > 0 ? [`${p}project IN (${exact.map(() => '?').join(', ')})`] : []), ...(prefix !== null ? [`substr(${p}project, 1, ${prefix.length}) = ?`] : [])];
    sql += parts.length === 0 ? ' AND 0' : ` AND (${parts.join(' OR ')})`;
    params.push(...exact, ...(prefix !== null ? [prefix] : []));
  }
  const replaced = f.replaced ?? 'hide';
  if (replaced === 'hide') sql += ` AND NOT ${replacedSql(alias)}`;
  else if (replaced === 'only') sql += ` AND ${replacedSql(alias)}`;
  return { sql, params };
}

/** One line of the Activity list (the old fact's id and text for a replacement and its undo). */
/** `kind` is the memory's kind (a project's Lately shows a roadmap as its Now line). */
export interface ActivityRow { at: string; by: string; action: 'created' | 'updated' | 'deleted' | 'restored' | 'replaced' | 'brought back'; memoryId: string; content: string; kind: Kind }

/** Card and health data for one project with at least one non-deleted fact. */
export interface ProjectFacts {
  project: string; lastChange: string; lastAiChange: string | null;
  statusAt: string | null; roadmap: string | null; roadmapAt: string | null;
}

export class MemoryStore {
  /** Which fact replaced which (section 16): the one source of truth for replaced facts. */
  readonly supersessions: SupersessionStore;
  /** Pairs of facts an assistant flagged as disagreeing (B1). */
  readonly disagreements: DisagreementStore;
  /** Typed relationships between facts. */
  readonly edges: EdgeStore;
  /** Links assistants suggested that wait for the owner. */
  readonly edgeSuggestions: EdgeSuggestionStore;

  /**
   * B1: every open disagreement with a fact that is deleted or replaced is settled as 'gone', in one statement.
   * Returns how many pairs it settled.
   */
  settleGoneDisagreements(): number {
    const live = (col: string) => `EXISTS (SELECT 1 FROM memories m WHERE m.id = disagreements.${col} AND m.deleted_at IS NULL AND NOT ${replacedSql('m')})`;
    return this.db.prepare(`UPDATE disagreements SET settled_at = ?, settled_how = 'gone', settled_by = 'BrainAI'
      WHERE settled_at IS NULL AND NOT (${live('a')} AND ${live('b')})`).run(this.ts()).changes;
  }

  /**
   * Project cards count replaced facts for activity and presence, but only current facts for status (isStatus)
   * and roadmap. The unique memories_one_roadmap index guarantees at most one live roadmap per project.
   */
  projectFacts(projects?: string[]): Map<string, ProjectFacts> {
    const roadmap = `m.kind = 'roadmap' AND NOT ${replacedSql('m')}`;
    const scope = projects === undefined ? 'IS NOT NULL' : 'IN (SELECT value FROM json_each(?))';
    const rows = this.db.prepare(`SELECT m.project, max(m.updated_at) AS lastChange,
        max(m.updated_at) FILTER (WHERE m.updated_by != ?) AS lastAiChange,
        max(m.updated_at) FILTER (WHERE ${STATUS_SQL} AND NOT ${replacedSql('m')}) AS statusAt,
        max(m.content) FILTER (WHERE ${roadmap}) AS roadmap,
        max(m.updated_at) FILTER (WHERE ${roadmap}) AS roadmapAt
      FROM memories m WHERE m.deleted_at IS NULL AND m.project ${scope}
      GROUP BY m.project`).all(OWNER_LABEL, ...(projects === undefined ? [] : [JSON.stringify(projects)])) as ProjectFacts[];
    return new Map(rows.map((r) => [r.project, r]));
  }

  /** What's left uses only current facts for activity, unlike project cards. Preserve roadmap order for ties. */
  roadmapsWithActivity(): { roadmap: Memory; project: string; lastActivity: string; state: ProjectStateName }[] {
    const rows = this.db.prepare(`SELECT r.*, coalesce(p.state, 'open') AS state,
        (SELECT max(m.updated_at) FROM memories m WHERE m.project = r.project
          AND m.deleted_at IS NULL AND NOT ${replacedSql('m')}) AS lastActivity
      FROM memories r LEFT JOIN projects p ON p.name = r.project
      WHERE r.deleted_at IS NULL AND r.kind = 'roadmap' AND r.project IS NOT NULL AND NOT ${replacedSql('r')}
      ORDER BY r.updated_at DESC, r.rowid DESC`).all() as (MemoryRow & { project: string; state: ProjectStateName; lastActivity: string })[];
    return rows.map((r) => ({ roadmap: toMemory(r), project: r.project, state: r.state, lastActivity: r.lastActivity }));
  }

  constructor(private db: DB, private now: Clock) {
    this.supersessions = new SupersessionStore(db, now);
    this.disagreements = new DisagreementStore(db, now);
    this.edges = new EdgeStore(db, now, this.supersessions);
    this.edgeSuggestions = new EdgeSuggestionStore(db, now, this.supersessions);
  }

  private ts(): string {
    return this.now().toISOString();
  }

  /** C2: one page of what assistants saved or changed (Activity), newest first. */
  assistantActivity(opts: { by?: string; page?: number } = {}): ReturnType<typeof assistantActivity> {
    return assistantActivity(this.db, opts);
  }

  /** C2: the assistants that have saved or changed something, for Activity's filter. */
  activityAssistants(): string[] {
    return activityAssistants(this.db);
  }

  /** C2: whether an Activity row can still be undone: nothing touched the fact after it (ref: a fact id, a history row id or a replacement id). */
  activityUndoable(kind: 'saved' | 'updated' | 'deleted' | 'replaced', ref: string | number): boolean {
    if (kind === 'saved') return savedUndoable(this.db, String(ref));
    if (kind === 'replaced') return replacementUndoable(this.db, Number(ref));
    const h = this.historyEntry(Number(ref));
    return h !== undefined && (kind === 'updated' ? updateUndoable(this.db, h.memoryId, h.id) : deleteUndoable(this.db, h.memoryId, h.id));
  }

  /** Why Undo is not offered on an Activity row: "Already undone", "Changed since", "Deleted since" or "Stands in for replaced facts". */
  activityWhyCode(kind: 'saved' | 'updated' | 'deleted' | 'replaced', memoryId: string | null, ref: string | number): ActivityWhy | null {
    return activityWhyCode(this.db, kind, memoryId, ref);
  }
  activityWhyNot(kind: 'saved' | 'updated' | 'deleted' | 'replaced', memoryId: string | null, ref: string | number): string | null {
    return activityWhyNot(this.db, kind, memoryId, ref);
  }

  /** C2: the owner's global switches (brain_switches): a switch's value while it is on, null while it is off. */
  switchValue(name: string): string | null {
    return (this.db.prepare('SELECT value FROM brain_switches WHERE name = ?').get(name) as { value: string } | undefined)?.value ?? null;
  }

  setSwitch(name: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM brain_switches WHERE name = ?').run(name);
    else this.db.prepare('INSERT INTO brain_switches(name, value, set_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, set_at = excluded.set_at').run(name, value, this.ts());
  }

  nowDate(): Date {
    return this.now();
  }

  /** The fact's keyword row; its search words (B9) are read from the fact and go in the tags column. */
  private ftsReplace(id: string, content: string, project: string | null, tags: string[]): void {
    const keys = (this.db.prepare('SELECT keys FROM memories WHERE id = ?').get(id) as { keys: string } | undefined)?.keys ?? '';
    this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
    this.db.prepare('INSERT INTO memories_fts(memory_id, content, project, tags) VALUES (?, ?, ?, ?)')
      .run(id, content, project ?? '', [...tags, ...(keys === '' ? [] : [keys])].join(' '));
  }

  private ftsRemove(id: string): void {
    this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
  }

  private writeHistory(m: Memory, action: HistoryEntry['action'], by: string): void {
    this.db.prepare(
      'INSERT INTO memory_history(memory_id, action, content, project, tags, changed_at, changed_by, valid_until, source, source_note, source_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(m.id, action, m.content, m.project, JSON.stringify(m.tags), this.ts(), by, m.validUntil, m.source, m.sourceNote, m.sourceBy);
  }

  private mustGet(id: string): Memory {
    const m = this.get(id);
    if (!m) throw new Error(`memory not found: ${id}`);
    return m;
  }

  /** Gives a project its registry row (state open) the first time a memory is filed under it. */
  private ensureProject(project: string | null, kind: Kind, by: string): void {
    if (project === null || kind === 'profile') return;
    // A row is never made for a name that is an alias: memories under it belong to the real project.
    project = this.aliasTarget(project) ?? project;
    const t = this.ts();
    this.db.prepare(`INSERT OR IGNORE INTO projects(name, state, state_changed_at, created_at, created_by, updated_at, updated_by)
      VALUES (?, 'open', ?, ?, ?, ?, ?)`).run(project, t, t, by, t, by);
  }

  /** Check the registry first, then any non-deleted fact (including replaced ones) under this exact name. */
  projectExists(name: string): boolean {
    return this.db.prepare(`SELECT 1 FROM projects WHERE name = ?
      UNION ALL SELECT 1 FROM memories WHERE project = ? AND deleted_at IS NULL LIMIT 1`).get(name, name) !== undefined;
  }

  /** The owner-set state of a project in the registry, or undefined when it has no row. */
  projectState(name: string): 'idea' | 'open' | 'parked' | 'done' | 'archived' | undefined {
    return (this.db.prepare('SELECT state FROM projects WHERE name = ?').get(name) as { state: 'open' } | undefined)?.state;
  }

  /** The folder and area a registry row carries, or undefined when the project has no row. */
  projectRowInfo(name: string): { folder: string | null; area: string | null } | undefined {
    return this.db.prepare('SELECT folder, area FROM projects WHERE name = ?').get(name) as { folder: string | null; area: string | null } | undefined;
  }

  /** Removes a project's registry row and every alias that points at it (its facts, if any, are the caller's to have checked). */
  deleteProjectRow(name: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM project_aliases WHERE project = ?').run(name);
      this.db.prepare('DELETE FROM projects WHERE name = ?').run(name);
    })();
  }

  /**
   * After a project's memories went to another name: its registry row becomes that project's when the target has
   * none, otherwise it is dropped (the target's state, pin and description win). `targetHeldNothing`: the target had
   * no live memories of its own before the move (by default, it has none now).
   */
  mergeProjectRow(from: string, to: string, targetHeldNothing = this.list({ project: to, limit: 1, replaced: 'include' }).length === 0): void {
    if (from === to) return;
    this.db.transaction(() => {
      const target = this.db.prepare('SELECT 1 FROM projects WHERE name = ?').get(to);
      if (target) {
        // A bare target row made automatically (open, unpinned, nothing set by the owner, no memories of its own) takes
        // the merged project's state. A target holding work keeps its own: a stray archived or parked to hide it must
        // not take the real project out of What's left.
        if (targetHeldNothing) this.db.prepare(`UPDATE projects SET
            state = (SELECT state FROM projects WHERE name = ?), state_changed_at = (SELECT state_changed_at FROM projects WHERE name = ?),
            pinned_at = (SELECT pinned_at FROM projects WHERE name = ?), snoozed_until = (SELECT snoozed_until FROM projects WHERE name = ?)
          WHERE name = ? AND state = 'open' AND pinned_at IS NULL AND created_by != 'owner' AND updated_by != 'owner'
            AND EXISTS (SELECT 1 FROM projects WHERE name = ?)`).run(from, from, from, from, to, from);
        // What the owner or an assistant set on the merged name fills in what the target lacks.
        this.db.prepare(`UPDATE projects SET
            one_liner = COALESCE(one_liner, (SELECT one_liner FROM projects WHERE name = ?)),
            area = COALESCE(area, (SELECT area FROM projects WHERE name = ?)),
            folder = COALESCE(folder, (SELECT folder FROM projects WHERE name = ?)),
            url = COALESCE(url, (SELECT url FROM projects WHERE name = ?)),
            runs_on = CASE WHEN runs_on = '[]' THEN COALESCE((SELECT runs_on FROM projects WHERE name = ?), '[]') ELSE runs_on END
          WHERE name = ?`).run(from, from, from, from, from, to);
        // Nicknames of both: the target's first, repeats (as words) once, at most MAX_NICKNAMES.
        const nicknamesOf = (name: string) => JSON.parse((this.db.prepare('SELECT nicknames FROM projects WHERE name = ?').get(name) as { nicknames: string } | undefined)?.nicknames ?? '[]') as string[];
        const both: string[] = [];
        for (const n of [...nicknamesOf(to), ...nicknamesOf(from)]) if (!both.some((b) => words(b) === words(n))) both.push(n);
        this.db.prepare('UPDATE projects SET nicknames = ? WHERE name = ?').run(JSON.stringify(both.slice(0, MAX_NICKNAMES)), to);
        this.db.prepare('DELETE FROM projects WHERE name = ?').run(from);
      } else this.db.prepare('UPDATE projects SET name = ? WHERE name = ?').run(to, from);
      // A sub-project's area is its root's, read when needed: whatever area the moved root carried is not kept.
      if (to.includes('/')) this.db.prepare('UPDATE projects SET area = NULL WHERE name = ?').run(to);
    })();
  }

  /** Runs fn in one SQLite transaction (nests safely with the store's own transactions). */
  atomic<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * The real project for a name that has become an alias. Resolved again inside each write: a save whose project was
   * merged into another while its text was embedded lands in the project it was merged into.
   */
  private real(project: string | null): string | null {
    return project === null ? null : this.aliasTarget(project) ?? project;
  }

  insert(m: { kind: Kind; content: string; project: string | null; tags: string[]; keys?: string; embedding: Float32Array; by: string; meta?: FactMeta }): Memory {
    const id = randomUUID();
    const t = this.ts();
    this.db.transaction(() => {
      const project = this.real(m.project);
      this.db.prepare(
        `INSERT INTO memories(id, kind, content, project, tags, keys, embedding, created_at, created_by, updated_at, updated_by, valid_until, source, source_note, source_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, m.kind, m.content, project, JSON.stringify(m.tags), m.keys ?? '', toBlob(m.embedding), t, m.by, t, m.by, m.meta?.validUntil ?? null, m.meta?.source ?? null, m.meta?.sourceNote ?? null, m.meta?.sourceBy ?? null);
      this.ftsReplace(id, m.content, project, m.tags);
      this.ensureProject(project, m.kind, m.by);
    })();
    return this.mustGet(id);
  }

  get(id: string): Memory | undefined {
    const r = this.db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE id = ?`).get(id) as MemoryRow | undefined;
    return r && toMemory(r);
  }

  /** Live facts whose id starts with `prefix` (hex digits, so nothing to escape). */
  startingWith(prefix: string): Memory[] {
    return (this.db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE id GLOB ? AND deleted_at IS NULL ORDER BY id LIMIT 5`).all(`${prefix}*`) as MemoryRow[]).map(toMemory);
  }

  /** `keys` left out keeps the fact's search words. */
  update(id: string, f: { content: string; project: string | null; tags: string[]; keys?: string; embedding: Float32Array; by: string; meta?: FactMeta }): Memory {
    this.db.transaction(() => {
      const prev = this.mustGet(id);
      if (prev.deletedAt) throw new Error(`memory is deleted: ${id}`);
      this.writeHistory(prev, 'update', f.by);
      this.applyContent(id, f, f.by);
    })();
    return this.mustGet(id);
  }

  /**
   * Changes only the project and tags, recorded in history. updated_at stays, because the text did not change and
   * statuses are ordered by it.
   */
  relabel(id: string, f: { project: string | null; tags: string[]; by: string; meta?: FactMeta }): Memory {
    this.db.transaction(() => {
      const prev = this.mustGet(id);
      const project = this.real(f.project);
      this.writeHistory(prev, 'update', f.by);
      this.db.prepare('UPDATE memories SET project = ?, tags = ? WHERE id = ?').run(project, JSON.stringify(f.tags), id);
      if (f.meta) this.writeMeta(id, f.meta);
      this.ftsReplace(id, prev.content, project, f.tags);
      this.ensureProject(project, prev.kind, f.by);
    })();
    return this.mustGet(id);
  }

  private writeMeta(id: string, meta: FactMeta): void {
    this.db.prepare('UPDATE memories SET valid_until = ?, source = ?, source_note = ?, source_by = ? WHERE id = ?').run(meta.validUntil, meta.source, meta.sourceNote, meta.sourceBy, id);
  }

  /**
   * A1/A2: changes only the date and the source, recorded in history (so "Undo to this" brings the old ones back).
   * updated_at stays, as for relabel: the text did not change. Not indexed, not embedded.
   */
  setMeta(id: string, meta: FactMeta, by: string): Memory {
    this.db.transaction(() => {
      const prev = this.mustGet(id);
      if (prev.deletedAt) throw new Error(`memory is deleted: ${id}`);
      this.writeHistory(prev, 'update', by);
      this.writeMeta(id, meta);
    })();
    return this.mustGet(id);
  }

  private applyContent(id: string, f: { content: string; project: string | null; tags: string[]; keys?: string; embedding: Float32Array; meta?: FactMeta }, by: string): void {
    const project = this.real(f.project);
    this.db.prepare(
      'UPDATE memories SET content = ?, project = ?, tags = ?, keys = COALESCE(?, keys), embedding = ?, updated_at = ?, updated_by = ? WHERE id = ?',
    ).run(f.content, project, JSON.stringify(f.tags), f.keys ?? null, toBlob(f.embedding), this.ts(), by, id);
    if (f.meta) this.writeMeta(id, f.meta);
    this.ftsReplace(id, f.content, project, f.tags);
    this.ensureProject(project, this.mustGet(id).kind, by);
  }

  /**
   * B9: new search words and the vector made with them. Not a version and not an edit: no history, and updated_at stays
   * (statuses are ordered by it, and staleness and "what's new" read it).
   */
  setKeys(id: string, keys: string, embedding: Float32Array): Memory {
    this.db.transaction(() => {
      const m = this.mustGet(id);
      this.db.prepare('UPDATE memories SET keys = ?, embedding = ? WHERE id = ?').run(keys, toBlob(embedding), id);
      if (!m.deletedAt) this.ftsReplace(id, m.content, m.project, m.tags);
    })();
    return this.mustGet(id);
  }

  /**
   * `movedTo`: "<page> › <section>" when the fact is retired because it moved onto a page (see MOVED_PREFIX); `undone`: the
   * fact goes because an Undo took back the save that made it. Neither is the owner forgetting it (deleted_by is not
   * 'owner'); the history still records `by`. A name that starts with MOVED_PREFIX is never read as a moved marker.
   */
  softDelete(id: string, by: string, how: { movedTo?: string; undone?: boolean } = {}): void {
    const marker = how.movedTo !== undefined ? `${MOVED_PREFIX}${how.movedTo}` : how.undone ? UNDONE_MARK : by.startsWith(MOVED_PREFIX) ? `client:${by}` : by;
    this.db.transaction(() => {
      const prev = this.mustGet(id);
      this.writeHistory(prev, 'delete', by);
      this.db.prepare('UPDATE memories SET deleted_at = ?, deleted_by = ? WHERE id = ?').run(this.ts(), marker, id);
      this.ftsRemove(id);
    })();
  }

  restore(historyId: number, by: string, embedding: Float32Array | null): Memory {
    const h = this.db.prepare('SELECT * FROM memory_history WHERE id = ?').get(historyId) as HistoryRow | undefined;
    if (!h) throw new Error(`history entry not found: ${historyId}`);
    this.db.transaction(() => {
      const cur = this.mustGet(h.memory_id);
      // A memory restored under a name that has since become an alias goes back into the real project.
      if (h.action === 'delete') {
        const project = this.real(cur.project);
        this.writeHistory(cur, 'restore', by);
        // updated_at stays, as for a move: the text did not change, and an old status brought back must not become
        // the project's latest word (statuses are ordered by it). The restore is in history, with its time.
        this.db.prepare('UPDATE memories SET deleted_at = NULL, deleted_by = NULL, project = ? WHERE id = ?')
          .run(project, cur.id);
        this.ftsReplace(cur.id, cur.content, project, cur.tags);
        this.ensureProject(project, cur.kind, by);
      } else {
        if (!embedding) throw new Error('embedding required to restore a previous version');
        this.writeHistory(cur, 'restore', by);
        this.applyContent(cur.id, { content: h.content, project: h.project, tags: JSON.parse(h.tags) as string[], embedding, meta: metaOf(toHistory(h)) }, by);
      }
    })();
    return this.mustGet(h.memory_id);
  }

  historyEntry(id: number): HistoryEntry | undefined {
    const r = this.db.prepare('SELECT * FROM memory_history WHERE id = ?').get(id) as HistoryRow | undefined;
    return r && toHistory(r);
  }

  history(memoryId: string): HistoryEntry[] {
    const rows = this.db.prepare('SELECT * FROM memory_history WHERE memory_id = ? ORDER BY id DESC').all(memoryId) as HistoryRow[];
    return rows.map(toHistory);
  }

  /** Current statuses only, with the same tie order as list(). */
  currentStatuses(project: string, limit = -1): Memory[] {
    const rows = this.db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories m
      WHERE m.project = ? AND m.deleted_at IS NULL AND ${STATUS_SQL} AND NOT ${replacedSql('m')}
      ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ?`).all(project, limit) as MemoryRow[];
    return rows.map(toMemory);
  }

  /** Replaced facts are left out unless `replaced` says otherwise. */
  list(f: { kind?: Kind; project?: string; includeDeleted?: boolean; limit?: number; offset?: number; replaced?: ReplacedFilter }): Memory[] {
    const fs = filterSql(f, 'm');
    const sql = `SELECT ${MEMORY_COLUMNS} FROM memories m WHERE 1=1${f.includeDeleted ? '' : ' AND m.deleted_at IS NULL'}${fs.sql}
      ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ? OFFSET ?`;
    const rows = this.db.prepare(sql).all(...fs.params, f.limit ?? -1, f.offset ?? 0) as MemoryRow[];
    return rows.map(toMemory);
  }

  /** When the first memory was saved (deleted ones count: the brain is that old), or null for an empty brain. */
  firstCreatedAt(): string | null {
    return (this.db.prepare('SELECT MIN(created_at) AS at FROM memories').get() as { at: string | null }).at;
  }

  /** Current facts only, without loading their bodies or embeddings. */
  countCurrent(f: { kind?: Kind; project?: string } = {}): number {
    const fs = filterSql(f, 'm');
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM memories m WHERE m.deleted_at IS NULL${fs.sql}`)
      .get(...fs.params) as { n: number }).n;
  }

  /** The real project name for an alias, or undefined when the name is not an alias. */
  aliasTarget(alias: string): string | undefined {
    return (this.db.prepare('SELECT project FROM project_aliases WHERE alias = ?').get(alias) as { project: string } | undefined)?.project;
  }

  /** Records `alias` as another name of `project`; aliases that pointed at `alias` now point at `project` too. */
  addAlias(alias: string, project: string, by: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM project_aliases WHERE alias = ?').run(project);
      this.db.prepare('UPDATE project_aliases SET project = ? WHERE project = ?').run(project, alias);
      this.db.prepare('INSERT OR REPLACE INTO project_aliases(alias, project, added_at, added_by) VALUES (?, ?, ?, ?)').run(alias, project, this.ts(), by);
      this.mergeProjectRow(alias, project);
    })();
  }

  removeAlias(alias: string): boolean {
    return this.db.transaction(() => {
      const removed = this.db.prepare('DELETE FROM project_aliases WHERE alias = ?').run(alias).changes > 0;
      // Memories still filed under the old name make it a project of its own again.
      if (removed && this.list({ project: alias, replaced: 'include' }).some((m) => m.kind !== 'profile')) this.ensureProject(alias, 'decision', 'owner');
      return removed;
    })();
  }

  aliases(): { alias: string; project: string }[] {
    return this.db.prepare('SELECT alias, project FROM project_aliases ORDER BY alias').all() as { alias: string; project: string }[];
  }

  /** Every project in the registry, with the folder it lives in on the Mac (null when none is set). */
  /** Every project nickname with its project (projects.nicknames, B4). */
  nicknames(): { nickname: string; project: string }[] {
    return (this.db.prepare('SELECT j.value AS nickname, p.name AS project FROM projects p, json_each(p.nicknames) j').all() as { nickname: string; project: string }[]);
  }

  registryProjects(): { name: string; folder: string | null }[] {
    return this.db.prepare('SELECT name, folder FROM projects ORDER BY name').all() as { name: string; folder: string | null }[];
  }

  /**
   * `withoutProfile` leaves profile memories out of the counts (and projects that have only those). Replaced facts are
   * not counted (a project holding only those is left out) unless `replaced` says otherwise.
   */
  listProjects(opts: { withoutProfile?: boolean; replaced?: ReplacedFilter } = {}): { project: string; count: number }[] {
    const fs = filterSql({ replaced: opts.replaced }, 'm');
    return this.db.prepare(
      `SELECT m.project AS project, COUNT(*) AS count FROM memories m WHERE m.deleted_at IS NULL AND m.project IS NOT NULL${opts.withoutProfile ? " AND m.kind != 'profile'" : ''}${fs.sql}
       GROUP BY m.project ORDER BY m.project`,
    ).all(...fs.params) as { project: string; count: number }[];
  }

  /** Current, live decisions and summaries filed under exactly these names, or under no project when `projects` is null. */
  currentDecisionsAndStatuses(projects: string[] | null): Memory[] {
    const where = projects === null ? 'm.project IS NULL' : projects.length === 0 ? '0' : `m.project IN (${projects.map(() => '?').join(', ')})`;
    const rows = this.db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.deleted_at IS NULL AND m.kind IN ('decision', 'summary') AND ${where}
      AND NOT ${replacedSql('m')}`).all(...(projects ?? [])) as MemoryRow[];
    return rows.map(toMemory);
  }

  /**
   * Current decisions of these projects (live, kind decision, not replaced) saved after `since` or with a history row
   * after it: the candidates for a page's "newer decisions" (round 2 section 13). Tags are left to the caller.
   */
  decisionsTouchedAfter(projects: string[], since: string): Memory[] {
    if (projects.length === 0) return [];
    const rows = this.db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.kind = 'decision' AND m.deleted_at IS NULL
      AND m.project IN (SELECT value FROM json_each(?)) AND NOT ${replacedSql('m')}
      AND (m.created_at > ? OR EXISTS (SELECT 1 FROM memory_history h WHERE h.memory_id = m.id AND h.changed_at > ?))
      ORDER BY m.created_at, m.rowid`).all(JSON.stringify(projects), since, since) as MemoryRow[];
    return rows.map(toMemory);
  }

  /** The database's schema version (for reports). */
  schemaVersion(): number {
    return (this.db.prepare('SELECT version FROM schema_version').get() as { version: number }).version;
  }

  /** These memories, deleted ones included, by id (one query). */
  getMany(ids: readonly string[]): Map<string, Memory> {
    if (ids.length === 0) return new Map();
    const rows = this.db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as MemoryRow[];
    return new Map(rows.map((r) => [r.id, toMemory(r)]));
  }

  /** Which of these ids a search with this filter may return: not deleted, and by the same SQL as the search's own. */
  matching(ids: readonly string[], f: Filter): Set<string> {
    const fs = filterSql(f, 'm');
    const rows = this.db.prepare(`SELECT m.id AS id FROM memories m WHERE m.deleted_at IS NULL AND m.id IN (SELECT value FROM json_each(?))${fs.sql}`)
      .all(JSON.stringify(ids), ...fs.params) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  /** These memories' history rows after `since`, oldest first. */
  historyAfter(ids: string[], since: string): HistoryEntry[] {
    if (ids.length === 0) return [];
    const rows = this.db.prepare(`SELECT * FROM memory_history WHERE memory_id IN (SELECT value FROM json_each(?)) AND changed_at > ?
      ORDER BY changed_at, id`).all(JSON.stringify(ids), since) as HistoryRow[];
    return rows.map(toHistory);
  }

  /**
   * B10: the live facts that can be dated in a range: saved within a day of it (the owner's day may differ from UTC's),
   * or holding a written date. Only the columns factDates reads, no embeddings and no order: this runs on every time
   * question.
   */
  datedCandidates(range: { from: string; to: string }): { id: string; createdAt: string; content: string; keys: string }[] {
    const day = 86_400_000;
    const from = new Date(Date.parse(`${range.from}T00:00:00Z`) - day).toISOString();
    const to = new Date(Date.parse(`${range.to}T00:00:00Z`) + 2 * day).toISOString();
    const dated = "'*[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'";
    return (this.db.prepare(`SELECT id, created_at, content, keys FROM memories WHERE deleted_at IS NULL
      AND ((created_at >= ? AND created_at < ?) OR content GLOB ${dated} OR keys GLOB ${dated})`)
      .all(from, to) as { id: string; created_at: string; content: string; keys: string }[])
      .map((r) => ({ id: r.id, createdAt: r.created_at, content: r.content, keys: r.keys }));
  }

  /**
   * The live, not replaced facts dated from `from` through `to` (YYYY-MM-DD, inclusive), earliest date first, then by id.
   * Only the columns a coming-up row needs: no embeddings. `project` limits it to one project.
   */
  datedBetween(from: string, to: string, project?: string): { id: string; kind: Kind; content: string; project: string | null; validUntil: string }[] {
    const fs = filterSql({ project }, 'm');
    return (this.db.prepare(`SELECT m.id, m.kind, m.content, m.project, m.valid_until FROM memories m WHERE m.deleted_at IS NULL
      AND m.valid_until BETWEEN ? AND ?${fs.sql} ORDER BY m.valid_until, m.id`)
      .all(from, to, ...fs.params) as { id: string; kind: Kind; content: string; project: string | null; valid_until: string }[])
      .map((r) => ({ id: r.id, kind: r.kind, content: r.content, project: r.project, validUntil: r.valid_until }));
  }

  /** The embeddings of these live memories only, by id. */
  embeddingsOf(ids: string[]): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = this.db.prepare(`SELECT id, embedding FROM memories WHERE deleted_at IS NULL AND id IN (${chunk.map(() => '?').join(', ')})`)
        .all(...chunk) as { id: string; embedding: Buffer }[];
      for (const r of rows) out.set(r.id, embeddingFromBlob(r.embedding));
    }
    return out;
  }

  /** `replaced` on each row is true only for a replaced fact, asked for with 'include' or 'only'. */
  activeEmbeddings(f: Filter): { id: string; embedding: Float32Array; replaced: boolean }[] {
    const fs = filterSql(f, 'm');
    const flag = (f.replaced ?? 'hide') === 'hide' ? '0' : replacedSql('m');
    const rows = this.db.prepare(`SELECT m.id AS id, m.embedding AS embedding, ${flag} AS replaced FROM memories m WHERE m.deleted_at IS NULL${fs.sql}`)
      .all(...fs.params) as { id: string; embedding: Buffer; replaced: number }[];
    return rows.map((r) => ({ id: r.id, embedding: embeddingFromBlob(r.embedding), replaced: r.replaced === 1 }));
  }

  /**
   * Forgetting that sticks (§17a): the embeddings of facts deleted on purpose, by the owner or through a deletion the
   * owner approved (recorded under the assistant's name). An assistant's own forget is cleanup and doesn't count.
   */
  deletedEmbeddings(): { id: string; embedding: Float32Array }[] {
    const rows = this.db.prepare(`SELECT m.id AS id, m.embedding AS embedding FROM memories m WHERE m.deleted_at IS NOT NULL
      AND (m.deleted_by = ? OR EXISTS (SELECT 1 FROM profile_suggestions s WHERE s.memory_id = m.id AND s.action = 'delete' AND s.status = 'approved'))`)
      .all(OWNER_LABEL) as { id: string; embedding: Buffer }[];
    return rows.map((r) => ({ id: r.id, embedding: embeddingFromBlob(r.embedding) }));
  }

  ftsSearch(ftsQuery: string, f: Filter, limit: number): string[] {
    const fs = filterSql(f, 'm');
    const rows = this.db.prepare(
      `SELECT memories_fts.memory_id AS id FROM memories_fts JOIN memories m ON m.id = memories_fts.memory_id
       WHERE memories_fts MATCH ? AND m.deleted_at IS NULL${fs.sql}
       ORDER BY bm25(memories_fts) LIMIT ?`,
    ).all(ftsQuery, ...fs.params, limit) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /**
   * "Still true": marks the memory as freshly reviewed, which keeps it off the stale list. Changes no content, so it
   * writes no history, and leaves updated_at alone: an old status confirmed as true must not become the latest word.
   */
  touch(id: string): void {
    this.db.prepare('UPDATE memories SET last_recalled_at = ? WHERE id = ? AND deleted_at IS NULL').run(this.ts(), id);
  }

  dismissPair(a: string, b: string): void {
    const [x, y] = a < b ? [a, b] : [b, a];
    this.db.prepare('INSERT OR IGNORE INTO dismissed_pairs(a, b) VALUES (?, ?)').run(x, y);
  }

  isDismissed(a: string, b: string): boolean {
    const [x, y] = a < b ? [a, b] : [b, a];
    return this.db.prepare('SELECT 1 FROM dismissed_pairs WHERE a = ? AND b = ?').get(x, y) !== undefined;
  }

  dismissProjects(a: string, b: string): void {
    const [x, y] = a < b ? [a, b] : [b, a];
    this.db.prepare('INSERT OR IGNORE INTO dismissed_projects(a, b) VALUES (?, ?)').run(x, y);
  }

  isProjectPairDismissed(a: string, b: string): boolean {
    const [x, y] = a < b ? [a, b] : [b, a];
    return this.db.prepare('SELECT 1 FROM dismissed_projects WHERE a = ? AND b = ?').get(x, y) !== undefined;
  }

  /**
   * Moves a project's active memories to another project name and returns how many moved. Each move is recorded
   * in history; updated_at stays, because the text did not change and statuses are ordered by it.
   */
  moveProject(from: string, to: string, by: string): number {
    return this.db.transaction(() => {
      // Replaced facts move with their project: they stay readable in its Replaced fold.
      const moving = this.list({ project: from, replaced: 'include' });
      const targetHeldNothing = this.list({ project: to, limit: 1, replaced: 'include' }).length === 0;
      for (const m of moving) {
        this.writeHistory(m, 'update', by);
        this.db.prepare('UPDATE memories SET project = ? WHERE id = ?').run(to, m.id);
        this.ftsReplace(m.id, m.content, to, m.tags);
      }
      if (moving.length > 0) this.mergeProjectRow(from, to, targetHeldNothing);
      this.ensureProject(moving.length > 0 ? to : null, 'decision', by);
      return moving.length;
    })();
  }

  /**
   * The latest changes, newest first: creations (from memories) and every edit, deletion and restore (from
   * memory_history). `content` is the memory's current text. A "Still true" confirmation is not an activity.
   */
  recentActivity(limit: number): ActivityRow[] {
    return this.db.prepare(
      `SELECT at, by, action, memoryId, content, kind FROM (
         SELECT m.created_at AS at, m.created_by AS by, 'created' AS action, m.id AS memoryId, m.content AS content, m.kind AS kind, 0 AS ord, m.rowid AS seq
           FROM memories m
         UNION ALL
         SELECT h.changed_at, h.changed_by,
                CASE h.action WHEN 'update' THEN 'updated' WHEN 'delete' THEN 'deleted' ELSE 'restored' END,
                h.memory_id, m.content, m.kind, 1, h.id
           FROM memory_history h JOIN memories m ON m.id = h.memory_id
         UNION ALL
         SELECT s.created_at, s.created_by, 'replaced', s.old_id, m.content, m.kind, 2, s.id
           FROM supersessions s JOIN memories m ON m.id = s.old_id
         UNION ALL
         SELECT s.undone_at, s.undone_by, 'brought back', s.old_id, m.content, m.kind, 2, s.id
           FROM supersessions s JOIN memories m ON m.id = s.old_id WHERE s.undone_at IS NOT NULL
       ) ORDER BY at DESC, ord DESC, seq DESC LIMIT ?`,
    ).all(limit) as ActivityRow[];
  }

  /**
   * recentActivity for one project (the desktop sheet's Lately): the same four kinds of change, each joined on the
   * memory's project, in the same order. One query, so a quiet project still shows its last changes.
   */
  projectActivity(project: string, limit: number): ActivityRow[] {
    return this.db.prepare(
      `SELECT at, by, action, memoryId, content, kind FROM (
         SELECT m.created_at AS at, m.created_by AS by, 'created' AS action, m.id AS memoryId, m.content AS content, m.kind AS kind, 0 AS ord, m.rowid AS seq
           FROM memories m WHERE m.project = ?
         UNION ALL
         SELECT h.changed_at, h.changed_by,
                CASE h.action WHEN 'update' THEN 'updated' WHEN 'delete' THEN 'deleted' ELSE 'restored' END,
                h.memory_id, m.content, m.kind, 1, h.id
           FROM memory_history h JOIN memories m ON m.id = h.memory_id WHERE m.project = ?
         UNION ALL
         SELECT s.created_at, s.created_by, 'replaced', s.old_id, m.content, m.kind, 2, s.id
           FROM supersessions s JOIN memories m ON m.id = s.old_id WHERE m.project = ?
         UNION ALL
         SELECT s.undone_at, s.undone_by, 'brought back', s.old_id, m.content, m.kind, 2, s.id
           FROM supersessions s JOIN memories m ON m.id = s.old_id WHERE s.undone_at IS NOT NULL AND m.project = ?
       ) ORDER BY at DESC, ord DESC, seq DESC LIMIT ?`,
    ).all(project, project, project, project, limit) as ActivityRow[];
  }

  /** Memories created in [start, end), deleted ones included, oldest first. */
  createdBetween(start: Date, end: Date): Memory[] {
    const rows = this.db.prepare('SELECT * FROM memories WHERE created_at >= ? AND created_at < ? ORDER BY created_at, rowid')
      .all(start.toISOString(), end.toISOString()) as MemoryRow[];
    return rows.map(toMemory);
  }

  /** Edits, deletions and restores in [start, end), oldest first. */
  historyBetween(start: Date, end: Date): HistoryEntry[] {
    const rows = this.db.prepare('SELECT * FROM memory_history WHERE changed_at >= ? AND changed_at < ? ORDER BY id')
      .all(start.toISOString(), end.toISOString()) as HistoryRow[];
    return rows.map(toHistory);
  }

  /** When each project got its first memory, deleted ones included. */
  projectsFirstSeen(): Map<string, string> {
    const rows = this.db.prepare('SELECT project, MIN(created_at) AS first FROM memories WHERE project IS NOT NULL GROUP BY project')
      .all() as { project: string; first: string }[];
    return new Map(rows.map((r) => [r.project, r.first]));
  }

  logToolCall(client: string, tool: string, call?: CallOutcome & { at: Date }): void {
    const best = call?.found?.best ?? null;
    this.db.prepare('INSERT INTO tool_calls(at, client, tool, result, code, ms, chars, facts, listed, best) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(call?.at.toISOString() ?? this.ts(), client, tool, call?.result ?? null, call?.code ?? null, call?.ms ?? null, call?.chars ?? null,
        call?.found?.facts ?? null, call?.found?.listed ?? null, best === null ? null : Math.round(best * 100) / 100);
  }

  /** When the first tool call was counted, or null before any. */
  firstToolCallAt(): string | null {
    return (this.db.prepare('SELECT MIN(at) AS at FROM tool_calls').get() as { at: string | null }).at;
  }

  toolCalls(start: Date, end: Date): { client: string; tool: string; count: number }[] {
    return this.db.prepare(
      'SELECT client, tool, COUNT(*) AS count FROM tool_calls WHERE at >= ? AND at < ? GROUP BY client, tool ORDER BY client, tool',
    ).all(start.toISOString(), end.toISOString()) as { client: string; tool: string; count: number }[];
  }

  /**
   * Changes whenever anything the tidy page's pair checks or the map depend on changes: memories added, edited, moved,
   * deleted or restored (count, latest update, latest history entry), and dismissed pairs. Not recalls: assistants
   * recall in nearly every session, and the pair checks cost seconds at a few thousand memories (see recallVersion).
   */
  memoryVersion(): string {
    const r = this.db.prepare(`SELECT (SELECT COUNT(*) FROM memories) AS n, (SELECT MAX(updated_at) FROM memories) AS u,
      (SELECT MAX(id) FROM memory_history) AS h,
      (SELECT COUNT(*) FROM dismissed_pairs) AS dp, (SELECT COUNT(*) FROM dismissed_projects) AS dj,
      (SELECT MAX(id) FROM supersessions) AS ss, (SELECT COUNT(*) FROM supersessions WHERE undone_at IS NOT NULL) AS su`).get() as Record<string, unknown>;
    return JSON.stringify(r);
  }

  /** Changes whenever a memory is recalled or confirmed "Still true": what the stale list depends on besides the memories. */
  recallVersion(): string {
    return String((this.db.prepare('SELECT MAX(last_recalled_at) AS r FROM memories').get() as { r: string | null }).r);
  }

  markRecalled(ids: string[]): void {
    const stmt = this.db.prepare('UPDATE memories SET last_recalled_at = ? WHERE id = ?');
    const t = this.ts();
    this.db.transaction(() => { for (const id of ids) stmt.run(t, id); })();
  }

  /** Kind, project and reason default to a profile change. */
  addSuggestion(s: Omit<Suggestion, 'tags' | 'id' | 'suggestedAt' | 'status' | 'kind' | 'project' | 'reason' | 'supersedes' | 'deletedMatch' | 'keys' | 'validUntil' | 'source' | 'sourceNote' | 'sourceBy' | 'harvest' | 'similarId' | 'waitingSince' | 'resolvedAt' | 'resolvedBy' | 'resultMemoryId' | 'ownerTouched'> & Partial<Pick<Suggestion, 'kind' | 'project' | 'reason' | 'supersedes' | 'deletedMatch' | 'keys' | 'validUntil' | 'source' | 'sourceNote' | 'sourceBy' | 'harvest' | 'similarId'>> & {
    /** The embedding of the text, kept on a held profile addition (the vector the save already made). */
    vector?: Float32Array;
    /** null (an update only): the tags were left out, so approval keeps the fact's own as they are then. */
    tags: string[] | null;
  }): Suggestion {
    const id = randomUUID();
    const at = this.ts();
    this.db.prepare(
      'INSERT INTO profile_suggestions(id, action, memory_id, content, tags, kind, project, reason, suggested_at, waiting_since, suggested_by, supersedes, deleted_match, keys, valid_until, source, source_note, source_by, harvest_batch, harvest_label, similar_id, vector) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, s.action, s.memoryId, s.content, JSON.stringify(s.tags), s.kind ?? 'profile', s.project ?? null, s.reason ?? null, at, at, s.suggestedBy, JSON.stringify(s.supersedes ?? []), s.deletedMatch ?? null, s.keys ?? null, s.validUntil ?? null, s.source ?? null, s.sourceNote ?? null, s.sourceBy ?? null, s.harvest?.batch ?? null, s.harvest?.label ?? null, s.similarId ?? null, s.vector ? toBlob(s.vector) : null);
    return this.getSuggestion(id)!;
  }

  /**
   * A held update that left the text or the tags out (stored as NULL / JSON null: it did not change them) reads with
   * the fact's own as they are now, so what the Inbox card shows and what approval saves is one thing, and the owner's
   * edit made while it waited is never put back. Text or tags it did change are the row's own.
   */
  private resolveHeld(r: SuggestionRow): Suggestion {
    const s = toSuggestion(r);
    if (s.action !== 'update' || !s.memoryId) return s;
    const target = this.get(s.memoryId);
    if (!target) return s;
    return { ...s, content: s.content ?? target.content, tags: r.tags === 'null' ? target.tags : s.tags };
  }

  listSuggestions(status: Suggestion['status']): Suggestion[] {
    const rows = this.db.prepare('SELECT * FROM profile_suggestions WHERE status = ? ORDER BY suggested_at, rowid')
      .all(status) as SuggestionRow[];
    return rows.map((r) => this.resolveHeld(r));
  }

  getSuggestion(id: string): Suggestion | undefined {
    const r = this.db.prepare('SELECT * FROM profile_suggestions WHERE id = ?').get(id) as SuggestionRow | undefined;
    return r && this.resolveHeld(r);
  }

  /** Undo or bring back: a suggestion just answered waits again, its settle clock starts again, and it never applies by itself (the owner touched it). */
  reopenSuggestion(id: string): void {
    this.db.prepare("UPDATE profile_suggestions SET status = 'pending', resolved_at = NULL, resolved_by = 'owner', result_memory_id = NULL, waiting_since = ?, owner_touched = 1 WHERE id = ?").run(this.ts(), id);
  }

  /** `resultMemoryId`: the fact an approval made or changed. */
  resolveSuggestion(id: string, status: 'approved' | 'rejected', by: 'owner' | 'timer' = 'owner', resultMemoryId?: string): void {
    this.db.prepare('UPDATE profile_suggestions SET status = ?, resolved_at = ?, resolved_by = ?, result_memory_id = ?, owner_touched = CASE WHEN ? = 1 THEN 1 ELSE owner_touched END WHERE id = ?').run(status, this.ts(), by, resultMemoryId ?? null, by === 'owner' ? 1 : 0, id);
  }

  /** The owner confirms what the timer settled: it then counts as the owner's own answer. */
  confirmSettled(id: string): void {
    this.db.prepare("UPDATE profile_suggestions SET resolved_by = 'owner', owner_touched = 1 WHERE id = ? AND resolved_by = 'timer'").run(id);
  }

  /** The timer's answers that are still unconfirmed profile entries: a live fact it added that the owner has not kept or changed the text of. */
  private static readonly UNCONFIRMED_SQL = `s.resolved_by = 'timer' AND s.status = 'approved' AND s.action = 'add' AND s.kind = 'profile'
    AND EXISTS (SELECT 1 FROM memories m WHERE m.id = s.result_memory_id AND m.kind = 'profile' AND m.deleted_at IS NULL)`;

  /** What the timer answered since `sinceIso`, newest first; an unconfirmed profile entry it added stays listed however old. */
  listSettledByTimer(sinceIso: string): Suggestion[] {
    const rows = this.db.prepare(`SELECT * FROM profile_suggestions s WHERE s.resolved_by = 'timer' AND s.status != 'pending' AND (s.resolved_at >= ? OR (${MemoryStore.UNCONFIRMED_SQL})) ORDER BY s.resolved_at DESC, s.rowid DESC`)
      .all(sinceIso) as SuggestionRow[];
    return rows.map((r) => this.resolveHeld(r));
  }

  /** Live profile facts the timer added that the owner has not kept or edited (Keep, an owner edit, an undo or a deletion ends it). */
  unconfirmedProfileIds(): Set<string> {
    const rows = this.db.prepare(`SELECT s.result_memory_id id FROM profile_suggestions s WHERE ${MemoryStore.UNCONFIRMED_SQL}`).all() as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  /** The timer's own answer to a waiting suggestion: only when it still waits. Whether a row changed. */
  resolveByTimerIfPending(id: string, status: 'approved' | 'rejected'): boolean {
    return this.db.prepare("UPDATE profile_suggestions SET status = ?, resolved_at = ?, resolved_by = 'timer' WHERE id = ? AND status = 'pending'").run(status, this.ts(), id).changes > 0;
  }

  /** How many additions the timer made since `sinceIso`. */
  countTimerAdds(sinceIso: string): number {
    return (this.db.prepare("SELECT COUNT(*) n FROM profile_suggestions WHERE resolved_by = 'timer' AND status = 'approved' AND action = 'add' AND resolved_at > ?").get(sinceIso) as { n: number }).n;
  }

  /**
   * Every profile addition the owner said no to since `sinceIso`, newest first: rejected by the owner, or rejected by the
   * timer after the owner had approved and undone it or brought it back (owner_touched). With the vector it was held with, when it has one.
   */
  refusedAdds(sinceIso: string): { id: string; content: string; vector: Float32Array | null }[] {
    const rows = this.db.prepare("SELECT id, content, vector FROM profile_suggestions WHERE action = 'add' AND kind = 'profile' AND status = 'rejected' AND (resolved_by = 'owner' OR owner_touched = 1) AND content IS NOT NULL AND resolved_at >= ? ORDER BY resolved_at DESC, rowid DESC")
      .all(sinceIso) as { id: string; content: string; vector: Buffer | null }[];
    return rows.map((r) => ({ id: r.id, content: r.content, vector: r.vector ? embeddingFromBlob(r.vector) : null }));
  }

  /** The vector a suggestion was held with, or null. */
  suggestionVector(id: string): Float32Array | null {
    const r = this.db.prepare('SELECT vector FROM profile_suggestions WHERE id = ?').get(id) as { vector: Buffer | null } | undefined;
    return r?.vector ? embeddingFromBlob(r.vector) : null;
  }

  setSuggestionVector(id: string, v: Float32Array): void {
    this.db.prepare('UPDATE profile_suggestions SET vector = ? WHERE id = ?').run(toBlob(v), id);
  }

  /** For tests: a row as it was before the vector column. */
  clearSuggestionVector(id: string): void {
    this.db.prepare('UPDATE profile_suggestions SET vector = NULL WHERE id = ?').run(id);
  }

  /** The owner changed the text of a profile entry the timer added: that is their confirmation (as Keep). Whether one was confirmed. */
  confirmResultOf(memoryId: string): boolean {
    return this.db.prepare("UPDATE profile_suggestions SET resolved_by = 'owner', owner_touched = 1 WHERE result_memory_id = ? AND resolved_by = 'timer' AND status = 'approved'").run(memoryId).changes > 0;
  }

  /** Every waiting suggestion starts its settle clock again (the owner turned self-settling back on). */
  restartWaitingClocks(): void {
    this.db.prepare("UPDATE profile_suggestions SET waiting_since = ? WHERE status = 'pending'").run(this.ts());
  }
}
