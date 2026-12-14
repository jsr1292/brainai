import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observe } from './observe.js';

const map = new Map([
  ['f:0001', 'old-id'], ['f:0002', 'new-id'], ['f:0003', 'other-id'],
  ['p:01', 'page-id'], ['p:01#setup', 'page-id#setup'], ['proj:alpha', 'alpha'],
]);

test('observe records page order, reply flags, and replacement and disagreement metadata', () => {
  const text = [
    'time_range: {"from":"2026-01-01","to":"2026-01-02","source":"given"}',
    'Fewer than 3 facts in that range matched, so these are the nearest overall.',
    'None of these facts matches the question closely: they are the nearest ones and may be unrelated.',
    'Where they disagree, the nearest project wins. When this turn reaches a decision or finishes a step of work, save it in the same turn.',
    'Facts with disagrees_with are in a disagreement the owner has not settled yet.',
    '<memories>',
    '[{"id":"new-id","replaces":[{"id":"old-id","excerpt":"á"}],"newer_status":{"id":"other-id"},"disagrees_with":[{"id":"other-id","why":"private"}],"level":"inherited","from":"alpha","distance":1,"in_range":true},{"id":"old-id","replaced_by":{"id":"new-id"},"current":{"id":"new-id"}}]',
    '</memories>',
    '<pages>',
    '[{"page_id":"page-id","section":"setup","snippet":"private"}]',
    '</pages>',
  ].join('\n');
  const result = observe(text, map);
  assert.deepEqual(result.factIds, ['f:0002', 'f:0001']);
  assert.deepEqual(result.pageHits, ['p:01#setup']);
  assert.deepEqual(result.flags, {
    weak: true, timeRange: { from: '2026-01-01', to: '2026-01-02', source: 'given' },
    fellBack: true, nearestWins: true, notSettled: true, saveNudge: true,
  });
  assert.deepEqual(result.rows, [
    { id: 'f:0002', replaces: ['f:0001'], newerStatus: 'f:0003', disagreesWith: ['f:0003'], level: 'inherited', from: 'proj:alpha', distance: 1, inRange: true },
    { id: 'f:0001', replacedBy: 'f:0002', current: 'f:0002' },
  ]);
  assert.equal(result.bytes, Buffer.byteLength(text));
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const updatedMap = new Map([...map].map(([key, value]) => [key, value.replace('new-id', 'another-id')]));
  assert.equal(observe(text.replaceAll('new-id', 'another-id'), updatedMap).textHash, result.textHash);
});

test('observe maps direct reads and rejects unknown references and page anchors', () => {
  const direct = '<memories>\n{"facts":[],"not_found":["old-id"]}\n</memories>';
  assert.deepEqual(observe(direct, map).notFound, ['f:0001']);
  assert.throws(() => observe(direct.replace('old-id', 'missing-id'), map), /unknown-id.*missing-id/);
  assert.throws(() => observe('<memories>\n[]\n</memories>\n<pages>\n[{"page_id":"page-id","section":"unknown"}]\n</pages>', map), /unknown-id/);
});
