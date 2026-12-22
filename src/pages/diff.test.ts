import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedSections, diffBodies, diffWords, type WordPart } from './diff.js';

test('diffBodies marks added and removed lines and folds long unchanged stretches', () => {
  const same = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
  const before = [...same, 'old ending'].join('\n');
  const after = ['new first', ...same, 'new ending'].join('\n');
  assert.deepEqual(diffBodies(before, after), [
    { kind: 'added', text: 'new first' },
    { kind: 'same', text: 'line 1' },
    { kind: 'same', text: 'line 2' },
    { kind: 'skipped', count: 6 },
    { kind: 'same', text: 'line 9' },
    { kind: 'same', text: 'line 10' },
    { kind: 'removed', text: 'old ending', parts: [{ kind: 'removed', text: 'old' }, { kind: 'same', text: ' ending' }] },
    { kind: 'added', text: 'new ending', parts: [{ kind: 'added', text: 'new' }, { kind: 'same', text: ' ending' }] },
  ]);
  assert.deepEqual(diffBodies('a\nb', 'a\nb'), [{ kind: 'same', text: 'a' }, { kind: 'same', text: 'b' }]);
  assert.deepEqual(diffBodies('', 'one'), [{ kind: 'added', text: 'one' }]);
});

test('a version that rewrote a long list is shown as replaced, without a line-by-line diff that would stall the server', () => {
  // 3300 short lines, every other one rewritten: an edit distance in the thousands, which a full line diff takes
  // most of a second to work out on the request thread, holding up every other request meanwhile.
  const before = Array.from({ length: 3300 }, (_, i) => `* bottle ${i}`);
  const after = before.map((l, i) => (i % 2 ? l.replace('* ', '- ') : l));
  const lines = diffBodies(['# Cellar', ...before, 'Last line'].join('\n'), ['# Cellar', ...after, 'Last line'].join('\n'));
  // The unchanged first and last lines stay; everything between is shown as removed, then added.
  assert.deepEqual(lines.slice(0, 2), [{ kind: 'same', text: '# Cellar' }, { kind: 'same', text: '* bottle 0' }]);
  assert.deepEqual(lines.at(-1), { kind: 'same', text: 'Last line' });
  const middle = lines.slice(2, -1);
  assert.deepEqual(middle.map((l) => l.kind), [...before.slice(1).map(() => 'removed'), ...after.slice(1).map(() => 'added')]);
  assert.deepEqual(middle.slice(0, 2), [{ kind: 'removed', text: '* bottle 1' }, { kind: 'removed', text: '* bottle 2' }]);
  assert.deepEqual(middle.at(-1), { kind: 'added', text: '- bottle 3299' });

  // A small edit to the same long page still gets the real line diff.
  const edited = [...before];
  edited[1500] = '* bottle 1500, drunk';
  assert.deepEqual(diffBodies(before.join('\n'), edited.join('\n')).filter((l) => l.kind !== 'same' && l.kind !== 'skipped'), [
    { kind: 'removed', text: '* bottle 1500', parts: [{ kind: 'same', text: '* bottle 1500' }] },
    { kind: 'added', text: '* bottle 1500, drunk', parts: [{ kind: 'same', text: '* bottle 1500' }, { kind: 'added', text: ', drunk' }] },
  ]);
});

test('changedSections names changed, added and removed sections in page order, capped at three', () => {
  const before = 'Lead.\n## Stack\nOld.\n## Gotchas\nSame.\n## Old part\nGone soon.';
  const after = 'Lead.\n## Stack\nNew.\n## Gotchas\nSame.\n## Run\nAdded.';
  assert.equal(changedSections(before, after), 'Stack changed · Old part removed · Run added');
  assert.equal(changedSections('Lead.', 'New lead.'), 'Introduction changed');
  const many = (x: string) => ['## A', x, '## B', x, '## C', x, '## D', x, '## E', x].join('\n');
  assert.equal(changedSections(many('1'), many('2')), 'A changed · B changed · C changed · +2 more');
  assert.equal(changedSections('', 'Lead.\n## A\nx'), 'created');
});

test('a title-only change says no text changes', () => {
  assert.equal(changedSections('Lead.\n## A\nx', 'Lead.\n## A\nx'), 'no text changes');
});

const joined = (parts: WordPart[], ...kinds: WordPart['kind'][]) => parts.filter((p) => kinds.includes(p.kind)).map((p) => p.text).join('');

test('diffWords marks only the changed word and keeps the words around it as same', () => {
  assert.deepEqual(diffWords('The NAS backs up on Monday', 'The NAS backs up on Sunday'), [
    { kind: 'same', text: 'The NAS backs up on ' },
    { kind: 'removed', text: 'Monday' },
    { kind: 'added', text: 'Sunday' },
  ]);
});

