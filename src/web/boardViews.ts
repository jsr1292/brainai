import { t, tKey } from '../i18n/index.js';
import type { Home, ProjectCard } from '../projects/service.js';
import type { Area } from '../projects/types.js';
import { depth } from '../projects/tree.js';
import { html, type SafeHtml } from './html.js';
import { areaRing, dueOnly, healthReason, healthWhy, markShown, placeName } from './projectsViews.js';
import { pastLabel } from './when.js';

/*
 * The project board (2026-12-10): every root project in a column by where it stands. It is built from the same cards
 * as the Projects page each time it opens (the roadmaps and statuses assistants keep), so it can never go stale and
 * nobody draws it. Columns follow the Projects page's own rules: an open project's dot (waits on you, being worked on,
 * quiet), then its idea, parked and done folds. An open root whose open sub-project waits on the owner (or is being worked
 * on) moves up to that column, and its card says how many of its sub-projects need you: a branch is never hidden. On screen ideas and parked share a Later column and Done is a fold under
 * the board, so four columns fit a laptop. A card's chip shows only a problem (at risk, stuck, something due): the column
 * already says whether it waits on you or is going well. Areas of life (Personal's finances, health…) are not projects and stay
 * off the board; sub-projects show as a count on their root's card.
 */

export type BoardColumn = 'wait' | 'on' | 'quiet' | 'ideas' | 'parked' | 'done';
export const BOARD_COLUMNS: readonly BoardColumn[] = ['wait', 'on', 'quiet', 'ideas', 'parked', 'done'];
/** The Done fold shows the most recent this many; the rest are counted. */
export const DONE_SHOWN = 8;

/** `subsWaiting`: open sub-projects that wait on the owner; `late` and `due` count them in too, for the Needs you order. */
export interface Placed { card: ProjectCard; area: Area | null; subsWaiting: number; late: number; due: string | null }

const newestFirst = (a: Placed, b: Placed): number => b.card.lastTouched.localeCompare(a.card.lastTouched);
/** Needs you: late items first, then the soonest due, then the most recently touched. */
const mostPressing = (a: Placed, b: Placed): number =>
  b.late - a.late
  || (a.due ?? '9999').localeCompare(b.due ?? '9999')
  || newestFirst(a, b);

/** Every root project of the home in its column, each column in its order. */
export function boardColumns(home: Home): Record<BoardColumn, Placed[]> {
  const cols: Record<BoardColumn, Placed[]> = { wait: [], on: [], quiet: [], ideas: [], parked: [], done: [] };
  for (const sec of home.sections) {
    const place = (c: ProjectCard): Placed => {
      const open = (home.subs[c.project.name] ?? []).filter((k) => k.project.state === 'open');
      const dues = [c.soonestDue, ...open.map((k) => k.soonestDue)].filter((x): x is string => x !== null).sort();
      return { card: c, area: sec.area, subsWaiting: open.filter((k) => k.dot === 'wait').length, late: c.late + open.reduce((n, k) => n + k.late, 0), due: dues[0] ?? null };
    };
    const put = (k: BoardColumn) => (c: ProjectCard) => cols[k].push(place(c));
    for (const c of [...sec.live, ...sec.quiet]) {
      const p = place(c);
      const subsOn = (home.subs[c.project.name] ?? []).some((k) => k.project.state === 'open' && k.dot === 'on');
      cols[c.dot === 'wait' || p.subsWaiting > 0 ? 'wait' : c.dot === 'on' || subsOn ? 'on' : 'quiet'].push(p);
    }
    sec.ideas.forEach(put('ideas'));
    sec.parked.forEach(put('parked'));
    sec.done.forEach(put('done'));
  }
  for (const k of BOARD_COLUMNS) cols[k].sort(k === 'wait' ? mostPressing : newestFirst);
  return cols;
}

const panelHref = (name: string): string => `/?project=${encodeURIComponent(name)}#panel`;

/**
 * A problem chip, from the health reasons rather than the label (the label shows only the first of several: a late
 * project that is also at risk still gets its At risk chip). The column already says whether it waits on you.
 */
function reasonChip(c: ProjectCard, now: Date, kind: 'at_risk' | 'stuck'): SafeHtml {
  const rs = (c.health?.reasons ?? []).filter((r) => r.kind === kind);
  if (rs.length === 0) return html``;
  return html`<span class="chip hl ${kind === 'at_risk' ? 'hl-risk' : 'hl-stuck'}" data-health="${kind}" title="${rs.map((r) => healthReason(r, now)).join('\n')}">${tKey(`projects.health.${kind}`)}</span>`;
}

