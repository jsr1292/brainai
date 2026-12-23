import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCases } from '../memory/recallTest.js';
import type { Kind } from '../memory/types.js';
import { makePages, makeService } from '../testing/helpers.js';
import {
  formatSearchReport, formatSectionReport, parseTestFile, runSearchTest, runSectionTest, type SectionReport,
} from './searchTest.js';

const owner = { type: 'owner' } as const;
const QUERY = 'garden shed roof paint';
const EXACT = 'garden shed roof paint';
const LONGER = 'garden shed roof paint was bought in spring from the hardware stall';
const UNRELATED = 'the ferry timetable changes every winter';

async function brain() {
  const given = makeService();
  // A fact's project is searched too: one that must not be found goes in a project that shares no word with the question.
  const save = async (content: string, kind: Kind = 'decision', project = content === UNRELATED ? 'harbour' : 'garden') =>
    (await given.service.remember({ kind, content, project, allowDuplicate: true }, owner) as { memory: { id: string } }).memory.id;
  return { ...given, save };
}

test('a question file mixes the three kinds, each read with its own fields', () => {
  const file = [
    { q: 'one', expect: ['a'], tags: ['old'] },
    { q: 'two', needs: ['a', 'b', 'a'], project: 'garden', kind: 'decision', limit: 3, since: '2026-01-02', until: '2026-02-03', replaced: true, alt: ['dos'], tags: ['real'] },
    { q: 'three', page: 'p1', section: 'beds', alt: ['tres'], tags: ['page'] },
  ];
  assert.deepEqual(parseTestFile(JSON.stringify(file)), {
    questions: [{ q: 'one', expect: ['a'], tags: ['old'] }],
    searches: [{ q: 'two', needs: ['a', 'b'], project: 'garden', kind: 'decision', limit: 3, since: '2026-01-02', until: '2026-02-03', replaced: true, alt: ['dos'], tags: ['real'] }],
    sections: [{ q: 'three', page: 'p1', section: 'beds', alt: ['tres'], tags: ['page'] }],
  });
});

test('an old file with only `expect` reads as before', () => {
  const json = JSON.stringify([{ q: 'one', expect: ['a'], project: 'garden', alt: ['uno'] }, { q: 'two', expect: ['b', 'c'], tags: ['x'] }]);
  assert.deepEqual(parseTestFile(json), { questions: parseCases(json), searches: [], sections: [] });
});

const refused: [string, object, RegExp][] = [
  ['a missing q', { needs: ['a'] }, /^Question 2 needs a non-empty "q"$/],
  ['a missing q in an old entry', { expect: ['a'] }, /^Question 2 needs a non-empty "q"$/],
  ['an empty `needs`', { q: 'x', needs: [] }, /^Question 2 needs a "needs" list of memory ids$/],
  ['an unknown `kind`', { q: 'x', needs: ['a'], kind: 'rumour' }, /^Question 2 needs "kind" to be one of .*decision/],
  ['a `limit` of 0', { q: 'x', needs: ['a'], limit: 0 }, /^Question 2 needs "limit" to be a whole number from 1 to 20$/],
  ['a `limit` of 21', { q: 'x', needs: ['a'], limit: 21 }, /^Question 2 needs "limit" to be a whole number from 1 to 20$/],
  ['a `since` that is not YYYY-MM-DD', { q: 'x', needs: ['a'], since: '02/01/2026' }, /^Question 2 needs "since" to be a date, YYYY-MM-DD$/],
  ['an `until` that is not YYYY-MM-DD', { q: 'x', needs: ['a'], until: 'yesterday' }, /^Question 2 needs "until" to be a date, YYYY-MM-DD$/],
  ['a `page` without a `section`', { q: 'x', page: 'p1' }, /^Question 2 needs a "page" id and the "section" of it$/],
];
for (const [what, entry, message] of refused) {
  test(`${what} is refused, naming the question's number and the field`, () => {
    assert.throws(() => parseTestFile(JSON.stringify([{ q: 'fine', expect: ['a'] }, entry])), { message });
  });
}

