/*
 * The layout and colour fixes of the 2026-11-23 UX review: the First steps fold, the state dots told apart by shape, one
 * colour for "needs you", disabled buttons that look disabled, links in sentences underlined, the page editor's wrapping
 * title with a heading for screen readers, the sidebar's single lit place, and the landmarks.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runWithLocale } from '../i18n/index.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contrast, palettes as readPalettes, parse, propIn, rgb, type Rgb } from '../testing/css.js';
import { loggedIn, startTestApp } from '../testing/helpers.js';
import { firstStepsView, type Step } from './firstSteps.js';

const css = readFileSync(new URL('./static/style.css', import.meta.url), 'utf8');
const desk = readFileSync(new URL('./static/desk.css', import.meta.url), 'utf8');
const rules = parse(css);
const snapRules = parse(readFileSync(new URL('./phone-style.snapshot.css', import.meta.url), 'utf8'));
const deskRules = parse(desk);
const palettes = readPalettes(css) as Record<'light' | 'dark', Record<string, string>>;
const prop = (selector: string, name: string, media = ''): string | undefined => propIn(rules, selector, name, media);

const steps: Step[] = [
  { key: 'a', label: 'Add an assistant', done: true },
  { key: 'b', label: 'Sign it in', done: true },
  { key: 'c', label: 'Save your first memory', done: false, href: '/x', link: 'Do it' },
];

test('First steps is one fold: a row with the count, closed on a phone, opened by app.js on a wide screen', () => {
  const view = firstStepsView(steps, true, true).value;
  assert.match(view, /<section class="first-steps" aria-labelledby="first-steps-h"><details class="fs-fold" data-desk-open><summary><h2 id="first-steps-h">First steps<\/h2><span class="fs-count" data-done="2" data-total="3">2 of 3 done<\/span><span class="chev"><\/span><\/summary>/);
  assert.doesNotMatch(view, /<details class="fs-fold"[^>]* open[ >]/, 'the server never renders it open');
  // The steps, done ones included, and the hide form, are inside the fold.
  const fold = view.slice(view.indexOf('<details'), view.indexOf('</details>'));
  assert.match(fold, /fs-item is-done/);
  assert.match(fold, /first-steps-hide/);
});

test('First steps count in Spanish', () => {
  const view = runWithLocale('es', () => firstStepsView(steps, true, true).value);
  assert.match(view, /<h2 id="first-steps-h">Primeros pasos<\/h2><span class="fs-count" data-done="2" data-total="3">2 de 3 hechos<\/span>/);
});

test('the fold is a card row, the week card is its sentence on a phone, and the list gap is the spacing scale', () => {
  assert.equal(prop('.fs-fold > summary', 'min-height'), '52px');
  assert.equal(prop('.fs-fold > summary', 'border-radius'), 'var(--r-card)');
  assert.equal(prop('.mc-stats', 'display', '@media (max-width: 1099px)'), 'none');
  assert.equal(prop('.phome:not(.has-panel) > .plist', 'gap', '@media (max-width: 1099px)'), 'var(--s4)');
});

test('on the wide home the left block (.pleft: First steps, the empty line, the areas) spans the rows the right column uses', () => {
  const wide = '@media (min-width: 1100px)';
  const P = '.phome:not(.has-panel) > .plist';
  assert.equal(propIn(deskRules, `${P} > .pleft`, 'grid-row', wide), '5 / span 4');
  assert.equal(propIn(deskRules, `${P} > .pleft`, 'grid-column', wide), '1');
  assert.equal(propIn(deskRules, `${P} > .pnotes`, 'grid-column', wide), '1 / -1');
  // No rule depends on First steps any more: the wrapper makes the two columns independent.
  assert.doesNotMatch(desk, /:has\(> \.first-steps\)/);
  // An empty brain keeps the same placement: pinning .pleft to one row would push For you far below its heading
  // when First steps and For you both show.
  assert.doesNotMatch(desk, /\.empty\)\s*>\s*\.pleft\s*\{[^}]*grid-row/);
  assert.equal(prop('.pleft', 'display'), 'contents', 'on a phone the wrappers add no box');
});

test('the plain home: For you, then one wrapper holding First steps, the empty line and the areas', async (t) => {
  const app = await startTestApp({ statusDir: mkdtempSync(join(tmpdir(), 'brainai-ux-')) });
  t.after(() => app.close());
  const f = await loggedIn(app);
  app.deps.registry.create('wildlog', { state: 'open', area: 'apps' }, 'owner');
  const home = await (await f('/')).text();
  const left = home.indexOf('<div class="pleft">');
  assert.ok(left > 0 && home.indexOf('class="first-steps"') > left && home.indexOf('class="pareas"') > home.indexOf('class="first-steps"'));
  // The list pane beside an open project keeps its flat markup.
  const beside = await (await f('/?project=wildlog')).text();
  assert.doesNotMatch(beside, /class="pleft"|class="pnotes"/);
});

test('state dots differ in shape as well as hue: filled, a dot in a ring, a hollow ring', () => {
  assert.equal(prop('.pdot.d-on', 'background'), 'var(--added)');
  // The ring is drawn inside the 8px box, so all three dots share one footprint and one gap to their text.
  // A border ring (sharp at 1x and 2x), not a gradient: 1px ring, 1px gap, a 4px dot.
  assert.equal(prop('.pdot.d-wait', 'border'), '1px solid var(--accent)');
  assert.equal(prop('.pdot.d-wait', 'padding'), '1px');
  assert.equal(prop('.pdot.d-wait', 'box-sizing'), 'border-box');
  assert.doesNotMatch(prop('.pdot.d-wait', 'background') ?? '', /gradient/);
  assert.equal(prop('.pdot.d-quiet', 'background'), 'transparent');
  assert.match(prop('.pdot.d-quiet', 'box-shadow') ?? '', /var\(--field-border\)/);
});

test('"needs you" is the accent everywhere: the health chip and the waiting dot, never the amber of "soon"', () => {
  assert.match(prop('.chip.hl-needs', 'color') ?? '', /var\(--accent\)/);
  assert.match(prop('.chip.hl-needs', 'background') ?? '', /var\(--accent\)/);
  assert.doesNotMatch(css, /hl-needs[^}]*--attention/);
  assert.equal(prop('.chip.soon', 'color'), 'var(--attention)');
  assert.equal(prop('.ir-dot.d-disagree', 'background'), 'var(--accent)');
});

test('the Needs you chip is readable: accent text on its 8% tint is at least 4.5:1 in light and dark', () => {
  const mix = (a: Rgb, b: Rgb, p: number): Rgb => a.map((x, i) => Math.round(x * p + b[i]! * (1 - p))) as Rgb;
  const light = palettes.light, dark = palettes.dark;
  assert.match(prop('.chip.hl-needs', 'background') ?? '', /accent\) 8%/);
  assert.ok(contrast(rgb(light['accent']!), mix(rgb(light['accent']!), rgb(light['surface']!), 0.08)) >= 4.5, 'light');
  assert.ok(contrast(rgb(dark['accent']!), mix(rgb(dark['accent']!), rgb(dark['surface']!), 0.16)) >= 4.5, 'dark');
});

test('only the pressed button looks busy: the others are held, not dimmed', () => {
  assert.equal(prop('button:disabled:not([data-held])', 'opacity'), '0.45');
  assert.equal(prop('button[aria-busy="true"]', 'opacity'), '0.45');
  const js = readFileSync(new URL('./static/desk.js', import.meta.url), 'utf8');
  assert.match(js, /if \(b === e\.submitter\) b\.setAttribute\('aria-busy', 'true'\); else b\.dataset\.held = ''/);
  assert.match(js, /delete b\.dataset\.held/);
});

test('a link inside a sentence is underlined, and a task keeps its words whole in a narrow rail', () => {
  assert.equal(prop('p:not(.crumb, .rail-link, .foot-link, .more-link) a:not([class])', 'text-decoration'), 'underline');
  assert.equal(prop('.check-text', 'overflow-wrap'), 'break-word');
  assert.equal(prop('.checks > li > .chip', 'grid-column', '@container (max-width: 20rem)'), '2');
});

test('the page title field wraps and is focused in ink; the next step is not drawn in the narrow list', () => {
  assert.equal(prop('.ptitle-input', 'field-sizing'), 'content');
  assert.equal(prop('.ptitle-input', 'min-height'), '0');
  assert.equal(prop('.ptitle-input:focus', 'border-bottom-color'), 'var(--fg)');
  assert.equal(propIn(deskRules, '.phome.has-panel > .plist .prow-next', 'display', '@media (min-width: 1100px)'), 'none');
});

test('one place is lit at a time in the sidebar: the section you are on, under its place as a heading', () => {
  assert.equal(propIn(deskRules, '.side-sub[aria-current="page"]', 'background', '@media (min-width: 1100px)'), 'var(--primary)');
  assert.equal(propIn(deskRules, '.side-place[aria-current="true"]', 'background', '@media (min-width: 1100px)'), 'none');
});

test('Skills lights only its own section, and a page reads with a labelled rail', async (t) => {
  const app = await startTestApp();
  t.after(() => app.close());
  const f = await loggedIn(app);
  const skills = await (await f('/skills')).text();
  assert.match(skills, /<a class="side-place" href="\/pages" aria-current="true">Pages<\/a>/);
  assert.match(skills, /<a class="side-sub" href="\/skills" aria-current="page">Skills<\/a>/);
  const page = await app.deps.pages.create({ title: 'Wine cellar', area: 'start', body: '## Stack\nSwiftUI.' }, 'owner');
  const view = await (await f(`/pages/${page.id}`)).text();
  assert.doesNotMatch(view, /<aside/, 'the rail is not a complementary landmark inside main');
  assert.match(view, /<section class="paside" aria-label="About this page">/);
  const edit = await (await f(`/pages/${page.id}/edit`)).text();
  assert.match(edit, /<h1 class="visually-hidden">Editing Wine cellar<\/h1>/);
  assert.match(edit, /<textarea name="title" class="ptitle-input" rows="1"/);
});

test('Projects: the idea field is the first control after the heading, and the Tools notes are not flex rows', async (t) => {
  const app = await startTestApp();
  t.after(() => app.close());
  const f = await loggedIn(app);
  const home = await (await f('/')).text();
  assert.match(home, /<h1>Projects[\s\S]*?<\/h1>\s*<form method="post" action="\/projects\/ideas" class="idea">/);
  assert.equal(prop('.meta.note', 'display'), 'block');
  assert.equal(prop('ul.group + .meta.note', 'margin-top'), 'var(--s7)');
});

test('the title: Enter saves (not while composing), a newline becomes a space, and a phone shows Done', async (t) => {
  const js = readFileSync(new URL('./static/editor-cm.js', import.meta.url), 'utf8');
  assert.match(js, /e\.key !== 'Enter' \|\| e\.isComposing \|\| e\.keyCode === 229/);
  assert.match(js, /form\.requestSubmit\(save \?\? undefined\)/);
  assert.match(js, /setSelectionRange\(at, at\)/);
  const app = await startTestApp();
  t.after(() => app.close());
  const f = await loggedIn(app);
  const page = await app.deps.pages.create({ title: 'Wine cellar', area: 'start', body: '## Stack\nSwiftUI.' }, 'owner');
  const edit = await (await f(`/pages/${page.id}/edit`)).text();
  assert.match(edit, /<textarea name="title"[^>]* enterkeyhint="done"/);
  const res = await f(`/pages/${page.id}`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ base: '1', title: 'Wine\r\n cellar', project: '', area: 'start', body: '## Stack\nSwiftUI.', intent: 'save' }) });
  assert.equal(res.status, 303);
  assert.equal(app.deps.pages.get(page.id)!.title, 'Wine cellar');
});

test('ticking a first step on the client updates the "N of M done" count, in both languages', async () => {
  const js = readFileSync(new URL('./static/app.js', import.meta.url), 'utf8');
  assert.match(js, /querySelector\('\.fs-count'\)/);
  assert.match(js, /T\('client\.firstSteps\.progress'/);
  assert.match(firstStepsView(steps, true, true).value, /<span class="fs-count" data-done="2" data-total="3">2 of 3 done<\/span>/);
  const { tIn } = await import('../i18n/index.js');
  assert.equal(tIn('es', 'client.firstSteps.progress', { done: 3, total: 6 }), '3 de 6 hechos');
});

test('a meta line part wraps instead of being cut with an ellipsis; only the one-line card and list rows keep the ellipsis', () => {
  const li = prop('.meta-line > li', 'white-space');
  assert.notEqual(li, 'nowrap', 'a long tag list or title must wrap, not end in "…"');
  assert.equal(prop('.meta-line > li', 'text-overflow'), undefined);
  assert.match(prop('.meta-line > li', 'overflow-wrap') ?? '', /break-word|anywhere/);
  // The single-line places say so themselves.
  assert.equal(prop('.pcard-foot .meta-line > li', 'white-space'), 'nowrap');
  assert.equal(prop('.pcard-foot .meta-line > li', 'text-overflow'), 'ellipsis');
  assert.match(desk, /\.desk-list \.cards\.list \.meta-line > li \{[^}]*white-space: nowrap[^}]*text-overflow: ellipsis/);
});

// ---- Lost styles and clipped panes (UI bug fixes, task 2) ----

test('page notes are not laid out by the Projects home rule, and note cards match the list the page renders', () => {
  // The page renders <section class="pnotes"><h2>..</h2><ul><li>..</li></ul></section>; the home's wrapper is a <div>.
  const display = rules.filter((r) => r.decls.display === 'contents' && r.media === '').flatMap((r) => r.selectors);
  assert.ok(!display.includes('.pnotes'), 'a bare .pnotes would hit the page notes section');
  assert.ok(display.includes('div.pnotes'));
  const pageViews = readFileSync(new URL('./pageViews.ts', import.meta.url), 'utf8');
  assert.match(pageViews, /<section class="pnotes" id="\$\{NOTES_ID\}"><h2>[^]*?<ul>/);
  assert.equal(prop('.pnotes > ul > li', 'padding'), '0.5rem 0.625rem');
  assert.match(prop('.pnotes > ul > li', 'border') ?? '', /1px solid/);
  assert.equal(prop('.pnotes > ul > li.open', 'border-color')?.startsWith('color-mix'), true);
  assert.equal(prop('.pnotes > ul > li p', 'overflow-wrap'), 'anywhere');
  for (const r of rules) for (const s of r.selectors) assert.doesNotMatch(s, /\.pnotes > li/, 'no card rule may need li to be a direct child');
});

test('the Projects home keeps display: contents on its own notes column', () => {
  const projects = readFileSync(new URL('./projectsViews.ts', import.meta.url), 'utf8');
  assert.match(projects, /<div class="pnotes">/);
  assert.equal(prop('div.pnotes', 'display'), 'contents');
  assert.equal(prop('.pleft', 'display'), 'contents');
});

test('skill history rows carry the padding and current-row background without a link', () => {
  const skills = readFileSync(new URL('./skillViews.ts', import.meta.url), 'utf8');
  assert.match(skills, /<ol class="vers vers-rows">/);
  assert.equal(prop('.vers-rows > li', 'padding'), '0.625rem 0.875rem');
  assert.equal(prop('.vers-rows > li', 'display'), 'flex');
  assert.equal(prop('.vers-rows > li', 'flex-direction'), 'column');
  assert.equal(prop('.vers-rows > li.on', 'background'), 'var(--raised)');
  assert.equal(prop('.vers-rows > li > form', 'align-self'), 'flex-start', 'the Restore form keeps its natural width');
  assert.equal(prop('.vers-rows > li > form', 'margin-top'), '0.375rem');
  // The page history list (links in rows) keeps its own rules.
  assert.equal(prop('.vers > li.on a', 'background'), 'var(--raised)');
});

test('picture review rows sit in the group card with one divider and its inner padding', () => {
  assert.equal(prop('.pr-card', 'border-bottom'), undefined, 'ul.group already draws the divider between rows');
  assert.match(prop('.pr-card', 'padding') ?? '', /^14px 16px$/);
});

test('with a notice above them the split panes flex inside main at 1100px and wider', () => {
  const D = '@media (min-width: 1100px)';
  const dp = (sel: string, name: string): string | undefined => propIn(deskRules, sel, name, D);
  const layouts: [string, string][] = [
    ['body.app:has(main > .phome.has-panel) main', '.phome.has-panel'],
    ['body.app:has(main > .desk-panes) main', '.desk-panes'],
    ['body.app:has(main > .inbox) main', '.inbox'],
  ];
  for (const [main, panes] of layouts) {
    assert.equal(dp(main, 'display'), 'flex', main);
    assert.equal(dp(main, 'flex-direction'), 'column', main);
    assert.equal(dp(main, 'height'), '100dvh', main);
    assert.equal(dp(panes, 'flex'), '1', panes);
    assert.equal(dp(panes, 'min-height'), '0', panes);
    assert.equal(dp(panes, 'height'), undefined, `${panes} must not claim the whole window beside a notice`);
    // Below 1100px (and in style.css) nothing about main changes.
    for (const r of [...rules, ...deskRules]) if (r.selectors.includes(main) && r.media !== D) assert.notEqual(r.decls.display, 'flex', `${main} outside the wide media query`);
  }
  assert.match(desk, /html\[data-offline\] body\.app:has\(main > \.inbox\) main \{ height: calc\(100dvh - 2\.25rem\); \}/);
  assert.match(desk, /html\[data-offline\] body\.app:has\(main > \.desk-panes\) main,/);
});

test('a hidden Area label in the Details fold is really hidden, because the fold sets display on its labels', () => {
  assert.equal(prop('.pdetails-body label', 'display'), 'flex');
  assert.equal(prop('.pdetails-body label[hidden]', 'display'), 'none', 'a rule that sets display beats the hidden attribute, so it is said again');
  const snap = readFileSync(new URL('./phone-style.snapshot.css', import.meta.url), 'utf8');
  assert.match(snap, /^\.pdetails-body label\[hidden\] \{ display: none; \}$/m, 'the phone snapshot carries the same rule');
});

test('the editor\'s hidden Add picture button is really hidden without JavaScript, because buttons set display', () => {
  assert.equal(prop('.ptool[hidden]', 'display'), 'none', 'a rule that sets display beats the hidden attribute, so it is said again');
  const snap = readFileSync(new URL('./phone-style.snapshot.css', import.meta.url), 'utf8');
  assert.match(snap, /^\.ptool\[hidden\] \{ display: none; \}$/m, 'the phone snapshot carries the same rule');
});

test('below the desktop boundary the back link above a skill page starts where its centred column starts', () => {
  const narrow = '@media (max-width: 1099px)';
  assert.equal(prop('.crumb.back:has(+ .pages-wrap.solo)', 'max-width', narrow), prop('.pages-wrap.solo', 'max-width'), 'the same width as the column it sits above');
  assert.equal(prop('.crumb.back:has(+ .pages-wrap.solo)', 'margin-inline', narrow), 'auto');
  // From 1100px desk.css starts that column at the edge, so the back link must not be centred there.
  assert.equal(prop('.crumb.back:has(+ .pages-wrap.solo)', 'margin-inline'), undefined);
});

test('a changed word is struck through when removed and underlined when added, on a tint, in the chg text and in the line lists', () => {
  for (const [name, r] of [['style.css', rules], ['phone snapshot', snapRules]] as const) {
    const at = (selector: string, p: string) => propIn(r, selector, p, '');
    for (const sel of ['.chg del', '.dlist del', '.chg ins', '.dlist ins']) assert.ok(at(sel, 'background'), `${name} ${sel}`);
    assert.equal(at('.chg del', 'text-decoration'), 'line-through', name);
    assert.equal(at('.chg ins', 'text-decoration'), 'underline', name);
    assert.match(at('.chg del', 'background') ?? '', /var\(--error\)/, name);
    assert.match(at('.chg ins', 'background') ?? '', /var\(--w-grok\)/, name);
    assert.equal(at('.chg', 'white-space'), 'pre-wrap', name);
  }
});

test('changed words are readable: the text colour on its tint, even over a changed line, is at least 4.5:1 in light and dark', () => {
  const mix = (a: Rgb, b: Rgb, p: number): Rgb => a.map((x, i) => Math.round(x * p + b[i]! * (1 - p))) as Rgb;
  for (const r of [rules, snapRules]) {
    assert.match(propIn(r, '.chg del', 'background', '') ?? '', /var\(--error\) 30%/);
    assert.match(propIn(r, '.chg ins', 'background', '') ?? '', /var\(--w-grok\) 30%/);
    assert.equal(propIn(r, '.chg del', 'color', ''), 'var(--fg)');
    assert.equal(propIn(r, '.chg ins', 'color', ''), 'var(--fg)');
  }
  for (const [name, p] of [['light', palettes.light], ['dark', palettes.dark]] as const) {
    for (const ground of ['surface', 'raised']) {
      const base = rgb(p[ground]!);
      // On the card, and over the line tint of a changed History line (12% red, 14% green).
      const removed = [base, mix(rgb(p['error']!), base, 0.12)], added = [base, mix(rgb(p['w-grok']!), base, 0.14)];
      for (const under of removed) assert.ok(contrast(rgb(p['fg']!), mix(rgb(p['error']!), under, 0.30)) >= 4.5, `${name} removed on ${ground}`);
      for (const under of added) assert.ok(contrast(rgb(p['fg']!), mix(rgb(p['w-grok']!), under, 0.30)) >= 4.5, `${name} added on ${ground}`);
    }
  }
});

// ---- The Facts list as a comfortable list ----

test('a fact row shows its text in full size and whole: wrapped, never cut, never wider than the screen', () => {
  assert.equal(prop('.ftext', 'font-size'), 'var(--t-prose)');
  assert.equal(prop('.ftext', 'line-height'), '1.6');
  assert.equal(prop('.ftext', 'white-space'), 'pre-wrap');
  assert.equal(prop('.ftext', 'overflow-wrap'), 'anywhere');
  assert.equal(prop('.ftext', 'display'), undefined, 'no clamp in the comfortable look');
  assert.equal(prop('.ftext', '-webkit-line-clamp'), undefined);
  assert.equal(prop('.frow', 'padding'), '16px 12px 12px');
  assert.equal(prop('.frow', 'margin'), '0 -12px');
  assert.equal(prop('.fmeta', 'font-size'), 'var(--t-meta)');
  assert.equal(prop('.fkind', 'color'), 'var(--ink2)');
  assert.equal(prop('.fkind', 'font-weight'), '600');
});

test('the two-line clamp is only under Compact and beside an open sheet', () => {
  assert.equal(prop('html[data-density="compact"] .flist .ftext', '-webkit-line-clamp'), '2');
  assert.equal(prop('html[data-density="compact"] .flist .ftext', 'font-size'), 'var(--t-sub)');
  assert.equal(prop('html[data-density="compact"] .flist .frow', 'padding'), '8px 12px 4px');
  assert.equal(propIn(deskRules, 'html .desk-list .flist .ftext', '-webkit-line-clamp', '@media (min-width: 1100px)'), '2');
  const clamps = rules.filter((r) => r.decls['-webkit-line-clamp'] !== undefined && r.selectors.some((s) => /\.ftext/.test(s)));
  assert.deepEqual(clamps.flatMap((r) => r.selectors), ['html[data-density="compact"] .flist .ftext']);
});

test('a row\'s actions show on hover and where focus is inside, and always where there is no hover', () => {
  assert.equal(prop('.fact-acts', 'opacity'), '0');
  assert.equal(prop('.frow:focus-within .fact-acts', 'opacity'), '1');
  assert.equal(prop('.fact-acts', 'opacity', '@media (hover: none)'), '1');
  assert.equal(prop('.frow:hover .fact-acts', 'opacity', '@media (hover: hover) and (pointer: fine)'), '1');
  assert.equal(prop('.fmeta', 'display'), 'flex', 'a row says it is a row: the global form and .actions rules do not reach it');
  assert.equal(prop('.fact-acts', 'margin-left'), 'auto');
});

test('the whole row is the link only beside an open sheet', () => {
  assert.equal(propIn(deskRules, '.desk-list .frow .card-link::after', 'position', '@media (min-width: 1100px)'), 'absolute');
  assert.equal(propIn(deskRules, '.desk-list .frow .card-link::after', 'inset', '@media (min-width: 1100px)'), '0');
  assert.equal(prop('.frow', 'position'), 'relative');
  assert.ok(!rules.some((r) => r.selectors.some((s) => /card-link::after/.test(s))), 'style.css never stretches it');
  assert.equal(propIn(deskRules, '.desk-list .fact-acts', 'display', '@media (min-width: 1100px)'), 'none');
});


const HOVER = '@media (hover: hover) and (pointer: fine)';

test('the actions leave the line only where there is hover, so every row is as tall at rest; without hover they stay in the flow', () => {
  assert.equal(prop('.fact-acts', 'position'), undefined, 'in the flow by default');
  assert.equal(prop('.fact-acts', 'position', HOVER), 'absolute');
  assert.equal(prop('.fact-acts', 'right', HOVER), '12px');
  assert.equal(prop('.fact-acts', 'background', HOVER), 'var(--raised)');
  assert.equal(prop('.fact-acts', 'pointer-events', HOVER), 'none');
  assert.equal(prop('.frow:hover .fact-acts', 'pointer-events', HOVER), 'auto');
  assert.equal(prop('.frow:focus-within .fact-acts', 'pointer-events', HOVER), 'auto');
  assert.equal(prop('.fact-acts', 'visibility'), undefined, 'visibility:hidden would take the links out of the tab order');
  assert.equal(prop('.fact-acts', 'visibility', HOVER), undefined);
  assert.equal(prop('.fact-acts', 'position', '@media (hover: none)'), undefined);
  assert.equal(prop('.fact-acts', 'opacity', '@media (hover: none)'), '1');
});

test('a row\'s separator is a straight line the width of the text column, not a border that curls with the radius', () => {
  assert.equal(prop('.frow', 'border-bottom'), undefined);
  assert.equal(prop('.frow::after', 'left'), '12px');
  assert.equal(prop('.frow::after', 'right'), '12px');
  assert.equal(prop('.frow::after', 'height'), '1px');
  assert.equal(prop('.frow::after', 'background'), 'var(--line)');
  assert.equal(prop('.frow:last-child::after', 'display'), 'none');
  assert.equal(prop('.frow:hover::after', 'display', HOVER), 'none');
  assert.equal(prop('.frow', 'border-radius'), 'var(--r-inset)');
});

test('the dot of the details line follows each item, so a wrapped line never starts with one', () => {
  const after = '.fmeta > span:not(.fact-acts):has(+ span:not(.fact-acts))::after';
  assert.equal(prop(after, 'content'), '"\\00b7"');
  assert.equal(prop('.fmeta > span:not(.fact-acts) + span:not(.fact-acts)::before', 'content'), undefined);
});

test('the density switch is a row of its own with the quick views, wrapping on a phone', () => {
  assert.equal(prop('.fbar', 'display'), 'flex');
  assert.equal(prop('.fbar', 'justify-content'), 'space-between');
  assert.equal(prop('.fbar', 'flex-wrap'), 'wrap');
  assert.equal(prop('.fbar > .seg.density', 'display'), 'none');
  assert.equal(prop('.js .fbar > .seg.density', 'display'), 'inline-flex');
  assert.equal(prop('form.frow-filters > .seg.density', 'display'), undefined);
});

test('the in-place editor: a surface textarea with the strong border and the focus ring (ink: orange is for what needs you), in the text\'s own size; the foot is a row, not a form', () => {
  assert.equal(prop('.fed-text', 'background'), 'var(--surface)');
  assert.equal(prop('.fed-text', 'border'), '1px solid var(--line-strong)');
  assert.equal(prop('.fed-text', 'font-size'), 'var(--t-prose)');
  assert.equal(prop('.fed-text', 'line-height'), '1.6');
  assert.equal(prop('.fed-text', 'border-radius'), 'var(--r-inset)');
  assert.match(prop('.fed-text', 'box-shadow') ?? '', /var\(--focus\) 14%/);
  assert.equal(prop('.fed-text:focus', 'border-color'), 'var(--focus)');
  assert.equal(prop('html[data-density="compact"] .fed-text', 'font-size'), 'var(--t-sub)');
  assert.equal(prop('.fed-foot', 'display'), 'flex');
  assert.equal(prop('.fed-btns', 'margin-left'), 'auto');
  assert.equal(prop('.fed-count.over', 'color'), 'var(--error)');
  assert.equal(prop('.fed-btns > button', 'flex'), 'none', 'the global .actions button rule is not used');
});

test('a row being edited hides its text and actions (also under Compact), loses its hover tint and keeps its details line', () => {
  assert.equal(prop('html .flist .frow.editing > .ftext', 'display'), 'none');
  assert.equal(prop('.frow.editing .fact-acts', 'display'), 'none');
  assert.equal(prop('.frow.editing:hover', 'background', HOVER), 'transparent');
  assert.equal(prop('.frow.editing::after', 'display'), 'none');
  assert.equal(prop('.frow.editing .fmeta', 'display'), undefined);
});

test('the Forget question is a dialog of its own, in both widths', () => {
  assert.equal(prop('.fdlg', 'background'), 'var(--surface)');
  assert.equal(prop('.fdlg', 'border-radius'), 'var(--r-card)');
  assert.equal(prop('.fdlg-btns', 'display'), 'flex');
  assert.equal(prop('.fdlg-btns', 'justify-content'), 'flex-end');
});
