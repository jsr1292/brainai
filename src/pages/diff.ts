import { diffLines, diffWordsWithSpace } from 'diff';
import { splitSections } from './markdown.js';

export type WordPart = { kind: 'same' | 'added' | 'removed'; text: string };

export type DiffLine = { kind: 'same'; text: string } | { kind: 'added' | 'removed'; text: string; parts?: WordPart[] } | { kind: 'skipped'; count: number };

/** The most word changes worked out for one text; past it the texts are shown as wholly replaced (same guard as MAX_CHANGES). */
const MAX_WORD_CHANGES = 400;

/** Word changes plus whether the diff gave up (then the parts are the whole text removed and the whole text added). */
function wordParts(before: string, after: string): { parts: WordPart[]; gaveUp: boolean } {
  const raw = diffWordsWithSpace(before, after, { maxEditLength: MAX_WORD_CHANGES });
  const source: WordPart[] = raw
    ? raw.map((p) => ({ kind: p.added ? 'added' : p.removed ? 'removed' : 'same', text: p.value }))
    : [{ kind: 'removed', text: before }, { kind: 'added', text: after }];
  const out: WordPart[] = [];
  for (const p of source) {
    if (p.text === '') continue;
    const last = out[out.length - 1];
    if (last && last.kind === p.kind) last.text += p.text;
    else out.push({ ...p });
  }
  return { parts: out, gaveUp: !raw };
}

/** Word-level changes from `before` to `after`, in order; adjacent parts of one kind are merged. Whitespace is kept, so same + removed rebuilds `before` and same + added rebuilds `after`. */
export function diffWords(before: string, after: string): WordPart[] {
  return wordParts(before, after).parts;
}

/** A pair of changed lines only gets word marks when the unchanged words are at least this share of the shorter line (whitespace not counted). */
const SHARED_SHARE = 0.4;
/** The most line pairs given word marks in one `diffBodies` call; each costs up to a few milliseconds of the request thread. */
const MAX_PAIRS = 50;
/** A line longer than this is never paired. */
const MAX_PAIRED_LINE = 2000;

const solid = (s: string) => s.replace(/\s+/g, '').length;

/** Gives each line of a removed run that is followed by an added run of the same length its word changes against its partner. */
function pairLines(lines: DiffLine[]): void {
  let budget = MAX_PAIRS;
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind !== 'removed') { i++; continue; }
    let j = i;
    while (j < lines.length && lines[j]!.kind === 'removed') j++;
    let k = j;
    while (k < lines.length && lines[k]!.kind === 'added') k++;
    if (k - j === j - i) {
      for (let n = 0; n < j - i; n++) {
        const old = lines[i + n]! as { text: string; parts?: WordPart[] };
        const now = lines[j + n]! as { text: string; parts?: WordPart[] };
        if (old.text.length > MAX_PAIRED_LINE || now.text.length > MAX_PAIRED_LINE) continue;
        if (budget === 0) return;
        budget--;
        const { parts, gaveUp } = wordParts(old.text, now.text);
        // One pair that was too different to work out means the rest of this text is just as costly: stop here.
        if (gaveUp) return;
        const shared = parts.filter((p) => p.kind === 'same').reduce((sum, p) => sum + solid(p.text), 0);
        if (shared < 1 || shared < SHARED_SHARE * Math.min(solid(old.text), solid(now.text))) continue;
        old.parts = parts.filter((p) => p.kind !== 'added');
        now.parts = parts.filter((p) => p.kind !== 'removed');
      }
    }
    i = Math.max(k, i + 1);
  }
}

const withEnd = (s: string) => (s === '' || s.endsWith('\n') ? s : `${s}\n`);

/**
 * The most line changes worked out one by one. The line diff costs about lines × changes on the request thread, so a
 * version that rewrote most of a long list (thousands of lines) would hold up every other request for most of a second;
 * capped here it gives up in tens of milliseconds and the version is shown as replaced instead.
 */
const MAX_CHANGES = 1000;

type Part = { added?: boolean; removed?: boolean; value: string };

/** Too many changes to show one by one: the unchanged first and last lines, and the rest as removed, then added. */
function replaced(before: string, after: string): Part[] {
  const was = before.split('\n');
  const now = after.split('\n');
  let head = 0;
  while (head < was.length - 1 && head < now.length - 1 && was[head] === now[head]) head++;
  let tail = 0;
  while (tail < was.length - 1 - head && tail < now.length - 1 - head && was[was.length - 2 - tail] === now[now.length - 2 - tail]) tail++;
  const join = (xs: string[]) => xs.map((x) => `${x}\n`).join('');
  const parts: Part[] = [
    { value: join(was.slice(0, head)) },
    { removed: true, value: join(was.slice(head, was.length - 1 - tail)) },
    { added: true, value: join(now.slice(head, now.length - 1 - tail)) },
    { value: join(was.slice(was.length - 1 - tail, was.length - 1)) },
  ];
  return parts.filter((p) => p.value !== '');
}

/** Line changes from one version to the next; long unchanged stretches keep `context` lines each side. */
export function diffBodies(before: string, after: string, context = 2): DiffLine[] {
  const lines: DiffLine[] = [];
  const [a, b] = [withEnd(before), withEnd(after)];
  const exact = diffLines(a, b, { maxEditLength: MAX_CHANGES });
  for (const part of exact ?? replaced(a, b)) {
    const kind = part.added ? 'added' : part.removed ? 'removed' : 'same';
    for (const text of part.value.replace(/\n$/, '').split('\n')) lines.push({ kind, text });
  }
  // A version shown as replaced has nothing to pair: its lines are not each other's edits.
  if (exact) pairLines(lines);
  const out: DiffLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind !== 'same') { out.push(lines[i++]!); continue; }
    let j = i;
    while (j < lines.length && lines[j]!.kind === 'same') j++;
    const run = lines.slice(i, j);
    if (run.length > 2 * context) out.push(...run.slice(0, context), { kind: 'skipped', count: run.length - 2 * context }, ...run.slice(-context));
    else out.push(...run);
    i = j;
  }
  return out;
}

const SHOWN = 3;
const name = (heading: string) => heading || 'Introduction';

/** One line on what a version changed, by section: "Stack changed · Run added". "created" when there was nothing before. */
export function changedSections(before: string, after: string): string {
  if (before === '') return 'created';
  const was = splitSections(before);
  const now = splitSections(after);
  const old = new Map(was.map((s, i) => [s.anchor, { s, i }]));
  const events: { pos: number; order: number; text: string }[] = [];
  now.forEach((s, i) => {
    const o = old.get(s.anchor);
    if (!o) events.push({ pos: i, order: 1, text: `${name(s.heading)} added` });
    else if (o.s.text.trim() !== s.text.trim() || o.s.heading !== s.heading) events.push({ pos: i, order: 1, text: `${name(s.heading)} changed` });
  });
  const kept = new Set(now.map((s) => s.anchor));
  was.forEach((s, i) => { if (!kept.has(s.anchor)) events.push({ pos: i, order: 0, text: `${name(s.heading)} removed` }); });
  if (events.length === 0) return 'no text changes';
  events.sort((a, b) => a.pos - b.pos || a.order - b.order);
  const shown = events.slice(0, SHOWN).map((e) => e.text);
  return events.length > SHOWN ? `${shown.join(' · ')} · +${events.length - SHOWN} more` : shown.join(' · ');
}
