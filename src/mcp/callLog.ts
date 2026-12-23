/**
 * What the tool-call log keeps about how a call went: a result, a short code from a fixed list, its duration and the size
 * of its reply, and what a recall found, in numbers. Never any text of the call.
 */
export type CallResult = 'ok' | 'refused' | 'error';

/** The only codes that are ever stored; anything else is 'other'. */
const CODES = new Set([
  // The server's own gates.
  'being_removed', 'saves_paused', 'page_edits_paused', 'changes_paused',
  // Known errors.
  'not_found', 'invalid', 'too_long', 'secret_detected', 'changed', 'edit_failed', 'conflict', 'pin_limit', 'limit',
  // A save that did not save, or waits for the owner.
  'similar_exists', 'status_exists', 'was_replaced', 'new_project', 'mixed_source', 'already_suggested', 'held',
  'other',
]);

const TOO_LONG_KEYS = new Set([
  'err.fact.contentLong', 'err.fact.contentLongRoadmap', 'err.meta.noteLong', 'err.disc.decisionLong', 'err.file.long',
  'err.project.oneLinerLong', 'err.learning.note.long', 'err.learning.topic.long', 'err.page.tooLong',
]);

const listed = (code: string): string => (CODES.has(code) ? code : 'other');

/** The code of a known error: its own fixed code, with a too-long text told apart from other invalid input. */
export function errorCode(e: { code?: string; key?: string }): string {
  if (e.key !== undefined && TOO_LONG_KEYS.has(e.key)) return 'too_long';
  return listed(e.code === 'secret' ? 'secret_detected' : e.code ?? 'other');
}

/** The code of a save's outcome; a save that saved has none. */
export function statusCode(status: string): string | null {
  if (status === 'saved' || status === 'updated' || status === 'roadmap_updated') return null;
  return listed(status === 'suggested' ? 'held' : status);
}

/** What a recall found: facts in full, facts listed in one line (null when it read facts by id) and the reranker's best score (null when it did not run). */
export interface Found { facts: number; listed: number | null; best: number | null }

export interface CallOutcome { result: CallResult; code: string | null; ms: number; chars: number; found?: Found }

/** The length of the reply's text; pictures are not text. */
export const replyChars = (content: { type: string; text?: string }[]): number =>
  content.reduce((n, c) => n + (c.type === 'text' ? c.text?.length ?? 0 : 0), 0);
