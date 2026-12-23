import { randomUUID } from 'node:crypto';
import type { Clock } from '../clock.js';
import type { DB } from '../db.js';
import { SYMMETRIC, type Relation } from './edges.js';
import type { SupersessionStore } from './supersessions.js';

/**
 * Links an assistant suggests instead of making: each waits for the owner, with no timer. Like an edge (edges.ts), a
 * suggestion follows a fact to the one that replaced it: srcId and dstId are the facts that stand there now, and the row
 * keeps the ids it was made with. Nothing here makes an edge or touches memories (MemoryService.approveEdgeSuggestion
 * does the linking).
 */
export interface EdgeSuggestion {
  id: string; srcId: string; relation: Relation; dstId: string; note: string | null;
  /** Why the assistant proposes it, for the owner. */
  reason: string;
  proposedBy: string; proposedAt: string;
  status: 'pending' | 'approved' | 'rejected'; decidedAt: string | null; decidedBy: string | null;
  /** The edge an approval made, for Undo; null when the two were linked this way already. */
  result: { edgeId: string } | null;
}
interface Row {
  id: string; src_id: string; relation: Relation; dst_id: string; note: string | null; reason: string;
  proposed_by: string; proposed_at: string; status: EdgeSuggestion['status']; decided_at: string | null; decided_by: string | null;
  result: string | null;
}

export class EdgeSuggestionStore {
  constructor(private db: DB, private now: Clock, private supersessions: SupersessionStore) {}

  /** A new one, waiting. The caller checks the facts, the texts and what already stands (MemoryService.suggestLink). */
  add(input: { srcId: string; relation: Relation; dstId: string; note?: string | null; reason: string }, by: string): EdgeSuggestion {
    const id = randomUUID();
    this.db.prepare('INSERT INTO edge_suggestions(id, src_id, relation, dst_id, note, reason, proposed_by, proposed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.srcId, input.relation, input.dstId, input.note ?? null, input.reason, by, this.now().toISOString());
    return this.get(id)!;
  }

  get(id: string): EdgeSuggestion | undefined {
    return this.suggestions(this.db.prepare('SELECT * FROM edge_suggestions WHERE id = ?').all(id) as Row[])[0];
  }

  /** Waiting for the owner, oldest first. */
  pending(): EdgeSuggestion[] {
    return this.suggestions(this.db.prepare("SELECT * FROM edge_suggestions WHERE status = 'pending' ORDER BY proposed_at, rowid").all() as Row[]);
  }

  pendingCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM edge_suggestions WHERE status = 'pending'").get() as { n: number }).n;
  }

  /**
   * What stands in the way of suggesting this link between two current facts: one already waiting, else one the owner
   * rejected (either way round for a symmetric relation), made for these two or for facts they replaced. Approved ones
   * do not: the edge itself says whether the link is still there.
   */
  standing(srcId: string, relation: Relation, dstId: string): EdgeSuggestion | undefined {
    const src = JSON.stringify(this.supersessions.leadingTo([srcId]));
    const dst = JSON.stringify(this.supersessions.leadingTo([dstId]));
    const [otherSrc, otherDst] = SYMMETRIC.has(relation) ? [dst, src] : [src, dst];
    const pair = '(src_id IN (SELECT value FROM json_each(?)) AND dst_id IN (SELECT value FROM json_each(?)))';
    return this.suggestions(this.db.prepare(`SELECT * FROM edge_suggestions WHERE relation = ? AND status IN ('pending','rejected')
      AND (${pair} OR ${pair}) ORDER BY status = 'pending' DESC, rowid DESC LIMIT 1`)
      .all(relation, src, dst, otherSrc, otherDst) as Row[])[0];
  }

  /** Whether another one made for the very same two facts as this one waits (the table allows one). */
  twinWaits(id: string): boolean {
    return this.db.prepare(`SELECT 1 FROM edge_suggestions s JOIN edge_suggestions o USING (src_id, relation, dst_id)
      WHERE s.id = ? AND o.id != s.id AND o.status = 'pending'`).get(id) !== undefined;
  }

  /** Answers one (or, with 'pending', puts it back to waiting, which clears who decided and when). */
  setStatus(id: string, status: EdgeSuggestion['status'], result: EdgeSuggestion['result'], by: string): void {
    const waiting = status === 'pending';
    this.db.prepare('UPDATE edge_suggestions SET status = ?, decided_at = ?, decided_by = ?, result = ? WHERE id = ?')
      .run(status, waiting ? null : this.now().toISOString(), waiting ? null : by, result === null ? null : JSON.stringify(result), id);
  }

  private suggestions(rows: Row[]): EdgeSuggestion[] {
    const ends = this.supersessions.chainEnds(rows.flatMap((r) => [r.src_id, r.dst_id]));
    return rows.map((r) => ({
      id: r.id, srcId: ends.get(r.src_id)!, relation: r.relation, dstId: ends.get(r.dst_id)!, note: r.note, reason: r.reason,
      proposedBy: r.proposed_by, proposedAt: r.proposed_at, status: r.status, decidedAt: r.decided_at, decidedBy: r.decided_by,
      result: r.result === null ? null : JSON.parse(r.result) as EdgeSuggestion['result'],
    }));
  }
}
