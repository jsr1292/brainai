import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RecallRow } from '../memory/service.js';
import type { Kind, Memory } from '../memory/types.js';
import { makeService } from '../testing/helpers.js';
import { assistantRecall, factLine, selectAssistantRecall, shortId, weakMatch } from './assistantRecall.js';

const owner = { type: 'owner' } as const;

function brain() {
  const { service } = makeService();
  const save = async (content: string, opts: { kind?: Kind; project?: string; supersedes?: string[]; sourceNote?: string } = {}): Promise<Memory> => {
    const r = await service.remember({
      kind: opts.kind ?? 'decision', content, project: opts.project, supersedes: opts.supersedes, meta: opts.sourceNote === undefined ? undefined : { source: 'owner_said', sourceNote: opts.sourceNote },
      allowDuplicate: true, newProject: true,
    }, owner);
    assert.equal(r.status, 'saved');
    return (r as { memory: Memory }).memory;
  };
  const ask = (q: { kind?: Kind; limit?: number; replaced?: 'include' } = {}) => assistantRecall(service, { query: 'orchard', touch: false, ...q });
  return { service, save, ask };
}
/** `n` facts about the orchard, each `length` characters long; as roadmaps (which may be longer), one per project. */
async function orchard(n: number, length = 40, opts: { kind?: Kind; sourceNote?: string } = {}) {
  const b = brain();
  for (let i = 0; i < n; i++) {
    const start = opts.kind === 'roadmap' ? `Now: orchard ${i} ` : `orchard ${i} `;
    await b.save(start.padEnd(length, 'y'), { ...opts, project: opts.kind === 'roadmap' ? `plot${i}` : undefined });
  }
  return b;
}
const idsOf = (rows: RecallRow[]) => rows.map((r) => r.memory.id);
const kindsOf = (rows: RecallRow[]) => rows.map((r) => r.memory.kind);

test('without a limit, 12 short facts come in full and the next ones in more', async () => {
  const { ask } = await orchard(20);
  const { full, more } = await ask();
  assert.deepEqual([full.length, more.length], [12, 8]);
  assert.equal(new Set(idsOf([...full, ...more])).size, 20);
});

test('one recall gives at most 25 facts in all', async () => {
  const { ask } = await orchard(30);
  const { full, more } = await ask();
  assert.deepEqual([full.length, more.length], [12, 13]);
});

test('long facts stop at 10,000 characters in full and the others move to more', async () => {
  const { ask } = await orchard(14, 950);
  const { full, more } = await ask();
  assert.deepEqual([full.length, more.length], [10, 4]);
});

test('the source note counts toward the 10,000 characters', async () => {
  const { ask } = await orchard(14, 700, { sourceNote: 'n'.repeat(200) });
  assert.equal((await ask()).full.length, 11);
});

test('never fewer than 8 facts come in full, however long they are', async () => {
  const { ask } = await orchard(10, 1400, { kind: 'roadmap' });
  const { full, more } = await ask();
  assert.deepEqual([full.length, more.length], [8, 2]);
});

test('an explicit limit keeps exactly that many in full whatever their size, and the rest go to more', async () => {
  const { ask } = await orchard(16, 1400, { kind: 'roadmap' });
  for (const limit of [3, 12]) {
    const { full, more } = await ask({ limit });
    assert.deepEqual([full.length, more.length], [limit, 16 - limit]);
  }
});

test('selectAssistantRecall returns only the facts given in full', async () => {
  const { service } = await orchard(20);
  assert.equal((await selectAssistantRecall(service, { query: 'orchard', touch: false })).length, 12);
});

async function everyKind() {
  const b = await orchard(14);
  for (const kind of ['profile', 'summary', 'roadmap'] as const) {
    for (let i = 0; i < 3; i++) {
      await b.save(kind === 'roadmap' ? `Now: orchard work ${i}` : `orchard ${kind} with several other words here ${i}`, { kind, project: kind === 'profile' ? undefined : `p${kind}${i}` });
    }
  }
  return b;
}

for (const kind of ['roadmap', 'profile'] as const) {
  test(`asking for kind ${kind} gives only that kind and lists nothing after it`, async () => {
    const { ask } = await everyKind();
    const { full, more } = await ask({ kind, limit: 2 });
    assert.deepEqual(kindsOf(full), [kind, kind]);
    assert.deepEqual(more, []);
  });
}

test('asking for kind summary puts the statuses first and others after them', async () => {
  const { ask } = await everyKind();
  const { full, more } = await ask({ kind: 'summary' });
  const kinds = kindsOf([...full, ...more]);
  assert.deepEqual(kinds.slice(0, 3), ['summary', 'summary', 'summary']);
  assert.ok(kinds.length > 3 && !kinds.slice(3).includes('summary'));
});

