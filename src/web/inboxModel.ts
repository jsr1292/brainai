/**
 * The Inbox, as data: everything that waits for the owner, in groups. This one function is the source for the list's
 * rows, its "k of N" and the sidebar's badge, so the three can never disagree.
 */
import { writerName, excerpt } from './dashboardViews.js';
import type { TidyItems } from './dashboardViews.js';
import type { AppDeps } from './app.js';
import { html, type SafeHtml } from './html.js';
import { t, tKey } from '../i18n/core.js';
import { makeTidyItems } from './tidyItems.js';
import { timeAgo } from './when.js';
import type { Memory, Suggestion } from '../memory/types.js';
import { tidyProposalTitle } from './tidyProposalViews.js';
import { edgeSuggestionTitle } from './edgeSuggestionViews.js';
import { settlePlan } from '../memory/settle.js';
import { localDay } from '../timezone.js';
import { tHtml } from '../i18n/tHtml.js';

export type InboxKind = 'suggestion' | 'proposal' | 'tidyProposal' | 'edgeSuggestion' | 'disagree' | 'tidy' | 'discussion' | 'settled';
export interface InboxItem {
  /** `kind:id`, unique in the Inbox. */
  key: string;
  kind: InboxKind;
  id: string;
  /** Where the row goes: the item's own page (the Inbox frame with it open, a discussion's own page). */
  href: string;
  title: string;
  sub: SafeHtml | string;
}
export interface InboxGroup { kind: 'approvals' | 'harvest' | 'tidyProposals' | 'edgeSuggestions' | 'disagree' | 'tidy' | 'discussions' | 'settled'; title: string; /** The group's whole page. */ href: string; items: InboxItem[] }
/** `total` is what needs the owner (the badge, the header); the tidy-ups and what settled without the owner are listed after it, counted apart in `tidyCount` and `settledCount`. */
export interface InboxModel { groups: InboxGroup[]; items: InboxItem[]; total: number; tidyCount: number; settledCount: number }

type Deps = Pick<AppDeps, 'service' | 'discussions' | 'store' | 'now' | 'sameProjectFloor'> & Partial<Pick<AppDeps, 'skills' | 'tidy'>>;

const projectOf = (m: Memory): string => m.project ?? t('inbox.noProject');
const q = encodeURIComponent;

const DAY_MS = 86_400_000;

/** What a waiting suggestion will do by itself, as the short end of its row ("adds itself in 3 days"); '' when self-settling is off. */
export function settleHint(s: Pick<Suggestion, 'kind' | 'action' | 'reason' | 'deletedMatch' | 'similarId' | 'ownerTouched' | 'harvest' | 'waitingSince'>, now: Date, on: boolean): string {
  if (!on) return '';
  const plan = settlePlan(s, now);
  // Calendar days on the owner's clock, like the day the card names.
  const days = Math.max(0, Math.round((Date.parse(`${localDay(plan.at)}T00:00:00Z`) - Date.parse(`${localDay(now)}T00:00:00Z`)) / DAY_MS));
  if (plan.then === 'apply') return days === 0 ? t('inbox.row.appliesToday') : t('inbox.row.appliesIn', { count: days });
  return days === 0 ? t('inbox.row.expiresToday') : t('inbox.row.expiresIn', { count: days });
}
const withHint = (sub: SafeHtml, hint: string): SafeHtml => (hint === '' ? sub : html`${sub} · ${hint}`);

/** The text a settled suggestion is about: what it said, or for a removal the fact it would have removed. */
const settledText = (s: Suggestion, d: Pick<AppDeps, 'store'>): string => s.content ?? (s.memoryId ? d.store.get(s.memoryId)?.content : undefined) ?? '';

/** The tidy-ups as rows: one per pair, per pair of project names, per project with several statuses, per lost replacement; the stale facts as one. */
export function tidyRows(v: TidyItems): InboxItem[] {
  const rows: InboxItem[] = [];
  const row = (id: string, title: string, sub: string): void => { rows.push({ key: `tidy:${id}`, kind: 'tidy', id, href: `/facts/tidy?item=${q(id)}`, title, sub }); };
  for (const o of v.overlaps) row(`names:${o.smaller.project}|${o.larger.project}`, t('inbox.row.names', { a: o.smaller.project, b: o.larger.project }), t('inbox.row.namesSub'));
  for (const s of v.statuses) row(`statuses:${s.project}`, t('inbox.row.statuses', { project: s.project, count: s.statuses.length }), t('inbox.row.statusesSub'));
  for (const p of v.duplicates) row(`pair:${p.a.id}:${p.b.id}`, t('inbox.row.duplicates', { text: excerpt(p.a.content) }), projectOf(p.a));
  for (const g of v.gone ?? []) row(`gone:${g.row.id}`, t('inbox.row.gone', { text: excerpt(g.old.content) }), projectOf(g.old));
  // A1: facts past their date, one row per project (the fact itself when it is the only one there).
  const past = new Map<string, Memory[]>();
  for (const m of v.pastDate ?? []) past.set(m.project ?? '', [...(past.get(m.project ?? '') ?? []), m]);
  for (const [project, ms] of past) {
    row(`past:${project}`, ms.length === 1 ? t('inbox.row.pastOne', { text: excerpt(ms[0]!.content) }) : project === '' ? t('inbox.row.pastMany', { count: ms.length }) : t('inbox.row.pastManyIn', { count: ms.length, project }), project === '' ? t('inbox.noProject') : project);
  }
  if (v.stale.length > 0) row('stale', t('inbox.row.stale', { count: v.stale.length }), t('inbox.row.staleSub'));
  return rows;
}

