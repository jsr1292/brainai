import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedText, partsHtml } from './changeViews.js';

test('changedText shows one text in a chg box with the removed word in del and the added word in ins', () => {
  const out = changedText('The NAS backs up on Monday', 'The NAS backs up on Sunday').value;
  assert.match(out, /^<div class="chg">The NAS backs up on <del>(<span class="visually-hidden">[^<]*<\/span>)Monday<\/del><ins>(<span class="visually-hidden">[^<]*<\/span>)Sunday<\/ins><\/div>$/);
});

test('changedText escapes markup inside the removed, added and unchanged runs', () => {
  const added = changedText('a c', 'a <script>alert(1)</script> c').value;
  assert.ok(added.includes('<ins><span class="visually-hidden">Added: </span>&lt;script&gt;alert(1)&lt;/script&gt; </ins>'));
  assert.ok(!added.includes('<script>'));
  const removed = changedText('x <img src=x onerror=1> & y', 'x y').value;
  assert.ok(removed.includes('&lt;img src=x onerror=1&gt; &amp; '));
  assert.ok(!removed.includes('<img'));
  const same = changedText('<b>keep</b> old', '<b>keep</b> new').value;
  assert.ok(same.startsWith('<div class="chg">&lt;b&gt;keep&lt;/b&gt; '));
});

test('changedText keeps line breaks in the text so the pre-wrap style can show them', () => {
  const out = changedText('Now: a\nNext: b', 'Now: a\nNext: c').value;
  assert.ok(out.includes('Now: a\nNext: '));
});

test('changedText names removed and added words for a screen reader with a hidden prefix, never an aria-label that would replace the word', () => {
  const out = changedText('old word', 'new word').value;
  assert.ok(out.includes('<del><span class="visually-hidden">Removed: </span>old</del>'));
  assert.ok(out.includes('<ins><span class="visually-hidden">Added: </span>new</ins>'));
  assert.ok(!out.includes('aria-label'));
});

test('partsHtml with side before leaves out added parts and with side after leaves out removed parts', () => {
  const parts = [{ kind: 'same' as const, text: 'x ' }, { kind: 'removed' as const, text: 'OLDWORD' }, { kind: 'added' as const, text: 'NEWWORD' }];
  assert.ok(!partsHtml(parts, 'before').value.includes('NEWWORD'));
  assert.ok(partsHtml(parts, 'before').value.includes('<del'));
  assert.ok(!partsHtml(parts, 'after').value.includes('OLDWORD'));
  assert.ok(!partsHtml(parts, 'after').value.includes('<del'));
  assert.ok(partsHtml(parts, 'after').value.includes('<ins'));
  assert.equal(partsHtml(parts, 'both').value.includes('<del') && partsHtml(parts, 'both').value.includes('<ins'), true);
});