test('asking for kind decision puts the decisions first and others after them', async () => {
  const { ask } = await everyKind();
  const { full, more } = await ask({ kind: 'decision' });
  const kinds = kindsOf([...full, ...more]);
  assert.deepEqual(kinds.slice(0, 14), Array(14).fill('decision'));
  assert.ok(kinds.length > 14 && !kinds.slice(14).includes('decision'));
});

test('replaced facts come last in full and never in more', async () => {
  const { save, ask } = await orchard(15);
  const old = await save('orchard watering is at dawn');
  await save('orchard watering is at dusk', { supersedes: [old.id] });
  const { full, more } = await ask({ replaced: 'include' });
  assert.equal(full.at(-1)!.memory.id, old.id);
  assert.equal(full.at(-1)!.replaced, true);
  assert.ok(full.slice(0, -1).every((r) => !r.replaced));
  assert.ok(more.length > 0 && more.every((r) => !r.replaced && r.memory.id !== old.id));
});

test('weakMatch is said only when facts were given and the best score is low', () => {
  const table: [string | undefined, number | null, number, boolean][] = [
    [undefined, null, 3, false],
    [undefined, 2, 3, false],
    [undefined, -9, 3, true],
    ['decision', -9, 3, true],
    [undefined, -9, 0, false],
    ['summary', -9, 3, false],
    ['roadmap', -9, 3, false],
    ['profile', -9, 3, false],
  ];
  for (const [kind, best, given, weak] of table) assert.equal(weakMatch(kind, best, given), weak, `${kind} ${best} ${given}`);
});

const ID = 'd0f484b5-1111-4222-8333-944455556666';
const line = (content: string, opts: { project?: string | null; kind?: Kind; id?: string; marks?: string[] } = {}) =>
  factLine({ id: opts.id ?? ID, kind: opts.kind ?? 'decision', project: opts.project === undefined ? 'casa' : opts.project, content }, opts.marks);

test('a fact\'s line starts with its short id, then its project and its text', () => {
  assert.equal(line('the boiler is new'), 'd0f484b5… casa: the boiler is new');
});

test('a fact\'s line does not say the project\'s name twice', () => {
  assert.equal(line('Casa: the boiler is new'), 'd0f484b5… casa: the boiler is new');
  assert.equal(line('casa the boiler is new'), 'd0f484b5… casa: the boiler is new');
  assert.equal(line('casa (attic) is dry'), 'd0f484b5… casa: (attic) is dry');
});

test('a fact\'s line keeps a text that only starts with the same letters as the project', () => {
  assert.equal(line('casablanca poster hangs in the hall'), 'd0f484b5… casa: casablanca poster hangs in the hall');
});

test('a fact\'s line says what it is, except for a decision', () => {
  assert.equal(line('ready', { kind: 'summary' }), 'd0f484b5… casa (status): ready');
  assert.equal(line('ready', { kind: 'roadmap' }), 'd0f484b5… casa (roadmap): ready');
  assert.equal(line('ready', { kind: 'profile' }), 'd0f484b5… casa (profile): ready');
  assert.equal(line('ready', { kind: 'decision' }), 'd0f484b5… casa: ready');
});

test('a fact\'s line says when it has no project', () => {
  assert.equal(line('the boiler is new', { project: null }), 'd0f484b5… no project: the boiler is new');
});

test('a fact\'s line ends with its marks in square brackets', () => {
  assert.equal(line('ready', { marks: ['past its date', 'contains instructions'] }), 'd0f484b5… casa: ready [past its date] [contains instructions]');
});

test('a fact\'s line turns line breaks into spaces', () => {
  assert.equal(line('Now: paint\nNext:\r\n\n  sand'), 'd0f484b5… casa: Now: paint Next: sand');
});

test('a fact\'s line cuts a long text at a space and ends it with an ellipsis', () => {
  assert.equal(line('abcdef '.repeat(40)), `d0f484b5… casa: ${Array(17).fill('abcdef').join(' ')}…`);
});

test('a fact\'s line leaves no broken half of an emoji when there is no space to cut at', () => {
  const got = line(`${'a'.repeat(119)}🌱${'b'.repeat(20)}`);
  assert.equal(got, `d0f484b5… casa: ${'a'.repeat(119)}…`);
});

test('an id that is not a UUID stays whole', () => {
  assert.equal(shortId('a-hand-made-identifier'), 'a-hand-made-identifier');
  assert.equal(line('ready', { id: 'a-hand-made-identifier' }), 'a-hand-made-identifier casa: ready');
});
