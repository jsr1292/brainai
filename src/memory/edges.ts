import { randomUUID } from 'node:crypto';
import type { Clock } from '../clock.js';
import type { DB } from '../db.js';
import { isCurrentFactSql } from '../graph/current.js';
import { filterSql } from './store.js';
import type { Supersession, SupersessionStore } from './supersessions.js';
import { actorLabel, OWNER_LABEL, type Actor } from './types.js';

/**
 * Typed relationships between two facts. Replacing a fact is not one of them (supersessions.ts) and neither is being
 * filed under a project (memories.project): both keep their one source of truth.
 */
export const RELATIONS = ['part_of', 'same_as', 'blocks', 'relates_to', 'reuses'] as const;
export type Relation = (typeof RELATIONS)[number];
/** Relations that say the same thing read either way, so the reverse pair is the same relationship. */
export const SYMMETRIC: ReadonlySet<Relation> = new Set<Relation>(['same_as', 'relates_to']);

/** A note says in a few words how two facts are related. */
export const MAX_NOTE = 300;
export const DEFAULT_HOPS = 2;
export const MAX_HOPS = 5;
export const DEFAULT_REACH = 50;
export const MAX_REACH = 200;

export interface Edge {
  id: string; srcId: string; relation: Relation; dstId: string; note: string | null;
  createdAt: string; createdBy: string; undoneAt: string | null; undoneBy: string | null;
}
interface Row {
  id: string; src_id: string; relation: Relation; dst_id: string; note: string | null;
  created_at: string; created_by: string; undone_at: string | null; undone_by: string | null;
}

/** What a link says: edges with the same key are one link (either way round for a symmetric relation). */
const linkKey = ({ srcId, relation, dstId }: Pick<Edge, 'srcId' | 'relation' | 'dstId'>): string =>
  [relation, ...(SYMMETRIC.has(relation) ? [srcId, dstId].sort() : [srcId, dstId])].join(' ');

/** A fact reached from the start: the fewest steps to it, and one such way there, the start's edge first. */
export interface Reached { id: string; hop: number; relation: Relation; path: Edge[] }

export interface TraverseOptions {
  maxHops?: number; relations?: readonly Relation[]; limit?: number;
  /** A read-only connection's projects, as in Filter.projects: nothing outside them, never a profile fact. */
  projects?: string[];
}

export class EdgeError extends Error {
  constructor(public code: 'not_found' | 'invalid', message: string) {
    super(message);
    this.name = 'EdgeError';
  }
}

function checkRelation(relation: Relation): void {
  if (!RELATIONS.includes(relation)) throw new EdgeError('invalid', `Unknown relation ${JSON.stringify(relation)}: use one of ${RELATIONS.join(', ')}.`);
}

const clamp = (n: number | undefined, fallback: number, max: number): number => Math.min(Math.max(Math.trunc(n ?? fallback) || fallback, 1), max);

/**
 * The edges table. An edge is live while undone_at is NULL, and it follows a fact to the one that replaced it: every
 * Edge given here has its ends at the facts that stand there now, worked out from supersessions on each read. The row
 * keeps the ids it was made with, so undoing a replacement puts the link back by itself (putBack is for one taken off
 * meanwhile). Reads only ever give edges between two current facts; the rows of a deleted one stay, and count again if
 * it comes back. Nothing here touches memories.
 */
export class EdgeStore {
  constructor(private db: DB, private now: Clock, private supersessions: SupersessionStore) {}