test('diffWords gives one part for identical texts, one added part from nothing and one removed part to nothing', () => {
  assert.deepEqual(diffWords('same text', 'same text'), [{ kind: 'same', text: 'same text' }]);
  assert.deepEqual(diffWords('', 'x'), [{ kind: 'added', text: 'x' }]);
  assert.deepEqual(diffWords('x', ''), [{ kind: 'removed', text: 'x' }]);
});

test('diffWords parts rebuild the before text from same and removed and the after text from same and added', () => {
  const before = 'Now: ship 1.14\nNext: café ☕ opens\n\nLater: migrate the NAS';
  const after = 'Now: ship 1.15 🚀\nNext: café opens soon\n\nLater: migrate the NAS and the Pi';
  const parts = diffWords(before, after);
  assert.equal(joined(parts, 'same', 'removed'), before);
  assert.equal(joined(parts, 'same', 'added'), after);
  assert.ok(parts.every((p, i) => i === 0 || parts[i - 1]!.kind !== p.kind), 'adjacent parts of one kind are merged');
});

test('diffWords gives up on two long texts with nothing in common: one removed and one added part, quickly', () => {
  const before = Array.from({ length: 300 }, (_, i) => `aa${i}`).join(' ');
  const after = Array.from({ length: 300 }, (_, i) => `bb${i}`).join(' ');
  assert.ok(before.length > 1400 && after.length > 1400);
  const t0 = performance.now();
  const parts = diffWords(before, after);
  assert.ok(performance.now() - t0 < 500, `took ${performance.now() - t0} ms`);
  assert.deepEqual(parts, [{ kind: 'removed', text: before }, { kind: 'added', text: after }]);
});

test('diffBodies marks the changed word on both lines of a one-word change in a three-line text', () => {
  const lines = diffBodies('one\ntwo is blue today\nthree', 'one\ntwo is green today\nthree');
  const removed = lines.find((l) => l.kind === 'removed');
  const added = lines.find((l) => l.kind === 'added');
  assert.deepEqual(removed && 'parts' in removed ? removed.parts : undefined, [
    { kind: 'same', text: 'two is ' }, { kind: 'removed', text: 'blue' }, { kind: 'same', text: ' today' },
  ]);
  assert.deepEqual(added && 'parts' in added ? added.parts : undefined, [
    { kind: 'same', text: 'two is ' }, { kind: 'added', text: 'green' }, { kind: 'same', text: ' today' },
  ]);
});

test('diffBodies gives no word parts to a line that was rewritten completely or to runs of different length', () => {
  const rewritten = diffBodies('alpha beta gamma', 'one two three');
  assert.ok(rewritten.every((l) => !('parts' in l)));
  const uneven = diffBodies('a b c d\nx y z w', 'a b c e');
  assert.ok(uneven.every((l) => !('parts' in l)));
});

test('diffBodies stays fast and pairs nothing when hundreds of long unrelated lines were replaced', () => {
  const before = Array.from({ length: 480 }, (_, i) => ('a' + i + ' ').repeat(300)).join('\n');
  const after = Array.from({ length: 480 }, (_, i) => ('b' + i + ' ').repeat(300)).join('\n');
  const start = performance.now();
  const lines = diffBodies(before, after);
  assert.ok(performance.now() - start < 500, `took ${performance.now() - start} ms`);
  assert.ok(lines.length >= 960);
  assert.ok(lines.every((l) => !('parts' in l)));
  const normal = diffBodies('one\ntwo is blue today\nthree', 'one\ntwo is green today\nthree');
  assert.ok(normal.some((l) => 'parts' in l && l.parts));
});

test('diffBodies pairs at most 50 line pairs in one call', () => {
  const before = Array.from({ length: 80 }, (_, i) => `item ${i} is blue today`).join('\n');
  const after = Array.from({ length: 80 }, (_, i) => `item ${i} is green today`).join('\n');
  const paired = diffBodies(before, after).filter((l) => l.kind === 'removed' && 'parts' in l);
  assert.equal(paired.length, 50);
});

test('diffBodies never pairs a line longer than 2000 characters', () => {
  const long = (w: string) => `${'same words here '.repeat(150)}${w}`;
  assert.ok(long('x').length > 2000);
  assert.ok(diffBodies(long('x'), long('y')).every((l) => !('parts' in l)));
});

test('diffBodies does not pair unrelated lines that only share their indent', () => {
  const lines = diffBodies('    foo(bar)\n    baz', '    qux(zip)\n    quux');
  assert.ok(lines.every((l) => !('parts' in l)));
});

test('diffBodies pairs a short line when its one unchanged word is most of it', () => {
  const lines = diffBodies('a b\nc d\n', 'a b\nc e\n');
  const changed = lines.filter((l) => l.kind === 'added' || l.kind === 'removed');
  assert.equal(changed.length, 2);
  assert.ok(changed.every((l) => 'parts' in l && l.parts));
});