/** The tidy-ups that a row's id names, as the page's own items (so the same cards show). */
export function tidyOnly(v: TidyItems, id: string): TidyItems | null {
  const none: TidyItems = { overlaps: [], statuses: [], duplicates: [], stale: [], gone: [], pastDate: [] };
  if (id === 'stale') return v.stale.length > 0 ? { ...none, stale: v.stale } : null;
  const [kind, ...rest] = id.split(':');
  const arg = rest.join(':');
  if (kind === 'names') { const o = v.overlaps.filter((x) => `${x.smaller.project}|${x.larger.project}` === arg); return o.length ? { ...none, overlaps: o } : null; }
  if (kind === 'statuses') { const s = v.statuses.filter((x) => x.project === arg); return s.length ? { ...none, statuses: s } : null; }
  if (kind === 'pair') { const p = v.duplicates.filter((x) => `${x.a.id}:${x.b.id}` === arg); return p.length ? { ...none, duplicates: p } : null; }
  if (kind === 'past') { const p = (v.pastDate ?? []).filter((x) => (x.project ?? '') === arg); return p.length ? { ...none, pastDate: p } : null; }
  if (kind === 'gone') { const g = (v.gone ?? []).filter((x) => String(x.row.id) === arg); return g.length ? { ...none, gone: g } : null; }
  return null;
}

// ---- B1: harvested suggestions (suggest_memories) ----

/**
 * Each harvest (one suggest_memories call) is a group of its own under Approvals: "Harvested from <app> · <label>", with
 * its waiting items as ordinary approval rows. They count in the needs-you badge like any other approval.
 */
export function harvestGroups(pending: Suggestion[], now: Date, settleOn = false): InboxGroup[] {
  const batches = new Map<string, Suggestion[]>();
  for (const s of pending) if (s.harvest) batches.set(s.harvest.batch, [...(batches.get(s.harvest.batch) ?? []), s]);
  return [...batches].map(([batch, list]) => ({
    kind: 'harvest' as const,
    title: t('inbox.row.harvest', { who: writerName(list[0]!.suggestedBy), label: list[0]!.harvest!.label }),
    href: `/approvals?batch=${q(batch)}`,
    items: list.map((s): InboxItem => ({
      key: `suggestion:${s.id}`, kind: 'suggestion', id: s.id, href: `/approvals?id=${q(s.id)}`,
      title: t(s.kind === 'profile' ? 'inbox.row.sg.profile' : s.kind === 'summary' ? 'inbox.row.sg.summary' : 'inbox.row.sg.decision', { text: excerpt(s.content ?? '') }),
      sub: withHint(html`${s.project ?? t('inbox.disagree.aboutYou')} · ${timeAgo(s.suggestedAt, now)}`, settleHint(s, now, settleOn)),
    })),
  }));
}

