/*
 * facts.js: the Facts list's script. It lets the owner change a fact's words where they stand (Edit, or a click on the text),
 * asks before Forget, and wires the Comfortable / Compact switch. Loaded only by /facts, as a module. The top half is pure
 * helpers, exported and tested in node (src/web/factsJs.test.ts); the page part runs only in a browser. One self-contained
 * file, no relative imports. It writes text with textContent and inserts only the server's own row HTML.
 *
 * Nothing here is needed: without it Edit, Replace and Forget are plain links to the fact's own page.
 */

const T = typeof globalThis.T === 'function' ? globalThis.T : (key, english, params) => { const s = english !== undefined ? english : key; return params ? s.replace(/\{(\w+)\}/g, (m, n) => (Object.prototype.hasOwnProperty.call(params, n) ? String(params[n]) : m)) : s; };

const FAILED = () => T('client.facts.failed', 'The change could not be saved. Check the connection and try again.');

// ---- Pure helpers ----

/** A click that means "do the thing": the primary button, no modifier key, nobody has taken it already. */
export function isPlainClick(e) {
  return !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

/**
 * Whether a row may become an editor: not a roadmap or a replaced fact (data-edit="no"), not a row in the list pane (a sheet
 * is open: those rows have no actions), and not while the click ends a text selection.
 */
export function canStart(row, selectionIsEmpty) {
  if (!row || !selectionIsEmpty) return false;
  if (row.getAttribute('data-edit') === 'no') return false;
  return row.closest('.desk-list') === null;
}

/** The draft differs from the saved text, to the letter. */
export function changed(draft, original) {
  return draft !== original;
}

/** "186 / 1,000", and whether the draft is past what is accepted (`hard`, a little above the number shown). */
export function countText(length, max, hard = max) {
  const lang = typeof globalThis.T === 'function' && globalThis.T.lang ? globalThis.T.lang : 'en';
  let format = (n) => String(n);
  try { const nf = new Intl.NumberFormat(lang); format = (n) => nf.format(n); } catch { /* plain digits */ }
  return { text: T('client.facts.count', '{n} / {max}', { n: format(length), max: format(max) }), over: length > hard };
}

/** A link to one fact's own page (not the New fact form): what opens a fact, here or beside the list. */
export function opensFact(href) {
  if (typeof href !== 'string' || href === '') return false;
  let path;
  try { path = new URL(href, 'http://x.invalid').pathname; } catch { return false; }
  const m = /^\/memories\/([^/]+)$/.exec(path);
  return !!m && m[1] !== 'new';
}

/**
 * A click on a link that opens a fact while an editor is open. No editor: leave it. Nothing changed in it: close it and let
 * the click go on. A changed draft: keep the editor, stop the click, and put the focus back in the draft.
 */
export function linkGuard(editorOpen, draftChanged) {
  if (!editorOpen) return 'pass';
  return draftChanged ? 'keep' : 'close';
}

/** A repeated ⌘↵ / Ctrl↵: held down after a save, it would click the link that took the focus (⌘-click opens tabs). */
export function isHeldSave(e) {
  return e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.repeat === true;
}

/**
 * What the route's answer means. 200 with a row: replace it. 409 with the text now and its base: keep the draft, show the
 * message, and the next Save sends that base. 400: refused, keep the draft. 404: the fact is gone. Anything else (a body that
 * is not JSON, a 200 with no row, a 409 with nothing to retry from) is a plain refusal. A 401 (the page passes it when the
 * answer was a redirect to the sign-in page) is an ended session: the draft is kept and the owner signs in elsewhere.
 */
export function afterSave(status, body) {
  const json = body !== null && typeof body === 'object' ? body : null;
  const error = json && typeof json.error === 'string' && json.error !== '' ? json.error : FAILED();
  if (status === 401) return { kind: 'signin', error: T('client.facts.signedOut', 'Your session ended. Sign in again in another tab, then save: your text is still here.') };
  if (status === 200 && json && typeof json.row === 'string' && json.row !== '') return { kind: 'row', row: json.row };
  if (status === 409 && json && typeof json.base === 'string' && json.base !== '') return { kind: 'conflict', error, base: json.base, current: typeof json.current === 'string' ? json.current : '' };
  if (status === 404 && json) return { kind: 'gone', error };
  return { kind: 'refused', error };
}

// ---- The page ----

const browser = typeof document !== 'undefined' && typeof window !== 'undefined';

function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') n.textContent = v; else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids) if (k) n.append(k);
  return n;
}

/** The one editor that is open: { row, box, ta, original, base, sending, over, armed, … }. */
let current = null;
let seq = 0;

/** The open editor, or null: one whose row left the page (the list was refreshed) is gone. */
function live() {
  if (current && !current.row.isConnected) current = null;
  return current;
}

const here = () => location.pathname + location.search;

function grow(ta) {
  ta.style.height = 'auto';
  ta.style.height = `${ta.scrollHeight + (ta.offsetHeight - ta.clientHeight)}px`;
}

function showError(ed, message) {
  ed.error.textContent = message;
  ed.error.hidden = message === '';
  ed.ta.toggleAttribute('aria-invalid', message !== '');
}

