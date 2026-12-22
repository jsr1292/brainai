import { test } from 'node:test';
import assert from 'node:assert/strict';
import { factRow } from './factRowViews.js';
import type { Memory } from '../memory/types.js';

const one = (over: Partial<Memory> = {}): Memory => ({
  id: 'aaaa1111-0000-4000-8000-000000000001', kind: 'decision', content: 'Use Postgres for the cellar.', project: 'wildlog', tags: [],
  createdAt: '2026-09-20T09:00:00Z', createdBy: 'owner', updatedAt: '2026-09-20T09:00:00Z', updatedBy: 'owner', lastRecalledAt: null, deletedAt: null, keys: '', ...over,
});
const row = (m: Memory, o: Partial<Parameters<typeof factRow>[1]> = {}) => factRow(m, { showProject: true, now: new Date('2026-09-21T09:00:00Z'), ...o }).value;
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;

test('a 600-character fact is shown whole, with no ellipsis', () => {
  const text = 'word '.repeat(120).trim();
  const out = row(one({ content: text }));
  assert.ok(out.includes(`<p class="ftext">${text}</p>`));
  assert.ok(!out.includes('…'));
});

test('line breaks in a fact survive in its text', () => {
  assert.ok(row(one({ content: 'one\ntwo\n\nthree' })).includes('<p class="ftext">one\ntwo\n\nthree</p>'));
});

test('a script tag in a fact is escaped and never runs', () => {
  const out = row(one({ content: '<script>alert(1)</script>' }));
  assert.ok(!out.includes('<script>'));
  assert.ok(out.includes('&lt;script&gt;'));
});

test('a row has exactly one card-link, to the fact with the list it came from', () => {
  const m = one();
  const out = row(m, { from: '/facts?kind=decision&page=2' });
  assert.equal(count(out, /class="card-link"/g), 1);
  assert.ok(out.includes(`<a class="card-link" href="/memories/${m.id}?from=%2Ffacts%3Fkind%3Ddecision%26page%3D2">`));
  assert.ok(out.includes('<span class="visually-hidden">Open this fact, saved </span>'));
});

test('a row without a list to go back to links to the bare fact', () => {
  const m = one();
  assert.ok(row(m).includes(`href="/memories/${m.id}"`));
});

test('a status and a decision can be replaced; a profile fact cannot', () => {
  assert.equal(count(row(one({ kind: 'decision' })), /data-act="replace"/g), 1);
  assert.equal(count(row(one({ kind: 'summary' })), /data-act="replace"/g), 1);
  assert.equal(count(row(one({ kind: 'profile', project: null })), /data-act="replace"/g), 0);
  assert.equal(count(row(one({ kind: 'note' as Memory['kind'] })), /data-act="replace"/g), 0);
});

test('Edit, Replace and Forget are plain links to the fact page, so they work without scripts', () => {
  const m = one();
  const out = row(m, { from: '/facts' });
  assert.ok(out.includes(`data-act="edit" href="/memories/${m.id}?from=%2Ffacts#edit"`));
  assert.ok(out.includes(`data-act="replace" href="/memories/${m.id}?from=%2Ffacts#picker"`));
  assert.ok(out.includes(`data-act="forget" href="/memories/${m.id}?from=%2Ffacts#edit"`));
  assert.ok(!out.includes('class="actions"'), 'the global .actions button rule must not reach the row');
  assert.ok(out.includes('class="fact-acts"'));
});

test('a roadmap shows Now, Next and Done in its dl and is not edited in place', () => {
  const out = row(one({ kind: 'roadmap', content: 'Done: tools merged (2026-10-20)\nNow: design refresh\nNext: final review' }));
  assert.ok(out.includes(' data-edit="no"'));
  assert.ok(out.includes('<dl class="rmap">'));
  assert.ok(!out.includes('class="ftext"'));
  assert.equal(count(out, /data-act="replace"/g), 0);
});

test('a replaced fact is grey and not edited in place, and cannot be replaced again', () => {
  const out = row(one(), { replaced: true });
  assert.ok(out.includes('class="frow rep"'));
  assert.ok(out.includes(' data-edit="no"'));
  assert.equal(count(out, /data-act="replace"/g), 0);
  assert.ok(!row(one()).includes('data-edit'));
});

test('the project shows in the details line only where the list is not grouped by project', () => {
  assert.ok(row(one(), { showProject: true }).includes('<a class="project" href="/facts?project=wildlog">wildlog</a>'));
  assert.ok(!row(one(), { showProject: false }).includes('wildlog'));
});

test('the row carries its id, its updatedAt as the base to save against, and its kind', () => {
  const m = one({ updatedAt: '2026-09-20T09:00:01.500Z' });
  const out = row(m);
  assert.ok(out.startsWith(`<li class="frow" id="f-${m.id}" data-fact="${m.id}" data-base="2026-09-20T09:00:01.500Z" data-kind="decision" data-show-project="1">`));
});

test('the details line goes kind, project, age, who, source, then the chips', () => {
  const out = row(one({ source: 'owner_said', sourceBy: 'owner', validUntil: '2026-09-01' }));
  const at = (s: string) => out.indexOf(s);
  assert.ok(at('class="fkind"') < at('class="project"') && at('class="project"') < at('class="card-link"') && at('class="card-link"') < at('class="writer') && at('class="writer') < at('class="fsrc"') && at('class="fsrc"') < at('class="chip soon"'), out);
});

test('a fact with no source shows no source words', () => {
  assert.ok(!row(one()).includes('fsrc'));
});

test('the first action is Open, a plain link to the same page as the age link and not a card-link', () => {
  const m = one();
  const out = row(m, { from: '/facts' });
  const acts = out.slice(out.indexOf('class="fact-acts"'));
  assert.ok(acts.startsWith(`class="fact-acts"><a class="ghost sm" data-act="open" href="/memories/${m.id}?from=%2Ffacts">Open</a><a class="ghost sm" data-act="edit"`), acts.slice(0, 200));
  assert.equal(count(out, /class="card-link"/g), 1, 'still one card-link per row');
});

test('a row says whether its list shows the project, so a fresh row can be drawn the same', () => {
  assert.ok(row(one(), { showProject: true }).includes(' data-show-project="1"'));
  assert.ok(!row(one(), { showProject: false }).includes('data-show-project'));
});
