/**
 * The Inbox's "Settled without you" item: a suggestion the hourly timer answered (src/memory/settle.ts), with what the
 * owner can do about it. Added: Keep, or Undo. Dropped: Bring back, or Leave it dropped.
 */
import type { Suggestion } from '../memory/types.js';
import { changedText } from './changeViews.js';
import { kindLabel } from './dashboardViews.js';
import { html, type SafeHtml } from './html.js';
import { metaLine } from './metaLine.js';
import { calendar, viewNow } from './when.js';
import { localDay } from '../timezone.js';
import { t } from '../i18n/core.js';
import { EXPIRE_AFTER_DAYS } from '../memory/settle.js';

export function settledCard(s: Suggestion, o: { /** The fact it was about, as it is now (a change or a removal). */ current?: string; /** A profile entry the timer added that the owner has not kept. */ unconfirmed: boolean; next?: string | null; now?: Date }): SafeHtml {
  const added = s.status === 'approved';
  const at = s.resolvedAt ?? s.suggestedAt;
  const day = calendar(localDay(new Date(at)), Number(localDay(o.now ?? viewNow()).slice(0, 4)));
  const quote = (cls: string, text: string | undefined) => html`<blockquote class="${cls}">${text ?? t('inbox.card.gone')}</blockquote>`;
  const body = s.action === 'delete' ? html`<p class="label">${t('inbox.card.remove')}</p>${quote('removed', o.current)}`
    : s.action === 'update' && o.current !== undefined && s.content != null && s.content !== o.current && !added
      ? html`<p class="label">${t('inbox.card.whatChanges')}</p>${changedText(o.current, s.content)}`
    : quote('proposed', s.content ?? '');
  // An addition the timer dropped before its 30 days were up was not dropped for want of an answer: when it came to be added, it no longer could be.
  const early = !added && s.action === 'add' && Date.parse(at) < Date.parse(s.waitingSince) + EXPIRE_AFTER_DAYS * 86_400_000;
  const hidden = html`<input type="hidden" name="back" value="/approvals">${o.next ? html`<input type="hidden" name="next" value="${o.next}">` : ''}`;
  return html`<article class="card suggestion approval-card settled-card">
  <p class="approval-head">${added ? t('inbox.settled.headAdded', { day }) : early ? t('inbox.settled.headNotAdded', { day }) : t('inbox.settled.headDropped', { day })}</p>
  ${metaLine([((l) => l.charAt(0).toUpperCase() + l.slice(1))(kindLabel(s.kind)), s.project])}
  ${body}
  ${added && o.unconfirmed ? html`<p class="held">${t('inbox.settled.unconfirmed')}</p>` : ''}
  <form method="post" action="/settled/${s.id}/keep">
    ${hidden}
    <div class="actions">
      ${added
        ? html`<button type="submit" class="primary">${t('inbox.settled.keep')}</button>
      <button type="submit" formaction="/settled/${s.id}/undo" formnovalidate class="ghost push-right">${t('inbox.settled.undo')}</button>`
        : html`<button type="submit" formaction="/settled/${s.id}/bring-back" formnovalidate class="primary">${t('inbox.settled.bringBack')}</button>
      <button type="submit" class="ghost push-right">${t('inbox.settled.leaveDropped')}</button>`}
    </div>
  </form>
</article>`;
}