test('a file that is not JSON is refused plainly', () => {
  assert.throws(() => parseTestFile('[{"q":'), { message: 'The question file is not valid JSON' });
});

test('needed facts are counted as given in full, listed in one line or out of reach', async () => {
  const b = await brain();
  const [full, listed, out] = [await b.save(EXACT), await b.save(LONGER), await b.save(UNRELATED)];
  const r = await runSearchTest(b.service, [
    { q: QUERY, needs: [full, listed, out], limit: 1, tags: ['mixed'] },
    { q: QUERY, needs: [full], limit: 1 },
    { q: QUERY, needs: [out], limit: 1 },
  ]);
  assert.deepEqual(r.results.map((x) => [x.needed, x.inFull, x.withinReach, x.missing.map((m) => m.id)]), [[3, 1, 2, [out]], [1, 1, 1, []], [1, 0, 0, [out]]]);
  assert.deepEqual(r.summary, { searches: 3, needed: 5, inFull: 2, withinReach: 3, allInFull: 1, allWithinReach: 1, none: 1 });
  assert.deepEqual(r.byTag, { mixed: { searches: 1, needed: 3, inFull: 1, withinReach: 2, allInFull: 0, allWithinReach: 0, none: 0 } });
});

test('a needed fact that was deleted is left out, and a search whose facts are all gone is listed as stale', async () => {
  const b = await brain();
  const [kept, deleted] = [await b.save(EXACT), await b.save(LONGER)];
  b.service.forget(deleted, owner);
  const r = await runSearchTest(b.service, [{ q: 'some left', needs: [kept, deleted] }, { q: 'none left', needs: [deleted, 'no-such-id'] }]);
  assert.deepEqual(r.results.map((x) => [x.q, x.needed]), [['some left', 1]]);
  assert.deepEqual(r.stale, [{ q: 'none left', ids: [deleted, 'no-such-id'] }]);
  assert.equal(r.summary.searches, 1);
});

test('running the searches marks nothing as recalled', async () => {
  const b = await brain();
  const id = await b.save(EXACT);
  const r = await runSearchTest(b.service, [{ q: QUERY, needs: [id] }]);
  assert.equal(r.summary.inFull, 1);
  assert.equal(b.service.get(id)!.lastRecalledAt, null);
});

test('the assistant\'s own `limit` decides how many facts are given in full', async () => {
  const b = await brain();
  const needs = [await b.save(EXACT), await b.save(LONGER)];
  const r = await runSearchTest(b.service, [{ q: QUERY, needs }, { q: QUERY, needs, limit: 1 }]);
  assert.deepEqual(r.results.map((x) => [x.inFull, x.withinReach]), [[2, 2], [1, 2]]);
});

test('the assistant\'s own `kind` puts facts of that kind first', async () => {
  const b = await brain();
  await b.save(EXACT);
  const needs = [await b.save(LONGER, 'summary')];
  const r = await runSearchTest(b.service, [{ q: QUERY, needs, limit: 1 }, { q: QUERY, needs, limit: 1, kind: 'summary' }]);
  assert.deepEqual(r.results.map((x) => x.inFull), [0, 1]);
});

test('a section question gives the rank of the right section, and null when it is not shown', async () => {
  const b = await brain();
  const pages = makePages(b);
  const page = await pages.create({ title: 'Garden club', area: 'home', body: '## Beds\nTomato beds watering plan.\n\n## Hose\nTomato watering with the green hose by the back wall.\n\n## Gate\nThe gate code is on the board.' }, 'owner');
  const r = await runSectionTest(b.service, pages, [
    { q: 'tomato beds watering plan', page: page.id, section: 'beds' },
    { q: 'tomato beds watering plan', page: page.id, section: 'hose', tags: ['second'] },
    { q: 'tomato beds watering plan', page: page.id, section: 'gate' },
  ]);
  assert.deepEqual(r.results.map((x) => [x.rank, x.name]), [[1, 'Garden club — Beds'], [2, 'Garden club — Hose'], [null, 'Garden club — Gate']]);
  assert.deepEqual(r.summary, { questions: 3, first: 1, top3: 2, shown: 2 });
  assert.deepEqual(r.byTag, { second: { questions: 1, first: 0, top3: 1, shown: 1 } });
});