  /**
   * Links two current facts. The same live edge (either way round for a symmetric relation) is returned as it is. One
   * made for a fact they replaced would leave with it if that is undone, so these two get a row of their own beside it,
   * and the two read as one (see links).
   */
  add(input: { srcId: string; relation: Relation; dstId: string; note?: string | null }, actor: Actor): Edge {
    const { srcId, relation, dstId } = input;
    return this.db.transaction(() => {
      const have = this.find(srcId, relation, dstId);
      if (have && this.madeFor(srcId, relation, dstId)) return have;
      this.db.prepare('INSERT INTO edges(id, src_id, relation, dst_id, note, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), srcId, relation, dstId, input.note ?? null, this.now().toISOString(), actorLabel(actor));
      return this.find(srcId, relation, dstId)!;
    }).immediate();
  }

  /**
   * The checks add() makes, writing nothing: a known relation and two different facts, both current. Gives the live edge
   * that already says this (either way round for a symmetric relation), if there is one.
   */
  find(srcId: string, relation: Relation, dstId: string): Edge | undefined {
    checkRelation(relation);
    if (srcId === dstId) throw new EdgeError('invalid', 'A fact cannot be linked to itself: give two different ids.');
    this.checkCurrent(srcId);
    this.checkCurrent(dstId);
    const key = linkKey({ srcId, relation, dstId });
    return this.links([srcId], [relation]).find((e) => linkKey(e) === key);
  }

  /**
   * Sets undone_at and undone_by on a live edge, and on the others that say the same (see links): they read as one. The
   * owner's word also covers those an assistant took off before, so putBack leaves them off too. It counts on an edge
   * that is off already (Remove, on a page opened before an assistant took it off), but not on one made again since.
   * `alone`: on this row only, so the link stays when another one says it.
   */
  undo(id: string, actor: Actor, { alone = false } = {}): void {
    const edge = this.get(id);
    const owner = actor.type === 'owner';
    if (!edge || (edge.undoneAt !== null && !owner)) return;
    const same = alone ? [] : this.touching([edge.srcId], [edge.relation], owner)
      .filter((e) => linkKey(e) === linkKey(edge) && (edge.undoneAt === null || e.undoneAt !== null)).map((e) => e.id);
    this.db.prepare('UPDATE edges SET undone_at = COALESCE(undone_at, ?), undone_by = ? WHERE id IN (SELECT value FROM json_each(?))')
      .run(this.now().toISOString(), actorLabel(actor), JSON.stringify([id, ...same]));
  }

  /**
   * For a replacement that is being undone: the links an assistant took off the newer fact since are the older one's
   * again. The reply to a save that replaces facts asks it to drop those that no longer hold, and that says nothing
   * about the older fact. What the owner took off stays off. One taken off once the fact at its other end had been
   * replaced too may have been about that one: it stays off while that replacement stands, and comes back when it is
   * undone.
   */
  putBack({ oldId, createdAt }: Pick<Supersession, 'oldId' | 'createdAt'>): void {
    const facts = this.supersessions.leadingTo([oldId]);
    const made = JSON.stringify(facts);
    const off = this.db.prepare(`SELECT * FROM edges WHERE (src_id IN (SELECT value FROM json_each(?)) OR dst_id IN (SELECT value FROM json_each(?)))
      AND undone_at > ? AND undone_by != ?`).all(made, made, createdAt, OWNER_LABEL) as Row[];
    const back = off.filter((r) => !this.supersessions.path(facts.includes(r.src_id) ? r.dst_id : r.src_id)
      .some((s) => s.createdAt > createdAt && s.createdAt < r.undone_at!));
    // A replaced fact gets no new links, so no live row can name the same two; OR IGNORE, for an Undo must not fail on it.
    this.db.prepare('UPDATE OR IGNORE edges SET undone_at = NULL, undone_by = NULL WHERE id IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(back.map((r) => r.id)));
  }

  /** One edge, undone or not, whatever became of its facts. */
  get(id: string): Edge | undefined {
    return this.edges(this.db.prepare('SELECT * FROM edges WHERE id = ?').all(id) as Row[])[0];
  }

  /** Live edges out of this fact, oldest first. */
  from(id: string): Edge[] {
    return this.at(id).filter((e) => e.srcId === id);
  }

  /** Live edges into this fact, oldest first. */
  to(id: string): Edge[] {
    return this.at(id).filter((e) => e.dstId === id);
  }

  /** How many links this fact has only through these it replaced: not one made for it, or for a fact it replaced before. */
  broughtBy(replaced: readonly string[], id: string): number {
    const brought = new Set(this.supersessions.leadingTo(replaced));
    const had = new Set(this.made(this.supersessions.leadingTo([id]).filter((x) => !brought.has(x))).map(linkKey));
    return this.at(id).filter((e) => !had.has(linkKey(e))).length;
  }

  /**
   * The current facts within `maxHops` steps of this one, nearest first, following edges either way. It never passes
   * through a fact it would not return (deleted, outside `projects`), and gives nothing from such a start or from a
   * replaced one.
   */
  traverse(id: string, opts: TraverseOptions = {}): Reached[] {
    for (const r of opts.relations ?? []) checkRelation(r);
    const maxHops = clamp(opts.maxHops, DEFAULT_HOPS, MAX_HOPS);
    const limit = clamp(opts.limit, DEFAULT_REACH, MAX_REACH);
    const found: Reached[] = [];
    const paths = new Map<string, Edge[]>([[id, []]]);
    let nearer = this.visible([id], opts.projects);
    // A few queries per step, whatever the number of facts or links, and none past the limit.
    for (let hop = 1; hop <= maxHops && nearer.length > 0 && found.length < limit; hop++) {
      // One way to each: its oldest edge from a fact one hop nearer.
      const ways = new Map<string, Edge[]>();
      for (const edge of this.links(nearer, opts.relations)) {
        const [via, there] = paths.has(edge.srcId) ? [edge.srcId, edge.dstId] : [edge.dstId, edge.srcId];
        if (!paths.has(there) && !ways.has(there)) ways.set(there, [...paths.get(via)!, edge]);
      }
      nearer = this.visible([...ways.keys()], opts.projects).slice(0, limit - found.length);
      for (const there of nearer) {
        const path = ways.get(there)!;
        paths.set(there, path);
        found.push({ id: there, hop, relation: path.at(-1)!.relation, path });
      }
    }
    return found;
  }

  /** The live edges at this fact, either way, oldest first: none unless it is current, and only those whose other end is too. */
  private at(id: string): Edge[] {
    const links = this.links([id]);
    const current = new Set(this.visible(links.flatMap((e) => [e.srcId, e.dstId])));
    return links.filter((e) => current.has(e.srcId) && current.has(e.dstId));
  }

  /**
   * `touching`, each link once. Two facts with the same link can both be replaced by one (a merge): their rows then say
   * the same, and the oldest stands for them, or the oldest with a note.
   */
  private links(ids: readonly string[], relations?: readonly Relation[]): Edge[] {
    const links = new Map<string, Edge>();
    for (const edge of this.touching(ids, relations)) {
      const key = linkKey(edge);
      const have = links.get(key);
      if (!have || (have.note === null && edge.note !== null)) links.set(key, edge);
    }
    return [...links.values()];
  }

  /**
   * The live edges made for any of these facts or for one they replaced, oldest first (`off`: those taken back too).
   * Not one that would now join a fact to itself (one end replaced the other, or one fact replaced both). Whether the
   * ends are current is not checked.
   */
  private touching(ids: readonly string[], relations?: readonly Relation[], off = false): Edge[] {
    return this.made(this.supersessions.leadingTo(ids), relations, off);
  }

  /** `touching`, only those made for these very facts. */
  private made(ids: readonly string[], relations?: readonly Relation[], off = false): Edge[] {
    const made = JSON.stringify(ids);
    const rel = relations === undefined ? '' : ' AND relation IN (SELECT value FROM json_each(?))';
    return this.edges(this.db.prepare(`SELECT * FROM edges WHERE (src_id IN (SELECT value FROM json_each(?)) OR dst_id IN (SELECT value FROM json_each(?)))
      ${off ? '' : 'AND undone_at IS NULL'}${rel} ORDER BY created_at, rowid`)
      .all(made, made, ...(relations === undefined ? [] : [JSON.stringify(relations)])) as Row[]).filter((e) => e.srcId !== e.dstId);
  }

  /** Whether a live row names these very two facts, not ones they replaced (either way round for a symmetric relation). */
  private madeFor(srcId: string, relation: Relation, dstId: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM edges WHERE src_id = ? AND relation = ? AND dst_id = ? AND undone_at IS NULL');
    return row.get(srcId, relation, dstId) !== undefined || (SYMMETRIC.has(relation) && row.get(dstId, relation, srcId) !== undefined);
  }

  /** Rows as edges, with their ends at the facts that stand there now. */
  private edges(rows: Row[]): Edge[] {
    const ends = this.supersessions.chainEnds(rows.flatMap((r) => [r.src_id, r.dst_id]));
    return rows.map((r) => ({
      id: r.id, srcId: ends.get(r.src_id)!, relation: r.relation, dstId: ends.get(r.dst_id)!, note: r.note,
      createdAt: r.created_at, createdBy: r.created_by, undoneAt: r.undone_at, undoneBy: r.undone_by,
    }));
  }

  /** Those of these facts a reader may be given, oldest first: current and, for a read-only connection, in its projects. */
  private visible(ids: readonly string[], projects?: string[]): string[] {
    const scope = filterSql({ projects, replaced: 'include' }, 'm');
    return this.db.prepare(`SELECT m.id FROM memories m WHERE m.id IN (SELECT value FROM json_each(?)) AND ${isCurrentFactSql('m')}${scope.sql} ORDER BY m.rowid`)
      .pluck().all(JSON.stringify(ids), ...scope.params) as string[];
  }

  private checkCurrent(id: string): void {
    if (this.visible([id]).length > 0) return;
    if (this.db.prepare('SELECT 1 FROM memories WHERE id = ? AND deleted_at IS NULL').get(id)) {
      throw new EdgeError('invalid', `${id} was already replaced by a newer fact: link that one.`);
    }
    throw new EdgeError('not_found', `No memory with id ${id}`);
  }
}