export function inboxModel(d: Deps): InboxModel {
  const now = d.now();
  const settleOn = d.service.selfSettleOn();
  const suggestions: InboxItem[] = d.service.pendingSuggestions().filter((s) => !s.harvest).map((s) => ({
    key: `suggestion:${s.id}`, kind: 'suggestion', id: s.id, href: `/approvals?id=${q(s.id)}`,
    title: tKey(`inbox.row.${s.action}.${s.kind === 'profile' ? 'profile' : 'memory'}`),
    sub: withHint(html`${writerName(s.suggestedBy)} · ${timeAgo(s.suggestedAt, now)}`, settleHint(s, now, settleOn)),
  }));
  const proposals: InboxItem[] = (d.skills?.pendingProposals() ?? []).map((p) => ({
    key: `proposal:${p.id}`, kind: 'proposal', id: p.id, href: `/approvals?proposal=${q(p.id)}`,
    title: p.skillId ? t('inbox.row.skillChange', { name: p.name }) : t('inbox.row.skillNew', { name: p.name }),
    sub: html`${writerName(p.proposedBy)} · ${timeAgo(p.proposedAt, now)}`,
  }));
  // B2: tidy proposals from an assistant the owner started: explicit requests, so they count like approvals.
  const tidyProposals: InboxItem[] = tidyProposalRows(d.tidy, now);
  // Links an assistant suggests (suggest_link): each waits for the owner, so they count like approvals.
  const edgeSuggestions: InboxItem[] = edgeSuggestionRows(d, now);
  const disagree: InboxItem[] = d.service.openDisagreements().map((x) => ({
    key: `disagree:${x.id}`, kind: 'disagree', id: x.id, href: `/disagreements?id=${q(x.id)}`,
    title: excerpt(x.why), sub: d.service.projectNamed(x.factA.project ?? x.factB.project ?? '') || t('inbox.disagree.aboutYou'),
  }));
  const tidy = tidyRows(makeTidyItems(d)());
  const discussions: InboxItem[] = d.discussions.waitingOnOwner().map((w) => ({
    key: `discussion:${w.id}`, kind: 'discussion', id: w.id, href: `/discussions/${w.id}`, title: w.title, sub: t('inbox.row.waitingReply'),
  }));
  // What the timer settled in the last 30 days: listed quietly, never counted as waiting.
  const settled: InboxItem[] = d.service.settledByTimer(now).map((s) => ({
    key: `settled:${s.id}`, kind: 'settled', id: s.id, href: `/approvals?settled=${q(s.id)}`,
    title: t(s.status === 'approved' ? 'inbox.row.settledAdded' : 'inbox.row.settledDropped', { text: excerpt(settledText(s, d)) }),
    sub: tHtml('inbox.row.settledSub', { who: writerName(s.suggestedBy), when: timeAgo(s.resolvedAt ?? s.suggestedAt, now) }),
  }));
  // Tidy-ups come last, under their own quiet heading: they do not need the owner, so they are not counted in `total`.
  const groups: InboxGroup[] = [
    { kind: 'approvals', title: t('inbox.group.approvals'), href: '/approvals', items: [...suggestions, ...proposals] },
    ...harvestGroups(d.service.pendingSuggestions(), now, settleOn),
    { kind: 'tidyProposals', title: t('inbox.group.tidyProposals'), href: '/approvals', items: tidyProposals },
    { kind: 'edgeSuggestions', title: t('inbox.group.edgeSuggestions'), href: '/approvals', items: edgeSuggestions },
    { kind: 'disagree', title: t('inbox.group.disagree'), href: '/disagreements', items: disagree },
    { kind: 'discussions', title: t('inbox.group.discussions'), href: '/discussions', items: discussions },
    { kind: 'settled', title: t('inbox.group.settled'), href: '/approvals', items: settled },
    { kind: 'tidy', title: t('inbox.group.tidy'), href: '/facts/tidy', items: tidy },
  ].filter((g) => g.items.length > 0) as InboxGroup[];
  const items = groups.flatMap((g) => g.items);
  return { groups, items, total: items.length - tidy.length - settled.length, tidyCount: tidy.length, settledCount: settled.length };
}

/** What needs the owner, counted without the tidy scans: the one source for the badge, Home's "For you" and Settings. */
export function needsYouCounts(d: Pick<AppDeps, 'service' | 'discussions'> & Partial<Pick<AppDeps, 'skills' | 'tidy'>>): { approvals: number; disagreements: number; discussions: number; total: number } {
  // Tidy proposals (B2) and suggested links are approvals too.
  const approvals = d.service.pendingSuggestions().length + (d.skills?.pendingProposals().length ?? 0) + (d.tidy?.pendingCount() ?? 0) + d.service.pendingEdgeSuggestionCount();
  const disagreements = d.service.openDisagreements().length;
  const discussions = d.discussions.waitingOnOwner().length;
  return { approvals, disagreements, discussions, total: approvals + disagreements + discussions };
}

/** The sidebar's number: the rows that need the owner (never the tidy-ups, and never a duplicate scan). */
export const inboxCount = (d: Pick<AppDeps, 'service' | 'discussions'> & Partial<Pick<AppDeps, 'skills' | 'tidy'>>): number => needsYouCounts(d).total;

// ---- B2: Tidy proposals (a block of its own) ----

/** One row per waiting tidy proposal, oldest first. */
function tidyProposalRows(tidy: AppDeps['tidy'] | undefined, now: Date): InboxItem[] {
  return (tidy?.pending() ?? []).map((p) => ({
    key: `tidyProposal:${p.id}`, kind: 'tidyProposal' as const, id: p.id, href: `/approvals?tidyproposal=${q(p.id)}`,
    title: tidyProposalTitle(p), sub: html`${writerName(p.proposedBy)} · ${timeAgo(p.proposedAt, now)}`,
  }));
}

// ---- Suggested links (suggest_link) ----

/** One row per waiting suggested link, oldest first. */
function edgeSuggestionRows(d: Pick<AppDeps, 'service' | 'store'>, now: Date): InboxItem[] {
  return d.service.pendingEdgeSuggestions().map((s) => ({
    key: `edgeSuggestion:${s.id}`, kind: 'edgeSuggestion' as const, id: s.id, href: `/approvals?edgesuggestion=${q(s.id)}`,
    title: edgeSuggestionTitle(s, d.store.get(s.srcId), d.store.get(s.dstId)), sub: html`${writerName(s.proposedBy)} · ${timeAgo(s.proposedAt, now)}`,
  }));
}
