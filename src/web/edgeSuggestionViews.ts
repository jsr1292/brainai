/**
 * Suggested links (suggest_link) in the Inbox: the row title and the card. The card shows both facts and how they would be
 * linked, why, and Approve or Reject; nothing is linked until the owner answers.
 */
import type { Memory } from '../memory/types.js';
import type { EdgeSuggestion } from '../memory/edgeSuggestions.js';
import type { MemoryStore } from '../memory/store.js';
import { excerpt, kindLabel, when, writer } from './dashboardViews.js';
import { relationLabel } from './factViews.js';
import { withFrom } from './back.js';
import { html, type SafeHtml } from './html.js';
import { metaLine } from './metaLine.js';
import { t } from '../i18n/core.js';
import { tHtml } from '../i18n/tHtml.js';

/** A row holds about as much text as the other rows, shared by the two facts. */
const ROW_EXCERPT = 50;

/**
 * Why the two facts can no longer be linked, or null when they can: one was deleted, or they are one fact now (one
 * replaced the other, or a third one replaced both). A fact that was only replaced is no obstacle: the suggestion follows it.
 */
export function linkGone(store: MemoryStore, s: EdgeSuggestion): 'err.link.gone' | 'err.link.oneFact' | null {
  if (s.srcId === s.dstId) return 'err.link.oneFact';
  return [s.srcId, s.dstId].some((id) => store.get(id)?.deletedAt !== null) ? 'err.link.gone' : null;
}

/** The Inbox row's title: the two facts and the relation between them, as "“A” blocks “B”". */
export function edgeSuggestionTitle(s: EdgeSuggestion, from: Memory | undefined, to: Memory | undefined): string {
  const text = (m: Memory | undefined): string => (m ? excerpt(m.content, ROW_EXCERPT) : t('inbox.card.gone'));
  const relation = relationLabel(s.relation);
  return t('inbox.row.link', { from: text(from), relation: relation.charAt(0).toLowerCase() + relation.slice(1), to: text(to) });
}

export interface LinkCardInput {
  s: EdgeSuggestion;
  src: Memory | undefined;
  dst: Memory | undefined;
  /** linkGone: when set, the only answer is to dismiss it. */
  gone: ReturnType<typeof linkGone>;
  /** The Inbox item to open after this answer (its key). */
  next?: string | null;
  /** Where the Inbox was opened from, kept through the answer. */
  from?: string;
}

/** One fact of the pair, linked to its page; a deleted one is greyed and says so. */
function factBlock(m: Memory | undefined): SafeHtml {
  if (!m) return html`<blockquote class="dim">${t('inbox.card.gone')}</blockquote>`;
  const why = m.deletedAt === null ? '' : html`<b>${t('inbox.link.deleted')}</b> `;
  return html`<blockquote class="${m.deletedAt === null ? 'current' : 'dim'}">${why}<span class="meta">${kindLabel(m.kind)}${m.project ? html` · ${m.project}` : ''}</span><a href="${withFrom(`/memories/${m.id}`, '/approvals')}">${m.content}</a></blockquote>`;
}

export function edgeSuggestionCard(i: LinkCardInput): SafeHtml {
  const { s, src, dst, gone } = i;
  const hidden = html`${i.next ? html`<input type="hidden" name="next" value="${i.next}">` : ''}${i.from ? html`<input type="hidden" name="from" value="${i.from}">` : ''}`;
  const body = html`<p class="approval-head">${tHtml('inbox.link.proposes', { writer: writer(s.proposedBy) })}</p>
${metaLine([when(s.proposedAt), t('inbox.link.kindLabel')])}
${factBlock(src)}
<p class="label">${relationLabel(s.relation)}</p>
${factBlock(dst)}
<p class="label">${t('inbox.link.why')}</p><blockquote class="proposed">${s.reason}</blockquote>
${s.note ? html`<p class="label">${t('inbox.link.note')}</p><blockquote class="proposed">${s.note}</blockquote>` : ''}`;
  if (gone) {
    return html`<article class="card suggestion approval-card edge-suggestion">${body}
<p class="held">${t(gone)}</p>
<form method="post" action="/edge-suggestions/${s.id}/reject">${hidden}
<div class="actions"><button type="submit" class="ghost push-right">${t('inbox.link.dismiss')}</button></div></form>
<p class="meta approval-foot">${t('inbox.link.dismissNote')}</p></article>`;
  }
  return html`<article class="card suggestion approval-card edge-suggestion">${body}
<form method="post" action="/edge-suggestions/${s.id}/approve">${hidden}
<div class="actions"><button type="submit" class="primary">${t('inbox.card.approve')}</button><button type="submit" formaction="/edge-suggestions/${s.id}/reject" formnovalidate class="ghost push-right">${t('inbox.card.reject')}</button></div></form>
<p class="meta approval-foot">${t('inbox.link.nothingYet')}</p></article>`;
}
