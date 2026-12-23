import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeEmbedder } from '../memory/fakeEmbedder.js';
import { withFallback } from '../memory/remoteReranker.js';
import type { Reranker } from '../memory/reranker.js';
import { ProjectStore } from '../projects/store.js';
import { makeService } from '../testing/helpers.js';
import { PageService, type SectionHit } from './service.js';
import { PageStore } from './store.js';

const now = () => new Date('2026-11-03T10:00:00Z');
const QUESTION = 'tomato beds watering';
const FILLER = 'lorem ipsum dolor sit amet '.repeat(30);
// The shed's words for the question, and the one the reranker looks for, come after its first 500 characters.
const GARDEN = [
  '## Beds\nTomato beds watering plan for the tomato beds.',
  '## Hose\nTomato watering with the green hose.',
  '## Gate\nThe tomato crates wait by the gate.',
  `## Shed\n${FILLER}tomato beds watering zebra valve.`,
].join('\n\n');

type Ranking = { rerankPrior: number; altPoolWeight: number };

async function world(opts: { reranker?: Reranker; ranking?: () => Ranking; body?: string } = {}) {
  const given = makeService({ now });
  const pages = new PageService(new PageStore(given.db, now), createFakeEmbedder(), given.service, new ProjectStore(given.db, now), given.store, now,
    { reranker: opts.reranker, ranking: opts.ranking });
  const page = await pages.create({ title: 'Garden club', area: 'home', body: opts.body ?? GARDEN }, 'owner');
  const ask = async (text: string, limit: number, more: { alt?: string[]; accept?: Parameters<PageService['recallSections']>[0]['accept'] } = {}) => {
    const phrasings = await Promise.all((more.alt ?? []).map(async (t) => ({ text: t, vector: await pages.embedQuery(t), extra: true })));
    return pages.recallSections({ text, vector: await pages.embedQuery(text), limit, minSimilarity: 0.2, accept: more.accept, phrasings });
  };
  const searched = async (text: string, limit: number) => anchors(pages.search(text, await pages.embedQuery(text), limit, 0.2));
  return { pages, page, ask, searched };
}
const anchors = (hits: SectionHit[]) => hits.map((h) => h.anchor);

/** Scores 1 for a passage holding `word`, 0 otherwise, and keeps what it was given. */
function byWord(word: string) {
  const calls: { q: string; texts: string[] }[] = [];
  const reranker: Reranker = { async score(q, texts) { calls.push({ q, texts }); return texts.map((t) => (t.includes(word) ? 1 : 0)); } };
  return { calls, reranker };
}

test('the section whose best passage scores highest comes first, though the search alone put it later', async () => {
  const w = await world({ reranker: byWord('zebra').reranker });
  assert.equal((await w.searched(QUESTION, 4)).at(-1), 'shed');
  assert.equal(anchors(await w.ask(QUESTION, 4))[0], 'shed');
});

test('at most `limit` sections are shown, and one the search put beyond the limit can be among them', async () => {
  const w = await world({ reranker: byWord('zebra').reranker });
  assert.ok(!(await w.searched(QUESTION, 2)).includes('shed'));
  const shown = anchors(await w.ask(QUESTION, 2));
  assert.equal(shown.length, 2);
  assert.equal(shown[0], 'shed');
});

test('the reranker is asked once, with the question only and never its other phrasings', async () => {
  const r = byWord('zebra');
  const w = await world({ reranker: r.reranker });
  await w.ask(QUESTION, 4, { alt: ['riego del huerto', 'green hose'] });
  assert.deepEqual(r.calls.map((c) => c.q), [QUESTION]);
});

test('the reranker gets at most two passages of a section, each named and at most 500 characters of it', async () => {
  const r = byWord('zebra');
  const w = await world({ reranker: r.reranker });
  await w.ask(QUESTION, 4);
  const texts = r.calls[0]!.texts;
  const of = (heading: string) => texts.filter((t) => t.startsWith(`Garden club — ${heading}: `));
  assert.deepEqual(of('Beds'), ['Garden club — Beds: Tomato beds watering plan for the tomato beds.'], 'a short section has one passage');
  const shed = of('Shed').map((t) => t.slice('Garden club — Shed: '.length));
  assert.equal(shed.length, 2);
  assert.ok(shed[0]!.startsWith('lorem ipsum'), 'its start');
  assert.match(shed[1]!, /zebra valve/, 'and the part with the question\'s words');
  // The marks that say a passage was cut are not the section's characters.
  for (const part of shed) assert.ok(part.replace(/^…|…$/g, '').length <= 500, String(part.length));
  assert.equal(texts.length, 5);
});

