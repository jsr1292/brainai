/*
 * facts.js, the Facts list's script (changing a fact's words where they stand): its pure helpers run here in node; the page
 * part is guarded by `typeof document`, so importing it has no side effects.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const f = await import(new URL('./static/facts.js', import.meta.url).href);

/** A row as canStart reads it: attributes and `closest`. */
const row = (attrs: Record<string, string> = {}, inPane = false) => ({
  getAttribute: (k: string) => attrs[k] ?? null,
  closest: (sel: string) => (sel === '.desk-list' && inPane ? {} : null),
});

test('canStart: a plain row on the overview with nothing selected', () => {
  assert.equal(f.canStart(row({ 'data-fact': 'x' }), true), true);
});

test('canStart is false for a row that is not edited in place, inside the list pane, and while text is selected', () => {
  assert.equal(f.canStart(row({ 'data-edit': 'no' }), true), false);
  assert.equal(f.canStart(row({}, true), true), false);
  assert.equal(f.canStart(row({}), false), false);
  assert.equal(f.canStart(null, true), false);
});

test('isPlainClick: the primary button with no modifier key', () => {
  const e = (over = {}) => ({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, ...over });
  assert.equal(f.isPlainClick(e()), true);
  for (const over of [{ button: 1 }, { button: 2 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { defaultPrevented: true }]) assert.equal(f.isPlainClick(e(over)), false, JSON.stringify(over));
});

test('countText writes "186 / 1,000" and is over only past the limit', () => {
  assert.deepEqual(f.countText(186, 1000), { text: '186 / 1,000', over: false });
  assert.deepEqual(f.countText(1000, 1000), { text: '1,000 / 1,000', over: false });
  assert.deepEqual(f.countText(1001, 1000), { text: '1,001 / 1,000', over: true });
  assert.equal(f.countText(0, 1000).over, false);
});

test('countText shows the told limit and is over only past the accepted one', () => {
  assert.deepEqual(f.countText(1150, 1000, 1200), { text: '1,150 / 1,000', over: false });
  assert.equal(f.countText(1201, 1000, 1200).over, true);
});

test('afterSave maps 200, 409, 400 and 404', () => {
  assert.deepEqual(f.afterSave(200, { row: '<li>x</li>' }), { kind: 'row', row: '<li>x</li>' });
  assert.deepEqual(f.afterSave(409, { error: 'changed', base: 'B2', current: 'now' }), { kind: 'conflict', error: 'changed', base: 'B2', current: 'now' });
  assert.deepEqual(f.afterSave(400, { error: 'too long' }), { kind: 'refused', error: 'too long' });
  assert.deepEqual(f.afterSave(404, { error: 'Not found' }), { kind: 'gone', error: 'Not found' });
});

test('afterSave treats a body that is not JSON, or a 200 with no row, as refused with a plain message', () => {
  for (const [status, body] of [[200, null], [200, {}], [500, null], [502, 'Bad gateway'], [400, null], [409, null]] as const) {
    const r = f.afterSave(status, body);
    assert.equal(r.kind, 'refused', `${status} ${JSON.stringify(body)}`);
    assert.equal(r.error, 'The change could not be saved. Check the connection and try again.');
  }
  assert.equal(f.afterSave(409, { error: 'x' }).kind, 'refused', 'a 409 with no base cannot be retried');
});

test('afterSave tells an ended session (a redirect to the sign-in page, or a 401) from a lost connection', () => {
  const r = f.afterSave(401, null);
  assert.equal(r.kind, 'signin');
  assert.equal(r.error, 'Your session ended. Sign in again in another tab, then save: your text is still here.');
  assert.equal(f.afterSave(401, { error: 'x' }).kind, 'signin');
  assert.equal(f.afterSave(0, null).kind, 'refused', 'no answer at all is a lost connection');
});

test('opensFact: a link to one fact\'s page, not the New fact form, another page or another site', () => {
  for (const ok of ['/memories/abc', '/memories/abc?from=%2Ffacts', '/memories/abc#edit', 'https://x.test/memories/abc?from=1#picker']) assert.equal(f.opensFact(ok), true, ok);
  for (const no of ['/memories/new', '/memories/', '/facts?project=x', '/pages/abc', '/memories/abc/history', '', null]) assert.equal(f.opensFact(no), false, String(no));
});

test('linkGuard: with no editor open a link is left alone; an untouched editor closes and the click goes on; a changed draft keeps the editor and stops the click', () => {
  assert.equal(f.linkGuard(false, false), 'pass');
  assert.equal(f.linkGuard(false, true), 'pass');
  assert.equal(f.linkGuard(true, false), 'close');
  assert.equal(f.linkGuard(true, true), 'keep');
});

test('isHeldSave: a repeated Enter with ⌘ or Ctrl held, which must not click the link that took the focus after a save', () => {
  const e = (over = {}) => ({ key: 'Enter', metaKey: true, ctrlKey: false, repeat: true, ...over });
  assert.equal(f.isHeldSave(e()), true);
  assert.equal(f.isHeldSave(e({ metaKey: false, ctrlKey: true })), true);
  for (const over of [{ repeat: false }, { key: 'a' }, { metaKey: false }]) assert.equal(f.isHeldSave(e(over)), false, JSON.stringify(over));
});

test('changed compares the draft with the text exactly, line ends included', () => {
  assert.equal(f.changed('a\nb', 'a\nb'), false);
  assert.equal(f.changed('a\nb', 'a b'), true);
  assert.equal(f.changed('a', 'a '), true);
});

test('facts.js needs nothing from the page to be imported, and is one plain module with no relative imports', () => {
  const src = readFileSync(new URL('./static/facts.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /^import /m);
  assert.doesNotMatch(src, /innerHTML\s*=\s*[^;]*\b(content|value|text)\b/, 'the draft is never put in as markup');
});