test('a section question for a page or section that is gone is listed as stale', async () => {
  const b = await brain();
  const pages = makePages(b);
  const body = '## Beds\nTomato beds watering plan.';
  const live = await pages.create({ title: 'Garden club', area: 'home', body }, 'owner');
  const removed = await pages.create({ title: 'Old club', area: 'home', body }, 'owner');
  pages.remove(removed.id, 'owner');
  const r = await runSectionTest(b.service, pages, [
    { q: 'deleted page', page: removed.id, section: 'beds' },
    { q: 'unknown page', page: 'no-such-page', section: 'beds' },
    { q: 'gone section', page: live.id, section: 'pond' },
  ]);
  assert.deepEqual(r.results, []);
  assert.deepEqual(r.stale.map((s) => s.q), ['deleted page', 'unknown page', 'gone section']);
  assert.deepEqual(r.stale[2]!.ids, [`${live.id} pond`]);
});

test('the search report gives the counts with their percentages, the misses and the stale searches', async () => {
  const b = await brain();
  const [full, out] = [await b.save(EXACT), await b.save(UNRELATED)];
  const r = await runSearchTest(b.service, [{ q: QUERY, needs: [full, out], tags: ['real'] }, { q: 'gone search', needs: ['no-such-id'] }]);
  const text = formatSearchReport(r);
  assert.match(text, /^Real searches: 1, which needed 2 facts$/m);
  assert.match(text, /^ {2}Given in full: +1 \(50%\); every one for 0 searches \(0%\)$/m);
  assert.match(text, /^ {2}Within reach: +1 \(50%\), those listed in one line included; every one for 0 searches \(0%\)$/m);
  assert.match(text, /^ {2}None within reach: 0 searches$/m);
  assert.match(text, /^ {2}real: 1 search, in full 50%, within reach 50%$/m);
  assert.match(text, /^Out of reach:\n {2}"garden shed roof paint": 1 of 2\n {6}the ferry timetable changes every winter$/m);
  assert.match(text, /^Needed facts no longer exist for 1 question:\n {2}"gone search" \(no-such-id\)$/m);
});

test('the section report gives the counts with their percentages, the sections not shown and the stale questions', () => {
  const report: SectionReport = {
    results: [{ q: 'where are the beds', tags: [], rank: 1, name: 'Garden club — Beds' }, { q: 'gate code', tags: [], rank: null, name: 'Garden club — Gate' }],
    stale: [{ q: 'old pond', ids: ['p1 pond'] }],
    summary: { questions: 4, first: 1, top3: 2, shown: 3 },
    byTag: { page: { questions: 1, first: 1, top3: 1, shown: 1 } },
  };
  const text = formatSectionReport(report);
  assert.match(text, /^Page sections: 4 questions, 5 sections shown each$/m);
  assert.match(text, /^ {2}Right one first: +1 \(25%\)$/m);
  assert.match(text, /^ {2}In the top 3: +2 \(50%\)$/m);
  assert.match(text, /^ {2}Shown: +3 \(75%\)$/m);
  assert.match(text, /^ {2}page: 1 question, first 100%, top 3 100%, shown 100%$/m);
  assert.match(text, /^Not shown:\n {2}"gate code": Garden club — Gate$/m);
  assert.doesNotMatch(text, /"where are the beds"/);
  assert.match(text, /^Page sections no longer exist for 1 question:\n {2}"old pond" \(p1 pond\)$/m);
});

test('the reports of empty lists show no NaN', async () => {
  const b = await brain();
  const searches = formatSearchReport(await runSearchTest(b.service, []));
  const sections = formatSectionReport(await runSectionTest(b.service, makePages(b), []));
  assert.match(searches, /^Real searches: 0, which needed 0 facts$/m);
  assert.match(sections, /^Page sections: 0 questions/m);
  for (const text of [searches, sections]) assert.doesNotMatch(text, /NaN|undefined|Infinity/);
});