test('a passage is named by the page title alone when the heading is empty or the same as the title', async () => {
  const r = byWord('zebra');
  const w = await world({ reranker: r.reranker, body: 'Tomato notes for everyone.\n\n## Garden club\nTomato club meets on Friday.' });
  await w.ask('tomato', 5);
  assert.deepEqual([...r.calls[0]!.texts].sort(), ['Garden club: Tomato club meets on Friday.', 'Garden club: Tomato notes for everyone.']);
});

test('a section that only another phrasing finds is shown', async () => {
  const w = await world({ body: '## Watering\nThe tomato beds are watered at dawn.\n\n## Riego\nEl riego del huerto empieza temprano.' });
  assert.deepEqual(anchors(await w.ask('tomato beds dawn', 5)), ['watering']);
  assert.deepEqual(anchors(await w.ask('tomato beds dawn', 5, { alt: ['riego del huerto'] })).sort(), ['riego', 'watering']);
});

test('`accept` also holds for what the other phrasings find', async () => {
  const w = await world({ body: '## Riego\nEl riego del huerto empieza temprano.' });
  const other = await w.pages.create({ title: 'Allotment', area: 'home', body: '## Huerto\nEl huerto comunal tiene riego por goteo.' }, 'owner');
  const alt = ['riego del huerto'];
  assert.equal((await w.ask('tomato beds dawn', 5, { alt })).length, 2);
  const shown = await w.ask('tomato beds dawn', 5, { alt, accept: (p) => p.id !== other.id });
  assert.deepEqual(shown.map((h) => h.page.id), [w.page.id]);
});

const broken: [string, Reranker['score']][] = [
  ['throws', async () => { throw new Error('model crashed'); }],
  ['gives the wrong number of scores', async (_q, texts) => texts.slice(1).map((_t, i) => i)],
  ['gives a score that is not a number', async (_q, texts) => texts.map((_t, i) => (i === 0 ? NaN : i))],
];
for (const [what, score] of broken) {
  test(`when the reranker ${what}, the search's order is given and the logged line holds no page text`, async (t: TestContext) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = await world({ reranker: { score } });
    assert.deepEqual(anchors(await w.ask(QUESTION, 3)), await w.searched(QUESTION, 3));
    assert.equal(errors.mock.callCount(), 1);
    const line = errors.mock.calls[0]!.arguments.map(String).join(' ');
    assert.match(line, /reranker failed on page sections/);
    assert.doesNotMatch(line, /garden|tomato|hose|crates|lorem|zebra/i);
  });
}

test('without a reranker the search\'s order is given', async () => {
  const w = await world();
  assert.deepEqual(anchors(await w.ask(QUESTION, 4)), await w.searched(QUESTION, 4));
});

test('an online reranker is never given a page passage', async () => {
  const r = byWord('zebra');
  const w = await world({ reranker: { ...r.reranker, online: true } });
  assert.deepEqual(anchors(await w.ask(QUESTION, 4)), await w.searched(QUESTION, 4));
  assert.deepEqual(r.calls, []);
});

test('behind an online reranker the one on this computer gets the passages and the online one gets nothing', async () => {
  const online = byWord('hose');
  const local = byWord('zebra');
  const w = await world({ reranker: withFallback({ ...online.reranker, online: true }, local.reranker) });
  assert.equal(anchors(await w.ask(QUESTION, 4))[0], 'shed');
  assert.deepEqual(online.calls, []);
  assert.equal(local.calls.length, 1);
});

test('with equal scores the search\'s order stays, with the rank prior of the settings', async () => {
  const w = await world({ reranker: byWord('no passage has this').reranker, ranking: () => ({ rerankPrior: 0.5, altPoolWeight: 1 }) });
  assert.deepEqual(anchors(await w.ask(QUESTION, 4)), await w.searched(QUESTION, 4));
});

test('the rank prior is read at each use and can outweigh a small difference in scores', async () => {
  let rerankPrior = 0;
  const w = await world({ reranker: byWord('zebra').reranker, ranking: () => ({ rerankPrior, altPoolWeight: 1 }) });
  assert.equal(anchors(await w.ask(QUESTION, 4))[0], 'shed');
  rerankPrior = 100;
  assert.deepEqual(anchors(await w.ask(QUESTION, 4)), await w.searched(QUESTION, 4));
});
