/*
 * B9: recall's default answer to an assistant is up to 12 facts, but never more text than an assistant can use well:
 * the facts stop when their text would pass the budget (from Hindsight's token-budget packing), never below `min`.
 */

/** The rows in order while their running size stays within `budget`; always the first `min` (or all there are). */
export function packByBudget<T>(rows: T[], size: (row: T) => number, opts: { budget: number; min: number }): T[] {
  let total = 0;
  let n = 0;
  for (const row of rows) {
    total += size(row);
    if (total > opts.budget && n >= opts.min) break;
    n += 1;
  }
  return rows.slice(0, n);
}

/*
 * project_brief: the whole text returned (sentence, envelope and data) stays within BRIEF_BUDGET characters, so a
 * client can show it inline.
 *
 * Priority, highest first (lower parts give way first when the text does not fit):
 *   1. the floor, always in full whatever its size: the roadmap, the latest status, the newest 3 decisions, the first
 *      BRIEF_FLOOR_NOTES open owner notes (they ask the assistant to act, so they never give way to older history) and
 *      the first BRIEF_FLOOR_PAGES pages (the caller sorts them: out of date or with notes first, then the most recent),
 *      so a brief that flags a page out of date never lists none;
 *   2. one-line excerpts of the other statuses and decisions (80 characters when 160 do not fit; then the older
 *      decisions are left out, counted, oldest non-founding first, the founding ones last);
 *   3. open notes, then pages (a share of the budget, most relevant first, the rest counted with a pointer);
 *   4. the parents' decisions, nearest parent first and newest first, row by row: in full while the inherited text stays
 *      within INHERITED_SHARE, past it as excerpts while the whole brief fits, the rest counted with a pointer;
 *   5. more decisions of the project in full (newest first), then the founding decisions, then the other statuses in full;
 *   6. the parents' excerpts upgraded to full, nearest first;
 *   7. any further notes, other projects' handbook topics and pages that still fit.
 */
export const BRIEF_BUDGET = 16_000;
/** recent_work keeps statuses and decisions within this many characters; older statuses become excerpts and excess decisions are counted. */
export const RECENT_WORK_BUDGET = 10_000;
/** whats_left keeps waiting_on_owner and coming_up complete, and shortens projects past this many characters. */
export const WHATS_LEFT_BUDGET = 12_000;
/** An open owner note on a page asks the assistant to act, so it is kept, but each note's text is cut to this. */
export const BRIEF_NOTE_MAX = 300;
/** This many open owner notes are part of the floor (each cut to BRIEF_NOTE_MAX); any more are listed if they fit. */
export const BRIEF_FLOOR_NOTES = 5;
/** This many pages are part of the floor: the brief always lists them, whatever else gives way. */
export const BRIEF_FLOOR_PAGES = 2;
/** The notes and pages shown before the decisions and statuses are upgraded to full text: at most this many characters. */
export const BRIEF_PAGES_SHARE = 3_000;
/** The parents' decisions are shown in full up to this many characters of growth; past it they are excerpts. */
export const INHERITED_SHARE = 6_000;

/** One-line excerpts in a brief: this many characters, down to the shorter one when even the excerpts do not fit. */
export const BRIEF_EXCERPT = 160;
export const BRIEF_EXCERPT_SHORT = 80;
/** The newest decisions are shown in full before older ones get excerpts: at least this many when there are that many. */
export const BRIEF_MIN_FULL_DECISIONS = 3;

/**
 * What the brief shows in full; everything else is a one-line excerpt. Index 0 of statuses (the latest) is always full.
 * `dropped`: decision indexes not listed at all (only counted) when even short excerpts do not fit.
 * `pages`, `notes`, `topics`: how many of the (relevance-sorted) pages, open notes and other projects' handbook topics
 * are listed; the rest are only counted.
 */
export interface BriefFit { fullStatuses: Set<number>; fullDecisions: Set<number>; excerptLen: number; dropped: Set<number>; pages: number; notes: number; topics: number;
  /** Per inherited ancestor, nearest first: how many of its newest decisions are in full, then as one-line excerpts; the rest are counted. */
  inherited: InheritedMode[] }
export interface InheritedMode { full: number; excerpt: number }

/**
 * Starts with the floor (see the priority above) and everything else as excerpts, then upgrades while the rendered
 * text still fits `limit`. `decisions` is oldest first, as shown; the first `founding` of them are the ones the brief
 * keeps from the project's start. `render` returns the final text for a state, so the measure is exactly what is sent.
 * Upgrading stops at the first one that does not fit, so the full decisions are always the newest.
 * `everything`: the owner asked for all decisions: every decision and status is full, and only the pages and notes are
 * limited (to the share).
 */