function updateCount(ed) {
  const c = countText(ed.ta.value.length, ed.max, ed.hard);
  ed.count.textContent = c.text;
  ed.count.classList.toggle('over', c.over);
  // The count itself is not live (it would chatter every key); only crossing the limit is announced.
  if (c.over !== ed.over) { ed.over = c.over; ed.overNote.textContent = c.over ? T('client.facts.over', 'Over the limit') : ''; }
}

/** Closes the editor and shows the row again; `focusEdit` puts focus back on the row's Edit action. */
function closeEditor(ed, focusEdit) {
  ed.box.remove();
  ed.row.classList.remove('editing');
  if (current === ed) current = null;
  if (focusEdit) ed.row.querySelector('[data-act="edit"]')?.focus();
}

async function save(ed) {
  if (ed.sending || !ed.row.isConnected) return;
  const text = ed.ta.value;
  if (!changed(text, ed.original)) { closeEditor(ed, true); return; }
  ed.sending = true;
  ed.saveBtn.disabled = true;
  ed.saveBtn.setAttribute('aria-busy', 'true');
  showError(ed, '');
  let status = 0, body = null;
  try {
    const res = await fetch(`/memories/${encodeURIComponent(ed.id)}/text`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      body: new URLSearchParams({ content: text, base: ed.base, from: here(), showProject: ed.row.hasAttribute('data-show-project') ? '1' : '' }),
    });
    status = res.redirected ? 401 : res.status;
    try { body = await res.json(); } catch { body = null; }
  } catch { status = 0; }
  ed.sending = false;
  ed.saveBtn.disabled = false;
  ed.saveBtn.removeAttribute('aria-busy');
  if (!ed.row.isConnected) return;
  const r = afterSave(status, body);
  if (r.kind === 'row') {
    const tpl = document.createElement('template');
    tpl.innerHTML = r.row.trim();
    const fresh = tpl.content.firstElementChild;
    if (!fresh) { showError(ed, FAILED()); return; }
    ed.row.replaceWith(fresh);
    if (current === ed) current = null;
    fresh.querySelector('[data-act="edit"]')?.focus();
    return;
  }
  if (r.kind === 'conflict') {
    ed.base = r.base;
    // Cancel then shows what is saved now, with the base to match.
    const words = ed.row.querySelector(':scope > .ftext');
    if (words && r.current !== '') words.textContent = r.current;
    // The draft is now measured against what is saved: putting the old words back is a change again, and is sent.
    if (r.current !== '') ed.original = r.current;
    ed.row.setAttribute('data-base', r.base);
  }
  showError(ed, r.error);
  ed.ta.focus();
}

function startEdit(row) {
  const open = live();
  if (open) {
    if (open.row === row) { open.ta.focus(); return; }
    // A change not yet saved stays open, and focus goes back to it; an untouched editor just gives way.
    if (changed(open.ta.value, open.original)) { open.ta.focus(); return; }
    closeEditor(open, false);
  }
  const textEl = row.querySelector(':scope > .ftext');
  if (!textEl) return;
  const id = ++seq;
  const original = textEl.textContent;
  const list = row.closest('.flist');
  const max = Number.parseInt(list?.getAttribute('data-max') ?? '', 10) || 1000;
  const hard = Number.parseInt(list?.getAttribute('data-hard') ?? '', 10) || max;
  const label = el('label', { class: 'visually-hidden', for: `fed-${id}`, text: T('client.facts.editLabel', 'Edit this fact') });
  const ta = el('textarea', { id: `fed-${id}`, class: 'fed-text', rows: '1', 'aria-describedby': `fed-err-${id}` });
  ta.value = original;
  const error = el('p', { class: 'error fed-error', id: `fed-err-${id}`, role: 'alert', hidden: true });
  const count = el('span', { class: 'fed-count' });
  const overNote = el('span', { class: 'visually-hidden', 'aria-live': 'polite' });
  const hint = el('span', { class: 'fed-hint' });
  const cancelBtn = el('button', { type: 'button', class: 'ghost', text: T('client.desk.cancel', 'Cancel') });
  const saveBtn = el('button', { type: 'button', class: 'primary', text: T('client.facts.save', 'Save') });
  const foot = el('div', { class: 'fed-foot' }, count, overNote, hint, el('span', { class: 'fed-btns' }, cancelBtn, saveBtn));
  const box = el('div', { class: 'fed' }, label, ta, error, foot);
  const ed = { row, box, ta, error, count, overNote, hint, saveBtn, id: row.getAttribute('data-fact'), original, base: row.getAttribute('data-base') ?? '', max, hard, sending: false, over: false, armed: false };
  current = ed;
  row.classList.add('editing');
  row.querySelector(':scope > .fmeta')?.before(box);
  updateCount(ed);
  grow(ta);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.addEventListener('input', () => { ed.armed = false; hint.textContent = ''; updateCount(ed); grow(ta); });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      // Nothing to lose: Esc closes. A change: the first Esc says so, the second discards.
      if (!changed(ta.value, ed.original) || ed.armed) closeEditor(ed, true);
      else { ed.armed = true; hint.textContent = T('client.facts.escAgain', 'Esc again to discard your change'); }
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (!e.repeat) save(ed);
    }
  });
  cancelBtn.addEventListener('click', () => closeEditor(ed, true));
  saveBtn.addEventListener('click', () => save(ed));
}

