import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loggedIn, startTestApp } from '../testing/helpers.js';
import { boardColumns, boardView, DONE_SHOWN } from './boardViews.js';
import type { Home, ProjectCard } from '../projects/service.js';

const owner = { type: 'owner' } as const;

/** A card with only what the board reads. */
const card = (name: string, dot: ProjectCard['dot'], lastTouched: string, more: Partial<ProjectCard> = {}): ProjectCard =>
  ({ project: { name, oneLiner: null }, roadmap: null, next: null, lastTouched, quietDays: null, waiting: 0, late: 0, soonestDue: null, newActivity: false, notPushed: false, dot, safeWarning: false, health: null, ...more }) as unknown as ProjectCard;
const home = (sections: Partial<Home['sections'][number]>[]): Home =>
  ({ sections: sections.map((s) => ({ area: null, live: [], quiet: [], ideas: [], parked: [], done: [], lifeAreas: [], ...s })), subs: {} }) as unknown as Home;
const names = (xs: { card: ProjectCard }[]) => xs.map((x) => x.card.project.name);

test('the board puts each open project in the column of its dot, and ideas, parked and done in theirs', () => {
  const cols = boardColumns(home([
    { area: 'apps', live: [card('a-wait', 'wait', '2026-12-09'), card('a-on', 'on', '2026-12-08')], quiet: [card('a-quiet', 'quiet', '2026-11-01'), card('a-quiet-wait', 'wait', '2026-11-02')], ideas: [card('a-idea', 'quiet', '2026-12-01')] },
    { area: 'work', parked: [card('w-parked', 'quiet', '2026-10-01')], done: [card('w-done', 'quiet', '2026-09-01')], lifeAreas: [card('finances', 'on', '2026-12-10')] },
  ]));
  assert.deepEqual(names(cols.wait), ['a-wait', 'a-quiet-wait'], 'a quiet project that waits on you still needs you');
  assert.deepEqual(names(cols.on), ['a-on']);
  assert.deepEqual(names(cols.quiet), ['a-quiet']);
  assert.deepEqual(names(cols.ideas), ['a-idea']);
  assert.deepEqual(names(cols.parked), ['w-parked']);
  assert.deepEqual(names(cols.done), ['w-done']);
  assert.ok(!Object.values(cols).flat().some((x) => x.card.project.name === 'finances'), 'areas of life stay off the board');
  assert.equal(cols.parked[0].area, 'work', 'a card keeps its area');
});

test('Needs you puts late work first, then the soonest due, then the most recent; other columns are newest first', () => {
  const cols = boardColumns(home([{ live: [
    card('recent', 'wait', '2026-12-10'),
    card('due-later', 'wait', '2026-12-01', { soonestDue: '2026-12-20' }),
    card('late', 'wait', '2026-11-01', { late: 1 }),
    card('due-soon', 'wait', '2026-12-02', { soonestDue: '2026-12-12' }),
    card('on-old', 'on', '2026-12-01'),
    card('on-new', 'on', '2026-12-09'),
  ] }]));
  assert.deepEqual(names(cols.wait), ['late', 'due-soon', 'due-later', 'recent']);
  assert.deepEqual(names(cols.on), ['on-new', 'on-old']);
});

async function start(t: TestContext) {
  const app = await startTestApp();
  t.after(() => app.close());
  return { app, f: await loggedIn(app) };
}

test('/board shows the four columns from the registry, with the idea under Later and a link back to the list', async (t) => {
  const { app, f } = await start(t);
  app.deps.registry.create('garden-site', { state: 'open', area: 'apps' }, 'owner');
  app.deps.registry.create('recipe-box', { state: 'idea', area: 'apps' }, 'owner');
  await app.deps.service.remember({ kind: 'summary', content: 'garden-site status: building the sign-in', project: 'garden-site' }, owner);
  const res = await f('/board');
  assert.equal(res.status, 200);
  const body = await res.text();
  for (const id of ['bc-wait', 'bc-on', 'bc-quiet', 'bc-later']) assert.match(body, new RegExp(`<h2 id="${id}">`), id);
  const later = body.slice(body.indexOf('id="bc-later"'));
  assert.match(later, /<h3 class="bsub">Ideas <span class="n">1<\/span><\/h3>[\s\S]*?<span class="pcard-name">recipe-box<\/span>/);
  assert.match(body, /<a class="pcard bcard" href="\/\?project=garden-site#panel">/);
  assert.match(body, /<a class="button sm" href="\/">View as list<\/a>/);
});

