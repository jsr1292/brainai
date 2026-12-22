import type { Suggestion } from './types.js';

/** A plain addition nobody answered is added by itself after this many days of waiting. */
export const APPLY_AFTER_DAYS = 3;
/** Every other waiting suggestion nobody answered is dropped after this many days of waiting. */
export const EXPIRE_AFTER_DAYS = 30;
/** How long what the timer settled stays listed (and can be undone or brought back). */
export const SETTLED_SHOWN_DAYS = 30;

const DAY_MS = 86_400_000;

export interface SettlePlan { then: 'apply' | 'expire'; at: Date; due: boolean }

/** The most additions the timer makes in any 24 hours; further due ones keep waiting. */
export const MAX_TIMER_ADDS_PER_DAY = 5;

/**
 * What an unanswered suggestion does and when. Only something new for the profile that nothing warns about is added: a
 * profile addition with no reason, no deleted fact it matches, no existing fact it is close to, not harvested from a
 * session, and never answered, undone or brought back by the owner. Every other suggestion (a change, a deletion, a
 * status, a roadmap, a decision, a harvested item, anything with a warning) is dropped after 30 days.
 */
export function settlePlan(s: Pick<Suggestion, 'kind' | 'action' | 'reason' | 'deletedMatch' | 'similarId' | 'ownerTouched' | 'harvest' | 'waitingSince'>, now: Date): SettlePlan {
  const then = s.kind === 'profile' && s.action === 'add' && s.reason === null && s.deletedMatch === null && s.similarId === null && !s.ownerTouched && (s.harvest ?? null) === null ? 'apply' : 'expire';
  const days = then === 'apply' ? APPLY_AFTER_DAYS : EXPIRE_AFTER_DAYS;
  const at = new Date(Date.parse(s.waitingSince) + days * DAY_MS);
  return { then, at, due: at.getTime() <= now.getTime() };
}