/** Forget asks first, with the desktop sheet's own words; only its Forget posts the fact's delete route. */
let dialog = null;
function confirmForget(row, trigger) {
  if (!dialog) {
    const title = el('h2', { id: 'fdlg-h', text: T('client.desk.deleteTitle', 'Delete this fact?') });
    const body = el('p', { text: T('client.desk.deleteBody', 'It leaves search for you and your assistants. Assistants that try to save it again will ask you first. You can bring it back from its History.') });
    const err = el('p', { class: 'error', role: 'alert', hidden: true });
    const no = el('button', { type: 'button', class: 'secondary', autofocus: true, text: T('client.desk.cancel', 'Cancel') });
    const yes = el('button', { type: 'button', class: 'danger', text: T('client.desk.deleteYes', 'Delete') });
    dialog = el('dialog', { class: 'fdlg', 'aria-labelledby': 'fdlg-h' }, title, body, err, el('div', { class: 'fdlg-btns' }, no, yes));
    dialog.parts = { err, no, yes };
    no.addEventListener('click', () => dialog.close());
    yes.addEventListener('click', async () => {
      if (dialog.sending) return;
      dialog.sending = true;
      yes.disabled = true;
      err.hidden = true;
      try {
        const res = await fetch(`/memories/${encodeURIComponent(dialog.rowId)}/delete`, { method: 'POST', credentials: 'same-origin', redirect: 'follow', body: new URLSearchParams({ from: here() }) });
        if (res.ok || res.redirected) { dialog.close(); location.reload(); return; }
      } catch { /* the line below says so */ }
      dialog.sending = false;
      yes.disabled = false;
      err.textContent = FAILED();
      err.hidden = false;
    });
    dialog.addEventListener('close', () => { if (dialog.returnFocus?.isConnected) dialog.returnFocus.focus(); });
    document.body.append(dialog);
  }
  dialog.rowId = row.getAttribute('data-fact');
  dialog.returnFocus = trigger;
  dialog.parts.err.hidden = true;
  dialog.parts.yes.disabled = false;
  dialog.sending = false;
  dialog.showModal();
}

function syncDensity() {
  const now = window.brainDensity ? window.brainDensity.choice() : 'comfortable';
  for (const b of document.querySelectorAll('.density [data-density]')) b.setAttribute('aria-pressed', String(b.getAttribute('data-density') === now));
}

function onClick(e) {
  const t = e.target instanceof Element ? e.target : null;
  if (!t) return;
  const density = t.closest('.density button[data-density]');
  if (density && isPlainClick(e)) {
    if (window.brainDensity) window.brainDensity.set(density.getAttribute('data-density'));
    syncDensity();
    return;
  }
  if (!isPlainClick(e)) return;
  const row = t.closest('.flist > .frow[data-fact]');
  if (!row || row.closest('.desk-list')) return;
  const act = t.closest('a[data-act]');
  const which = act && row.contains(act) ? act.getAttribute('data-act') : null;
  if (which === 'edit' && canStart(row, true)) { e.preventDefault(); startEdit(row); return; }
  if (which === 'forget') { e.preventDefault(); confirmForget(row, act); return; }
  // A link that opens a fact (the age, Open, Replace, an Edit that is a plain link) while an editor is open: desk.js would
  // carry the editor into the list pane, where it cannot be used. An untouched editor closes; a changed draft stays and
  // the click stops here (this capture listener runs before desk.js's, which sits on the document's bubble phase).
  const link = t.closest('a[href]');
  const open = live();
  if (link && open && row.contains(link) && opensFact(link.getAttribute('href'))) {
    const what = linkGuard(true, changed(open.ta.value, open.original));
    if (what === 'keep') { e.preventDefault(); e.stopPropagation(); open.ta.focus(); return; }
    closeEditor(open, false);
  }
  // Open and Replace (and Edit of a roadmap or a replaced fact) stay plain links: the page, or desk.js's sheet.
  if (which !== null) return;
  const sel = window.getSelection ? window.getSelection() : null;
  if (t.closest('.ftext') && row.contains(t.closest('.ftext')) && canStart(row, !sel || sel.isCollapsed || String(sel) === '')) startEdit(row);
}

if (browser) {
  // The capture phase: desk.js opens any /memories/ link in its sheet, and Edit and Forget must not reach it.
  document.addEventListener('click', onClick, true);
  window.addEventListener('beforeunload', (e) => {
    const open = live();
    if (open && changed(open.ta.value, open.original)) { e.preventDefault(); e.returnValue = ''; }
  });
  // A ⌘↵ held after a save repeats on the link that took the focus: that would click it (⌘-click opens a tab).
  document.addEventListener('keydown', (e) => { if (isHeldSave(e) && e.target instanceof Element && e.target.closest('.flist a')) e.preventDefault(); }, true);
  syncDensity();
}