function card(p: Placed, now: Date, subs: Home['subs']): SafeHtml {
  const c = p.card;
  const name = c.project.name;
  const direct = (subs[name] ?? []).filter((k) => depth(k.project.name) === depth(name) + 1).length;
  const foot = [c.waiting > 0 ? t('projects.monday.note.waiting', { count: c.waiting }) : null, p.subsWaiting > 0 ? t('board.subsWait', { count: p.subsWaiting }) : null, placeName(p.area), pastLabel(c.lastTouched, now), direct > 0 ? t('projects.subs.count', { count: direct }) : null].filter((x): x is string => x !== null && x !== '');
  const why = healthWhy(c, now);
  return html`<li><a class="pcard bcard" href="${panelHref(name)}"${why.attr}>${why.node}
  <span class="ptile-head">${areaRing(p.area)}<span class="pcard-name">${name}</span>${dueOnly({ ...c, late: p.late, soonestDue: p.due }, now)}${reasonChip(c, now, 'at_risk')}${reasonChip(c, now, 'stuck')}${markShown(c)}</span>
  ${c.next ? html`<span class="pcard-line">${c.next}</span>` : c.project.oneLiner ? html`<span class="pcard-one">${c.project.oneLiner}</span>` : ''}
  <span class="bcard-foot">${foot.join(' · ')}</span>
</a></li>`;
}

const cards = (items: Placed[], now: Date, subs: Home['subs']): SafeHtml => html`<ul class="bcards">${items.map((p) => card(p, now, subs))}</ul>`;

function column(k: 'wait' | 'on' | 'quiet', items: Placed[], now: Date, subs: Home['subs']): SafeHtml {
  return html`<section class="bcol bcol-${k}" aria-labelledby="bc-${k}">
  <h2 id="bc-${k}"><span class="pdot d-${k}" aria-hidden="true"></span>${tKey(`board.col.${k}`)} <span class="n">${items.length}</span></h2>
  ${items.length === 0 ? html`<p class="quiet bempty">${t('board.empty')}</p>` : cards(items, now, subs)}
</section>`;
}

/** Later: ideas, then parked, each under its own small heading (only the ones there are). */
function later(ideas: Placed[], parked: Placed[], now: Date, subs: Home['subs']): SafeHtml {
  const part = (k: 'ideas' | 'parked', items: Placed[]) => items.length === 0 ? html`` : html`<h3 class="bsub">${tKey(`board.col.${k}`)} <span class="n">${items.length}</span></h3>${cards(items, now, subs)}`;
  return html`<section class="bcol bcol-later" aria-labelledby="bc-later">
  <h2 id="bc-later">${t('board.col.later')} <span class="n">${ideas.length + parked.length}</span></h2>
  ${ideas.length + parked.length === 0 ? html`<p class="quiet bempty">${t('board.empty')}</p>` : html`${part('ideas', ideas)}${part('parked', parked)}`}
</section>`;
}

/** Done, folded under the board: the most recent DONE_SHOWN as cards, the rest counted. */
function doneFold(items: Placed[], now: Date, subs: Home['subs']): SafeHtml {
  if (items.length === 0) return html``;
  const shown = items.slice(0, DONE_SHOWN);
  const more = items.length - shown.length;
  return html`<details class="fold bdone"><summary class="row nolead"><h2 class="bdone-h">${t('board.col.done')} <span class="n">${items.length}</span></h2><span class="chev"></span></summary>
  ${cards(shown, now, subs)}${more > 0 ? html`<p class="quiet bmore">${t('board.moreDone', { count: more })}</p>` : ''}
</details>`;
}

export function boardView(home: Home, now: Date): SafeHtml {
  const cols = boardColumns(home);
  const total = BOARD_COLUMNS.reduce((n, k) => n + cols[k].length, 0);
  return html`<div class="board-page wide">
  <div class="board-head"><h1>${t('board.title')}</h1><a class="button sm" href="/">${t('board.asList')}</a></div>
  <p class="quiet board-lead">${t('board.lead')}</p>
  ${total === 0 ? html`<p class="quiet empty">${t('projects.empty')}</p>` : html`<div class="board">${column('wait', cols.wait, now, home.subs)}${column('on', cols.on, now, home.subs)}${column('quiet', cols.quiet, now, home.subs)}${later(cols.ideas, cols.parked, now, home.subs)}</div>
  ${doneFold(cols.done, now, home.subs)}`}
</div>`;
}