test('the board has no Done fold until something is done, and then shows at most DONE_SHOWN with the rest counted', async (t) => {
  const { app, f } = await start(t);
  app.deps.registry.create('only-open', { state: 'open' }, 'owner');
  assert.doesNotMatch(await (await f('/board')).text(), /class="fold bdone"/);
  for (let i = 0; i < DONE_SHOWN + 2; i++) app.deps.registry.create(`finished-${i}`, { state: 'done' }, 'owner');
  const body = await (await f('/board')).text();
  const fold = body.slice(body.indexOf('class="fold bdone"'));
  assert.match(fold, /Done <span class="n">10<\/span>/);
  assert.equal(fold.split('class="pcard bcard"').length - 1, DONE_SHOWN);
  assert.match(fold, /<p class="quiet bmore">And 2 more<\/p>/);
});

test('the board is reached from the sidebar under Projects and from the Projects page links', async (t) => {
  const { app, f } = await start(t);
  app.deps.registry.create('one', { state: 'open' }, 'owner');
  const board = await (await f('/board')).text();
  assert.match(board, /<a class="side-sub" href="\/board" aria-current="page">Board<\/a>/);
  const home = await (await f('/')).text();
  assert.match(home, /<p class="home-links">[\s\S]*?<a href="\/board">Board<\/a><a href="\/graph">/);
});

test('board.css uses tokens only and is linked on every page after tree.css', async (t) => {
  const css = readFileSync(new URL('./static/board.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-f]{3,8}\b|rgba?\(/i, 'no colour literals');
  const { f } = await start(t);
  assert.match(await (await f('/board')).text(), /tree\.css[^"]*">\s*<link rel="stylesheet" href="[^"]*board\.css/);
});

test('a late project with work only on the Mac keeps both chips on the board, with its reasons readable', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const late = card('late-unpushed', 'wait', '2026-12-09', {
    late: 1, soonestDue: '2026-12-08', waiting: 1, notPushed: true, safeWarning: true,
    health: { state: 'needs_you', reasons: [{ kind: 'needs_you', text: 'sign the form', due: '2026-12-08', days: -2 }, { kind: 'at_risk', count: 3, uncommitted: 0 }] },
  });
  const body = boardView(home([{ live: [late] }]), now).value;
  const c = body.slice(body.indexOf('class="pcard bcard"'));
  assert.match(c.slice(0, c.indexOf('</a>')), /<span class="chip late"><time class="day" datetime="2026-12-08">2 days late<\/time><\/span><span class="chip hl hl-risk" data-health="at_risk"[^>]*>At risk<\/span>/, 'the due chip, then At risk');
  assert.match(c, /aria-describedby="hw-late-unpushed"/);
  assert.match(c, /<span id="hw-late-unpushed" hidden>[^<]+<\/span>/);
});

test('a quiet project whose open sub-project waits on you moves to Needs you, and its card says so', () => {
  const root = card('conciliaciones', 'quiet', '2026-11-01');
  const branch = { ...card('conciliaciones/sucursal-1', 'wait', '2026-12-09', { late: 1, soonestDue: '2026-12-01' }), project: { name: 'conciliaciones/sucursal-1', oneLiner: null, state: 'open' } } as unknown as ProjectCard;
  const parkedBranch = { ...card('conciliaciones/sucursal-2', 'wait', '2026-12-09'), project: { name: 'conciliaciones/sucursal-2', oneLiner: null, state: 'parked' } } as unknown as ProjectCard;
  const h = { ...home([{ quiet: [root], live: [card('fresh', 'wait', '2026-12-10')] }]), subs: { conciliaciones: [branch, parkedBranch] } } as unknown as Home;
  const cols = boardColumns(h);
  assert.deepEqual(names(cols.wait), ['conciliaciones', 'fresh'], 'the branch is late, so its root comes first');
  assert.equal(cols.wait[0].subsWaiting, 1, 'a parked branch does not count');
  assert.deepEqual(names(cols.quiet), []);
  const body = boardView(h, new Date('2026-12-10T12:00:00Z')).value;
  assert.match(body, /1 sub-project needs you/);
  const rootCard = body.slice(body.indexOf('href="/?project=conciliaciones#panel"'));
  assert.match(rootCard.slice(0, rootCard.indexOf('</a>')), /<span class="chip late"><time class="day" datetime="2026-12-01">/, "the branch's late date shows on the root's card");
});
