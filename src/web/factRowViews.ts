import type { Memory } from '../memory/types.js';
import { replaceableKind } from '../memory/supersessions.js';
import { t } from '../i18n/core.js';
import { html, type SafeHtml } from './html.js';
import { kindLabel, projectLink, roadmapLines, signalChips, when, writer, type FactSignals } from './dashboardViews.js';
import { pastChip, sourceWords } from './factMetaViews.js';

/**
 * One fact on the Facts page, in a grouped view and in a filtered or searched list alike: its whole text (a roadmap
 * reads as Now, Next and Done) and one details line. The age in that line is the row's one `a.card-link` (the desktop
 * list steps through it and marks the row that holds it; beside an open sheet its `::after` covers the row). The
 * actions are plain links to the fact's own page, so everything works with scripts off.
 *
 * `data-base` is the updatedAt the row was drawn from: a save sends it back, so a change made since is noticed.
 * `data-edit="no"`: a roadmap and a replaced fact are not edited in place (their Edit goes to the fact's page).
 */
export function factRow(m: Memory, o: { from?: string; signals?: FactSignals; showProject: boolean; replaced?: boolean; now?: Date }): SafeHtml {
  const page = `/memories/${m.id}${o.from ? `?from=${encodeURIComponent(o.from)}` : ''}`;
  const roadmap = m.kind === 'roadmap' ? roadmapLines(m.content) : null;
  const replaced = o.replaced === true;
  const inPlace = m.kind !== 'roadmap' && !replaced;
  const chips = [pastChip(m, o.now), ...signalChips(m.id, o.signals)].filter((c) => c.value !== '');
  const source = sourceWords(m);
  const parts: SafeHtml[] = [
    html`<span class="fkind">${kindLabel(m.kind)}</span>`,
    ...(o.showProject && m.project ? [projectLink(m.project)] : []),
    html`<a class="card-link" href="${page}"><span class="visually-hidden">${t('inbox.facts.rowOpen')}</span>${when(m.updatedAt)}</a>`,
    writer(m.updatedBy),
    ...(source !== '' ? [html`<span class="fsrc">${source}</span>`] : []),
    ...chips,
  ];
  const acts = html`<span class="fact-acts"><a class="ghost sm" data-act="open" href="${page}">${t('inbox.facts.rowOpenAct')}</a><a class="ghost sm" data-act="edit" href="${page}#edit">${t('inbox.facts.rowEdit')}</a>${!replaced && replaceableKind(m) !== null ? html`<a class="ghost sm" data-act="replace" href="${page}#picker">${t('inbox.facts.rowReplace')}</a>` : ''}<a class="danger sm" data-act="forget" href="${page}#edit">${t('inbox.facts.rowForget')}</a></span>`;
  return html`<li class="${replaced ? 'frow rep' : 'frow'}" id="f-${m.id}" data-fact="${m.id}" data-base="${m.updatedAt}" data-kind="${m.kind}"${o.showProject ? html` data-show-project="1"` : ''}${inPlace ? '' : html` data-edit="no"`}>
${roadmap ?? html`<p class="ftext">${m.content}</p>`}
<p class="fmeta">${parts.map((p) => html`<span>${p}</span>`)}${acts}</p>
</li>`;
}
