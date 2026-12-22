/**
 * The word-level change view: one text with the removed words struck through and the added words underlined, so the
 * owner reads the difference instead of two nearly identical paragraphs. Colour is only a tint on top of that.
 */
import { diffWords, type DiffLine, type WordPart } from '../pages/diff.js';
import { html, type SafeHtml } from './html.js';
import { t } from '../i18n/core.js';

/** The parts as HTML. `before` leaves out what was added, `after` what was removed, `both` shows everything. */
export function partsHtml(parts: WordPart[], side: 'both' | 'before' | 'after'): SafeHtml {
  return html`${parts.map((p) => (p.kind === 'same' ? p.text
    : p.kind === 'removed' ? (side === 'after' ? '' : html`<del><span class="visually-hidden">${t('inbox.chg.removed')}: </span>${p.text}</del>`)
    : side === 'before' ? '' : html`<ins><span class="visually-hidden">${t('inbox.chg.added')}: </span>${p.text}</ins>`))}`;
}

/** `before` and `after` as one text with the changes marked. */
export function changedText(before: string, after: string): SafeHtml {
  return html`<div class="chg">${partsHtml(diffWords(before, after), 'both')}</div>`;
}

/** The text of one changed or unchanged line of a line diff: its marked words when it was paired with its edit, else the plain text. */
export function lineText(d: Exclude<DiffLine, { kind: 'skipped' }>): SafeHtml {
  return d.kind !== 'same' && d.parts ? partsHtml(d.parts, d.kind === 'added' ? 'after' : 'before') : html`${d.text}`;
}
