/*
 * editor-cm.js, the page editor's live-styled CodeMirror (UI round, task 3): its pure helpers run here in node; the
 * page part is guarded by `typeof document`, so importing it has no side effects.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CODEMIRROR_EDITOR } from './vendor.js';

const m = await import(new URL('./static/editor-cm.js', import.meta.url).href);
const source = readFileSync(new URL('./static/editor-cm.js', import.meta.url), 'utf8');

test('the editor counts as changed only when the words differ, whatever the line endings', () => {
  assert.equal(m.isDirty('a\r\nb', 'a\nb'), false);
  assert.equal(m.isDirty('a', 'a '), true);
  assert.equal(m.isDirty('same', 'same'), false);
  assert.equal(m.isDirty('', ''), false);
  assert.equal(m.isDirty('a\r\nb', 'a\nc'), true);
});

test('⌘S saves the page, and nothing else does', () => {
  assert.equal(m.saveShortcut({ key: 's', metaKey: true }), true);
  assert.equal(m.saveShortcut({ key: 's', ctrlKey: true }), true);
  assert.equal(m.saveShortcut({ key: 'S', metaKey: true }), true);
  assert.equal(m.saveShortcut({ key: 's', metaKey: true, altKey: true }), false);
  assert.equal(m.saveShortcut({ key: 's', metaKey: true, shiftKey: true }), false);
  assert.equal(m.saveShortcut({ key: 's', metaKey: true, isComposing: true }), false);
  assert.equal(m.saveShortcut({ key: 's' }), false);
  assert.equal(m.saveShortcut({ key: 'a', metaKey: true }), false);
});

test('⌘↵ saves the page too, and never while an IME is composing', () => {
  assert.equal(m.submitShortcut({ key: 'Enter', metaKey: true }), true);
  assert.equal(m.submitShortcut({ key: 'Enter', ctrlKey: true }), true);
  assert.equal(m.submitShortcut({ key: 'Enter', metaKey: true, altKey: true }), false);
  assert.equal(m.submitShortcut({ key: 'Enter', metaKey: true, isComposing: true }), false);
  assert.equal(m.submitShortcut({ key: 'Enter' }), false);
});

test('importing the module does nothing on its own', () => {
  // The import above ran in node, where there is no document: a module that touched one at the top level would
  // have thrown before this test.
  assert.equal(typeof m.mountEditor, 'function');
  assert.equal(typeof m.setUpEditor, 'function');
  assert.doesNotMatch(source, /^(document|window)\./m, 'no document or window at the top level');
});

test('the module loads the committed CodeMirror bundle, not a CDN', () => {
  assert.ok(source.includes(CODEMIRROR_EDITOR), `editor-cm.js loads ${CODEMIRROR_EDITOR}`);
  assert.doesNotMatch(source, /https?:\/\/(?!localhost)/, 'no outside address');
});

type Key = Record<string, unknown> & { defaultPrevented?: boolean; preventDefault?: () => void };
const keyEvent = (init: Key): Key => { const e: Key = { defaultPrevented: false, ...init }; e.preventDefault = () => { e.defaultPrevented = true; }; return e; };

test('Cmd-S and Ctrl-S anywhere in the form save it, once, and other keys do not', () => {
  let saves = 0;
  const save = () => { saves++; };
  const mac = keyEvent({ key: 's', metaKey: true });
  assert.equal(m.saveFromForm(mac, save), true);
  assert.equal(mac.defaultPrevented, true, "the browser's own Save dialog is stopped");
  assert.equal(m.saveFromForm(keyEvent({ key: 's', ctrlKey: true }), save), true);
  assert.equal(saves, 2);
  assert.equal(m.saveFromForm(keyEvent({ key: 'a', metaKey: true }), save), false);
  assert.equal(m.saveFromForm(keyEvent({ key: 's' }), save), false);
  assert.equal(saves, 2);
  // CodeMirror's own Mod-s already saved and stopped the event: the form must not save again.
  assert.equal(m.saveFromForm(keyEvent({ key: 's', metaKey: true, defaultPrevented: true }), save), false);
  assert.equal(saves, 2);
});

function areaRig(project: string) {
  const mk = () => ({ hidden: false, disabled: false, value: '', handlers: {} as Record<string, () => void>, addEventListener(n: string, h: () => void) { this.handlers[n] = h; } });
  const projectSel = mk(), areaSel = mk(), label = mk();
  projectSel.value = project;
  const el = (s: string) => (s === 'select[name="project"]' ? projectSel : s === '[data-area-for-no-project]' ? { ...areaSel, closest: () => label } : null);
  const form = { querySelector: el };
  // the real select is what must be disabled: give the rig one object
  const areaObj = Object.assign(areaSel, { closest: () => label });
  form.querySelector = (s: string) => (s === 'select[name="project"]' ? projectSel : s === '[data-area-for-no-project]' ? areaObj : null);
  return { form, projectSel, areaSel: areaObj, label };
}

test('choosing No project shows and enables the Area field, choosing a project hides and disables it', () => {
  const r = areaRig('wildlog');
  m.wireArea(r.form);
  assert.equal(r.label.hidden, true);
  assert.equal(r.areaSel.disabled, true, 'a hidden Area posts nothing');
  r.projectSel.value = '';
  r.projectSel.handlers.change();
  assert.equal(r.label.hidden, false);
  assert.equal(r.areaSel.disabled, false);
  r.projectSel.value = 'wildlog';
  r.projectSel.handlers.change();
  assert.equal(r.label.hidden, true);
  assert.equal(r.areaSel.disabled, true);
});

test('when the rich editor cannot load, the plain text box still gets the draft copy guard and Cmd-S', async () => {
  const handlers: Record<string, ((e: Key) => void)[]> = {};
  let guarded = '';
  const textarea = { value: 'body', addEventListener() {}, getAttribute: () => null };
  const form = {
    dataset: {} as Record<string, string>, requestSubmit() { saved++; }, submit() { saved++; },
    addEventListener(n: string, h: (e: Key) => void) { (handlers[n] ??= []).push(h); },
    getAttribute: () => '/pages/p1',
    querySelector: (s: string) => (s === 'textarea[name="body"][data-editor]' ? textarea : null),
  };
  let saved = 0;
  const guardRan: unknown[] = [];
  const win = { addEventListener() {}, setTimeout: () => 1, clearTimeout() {} };
  const doc = { documentElement: { lang: 'en' }, body: { dataset: {} }, querySelector: () => null, createElement: () => ({ append() {}, setAttribute() {} }), createTextNode: () => ({}) };
  const storage = { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 };
  await m.setUpEditor(form, { mount: async () => { throw new Error('offline'); }, env: { win, doc, storage, now: () => 1_000_000, confirm: () => true }, onGuard: (g: unknown) => guardRan.push(g) });
  guarded = form.dataset.guarded;
  assert.equal(guarded, '1', 'editorGuard ran on the plain box');
  assert.equal(guardRan.length, 1);
  for (const h of handlers.keydown ?? []) h(keyEvent({ key: 's', metaKey: true }));
  assert.equal(saved, 1, 'Cmd-S works without the rich editor');
});

test('editor-cm.js has no static import of editor-pics.js: its helpers come through the versioned module', () => {
  assert.doesNotMatch(source, /^\s*import[^\n]*editor-pics/m);
  assert.doesNotMatch(source, /import\(['"`][^)]*editor-pics/);
});

test('a picture is put in with the rules editor-pics.js hands over, or with a blank line each side when it has none', async () => {
  const pics = await import(new URL('./static/editor-pics.js', import.meta.url).href);
  const rules = { pictureSpacing: pics.pictureSpacing, pictureSpot: pics.pictureSpot };
  const md = '![x](/images/1.png)';
  const withRules = m.planInsert('Hello\nWorld', 6, 6, md, rules);
  assert.deepEqual(withRules, { from: 6, to: 6, insert: `\n${md}\n\n`, anchor: 6 + 1 + md.length }, 'start of a line after text: a blank line before');
  const inside = 'A\n\n![desc](/images/1.png)\n\nB';
  const at = inside.indexOf('desc');
  assert.equal(m.planInsert(inside, at, at, md, rules).from, inside.indexOf('\n\nB'), 'not inside another picture line');
  const bare = m.planInsert('Hello\nWorld', 6, 6, md);
  assert.equal(bare.insert, `\n\n${md}\n\n`, 'no rules: a blank line before and after, no throw');
  assert.equal(m.planInsert('', 0, 0, md).insert, md);
});

test('the Area field is put back in step with the project when the browser restores the page (pageshow)', () => {
  const calls: Record<string, () => void> = {};
  (globalThis as Record<string, unknown>).window = { addEventListener: (n: string, h: () => void) => { calls[n] = h; } };
  try {
    const r = areaRig('wildlog');
    m.wireArea(r.form);
    r.label.hidden = false; r.areaSel.disabled = false; // the browser restored them out of step
    assert.equal(typeof calls.pageshow, 'function');
    calls.pageshow();
    assert.equal(r.label.hidden, true);
    assert.equal(r.areaSel.disabled, true);
  } finally { delete (globalThis as Record<string, unknown>).window; }
});