export function fitBrief(opts: {
  limit: number; statuses: number; decisions: number; founding: number; pages: number; notes: number; topics: number; everything?: boolean;
  /** Each inherited ancestor's number of decisions (nearest first); they get room right after the notes and pages, before the project's own older decisions. */
  inherited?: number[];
  render: (fit: BriefFit) => string;
}): BriefFit {
  const n = opts.decisions;
  const want = Math.min(BRIEF_MIN_FULL_DECISIONS, n);
  const fit: BriefFit = { fullStatuses: new Set(opts.statuses > 0 ? [0] : []), fullDecisions: new Set(), excerptLen: BRIEF_EXCERPT, dropped: new Set(), pages: Math.min(BRIEF_FLOOR_PAGES, opts.pages), notes: Math.min(BRIEF_FLOOR_NOTES, opts.notes), topics: 0,
    inherited: (opts.inherited ?? []).map((): InheritedMode => ({ full: 0, excerpt: 0 })) };
  const len = () => opts.render(fit).length;
  const fits = () => opts.everything === true || len() <= opts.limit;
  const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a) }, (_, k) => a + k);
  const newestWant = range(n - want, n).reverse();
  // Left out first: the oldest decisions after the founding ones, then the founding ones; never the newest few.
  const droppable = [...range(opts.founding, n - want), ...range(0, Math.min(opts.founding, n - want))];
  const setDropped = (k: number) => { fit.dropped = new Set(droppable.slice(0, k)); };
  const tryWant = () => { fit.fullDecisions = new Set(newestWant); const ok = fits(); if (!ok) fit.fullDecisions = new Set(); return ok; };
  if (opts.everything === true) {
    fit.fullDecisions = new Set(range(0, n));
    fit.fullStatuses = new Set(range(0, opts.statuses));
  } else if (!tryWant()) {
    fit.excerptLen = BRIEF_EXCERPT_SHORT;
    let k = 0;
    while (!tryWant() && k < droppable.length) { k += 1; setDropped(k); }
    // Even the floor alone is over the limit: it stays anyway.
    if (fit.fullDecisions.size === 0) fit.fullDecisions = new Set(newestWant);
  }
  const base = len();
  const grow = (key: 'notes' | 'pages' | 'topics', total: number, share?: number) => {
    while (fit[key] < total) {
      fit[key] += 1;
      if (!fits() || (share !== undefined && len() - base > share)) { fit[key] -= 1; return; }
    }
  };
  grow('notes', opts.notes, BRIEF_PAGES_SHARE);
  grow('pages', opts.pages, BRIEF_PAGES_SHARE);
  if (opts.everything === true) {
    fit.inherited = (opts.inherited ?? []).map((c): InheritedMode => ({ full: c, excerpt: 0 }));
    return fit;
  }
  fitInherited(fit, opts.inherited ?? [], len, fits);
  const upgrade = (set: Set<number>, order: number[]) => {
    for (const i of order.filter((j) => !set.has(j))) {
      set.add(i);
      if (!fits()) { set.delete(i); return; }
    }
  };
  upgrade(fit.fullDecisions, range(0, n).reverse().filter((i) => !fit.dropped.has(i)));
  upgrade(fit.fullDecisions, range(0, opts.founding).filter((i) => !fit.dropped.has(i)));
  upgrade(fit.fullStatuses, range(1, opts.statuses));
  upgradeInherited(fit, fits);
  grow('notes', opts.notes);
  grow('topics', opts.topics);
  grow('pages', opts.pages);
  return fit;
}

/**
 * The parents' decisions, one row at a time, nearest parent first and newest decision first: in full while the growth
 * since the start stays within INHERITED_SHARE, then as excerpts while the whole brief fits; the first row that does
 * not fit ends it, and the rest of the rows are only counted.
 */
function fitInherited(fit: BriefFit, counts: number[], len: () => number, fits: () => boolean): void {
  const start = len();
  let excerpts = false;
  for (let i = 0; i < counts.length; i++) {
    const mode = fit.inherited[i]!;
    for (let r = 0; r < counts[i]!; r++) {
      if (!excerpts) {
        mode.full += 1;
        if (fits() && len() - start <= INHERITED_SHARE) continue;
        mode.full -= 1;
        excerpts = true;
      }
      mode.excerpt += 1;
      if (!fits()) { mode.excerpt -= 1; return; }
    }
  }
}

/** Excerpts of the parents' decisions upgraded to full, nearest first, newest first, until one does not fit. */
function upgradeInherited(fit: BriefFit, fits: () => boolean): void {
  for (const mode of fit.inherited) {
    while (mode.excerpt > 0) {
      mode.full += 1; mode.excerpt -= 1;
      if (!fits()) { mode.full -= 1; mode.excerpt += 1; return; }
    }
  }
}
