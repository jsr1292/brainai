import type { Key } from '../i18n/core.js';
import { canRead } from '../mcp/access.js';
import type { CallOutcome } from '../mcp/callLog.js';
import { inheritedFor, isStatus, projectBrief, type Brief } from './brief.js';
import { embedText, normalizeKeys } from './keys.js';
import { EPOCH, factDates, parseTimeRange, todayIn } from './timeRange.js';
import { cosine, isZeroVector, type Embedder } from './embedder.js';
import { findSimilar, hybridSearch, type SearchHit } from './search.js';
import { DEFAULT_OWNER_SAID_WEIGHT, RERANK_POOL, type Reranker } from './reranker.js';
import { SwitchableReranker } from '../models/switchable.js';
import { looksLikeInstruction, looksLikeInstructionForHold } from './instructionLike.js';
import { assistantSuggestionMatch, looksLikeAssistantSuggestion, MIXED_SOURCE_REASON } from './mixedSource.js';
import { isPastDate, metaChanged, metaOf, MetaError, NO_META, resolveAiMeta, resolveMeta, type AiMetaResult, type MetaInput } from './factMeta.js';
import { checkRoadmap, keepTicked, parseRoadmap, type Roadmap, type WaitingItem } from './roadmap.js';
import { looksLikeSecret } from './secrets.js';
import { words } from './words.js';
import { distanceOf, levelOf, scopeFor, type ProjectScope, type RecallLevel } from './projectScope.js';
import type { Filter, MemoryStore, ReplacedFilter } from './store.js';
import type { ProjectStateName } from '../projects/types.js';
import { SETTLE_SWITCH, selfSettleOn } from '../features/switches.js';
import { MAX_TIMER_ADDS_PER_DAY, SETTLED_SHOWN_DAYS, settlePlan } from './settle.js';
import { actorLabel, KINDS, OWNER_LABEL as OWNER, type Actor, type FactMeta, type Kind, type Memory, type Source, type Suggestion } from './types.js';
import type { MeaningHook } from '../graph/threads.js';
import { MAX_WHY, type Disagreement } from './disagreements.js';
import { MAX_SUPERSEDES, replaceableKind, type Replaceable, type Supersession } from './supersessions.js';
import { STOPWORDS } from './stopwords.js';
import { EdgeError, MAX_NOTE, MAX_REACH, type Edge, type Relation, type TraverseOptions } from './edges.js';
import type { EdgeSuggestion } from './edgeSuggestions.js';
import { ancestorsOf, depth, editDistance, isProjectPath, lastSegment, MAX_DEPTH, parentOf, rootOf, relation, SEGMENT_RE } from '../projects/tree.js';

export const MAX_CONTENT = 1000;
/** A roadmap lists a whole project's remaining work, so it may be longer than other memories. */
export const MAX_ROADMAP = 1500;
/**
 * What is accepted: 20% above the numbers assistants are told (the two above). A save a little over them is stored
 * rather than refused and written again; its reply asks for less next time. A refusal still names the told number.
 */
export const HARD_CONTENT = 1200;
export const HARD_ROADMAP = 1800;
/** The accepted limit for a told one. */
const hardFor = (told: number): number => (told === MAX_ROADMAP ? HARD_ROADMAP : HARD_CONTENT);
/** Replacements in one update_memory call. */
export const MAX_EDITS = 10;
export interface Edit { old: string; new: string }
/** A project with no change for this long counts as quiet (a label only; it stays open). */
export const QUIET_DAYS = 14;
export const MAX_TAGS = 10;
export const STALE_DAYS = 180;
/** B10: explicit dates that find fewer facts than this fall back to the nearest overall. */
const STRICT_MIN = 3;
export const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;
/** Other phrasings recall searches with a question (B4): at most this many, each cut to this many characters. */
const MAX_PHRASINGS = 2;
const MAX_PHRASING = 300;

/** Words that say nothing about which part of a project a question is about (B7, widened after review). */
const GENERIC_WORDS = new Set([
  'project', 'proyecto', 'app', 'aplicacion', 'thing', 'things', 'cosa', 'cosas', 'hacer', 'falta', 'actual', 'actualmente',
  'current', 'currently', 'overall', 'general', 'todo', 'all', 'everything', 'now', 'ahora', 'hoy', 'today', 'lately',
  'ultimamente', 'far', 'week', 'semana', 'give', 'dame', 'show', 'muestrame', 'update', 'summary', 'resumen', 'news',
  'quick', 'tal', 'so',
]);

/**
 * Whether a "how is it going" question is about a whole project (B7): once its how-is-it-going phrases, the project's
 * `names`, filler words and GENERIC_WORDS are taken out, no word of two or more letters is left. "What's the latest on
 * X's label printer?" is not: it asks about one part.
 */
export function isWholeProjectQuestion(query: string, names: readonly string[]): boolean {
  let rest = words(query);
  // The project's names first, longest first ("cove podcast" before "cove"; "roadmap tool" before the phrase "roadmap").
  for (const n of [...names].sort((a, b) => b.length - a.length)) rest = rest.split(words(n)).join(' ');
  // "how is X's export going": the words of "how is ... going" go one by one, so what sits between them stays.
  rest = rest.replace(/ (how|is|are|s|going) /g, '  ').replace(/ (how|is|are|s|going) /g, '  ');
  const phrases = new RegExp(ASKS_HOW_IT_IS_GOING.source, 'g');
  for (let before = ''; before !== rest;) { before = rest; rest = rest.replace(phrases, ' '); }
  return rest.split(' ').every((w) => w.length < 2 || STOPWORDS.has(w) || GENERIC_WORDS.has(w));
}

/**
 * The other phrasings recall searches with the question: trimmed, blank ones and ones equal to the question or to
 * each other dropped, each cut to MAX_PHRASING characters, at most MAX_PHRASINGS. Never an error: recall still answers.
 */
function otherPhrasings(query: string, alt: readonly string[] | undefined): string[] {
  const out: string[] = [];
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  for (const raw of alt ?? []) {
    const text = String(raw).trim().slice(0, MAX_PHRASING);
    if (text === '' || same(text, query) || out.some((o) => same(o, text))) continue;
    if (out.length === MAX_PHRASINGS) break;
    out.push(text);
  }
  return out;
}
/** A fact recall returns. `more`: one past the limit, for the caller to list in one line (see `reach`). */
export interface RecallRow { memory: Memory; score: number; replaced?: true; inRange?: true; level?: RecallLevel; from?: string; distance?: number; more?: true }
/** A phrasing searched beside the question: the question with a project's real name in it, or (`extra`) one the assistant sent. */
export interface Phrasing { text: string; vector: Float32Array; extra: boolean }
const DAY_MS = 24 * 60 * 60 * 1000;
/** Link expansion (MemoryService.reorderedWithLinks): the steps followed, the pool's first facts followed from, and the facts added at most. */
export const LINK_EXPANSION_HOPS = 1;
export const LINK_EXPANSION_SEEDS = 5;
export const LINK_EXPANSION_MAX = 8;
const CLOSEST_PROJECTS = 3;
/**
 * Pending suggestions (held memories and profile changes) at which further ones are refused, so a misled assistant
 * cannot flood the approvals.
 */
export const MAX_HELD_PENDING = 20;
/** B1: harvested suggestions waiting for the owner, counted apart so a harvest never blocks a plain save (and the reverse). */
export const MAX_HARVEST_PENDING = 60;
/** Suggested links waiting at once: a runaway assistant cannot bury the Inbox. */
export const MAX_PENDING_EDGE_SUGGESTIONS = 50;
/** B1: items in one suggest_memories call. */
export const MAX_HARVEST_ITEMS = 20;
export const MAX_HARVEST_LABEL = 80;
export type HarvestItem = { content: string; kind: string; project?: string; keys?: string; validUntil?: string; source?: string | null; sourceNote?: string };
/** What became of one harvested item: held for the owner, or why it was not (nothing is ever saved by the call). */
export type HarvestOutcome =
  /** `storedSource`: the source the item would be saved with if approved now (an owner_said without the owner's words is inferred). */
  | { status: 'held'; suggestion: Suggestion; storedSource: Source | null; similar: { id: string; excerpt: string }[] }
  | { status: 'refused'; code: 'secret_detected' | 'invalid' | 'already_waiting' | 'no_room'; why: string };
/** recent_work returns at most this many decisions, newest first, so a long window still fits in one tool result. */
export const MAX_RECENT_DECISIONS = 50;
/** The owner's picker shows at most this many facts, most alike first ("Show all" lists the rest). */
export const PICKER_CHOICES = 10;

const TAG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** One project segment: folder adds and ideas stay single-segment. A project path is checked with isProjectPath. */
export const PROJECT_RE = SEGMENT_RE;

/** Why an owner's change was refused because someone changed the list meanwhile. */
export const LIST_CHANGED = 'This list changed: reload';

export class MemoryError extends Error {
  /** Set with `i18n`: the catalog key of this text, for the dashboard to show in the owner's language (see `errorText` in src/web/errorText.ts). */
  readonly key?: Key;
  readonly params?: Record<string, string | number>;
  /**
   * `message` stays English: it is what assistants read through MCP. `current`: for 'changed' and 'edit_failed', the memory as
   * it is now, for the writer to merge its change into. `i18n`: the same text as a catalog key, for the web layer.
   */
  constructor(public code: 'not_found' | 'invalid' | 'secret_detected' | 'changed' | 'edit_failed', message: string, public current?: Memory, i18n?: { key: Key; params?: Record<string, string | number> }) {
    super(message);
    this.name = 'MemoryError';
    if (i18n) { this.key = i18n.key; if (i18n.params) this.params = i18n.params; }
  }
}

/** B9: an assistant's search words are names, words and dates, never a message to the assistants that read briefings. */
function checkAiKeys(keys: string): void {
  if (keys !== '' && looksLikeInstruction(keys)) {
    throw new MemoryError('invalid', 'keys: they read like an instruction to AI assistants. Keep them to names, words and dates someone might search for.', undefined, { key: 'err.keysInstruction' });
  }
}

/** A link's note, or a suggested link's note or reason: the checks any text an assistant saves gets. */
function checkLinkText(what: 'note' | 'reason', text: string, actor: Actor): void {
  const only = what === 'note' ? 'how the two facts are related' : 'why the two facts are related';
  if (text.length > MAX_NOTE) throw new MemoryError('invalid', `The ${what} is too long: at most ${MAX_NOTE} characters.`);
  const secret = looksLikeSecret(text);
  if (secret) throw new MemoryError('secret_detected', `The ${what} looks like it holds a secret (${secret}): say only ${only}.`);
  const instruction = actor.type === 'ai' ? looksLikeInstruction(text) : null;
  if (instruction) throw new MemoryError('invalid', `The ${what} reads like an instruction to assistants (it ${instruction}): say only ${only}.`);
}

/** A save based on an older version of the memory than the one stored: nothing is saved. */
const changedSince = (m: Memory) => new MemoryError('changed',
  `Not saved: this ${m.kind === 'summary' ? 'status' : m.kind} changed since you read it (updated ${m.updatedAt} by ${m.updatedBy}). `
  + `Merge your change into its current text below, keeping what the other save added, and save again with base_updated_at ${m.updatedAt}.`, m);

/** A1/A2 as the fields after a change, with what really changed; a bad value is an 'invalid' MemoryError with a plain message. */
function metaResult(current: FactMeta, input: MetaInput | undefined, fromAi: boolean, by: string | null, contentChanged = true): AiMetaResult {
  try {
    // One place for the quote rule: an assistant's change goes through resolveAiMeta (see there).
    if (fromAi) return resolveAiMeta(current, input ?? {}, by, contentChanged);
    const meta = resolveMeta(current, input ?? {}, false, by);
    return { meta, changedSource: meta.source !== current.source || meta.sourceBy !== current.sourceBy, changedNote: meta.sourceNote !== current.sourceNote };
  } catch (e) {
    if (e instanceof MetaError) throw new MemoryError('invalid', e.message, undefined, e.say);
    throw e;
  }
}
const metaFor = (current: FactMeta, input: MetaInput | undefined, fromAi: boolean, by: string | null, contentChanged = true): FactMeta =>
  metaResult(current, input, fromAi, by, contentChanged).meta;

/** The matched assistant-suggestion wording in an assistant's owner_said text, or null when clean. */
const mixedMatch = (meta: FactMeta, content: string, fromAi: boolean): string | null =>
  fromAi && meta.source === 'owner_said' && meta.sourceBy !== OWNER ? assistantSuggestionMatch(content, meta.sourceNote) : null;
/** Why an assistant's owner_said text is held: it reads like it carries the assistant's own suggestion. */
const mixedReason = (meta: FactMeta, content: string, fromAi: boolean): string | null =>
  mixedMatch(meta, content, fromAi) !== null ? MIXED_SOURCE_REASON : null;

/**
 * A held save, judged on the fact as it is when it is approved (`current`: the fact now, or NO_META for an add; `text`:
 * the text it will be saved with; `contentChanged`: that text differs from the fact's now). The row holds the claim the
 * assistant made (source and source_note as given: null = not given, '' = clear), so this is the same decision the
 * direct path makes (resolveAiMeta), plus the mixed-suggestion check: an owner_said an assistant set on text that
 * carries its own suggestion cannot stand, whoever approves it. The date is the row's (null = keep, '' = clear).
 */
function judgeHeld(s: Suggestion, current: FactMeta, text: string, contentChanged: boolean): FactMeta {
  const by = s.suggestedBy;
  const input: MetaInput = { validUntil: s.validUntil ?? undefined, source: s.source ?? undefined, sourceNote: s.sourceNote ?? undefined };
  // A note with no source to hang on (the fact lost its source while this waited) is dropped, never an error at approval.
  if ((input.source === undefined || input.source === null) && current.source === null) input.sourceNote = undefined;
  if (by === OWNER) return metaFor(current, input, false, by);
  const meta = metaFor(current, input, true, by, contentChanged);
  const claimed = input.source !== undefined || input.sourceNote !== undefined;
  if ((contentChanged || claimed) && meta.source === 'owner_said' && meta.sourceBy !== OWNER && looksLikeAssistantSuggestion(text, meta.sourceNote)) {
    return { ...meta, source: 'inferred', sourceBy: by, sourceNote: null };
  }
  return meta;
}

/**
 * What a held save records: the claim, not the outcome. Source and note exactly as the assistant gave them (null = not
 * given, '' = given empty or null), also when the rule made them a no-op now: the fact may change before approval,
 * and approval judges the claim again. `earlier` is the writer's own held save this one replaces: what it claimed and
 * this one does not mention stays. The date is the resolved one.
 */
function heldMeta(res: AiMetaResult, given: MetaInput | undefined, by: string, earlier?: Suggestion, carryClaim = true): Pick<Suggestion, 'validUntil' | 'source' | 'sourceNote' | 'sourceBy'> {
  const g = given ?? {};
  const claim = (v: string | null | undefined, before: string | null | undefined): string | null =>
    v === undefined ? before ?? null : v === null ? '' : v;
  // New text is a new save: the earlier call's quote does not move to it (the follow-up claims for itself).
  const source = claim(g.source, carryClaim ? earlier?.source : undefined);
  return {
    validUntil: g.validUntil === undefined ? earlier?.validUntil ?? null : res.meta.validUntil ?? '',
    source: source as Suggestion['source'],
    sourceNote: claim(g.sourceNote, carryClaim ? earlier?.sourceNote : undefined),
    sourceBy: source === null || source === '' ? null : by,
  };
}

/**
 * What a held update stores for its text and tags: NULL for those that are the fact's own as it is now (the call did not
 * change them), so approval keeps whatever the fact has by then instead of putting this call's copy back over the
 * owner's edit made while it waited. Text or tags it did change are stored and applied as they are.
 */
function leftOut(content: string, tags: string[], current: Pick<Memory, 'content' | 'tags'>): { content: string | null; tags: string[] | null } {
  const sameTags = tags.length === current.tags.length && tags.every((t, i) => t === current.tags[i]);
  return { content: content === current.content ? null : content, tags: sameTags ? null : tags };
}

type Similar = { memory: Memory; similarity: number }[];

export type RememberResult =
  | { status: 'saved'; memory: Memory; replaced: Memory[] }
  /** An assistant re-saved a fact that was replaced: the current fact of its chain, and when it was replaced. */
  | { status: 'was_replaced'; replaced: Memory; current: Memory; at: string }
  | { status: 'similar_exists'; similar: Similar }
  | { status: 'status_exists'; statuses: Memory[] }
  | { status: 'new_project'; project: string; candidates: string[] }
  | { status: 'roadmap_updated'; memory: Memory; textDiffers?: boolean }
  | { status: 'mixed_source'; match: string; kind: Kind; labelOnly?: boolean }
  | { status: 'suggested'; suggestion: Suggestion; similar: Similar }
  | { status: 'already_suggested'; suggestion: Suggestion };

/** The first 8 characters of a fact's id, with or without the "…" recall's list ends them with (some models write "..."). */
const SHORT_ID = /^([0-9a-f]{8})(?:…|\.{3})?$/;
const notFound = (id: string) => new MemoryError('not_found', `No memory with id ${id}${SHORT_ID.test(id) ? ': that is the start of one, from a list. Read the fact with recall and ids first, and use its whole id' : ''}`);

/** Section 16's check 5, for a pair of facts of two kinds (also when an edit would change a linked fact's kind). */
export const SAME_KIND_ONLY = 'A decision can only replace a decision, and a status a status.';
const NEVER_REPLACED = 'Profile facts and roadmaps can\'t be replaced. Change the profile through the owner; save a roadmap again to replace it.';
const day = (iso: string) => iso.slice(0, 10);

function checkKind(kind: unknown): Kind {
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) {
    throw new MemoryError('invalid', `kind must be one of: ${KINDS.join(', ')}`, undefined, { key: 'err.fact.kind' });
  }
  return kind as Kind;
}

/** Stored text always uses plain newlines (browsers send form text with CRLF) and no blank ends. */
export const tidyText = (content: string): string => content.replace(/\r\n?/g, '\n').trim();

/**
 * `current`'s text with each edit applied in order. Each old text must be in it exactly once at that moment, otherwise
 * nothing is saved and the error carries the text the edits were meant for (`waiting`: the assistant's own earlier
 * change, not approved yet, rather than the saved text).
 */
function applyEdits(current: Memory, edits: readonly Edit[], waiting: boolean): string {
  if (edits.length < 1 || edits.length > MAX_EDITS) throw new MemoryError('invalid', `edits: 1 to ${MAX_EDITS} replacements (you sent ${edits.length}).`);
  let text = current.content;
  edits.forEach((edit, i) => {
    const old = edit.old.replace(/\r\n?/g, '\n');
    const next = edit.new.replace(/\r\n?/g, '\n');
    const at = old === '' ? -1 : text.indexOf(old);
    // From the next character, so two overlapping places count as two. An edit that only adds, sent again after a
    // timeout, finds its old text inside what it added: applying it would add it twice.
    const why = old === '' ? 'old is empty' : at < 0 ? 'its old text is not in the fact' : text.indexOf(old, at + 1) >= 0 ? 'its old text is in the fact more than once'
      : next !== old && next.includes(old) && text.includes(next) ? 'its new text is already in the fact' : null;
    if (why !== null) {
      const shown = waiting ? 'Your earlier change to it still waits for the owner, and edits build on that one: its text is below. Fix the edits'
        : `The current text is below (updated ${current.updatedAt}): fix the edits`;
      throw new MemoryError('edit_failed', `Not saved: edit ${i + 1}: ${why}. Nothing was changed. ${shown} and call update_memory again.`, current);
    }
    text = text.slice(0, at) + next + text.slice(at + old.length);
  });
  return text;
}

function checkContent(content: unknown, told = MAX_CONTENT): string {
  const hard = hardFor(told);
  if (typeof content !== 'string') throw new MemoryError('invalid', `content must be text of 1 to ${told} characters`, undefined, { key: 'err.fact.contentLength', params: { max: told } });
  const c = tidyText(content);
  if (c.length < 1) throw new MemoryError('invalid', `content must be 1 to ${told} characters (got ${c.length})`, undefined, { key: 'err.fact.contentLength', params: { max: told } });
  if (c.length > hard) {
    // A project has one roadmap and saving it again replaces it, so a split roadmap would lose its first half.
    const split = told === MAX_ROADMAP ? '' : ' or split it into separate memories';
    throw new MemoryError('invalid', `content is ${c.length} characters; the limit is ${told}. Shorten it (drop detail that is finished or already in the project's files)${split}, then save again now.`, undefined,
      { key: told === MAX_ROADMAP ? 'err.fact.contentLongRoadmap' : 'err.fact.contentLong', params: { n: c.length, max: told } });
  }
  const reason = looksLikeSecret(c);
  if (reason) throw new MemoryError('secret_detected', `This looks like a secret (${reason}). Secrets are never stored in memory.`, undefined, { key: 'err.secret', params: { reason } });
  return c;
}

function checkTags(tags: unknown): string[] {
  if (tags === undefined) return [];
  if (!Array.isArray(tags) || tags.length > MAX_TAGS) throw new MemoryError('invalid', `tags: at most ${MAX_TAGS} tags`, undefined, { key: 'err.fact.tagsMax', params: { max: MAX_TAGS } });
  for (const t of tags) {
    if (typeof t !== 'string' || !TAG_RE.test(t)) {
      throw new MemoryError('invalid', `tags: each tag must match ${TAG_RE.source} (lowercase letters, digits, hyphens, max 40 characters)`, undefined, { key: 'err.fact.tagBad', params: { tag: t } });
    }
  }
  return [...new Set(tags as string[])];
}

export function checkProject(project: unknown): string | null {
  if (project === undefined || project === null) return null;
  if (typeof project !== 'string' || !isProjectPath(project)) {
    throw new MemoryError('invalid', `project must be 1 to ${MAX_DEPTH} segments joined by "/", each matching ${SEGMENT_RE.source} (lowercase letters, digits, hyphens, max 63 characters), such as a or a/b/c`, undefined, { key: 'err.fact.project' });
  }
  return project;
}

/** A folder's name as a project name, the way the Claude Code start hook makes one: "Casa Azul" → "casa-azul". */
function folderName(folder: string): string {
  const last = folder.split('/').filter(Boolean).pop() ?? '';
  return last.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Names that contain each other once hyphens are ignored: "wild-log" and "wildlog", "docs" and "documents". */
function sameName(a: string, b: string): boolean {
  const x = a.replace(/-/g, '');
  const y = b.replace(/-/g, '');
  return x !== '' && y !== '' && (x.includes(y) || y.includes(x));
}

/** Branch names that are probably the same one: `sameName`, or at most 2 edits apart (hyphens ignored) when the shorter has 4+ characters. */
function nearName(a: string, b: string): boolean {
  if (sameName(a, b)) return true;
  const x = a.replace(/-/g, ''), y = b.replace(/-/g, '');
  return Math.min(x.length, y.length) >= 4 && editDistance(x, y) <= 2;
}

/** AI-chosen project names and tags are labels everyone reads; one that reads like an instruction is refused. */
function checkAiLabels(project: string | null, tags: string[]): void {
  const reason = project === null ? null : looksLikeInstruction(project.replace(/[-/]/g, ' '));
  if (reason) throw new MemoryError('invalid', `The project name reads like an instruction to AI assistants (${reason}). Use a plain project name.`);
  for (const t of tags) {
    const r = looksLikeInstruction(t.replace(/-/g, ' '));
    if (r) throw new MemoryError('invalid', `The tag "${t}" reads like an instruction to AI assistants (${r}). Use plain tags.`);
  }
}

/**
 * Asks how something is going (English or Spanish). With a project named in the same question, that project's
 * roadmap and newest status come first: search alone ranks the current status first only about 1 time in 10.
 */
// Matched against words(query): lowercase, no accents or punctuation ("¿cómo va?" → " como va ", "what's" → "what s").
const ASKS_HOW_IT_IS_GOING = / (latest|status|progress|where are we|where did we|what s left|left to do|pending|next steps?|how s it going|how is .* going|how are .* going|roadmap|update on|estado|como va|como van|que queda|pendiente|siguiente|avance|progreso|novedad|novedades|ultimo|ultima|en que punto|donde estamos|donde nos quedamos) /;

/** The told limit for a kind; checkContent accepts a little more. */
export const maxFor = (kind: Kind): number => (kind === 'roadmap' ? MAX_ROADMAP : MAX_CONTENT);

function checkRoadmapContent(content: string): void {
  const problem = checkRoadmap(content);
  if (problem) throw new MemoryError('invalid', problem);
}

/**
 * Where a project stands, as the owner set it in the projects registry. A project with no change for QUIET_DAYS is
 * "quiet": a label only, it stays open.
 */
export type ProjectState = ProjectStateName;
/** Done and archived projects have nothing left: they stay out of What's left and the waiting items. */
const isFinished = (state: ProjectState): boolean => state === 'done' || state === 'archived';
export interface ProjectLeft { project: string; roadmap: Memory; parsed: Roadmap; lastActivity: string; quiet: boolean; state: ProjectState }

/** The held reason for a save close to a deleted fact (§17a): "is close to a fact you deleted on 2 Nov 2026". */
/** A held suggestion that carries a warning: the owner answers it on its own card, never in bulk. */
/**
 * C2: the reason of a save held only because its connection's saves wait for the owner ("Saves wait for me" in Settings).
 * It is no warning about the text: Approve all takes such a save like any other.
 */
export const HOLD_REASON = "This assistant's saves wait for you";
/** The reason of a profile addition that is close to one the owner rejected: held, and only ever dropped by the timer. */
export const REJECTED_REASON = 'is close to a suggestion the owner rejected';
/** How far back the owner's refused profile additions are compared with a new one. */
const REJECTED_LOOKBACK_DAYS = 180;
/** Rows from before the vector was kept: at most this many are embedded on demand, once each. */
const REJECTED_EMBED_ON_DEMAND = 20;
/** Words with a digit in them (a port, a time, a version): what a re-worded claim keeps. */
const numberWords = (text: string): string[] => text.toLowerCase().match(/[a-z]*\d[a-z0-9:.,/-]*/g)?.map((w) => w.replace(/[.,:/-]+$/, '')) ?? [];
const keepsNumbers = (deleted: string, next: string): boolean => {
  const want = new Set(numberWords(deleted));
  if (want.size === 0) return false;
  const have = new Set(numberWords(next));
  return [...want].every((w) => have.has(w));
};
export const isFlagged = (s: Pick<Suggestion, 'reason' | 'deletedMatch'>): boolean => (s.reason !== null && s.reason !== HOLD_REASON) || s.deletedMatch !== null;
export function deletedReason(m: Pick<Memory, 'deletedAt'>): string {
  return `is close to a fact you deleted on ${deletedDay(m.deletedAt ?? '')}`;
}
/** "2 Nov 2026", in UTC, for the held reason and the MCP reply. */
export function deletedDay(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(iso));
}

/** A fact reached from another one: the last edge on the way there, and the fact it was reached from. */
export interface Connection {
  id: string; /** That last edge's own id: what `unlink` takes. */ edgeId: string; kind: Kind; content: string; project: string | null; updatedAt: string;
  relation: Relation;
  /** 'out': the edge points from `via` to this fact; 'in': from this fact to `via`. */
  direction: 'out' | 'in';
  via: string; hop: number;
}

export class MemoryService {
  private meaning: MeaningHook | undefined;
  private projectMoved: ((from: string, to: string) => void) | undefined;

  /** Told when a project's facts move into another project (a merge or a new alias), so its learning rows follow. */
  setProjectMoveHook(hook: (from: string, to: string) => void): void {
    this.projectMoved = hook;
  }

  private attachments: ((name: string) => boolean) | undefined;

  /** True when a project has a page (a trashed one too) or a discussion: those live in their own services. */
  setProjectAttachmentsCheck(check: (name: string) => boolean): void {
    this.attachments = check;
  }

  private projectForgotten: ((name: string) => void) | undefined;

  /** Told when an empty project is deleted, so its learning rows go too. */
  setProjectForgetHook(hook: (name: string) => void): void {
    this.projectForgotten = hook;
  }

  /** The graph's meaning index, told about every fact whose vector or project changed, right after the write commits. */
  setMeaningHook(hook: MeaningHook): void {
    this.meaning = hook;
  }

  /** A failed index step is logged and never fails the save (the startup catch-up re-indexes it). */
  private indexFacts(ids: readonly string[]): void {
    if (ids.length > 0) this.indexStep((m) => m.factsChanged(ids));
  }

  private indexStep(step: (m: MeaningHook) => void): void {
    if (!this.meaning) return;
    try {
      step(this.meaning);
    } catch (e) {
      console.error(`meaning index failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  constructor(
    private store: MemoryStore,
    private embedder: Embedder,
    private opts: {
      duplicateThreshold: number; minRecallSimilarity: number; recallConfidentSimilarity: number; recallWindow?: number; reranker?: Reranker;
      /** From the embedding model's profile: keyword vs meaning rank weight (default 0.5), and the search-order prior
       *  added to reranker scores (default 0, the reranker alone). */
      keywordWeight?: number; rerankPrior?: number;
      /** Added once to the final local reranker score of an owner_said fact. */
      ownerSaidWeight?: number;
      /** A save's close facts start at this similarity (the model's profile); recall's confident level by default. */
      closeFacts?: number;
      /** The close facts listed after a save start here (the model's profile); 40% of the way from closeFacts to duplicate by default. */
      closeNudge?: number;
      /** From the profile: how far below duplicateThreshold a save still matches a deleted fact that keeps its numbers (default 0.03). */
      deletedMargin?: number;
      /** From the profile: weight of each assistant-supplied extra phrasing's scores in hybridSearch merge (default 1). */
      altPoolWeight?: number;
      /**
       * From the profile: margin subtracted from each assistant-supplied extra phrasing's local reranker score
       * (default 0; Infinity skips extra phrasings before calling the reranker). An online reranker ignores a finite
       * margin (its scale is not the local logits') but honours Infinity.
       */
      altRerankMargin?: number;
      /** From the profile: when reranking, how many top facts each damped extra phrasing (weight < 1) keeps in the pool (default 0). */
      altPoolReserve?: number;
      /** From the profile: when reranking, how many of the question's best keyword hits keep a place in the pool (default 0). */
      keywordPlaces?: number;
      /** LINK_EXPANSION: with a local reranker, facts linked to recall's first matches are scored too (default off). */
      linkExpansion?: boolean;
    },
  ) {}

  /** A1: the fact is past its date (strictly before today in the owner's calendar). Never hides it or changes its rank. */
  isPastDate(m: Pick<Memory, 'validUntil'>): boolean {
    return isPastDate(m.validUntil ?? null, this.store.nowDate());
  }

  /** Whole calendar days since the fact was last updated, by the service's calendar day (same boundary as isPastDate). */
  ageDays(m: Pick<Memory, 'updatedAt'>): number {
    const today = todayIn(this.store.nowDate());
    const updated = todayIn(new Date(m.updatedAt));
    return Math.max(0, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${updated}T00:00:00Z`)) / DAY_MS));
  }

  /** The current facts past their date, oldest date first (the Inbox's tidy-up). */
  pastDateFacts(): Memory[] {
    return this.store.list({}).filter((m) => this.isPastDate(m))
      .sort((a, b) => (a.validUntil ?? '').localeCompare(b.validUntil ?? '') || a.id.localeCompare(b.id));
  }

  /**
   * Current facts dated between today and the end of the owner's calendar window, inclusive, earliest first. `project`
   * limits it to one project; `openOnly` leaves out the facts of projects marked done or archived.
   */
  comingUpFacts(days = 14, project?: string, openOnly = false): { id: string; kind: Kind; content: string; project: string | null; validUntil: string }[] {
    const now = this.store.nowDate();
    const rows = this.store.datedBetween(todayIn(now), todayIn(now, days), project);
    return openOnly ? rows.filter((m) => m.project === null || !isFinished(this.store.projectState(m.project) ?? 'open')) : rows;
  }

  get(id: string): Memory | undefined {
    return this.store.get(id);
  }

  /** The fact with this id, or the live ones whose id starts with it when it is a short id from recall's list (nearly always one). */
  byIdOrShort(id: string): Memory[] {
    const short = SHORT_ID.exec(id)?.[1];
    if (short !== undefined) return this.store.startingWith(short);
    const m = this.store.get(id);
    return m ? [m] : [];
  }

  /** Whether the project's newest memory is older than QUIET_DAYS (false when it has none). */
  isQuiet(project: string): boolean {
    const newest = this.store.list({ project, limit: 1 })[0];
    return newest !== undefined && newest.updatedAt < new Date(this.store.nowDate().getTime() - QUIET_DAYS * DAY_MS).toISOString();
  }

  loadProfile(): Memory[] {
    return this.store.list({ kind: 'profile' });
  }

  /** The real project for a name that is an alias of one; any other name unchanged. */
  private canonical(project: string): string {
    return this.store.aliasTarget(project) ?? project;
  }

  /**
   * Like canonical, but when no project has that name, the project whose folder has it (the Claude Code start hook
   * names a session after its folder: ~/Projects/Bramble asks for "bramble", which lives in wildlog's folder). Only for
   * saving, briefing and reading: an owner's move, rename or alias goes to exactly the name typed.
   */
  private lookup(project: string, strict = false): string {
    // Reading a stored name must never throw (one odd row would break a whole list); writing refuses an illegal rewrite.
    if (strict) project = this.canonicalPath(project);
    else {
      try {
        project = this.canonicalPath(project);
      } catch (e) {
        if (!(e instanceof MemoryError)) throw e;
      }
    }
    const alias = this.store.aliasTarget(project);
    if (alias !== undefined) return alias;
    if (this.projectExists(project)) return project;
    return this.store.registryProjects().find((p) => p.folder !== null && p.name !== project && folderName(p.folder) === project)?.name ?? project;
  }

  /**
   * `name` with its longest aliased prefix (itself included) replaced by the canonical name: after `a` became `z`,
   * `a/b/c` is `z/b/c`, so a new sub-project written under an old name lands inside the renamed tree.
   */
  canonicalPath(name: string): string {
    const parts = name.split('/');
    for (let k = parts.length; k >= 1; k--) {
      const alias = this.store.aliasTarget(parts.slice(0, k).join('/'));
      if (alias !== undefined) {
        const path = [alias, ...parts.slice(k)].join('/');
        // The rewritten name must still be a legal path: an alias of a deep project cannot take a sub-project below the limit.
        if (!isProjectPath(path)) {
          throw new MemoryError('invalid', `${name} is refused: ${parts.slice(0, k).join('/')} is another name of ${alias}, so it would be deeper than ${MAX_DEPTH} levels`, undefined, { key: 'err.project.moveTooDeep', params: { name } });
        }
        return path;
      }
    }
    return name;
  }

  /** A project name given with a save or an edit, as lookup resolves it. */
  private resolveProject(project: unknown): string | null {
    const p = checkProject(project);
    return p === null ? null : this.lookup(p, true);
  }

  /** A sub-project is created under a parent that exists: the owner or an assistant naming `a/b` before `a` is refused. */
  requireParent(project: string): void {
    const parent = parentOf(project);
    // Strict: callers canonicalise first, and a parent that is only another project's folder name is not a parent.
    if (parent === null || this.projectExists(project) || this.projectExists(parent)) return;
    const owner = this.store.registryProjects().find((p) => p.folder !== null && p.name !== parent && folderName(p.folder) === parent)?.name;
    if (owner !== undefined) {
      const proposed = `${owner}${project.slice(parent.length)}`;
      throw new MemoryError('invalid', `${parent} is the folder of ${owner}, not a project: use ${proposed}.`, undefined, { key: 'err.project.parentIsFolder', params: { parent, owner, proposed } });
    }
    throw new MemoryError('invalid', `There is no project ${parent}, so ${project} cannot be created under it. Create ${parent} first, or use a project that exists (list_projects).`, undefined, { key: 'err.project.noParent', params: { parent } });
  }

  /** A project with memories, or with a row in the projects registry (an idea added on the home screen, an adopted folder). */
  projectExists(project: string): boolean {
    return this.store.projectExists(project);
  }

  /**
   * For a status that is not its project's newest, the newest one (statuses are ordered by updated_at); otherwise
   * undefined. Lets search results say which status is current without reordering them.
   */
  newerStatus(m: Memory): Memory | undefined {
    if (m.project === null || !isStatus(m)) return undefined;
    const statuses = this.store.currentStatuses(m.project);
    // Newer ones come first. Statuses kept as separate work, or confirmed as all current, are not "newer" than each other.
    for (const s of statuses) {
      if (s.id === m.id) return undefined;
      if (!this.store.isDismissed(s.id, m.id)) return s;
    }
    return undefined;
  }

  /**
   * `touch: false` searches without marking anything as recalled. `projects` limits the search to exactly those
   * project names (a read-only connection's), never following an alias: a project merged into another must not open
   * the other one up. Nothing else is searched, pinned or returned, and never a profile memory.
   */
  /**
   * `vector` is the query already embedded (the header search and recall embed once for facts and pages).
   * `replaced: 'include'` appends replaced facts after the current ones (see hybridSearch): `limit` applies to the
   * current part only (pinned facts and current hits), so neither the limit nor a pin ever cuts a replaced hit.
   * With a reranker (and `rerank` not false), the search's first RERANK_POOL current hits are reordered by it and
   * `limit` of them kept; only those kept are marked recalled. Replaced hits are never reordered; pinned facts only when the question is about one part of the project (B7).
   *
   * `reach` (assistants' recall): after the `limit` facts, the next ones follow up to this many in all, flagged `more`,
   * for the caller to list in one line each. They are never marked recalled: reading one by its id does that. `fit` says
   * how many of the `limit` facts the caller has room for; the rest are treated as the ones past the limit.
   */
  async recall(q: {
    query: string; kind?: Kind; project?: string; projects?: string[]; limit?: number; touch?: boolean; vector?: Float32Array; reach?: number; fit?: (facts: RecallRow[]) => number;
    /**
     * Facts of this kind come first, in their own order, and the others that match after them; `kind` searches that kind
     * alone. A status asked for by kind is found as surely as with `kind`, and the decision that changed it is there too.
     */
    prefer?: Kind;
    replaced?: 'hide' | 'include'; replacedLimit?: number; replacedCut?: 'follow' | 'joint-top'; rerank?: boolean;
    /** When aborted, recall rejects with the signal's reason and marks no fact recalled; reranker batches not yet started are skipped. */
    signal?: AbortSignal;
    /** Other phrasings written by the asking assistant (an English version, the project's real name): see otherPhrasings. */
    alt?: string[];
    /**
     * B10: the days the question is about. Left out, they are read from the question's words (a soft boost); given by the
     * caller, `strict` searches only facts of that time, falling back to the soft boost when fewer than 3 match.
     */
    range?: { from?: string; to?: string; strict: boolean };
    /** B10: read time words in the question (assistants' recall, the benches); the dashboard's searches leave it out. */
    readTime?: boolean;
    /**
     * Told once: the reranker's best score over all phrasings, or null when it did not run (off, skipped or failed);
     * B10: the range used and where it came from, and whether strict dates fell back; and the phrasings searched beside
     * the question, with their vectors, for a caller that searches page sections with them too.
     */
    report?: (r: { bestScore: number | null; timeRange?: { from: string; to: string; source: 'question' | 'given' }; fellBack?: boolean; phrasings: Phrasing[] }) => void;
  }): Promise<RecallRow[]> {
    q.signal?.throwIfAborted();
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const project = q.project === undefined ? undefined : this.lookup(q.project);
    const projects = q.projects;
    // A project filter searches its whole tree line: itself, its ancestors and its descendants, never a sibling.
    const scope = project === undefined ? undefined : scopeFor(project, { ancestors: true, descendants: true });
    if (projects && ((project !== undefined && !canRead(projects, project)) || q.kind === 'profile')) return [];
    const vector = q.vector ?? await this.embedder.embed(q.query, 'query');
    q.signal?.throwIfAborted();
    // A question naming a project by a nickname or alias is also asked with the project's real name (B4), so the
    // search and the reranker see the name its facts use. A project filter has already chosen the project; a
    // read-only grant limits the names that count.
    // It comes first and counts toward the MAX_PHRASINGS, and is left out when the question or a given phrasing
    // already uses the real name (each phrasing is one more reranker pass).
    const given = otherPhrasings(q.query, q.alt);
    const named = project === undefined ? this.namedProjects([q.query, ...given].join(' \n '), projects, false) : [];
    const unnamed = named.filter((p) => ![q.query, ...given].some((t) => words(t).includes(words(p))));
    const altPoolWeight = this.opts.altPoolWeight ?? 1;
    const altRerankMargin = this.opts.altRerankMargin ?? 0;
    const altPoolReserve = this.opts.altPoolReserve ?? 0;
    const realName = unnamed.length > 0 ? [`${q.query} (${unnamed.join(', ')})`] : [];
    const altSpecs = [
      ...realName.map((text) => ({ text, isExtra: false })),
      ...given.map((text) => ({ text, isExtra: true })),
    ].slice(0, MAX_PHRASINGS);
    const variants: { text: string; vector: Float32Array; weight: number; reserve: number }[] = [];
    for (const { text, isExtra } of altSpecs) {
      variants.push({
        text,
        vector: await this.embedder.embed(text, 'query'),
        weight: isExtra ? altPoolWeight : 1,
        reserve: isExtra ? altPoolReserve : 0,
      });
    }
    q.signal?.throwIfAborted();
    const rerank = this.rerankerOn() && q.rerank !== false;
    // B10: the time the question is about, from the caller or from its words.
    const now = this.store.nowDate();
    const read = q.range || !q.readTime ? null : parseTimeRange(q.query, now);
    // A given range open at one end runs from the start of time, or up to today.
    const range = q.range ? { from: q.range.from ?? EPOCH, to: q.range.to ?? todayIn(now), strict: q.range.strict } : read ? { ...read, strict: false } : undefined;
    const inRange = range ? this.datedIn(range) : undefined;
    const prefer = q.kind === undefined ? q.prefer : undefined;
    const preferredFirst = <T extends { memory: Memory }>(rows: T[]): T[] => (prefer === undefined ? rows
      : [...rows.filter((r) => r.memory.kind === prefer), ...rows.filter((r) => r.memory.kind !== prefer)]);
    // An online reranker is sent no more facts than Settings says, about RERANK_POOL: no places for keyword hits, and the
    // preferred kind's places count toward it.
    const online = this.opts.reranker?.online === true;
    // Nothing is marked as recalled here: only what is given is, at the end.
    const search = (strict: boolean) => hybridSearch(this.store, {
      vector, text: q.query, kind: q.kind, scope, projects, limit, touch: false, variants,
      pool: rerank ? RERANK_POOL : undefined, keywordPlaces: online ? 0 : this.opts.keywordPlaces,
      prefer: prefer && { kind: prefer, places: limit }, reach: q.reach,
      minSimilarity: this.opts.minRecallSimilarity, confidentSimilarity: this.opts.recallConfidentSimilarity, window: this.opts.recallWindow, keywordWeight: this.opts.keywordWeight,
      replaced: q.replaced, replacedLimit: q.replacedLimit, replacedCut: q.replacedCut,
      time: inRange ? { ids: inRange, strict } : undefined,
    });
    let found = search(range?.strict === true);
    // Too few facts of that time: the nearest overall, with the time as a boost only (the caller says so).
    let fellBack = false;
    if (range?.strict && found.filter((r) => !r.replaced).length < STRICT_MIN) { found = search(false); fellBack = true; }
    const time = range ? { timeRange: { from: range.from, to: range.to, source: q.range ? 'given' as const : 'question' as const }, fellBack } : {};
    // A parent's status or roadmap is not an answer about this project: left out unless the caller asks for a kind.
    const inheritedState = (m: Memory) => project !== undefined && q.kind === undefined && m.kind !== prefer && levelOf(project, m.project) === 'inherited' && (isStatus(m) || m.kind === 'roadmap');
    found = found.filter((r) => !inheritedState(r.memory));
    let current = found.filter((r) => !r.replaced && !r.beyond);
    let unsent: SearchHit[] = [];
    if (rerank && online && prefer !== undefined) [current, unsent] = [preferredFirst(current).slice(0, RERANK_POOL), preferredFirst(current).slice(RERANK_POOL)];
    let bestScore: number | null = null;
    let pinned = q.kind === undefined ? this.currentWordOn(q.query, project, projects) : [];
    let competing: Memory[] = [];
    if (rerank && pinned.length > 0 && !isWholeProjectQuestion(q.query, this.namesOf(project !== undefined ? [project] : this.namedProjects(q.query, projects)))) {
      // B7: "what's the latest on X's <one thing>?" — the project's roadmap and status join the reranked pool
      // instead of going on top; the fact about that one thing usually wins.
      const inPool = new Set(current.map((h) => h.memory.id));
      current = [...current, ...pinned.filter((m) => !inPool.has(m.id)).map((memory) => ({ memory, score: 0, sure: true }))];
      competing = pinned;
      pinned = [];
    }
    if (rerank) {
      const rerankQueries = [
        { text: q.query, margin: 0 },
        ...altSpecs.map(({ text, isExtra }) => ({ text, margin: isExtra ? altRerankMargin : 0 })),
      ];
      // Link expansion is off by default, and never runs with an online reranker (see reorderedWithLinks).
      const reordered = this.opts.linkExpansion === true && !online
        ? await this.reorderedWithLinks(rerankQueries, current, limit, {
          filter: { kind: q.kind, projects, scope },
          // The rules the search's own facts get below the SQL filter; never a profile fact, nor one pinned on top.
          allowed: (m) => m.kind !== 'profile' && !inheritedState(m) && !pinned.some((p) => p.id === m.id)
            && (!range?.strict || fellBack || inRange!.has(m.id)),
          preferredFirst, signal: q.signal,
        })
        : await this.reordered(rerankQueries, current, limit, q.signal);
      q.signal?.throwIfAborted();
      bestScore = reordered.best;
      // A reranker that failed leaves the search's order, where the added facts would sit last: pin them as before.
      if (!reordered.ran && competing.length > 0) pinned = competing;
      current = reordered.hits;
    }
    current = preferredFirst(current);
    const next = [...current.slice(limit), ...unsent, ...found.filter((r) => r.beyond)];
    current = current.slice(0, limit);
    // The nearer parent wins over a farther one, so each ancestor with no row of its own gets its best decision
    // (one more search scoped to it, inside the same grant), placed before the first row of a farther ancestor.
    const backfilled = new Set<string>();
    if (project !== undefined) {
      for (const anc of ancestorsOf(project)) {
        const dist = distanceOf(project, anc)!;
        if (current.some((r) => r.memory.project === anc)) continue;
        const [hit] = hybridSearch(this.store, {
          vector, text: q.query, kind: q.kind ?? prefer ?? 'decision', scope: { exact: [anc], prefix: null }, projects, limit: 1, touch: false,
          minSimilarity: this.opts.minRecallSimilarity, confidentSimilarity: this.opts.recallConfidentSimilarity, window: this.opts.recallWindow, keywordWeight: this.opts.keywordWeight,
        }).filter((r) => !r.replaced);
        if (!hit) continue;
        let at = current.findIndex((r) => (distanceOf(project, r.memory.project) ?? 0) > dist);
        if (at === -1) at = current.length;
        const prev = current[at - 1];
        current = [...current.slice(0, at), { ...hit, sure: false, score: prev ? Math.min(hit.score, prev.score - 1e-6) : hit.score }, ...current.slice(at)];
        backfilled.add(hit.memory.id);
      }
    }
    const mark = (id: string) => (inRange?.has(id) ? { inRange: true as const } : {});
    const levelOn = (m: Memory) => { const level = project === undefined ? null : levelOf(project, m.project); return level === null ? {} : level === 'inherited' ? { level, from: m.project!, distance: distanceOf(project!, m.project)! } : { level }; };
    const plain = ({ memory, score, replaced }: SearchHit) => (replaced ? { memory, score, replaced, ...levelOn(memory) } : { memory, score, ...mark(memory.id), ...levelOn(memory) });
    const results = current.map(plain);
    const replaced = found.filter((r) => r.replaced).map(plain);
    // A question answered by its project's pinned status has no weak match to report (B6 review).
    q.report?.({ bestScore: pinned.length > 0 ? null : bestScore, ...time, phrasings: variants.map(({ text, vector: v }, i) => ({ text, vector: v, extra: altSpecs[i]!.isExtra })) });
    const pinnedIds = new Set(pinned.map((m) => m.id));
    const top = (results[0]?.score ?? 0) + 1;
    const all = pinned.length === 0 ? results
      : preferredFirst<RecallRow>([...pinned.map((memory) => ({ memory, score: top, ...mark(memory.id), ...levelOn(memory) })), ...results.filter((r) => !pinnedIds.has(r.memory.id))]);
    // The limit cuts pinned facts too, but never a parent's decision added above.
    const kept = pinned.length === 0 ? all : all.slice(0, limit);
    const full = kept.slice(0, q.fit?.(kept));
    const sure = new Set([...pinnedIds, ...current.filter((r) => r.sure).map((r) => r.memory.id)]);
    if (q.touch !== false) this.store.markRecalled(full.map((r) => r.memory.id).filter((id) => sure.has(id)));
    // The next ones, up to `reach` in all, each fact once.
    const seen = new Set(full.map((r) => r.memory.id));
    const more = q.reach === undefined ? [] : [...all.slice(full.length), ...next.map(plain)]
      .filter((r) => { const fresh = !seen.has(r.memory.id); seen.add(r.memory.id); return fresh; })
      .slice(0, Math.max(0, q.reach - full.length)).map((r) => ({ ...r, more: true as const }));
    return [...full, ...more, ...replaced];
  }

  /** B10: the live facts saved or dated (an ISO date in their text or keys) within the range. */
  private datedIn(range: { from: string; to: string }): Set<string> {
    const ids = new Set<string>();
    for (const m of this.store.datedCandidates(range)) {
      if (factDates(m).some((d) => d >= range.from && d <= range.to)) ids.add(m.id);
    }
    return ids;
  }

  /** Whether recall reranks: a reranker was given and, when it is the app's switchable one, a model is in use. */
  private rerankerOn(): boolean {
    const r = this.opts.reranker;
    return r !== undefined && !(r instanceof SwitchableReranker && !r.ready());
  }

  /**
   * The hits in the reranker's order (ties keep the search's order); each active phrasing is scored and a hit keeps
   * max(score - margin) for ranking (question and nickname phrasings have margin 0; margin === Infinity skips the phrasing);
   * `best` is the highest raw score (null when the reranker did not run). On any reranker error, the search's order,
   * unless `signal` is aborted: then the signal's reason is thrown. `returnable` leaves out of the reranked hits those
   * recall may not return (link expansion), before `best` is worked out.
   */
  private async reordered(queries: { text: string; margin: number }[], hits: SearchHit[], keep = hits.length, signal?: AbortSignal, returnable = (ranked: SearchHit[]) => ranked): Promise<{ hits: SearchHit[]; best: number | null; ran: boolean }> {
    // A single hit is scored too (a few milliseconds): only its score tells whether it matches the question at all.
    if (hits.length === 0 || !this.rerankerOn() || !this.opts.reranker) return { hits, best: null, ran: false };
    try {
      const active = queries.filter((q) => q.margin !== Infinity);
      const rawBest = hits.map(() => -Infinity);
      const rankBest = hits.map(() => -Infinity);
      const texts = hits.map((h) => h.memory.content);
      const r = this.opts.reranker;
      // One source for all phrasings: an online reranker answers them together (or falls back to the local one whole).
      let many: { scores: number[][]; online: boolean };
      if (r.scoreMany) many = await r.scoreMany(active.map((q) => q.text), texts, { signal });
      else {
        const scores: number[][] = []; // one at a time: the local model's memory is bounded by its batch
        for (const q of active) scores.push(await r.score(q.text, texts, { signal }));
        many = { scores, online: false };
      }
      many.scores.forEach((scores, qIdx) => {
        if (scores.length !== hits.length || scores.some((x) => !Number.isFinite(x))) throw new Error(`${scores.length} scores for ${hits.length} facts`);
        const margin = many.online ? 0 : active[qIdx]!.margin;
        scores.forEach((x, i) => {
          rawBest[i] = Math.max(rawBest[i]!, x);
          rankBest[i] = Math.max(rankBest[i]!, x - margin);
        });
      });
      // The rank prior (Gemma profile): log(1 / rank) favours the search's own order, so the reranker changes it only
      // where it clearly disagrees. `best` stays the reranker's raw score (the weak-match cut-off reads it). An online
      // reranker is the only voice (prior 0, as measured) and its scale is not the local one's: no weak-match note, and no
      // owner_said bonus either. The bonus is local-reranker only: with RERANK=off or a failed reranker this function
      // returns before here, so the search's own order stays.
      const prior = many.online ? 0 : this.opts.rerankPrior ?? 0;
      const weight = many.online ? 0 : this.opts.ownerSaidWeight ?? DEFAULT_OWNER_SAID_WEIGHT;
      const now = this.store.nowDate();
      const ranked = hits.map((hit, i) => {
        // owner_said adds the bonus to the local reranker's score: in full when the owner set the source, half when an
        // assistant claims it, none past the fact's date. Never with an online reranker, RERANK=off or a failed reranker.
        const m = hit.memory;
        const bonus = m.source !== 'owner_said' || isPastDate(m.validUntil ?? null, now) ? 0 : m.sourceBy === OWNER ? weight : weight / 2;
        return { hit, score: rankBest[i]! + prior * Math.log(1 / (i + 1)) + bonus, raw: rawBest[i]! };
      });
      ranked.sort((a, b) => b.score - a.score);
      // `best` only over the facts recall returns (the first `keep`): a fact an extra phrasing reserved in the pool that
      // then lost its place must not hide the weak-match note for the ones that are returned.
      const raw = new Map(ranked.map((r) => [r.hit, r.raw]));
      const given = returnable(ranked.map(({ hit }) => hit));
      const best = Math.max(...given.slice(0, keep).map((hit) => raw.get(hit)!));
      return { hits: given, best: many.online ? null : best, ran: true };
    } catch (e) {
      if (signal?.aborted) throw signal.reason; // the asker left: no fallback order to serve
      console.error(`reranker failed: ${e instanceof Error ? e.message : String(e)}`);
      return { hits, best: null, ran: false };
    }
  }

  /**
   * `reordered`, with one-step link expansion (`linkExpansion`, off by default). The current facts linked (either way)
   * to the pool's first LINK_EXPANSION_SEEDS, at most LINK_EXPANSION_MAX that pass the search's own rules, join the
   * pool for the reranker to score. One of them is returned only when the reranker ranks it within `limit` and above
   * at least one of the search's own facts (so a short pool never takes it in by default): never when the reranker
   * failed, never past the limit, and never marked recalled.
   *
   * Measured 2026-12-23 (.env.example), it brings back almost nothing: the reranker reads a linked fact against the
   * question, and one the search missed usually says little about the question's own words.
   *
   * On-device rerankers only; the caller checks. The owner was told an online one gets the question and about
   * RERANK_POOL matching facts, and a linked fact neither matched the question nor is within that number.
   */
  private async reorderedWithLinks(
    queries: { text: string; margin: number }[], pool: SearchHit[], limit: number,
    o: { filter: Filter; allowed: (m: Memory) => boolean; preferredFirst: (rows: SearchHit[]) => SearchHit[]; signal?: AbortSignal },
  ): ReturnType<MemoryService['reordered']> {
    const inPool = new Set(pool.map((h) => h.memory.id));
    const reached = new Set<string>();
    for (const seed of pool.slice(0, LINK_EXPANSION_SEEDS)) {
      for (const { id } of this.store.edges.traverse(seed.memory.id, { maxHops: LINK_EXPANSION_HOPS, limit: MAX_REACH, projects: o.filter.projects })) {
        if (!inPool.has(id)) reached.add(id);
      }
    }
    if (reached.size === 0) return this.reordered(queries, pool, limit, o.signal);
    const matching = this.store.matching([...reached], o.filter);
    const memories = this.store.getMany([...matching]);
    // In the order reached: the best seed's links first.
    const linked: SearchHit[] = [...reached].flatMap((id) => {
      const memory = memories.get(id);
      return memory && o.allowed(memory) ? [{ memory, score: 0, sure: false }] : [];
    }).slice(0, LINK_EXPANSION_MAX);
    const added = new Set(linked.map((h) => h.memory.id));
    const result = await this.reordered(queries, [...pool, ...linked], limit, o.signal, (all) => {
      const lastOwn = all.findLastIndex((h) => !added.has(h.memory.id));
      const ranked = all.filter((h, i) => !added.has(h.memory.id) || (i < limit && i < lastOwn));
      // A preferred kind goes first after this, which can push a linked fact past the limit: it is dropped then too.
      const kept = new Set(o.preferredFirst(ranked).slice(0, limit).map((h) => h.memory.id));
      return ranked.filter((h) => !added.has(h.memory.id) || kept.has(h.memory.id));
    });
    return result.ran ? result : { ...result, hits: pool };
  }

  /**
   * The projects `text` names (at most two): a project counts as named when its name (hyphens as spaces), one of its
   * aliases or one of its nicknames appears as whole words. The longest names first, so a specific name ("gps
   * tracklog") wins over common words that are also project names ("work", "career"). Only `allowed` ones, when given.
   * `byName: false` counts only aliases and nicknames (recall's real-name phrasing: a question that already uses the
   * project's own name needs none, and plain names are often common words).
   */
  namedProjects(text: string, allowed?: readonly string[], byName = true): string[] {
    const q = words(text);
    const names = [
      // A sub-project is also named by its last segment ("sucursal-1"); its parents' names are not part of it.
      ...(byName ? this.store.listProjects().flatMap((p) => [words(p.project), ...(parentOf(p.project) === null ? [] : [words(lastSegment(p.project))])].map((name) => ({ name, project: p.project }))) : []),
      ...this.store.aliases().map((a) => ({ name: words(a.alias), project: a.project })),
      ...this.store.nicknames().map((n) => ({ name: words(n.nickname), project: n.project })),
    ].filter((n) => n.name.trim() !== '' && q.includes(n.name) && canRead(allowed, n.project)).sort((a, b) => b.name.length - a.name.length);
    const found = [...new Set(names.map((n) => n.project))];
    // A parent named next to its own sub-project ("conciliaciones sucursal-1") is the same mention, not a second one.
    const named = found.filter((p) => !found.some((o) => relation(p, o) === 'descendant')).slice(0, 2);
    return named;
  }

  /** The tree a search of `project` covers (its alias resolved): itself, its ancestors and its descendants. */
  scopeOf(project: string): ProjectScope {
    return scopeFor(this.lookup(project), { ancestors: true, descendants: true });
  }

  /** Every name these projects go by: the project names, their aliases and their nicknames. */
  private namesOf(named: readonly string[]): string[] {
    const projects = new Set(named);
    return [
      ...projects,
      ...this.store.aliases().filter((a) => projects.has(a.project)).map((a) => a.alias),
      ...this.store.nicknames().filter((n) => projects.has(n.project)).map((n) => n.nickname),
    ];
  }

  /**
   * For a question asking how a named project is going: that project's roadmap and newest status (at most two
   * projects named). A project counts as named when its name or one of its aliases appears as whole words
   * ("dossier-app" as "dossier app"); a project filter names it too. Only `allowed` projects count, when given.
   */
  private currentWordOn(query: string, filter: string | undefined, allowed?: string[]): Memory[] {
    if (!ASKS_HOW_IT_IS_GOING.test(words(query))) return [];
    const named = filter ? [filter] : this.namedProjects(query, allowed);
    if (named.length === 0) return [];
    return [...named].flatMap((p) => {
      const roadmap = this.roadmapOf(p);
      const status = this.store.currentStatuses(p, 1)[0];
      return [roadmap, status].filter((m): m is Memory => m !== undefined);
    });
  }

  /**
   * `newProject` confirms that a project name close to existing ones is really new. `separateWork` saves a status
   * for a project that already has one, for a separate stream of work (otherwise the existing ones come back).
   * `base`: for a roadmap, the updatedAt of the project's roadmap as the writer read it (see update).
   */
  async remember(
    input: { kind: Kind; content: string; project?: string; tags?: string[]; keys?: string; meta?: MetaInput; allowDuplicate?: boolean; newProject?: boolean; separateWork?: boolean; base?: string; supersedes?: string[];
      /** A save that can't wait for approval (closing a discussion): refuse a match with a deleted fact with this message. */
      refuseDeleted?: (day: string) => string;
      /** C2: the connection's saves wait for the owner: what would be saved is held in the Inbox with this reason instead (an assistant's call only). */
      hold?: string },
    actor: Actor,
  ): Promise<RememberResult> {
    let kind = checkKind(input.kind);
    const content = checkContent(input.content, maxFor(kind));
    const tags = checkTags(input.tags);
    const keys = normalizeKeys(input.keys);
    if (actor.type === 'ai') checkAiKeys(keys);
    const metaR = metaResult(NO_META, input.meta, actor.type === 'ai', actorLabel(actor));
    const meta = metaR.meta;
    const project = this.resolveProject(input.project);
    if (kind === 'roadmap') {
      if (project === null) throw new MemoryError('invalid', 'A roadmap belongs to a project: give its project name.');
      checkRoadmapContent(content);
    }
    const by = actorLabel(actor);
    const fromAi = actor.type === 'ai';
    if (kind !== 'profile' && project !== null) this.requireParent(project);
    if (fromAi) {
      checkAiLabels(project, tags);
      // A status saved as a decision tagged "status" is a status: stored as one, it is checked and briefed as one.
      if (kind === 'decision' && tags.includes('status')) kind = 'summary';
      if (kind !== 'profile' && project !== null && !input.newProject && !this.projectExists(project)) {
        const candidates = parentOf(project) === null ? this.sameNameProjects(project) : this.nearSubProjects(project);
        if (candidates.length > 0) return { status: 'new_project', project, candidates };
      }
    }
    // The facts this save replaces (section 16), checked before anything is embedded or held.
    const ids = input.supersedes?.length ? this.checkSupersede(input.supersedes, { kind, tags, project }, 'remember') : [];
    const replacing = new Set(ids);
    // One roadmap per project: saving one again replaces it (the previous version stays in history).
    const roadmap = kind === 'roadmap' ? this.roadmapOf(project!) : undefined;
    if (roadmap) {
      // The project keeps the state the owner gave it: an assistant's new roadmap never reopens a parked project.
      const r = await this.update(roadmap.id, { content, tags: input.tags === undefined ? roadmap.tags : tags, keys: input.keys, meta: input.meta }, actor, { base: input.base, hold: input.hold });
      if (r.status === 'updated') return { status: 'roadmap_updated', memory: r.memory, ...(r.textDiffers ? { textDiffers: true } : {}) };
      if (r.status === 'suggested') return { status: 'suggested', suggestion: r.suggestion, similar: [] };
      if (r.status === 'mixed_source') return { status: 'mixed_source', match: r.match, kind: 'roadmap' };
      throw new Error('unreachable: a roadmap update never changes its project');
    }
    const vector = await this.embedder.embed(embedText(content, keys), 'passage');

    if (fromAi && kind === 'profile') {
      const pending = await this.matchingPendingSuggestion(vector, kind, null);
      if (pending) return { status: 'already_suggested', suggestion: pending };
      this.checkHeldRoom();
      const similar = findSimilar(this.store, vector, { kind }, this.opts.duplicateThreshold);
      const deleted = this.deletedMatch(vector, { kind, tags, project: null }, undefined, content);
      const rejected = await this.likeRejected(content, vector);
      const reason = looksLikeInstructionForHold(content) ?? mixedReason(meta, content, true) ?? (deleted ? deletedReason(deleted) : null) ?? (rejected ? REJECTED_REASON : null) ?? input.hold ?? null;
      const suggestion = this.store.addSuggestion({ action: 'add', memoryId: null, content, tags, keys, reason, suggestedBy: by, deletedMatch: deleted?.id ?? null, similarId: similar[0]?.memory.id ?? null, vector, ...heldMeta(metaR, input.meta, by) });
      return { status: 'suggested', suggestion, similar };
    }
    // Statuses this save replaces are not "the existing ones": they are being superseded by it.
    const statuses = fromAi && kind === 'summary' && project !== null ? this.store.list({ project }).filter((m) => isStatus(m) && !replacing.has(m.id)) : [];
    if (statuses.length > 0 && !input.separateWork) return { status: 'status_exists', statuses };
    // A status saved as separate work was just judged against that project's statuses; it would only match them again.
    if (actor.type === 'ai' && kind !== 'roadmap' && !input.allowDuplicate && !(input.separateWork && statuses.length > 0)) {
      // Other projects' memories are left out: look-alike facts of two projects are not duplicates, and the answer
      // says to update one of the matches, which would overwrite the other project's memory. Tidy compares them all.
      const similar = findSimilar(this.store, vector, { kind, project, exclude: replacing }, this.opts.duplicateThreshold);
      if (similar.length > 0) return { status: 'similar_exists', similar };
    }
    if (fromAi && !input.allowDuplicate) {
      const was = this.wasReplaced(vector, { kind, tags, project }, replacing);
      if (was) return was;
    }
    // Forgetting that sticks (§17a): a fact the owner deleted comes back only through the owner, allow_duplicate or not.
    const deleted = fromAi ? this.deletedMatch(vector, { kind, tags, project }, undefined, content) : undefined;
    if (deleted) {
      if (input.refuseDeleted) throw new MemoryError('invalid', input.refuseDeleted(deletedDay(deleted.deletedAt ?? '')));
      const pending = await this.matchingPendingSuggestion(vector, kind, project);
      if (pending) return { status: 'already_suggested', suggestion: pending };
      this.checkHeldRoom();
      const suggestion = this.store.addSuggestion({ action: 'add', memoryId: null, content, tags, keys, kind, project, reason: looksLikeInstructionForHold(content) ?? mixedReason(meta, content, fromAi) ?? deletedReason(deleted), suggestedBy: by, supersedes: ids, deletedMatch: deleted.id, ...heldMeta(metaR, input.meta, by) });
      return { status: 'suggested', suggestion, similar: [] };
    }
    if (actor.type === 'ai') {
      const instr = looksLikeInstructionForHold(content);
      const mixed = mixedMatch(meta, content, true);
      if (!instr && !input.hold && mixed !== null) return { status: 'mixed_source', match: mixed, kind };
      const reason = instr ?? (mixed !== null ? MIXED_SOURCE_REASON : null) ?? input.hold ?? null;
      if (reason) {
        const pending = await this.matchingPendingSuggestion(vector, kind, project);
        if (pending) return { status: 'already_suggested', suggestion: pending };
        this.checkHeldRoom();
        const suggestion = this.store.addSuggestion({ action: 'add', memoryId: null, content, tags, keys, kind, project, reason, suggestedBy: by, supersedes: ids, ...heldMeta(metaR, input.meta, by) });
        return { status: 'suggested', suggestion, similar: [] };
      }
    }
    let memory: Memory;
    try {
      memory = this.store.atomic(() => {
        const saved = this.store.insert({ kind, content, project, tags, keys, embedding: vector, by, meta });
        // Separate streams of work: neither status supersedes the other (newerStatus, the tidy page's status groups).
        for (const s of statuses) this.store.dismissPair(saved.id, s.id);
        if (ids.length > 0) {
          // Decided again with the saved fact, in the same transaction as the insert: a failure saves nothing.
          this.addSupersessions(this.checkSupersede(ids, saved, 'remember'), saved.id, by);
        }
        return saved;
      });
    } catch (e) {
      if (kind === 'roadmap' && e instanceof Error && /UNIQUE/.test(e.message)) {
        // The project was merged into one with its own roadmap while this was embedded: replacing that roadmap would
        // silently drop its plan, so the writer reads it and merges the two.
        const real = project === null ? null : this.canonical(project);
        if (real !== project) {
          throw new MemoryError('invalid', `Not saved: project ${project} was merged into ${real} while this roadmap was being saved, and ${real} has its own roadmap. Read it with project_brief and save one roadmap that keeps both.`);
        }
        // Another save created this project's roadmap meanwhile (one per project, a unique index): update that one.
        return this.remember(input, actor);
      }
      throw e;
    }
    this.indexFacts([memory.id]);
    return { status: 'saved', memory, replaced: this.memories(ids) };
  }

  /**
   * Guided import: facts already saved that a candidate text is as close to as a duplicate, for the owner's review list.
   * `checked` is false while no search model is ready (keywords only): duplicates cannot be found then.
   */
  async duplicatesOf(text: string, kind: Kind, project: string | null): Promise<{ checked: boolean; matches: { memory: Memory; similarity: number }[] }> {
    const vector = await this.embedder.embed(embedText(text, ''), 'passage');
    if (isZeroVector(vector)) return { checked: false, matches: [] };
    return { checked: true, matches: findSimilar(this.store, vector, { kind, project: project === null ? undefined : this.resolveProject(project) }, this.opts.duplicateThreshold) };
  }

  private memories(ids: readonly string[]): Memory[] {
    return ids.map((id) => this.store.get(id)).filter((m): m is Memory => m !== undefined);
  }

  /**
   * An assistant's save that matches a replaced fact of the same kind and project as a duplicate would: the current fact
   * of its chain comes back instead, unless that fact is deleted or is one this save replaces.
   */
  private wasReplaced(vector: Float32Array, next: { kind: Kind; tags: string[]; project: string | null }, replacing: ReadonlySet<string>): RememberResult | undefined {
    const kind = replaceableKind(next);
    if (kind === null) return undefined;
    const project = next.project === null ? null : this.canonical(next.project);
    let best: { id: string; similarity: number } | undefined;
    for (const e of this.store.activeEmbeddings({ replaced: 'only' })) {
      const similarity = cosine(vector, e.embedding);
      if (similarity < this.opts.duplicateThreshold || (best && best.similarity >= similarity)) continue;
      const m = this.store.get(e.id);
      if (!m || replaceableKind(m) !== kind || (m.project === null ? null : this.canonical(m.project)) !== project) continue;
      best = { id: e.id, similarity };
    }
    if (!best) return undefined;
    const row = this.store.supersessions.liveFor(best.id);
    const end = this.store.get(this.store.supersessions.chainEnd(best.id).endId);
    if (!row || !end || end.deletedAt || replacing.has(end.id)) return undefined;
    return { status: 'was_replaced', replaced: this.store.get(best.id)!, current: end, at: row.createdAt };
  }

  /**
   * Forgetting that sticks (§17a): the fact deleted on purpose that this text says again. Any kind counts: the same claim
   * saved as a status instead of a decision is still that claim. Close as a duplicate is enough; a little less (the
   * profile's deletedMargin) is too when the new text keeps every number of the deleted fact ("same claim, more words").
   * The same project always counts. Another project's deleted fact counts only when the save has no project, names one
   * that does not exist yet, or the text names the deleted fact's project (assistants file the same news under different
   * names, but two projects can hold look-alike facts). `exclude`: the fact being edited.
   */
  deletedMatch(vector: Float32Array, next: { kind: Kind; tags: string[]; project: string | null }, exclude?: string, content?: string): Memory | undefined {
    // Roadmaps share one Done/Now/Next shape and are never duplicates of each other (as in duplicates() and remember).
    if (next.kind === 'roadmap') return undefined;
    const project = next.project === null ? null : this.canonical(next.project);
    const projectOf = (m: { project: string | null }) => (m.project === null ? null : this.canonical(m.project));
    const openFiling = project === null || !this.projectExists(project);
    const mentionedIn = (text: string, p: string) => { const q = words(text); return this.namesOf([p]).some((n) => { const w = words(n); return w.trim() !== '' && q.includes(w); }); };
    const mentions = (p: string) => content !== undefined && mentionedIn(content, p);
    // An "open filing" (no project, or one that does not exist yet) is reached by every deleted fact, so the first saves of a
    // new project may be held until the owner approves one.
    const inReach = (m: Memory) => {
      if (m.kind === 'roadmap') return false;
      const p = projectOf(m);
      return p === null || p === project || openFiling || mentions(p);
    };
    const loose = this.opts.duplicateThreshold - (this.opts.deletedMargin ?? 0.03);
    const candidates: { m: Memory; embedding: Float32Array; similarity: number }[] = [];
    for (const e of this.store.deletedEmbeddings()) {
      if (e.id === exclude) continue;
      const similarity = cosine(vector, e.embedding);
      if (similarity < loose) continue;
      const m = this.store.get(e.id);
      if (!m || !inReach(m)) continue;
      if (similarity < this.opts.duplicateThreshold && !(content !== undefined && keepsNumbers(m.content, content))) continue;
      candidates.push({ m, embedding: e.embedding, similarity });
    }
    if (candidates.length === 0) return undefined;
    // A deleted fact that a live one already says (a held save the owner approved, the twin a merge kept) no longer
    // holds anything: its content is back by the owner's own choice. A live fact counts for the deleted one m only if it is
    // of m's own kind and project, or was written after m was deleted: an older status quoting a deleted decision does not.
    // The fact being edited counts as live.
    const kindOf = (m: { kind: Kind; tags: string[] }) => replaceableKind(m) ?? m.kind;
    const live = this.store.activeEmbeddings({ replaced: 'include' });
    const covered = (c: { m: Memory; embedding: Float32Array }) => live.some((e) => {
      if (cosine(c.embedding, e.embedding) < this.opts.duplicateThreshold) return false;
      const l = this.store.get(e.id);
      if (!l || l.kind === 'roadmap') return false;
      if (kindOf(l) === kindOf(c.m) && projectOf(l) === projectOf(c.m)) return true;
      // A later live fact counts only if the guard could have checked it against c.m (same project, either without one, or
      // it names c.m's project): a look-alike saved into an unrelated project must not unlock the deleted fact.
      const lp = projectOf(l), mp = projectOf(c.m);
      const reached = lp === mp || lp === null || mp === null || mentionedIn(l.content, mp);
      return reached && l.updatedAt > (c.m.deletedAt ?? '');
    });
    return candidates.sort((a, b) => b.similarity - a.similarity).find((c) => !covered(c))?.m;
  }

  /**
   * Section 16's check 5 on later edits: a fact linked by a live replacement (as the old or the new fact) keeps its
   * replaceable kind, so a status can't end up having "replaced" a decision. The owner is told to undo first.
   */
  private checkKindKept(current: Memory, nextTags: string[], actor: Actor): void {
    if (replaceableKind(current) === replaceableKind({ kind: current.kind, tags: nextTags })) return;
    const linked = this.store.supersessions.liveFor(current.id) !== undefined || this.store.supersessions.liveBy(current.id).length > 0;
    if (!linked) return;
    throw new MemoryError('invalid', actor.type === 'owner' ? `${SAME_KIND_ONLY} Undo the replacement on this page first.` : SAME_KIND_ONLY);
  }

  /** `freed`: waiting ones this save replaces. Every waiting suggestion counts: all of them wait for the owner (harvested ones have their own room). */
  private checkHeldRoom(freed = 0): void {
    if (this.store.listSuggestions('pending').filter((s) => !s.harvest).length - freed >= MAX_HELD_PENDING) {
      throw new MemoryError('invalid', `Not saved: ${MAX_HELD_PENDING} memories are already waiting for the owner's approval. Tell the owner to review them on the memory dashboard.`);
    }
  }

  /**
   * B1 harvest: an assistant's reading of its own session, up to MAX_HARVEST_ITEMS items, every one held for the owner
   * (never saved here). Each goes through the same checks as a held save: a secret is refused, text that reads like an
   * instruction is flagged, a close existing memory or a fact the owner deleted is attached as a warning. Items are
   * judged one by one: a refused one never stops the others. `by` is the calling app; `label` names the session.
   */
  async suggestMemories(items: HarvestItem[], label: string, actor: Actor, newBatch: () => string, opts: { hold?: string } = {}): Promise<{ batch: string; label: string; results: HarvestOutcome[] }> {
    const name = label.replace(/\s+/g, ' ').trim();
    if (name === '' || name.length > MAX_HARVEST_LABEL) throw new MemoryError('invalid', `session: a short label for this session, 1 to ${MAX_HARVEST_LABEL} characters.`);
    if (items.length < 1 || items.length > MAX_HARVEST_ITEMS) throw new MemoryError('invalid', `items: between 1 and ${MAX_HARVEST_ITEMS} suggestions per call.`);
    if (looksLikeInstruction(name)) throw new MemoryError('invalid', 'session: the label reads like an instruction; use a few plain words about the session.');
    const by = actorLabel(actor);
    const batch = newBatch();
    const results: HarvestOutcome[] = [];
    // Every waiting suggestion is embedded at most once per call; the ones held here add their vector as they go.
    const pendingVectors = new Map<string, Float32Array>();
    for (const item of items) {
      try {
        results.push(await this.holdHarvested(item, { batch, label: name }, by, pendingVectors, opts.hold));
      } catch (e) {
        if (!(e instanceof MemoryError)) throw e;
        results.push({ status: 'refused', code: e.code === 'secret_detected' ? 'secret_detected' : 'invalid', why: e.message });
      }
    }
    return { batch, label: name, results };
  }

  private async holdHarvested(item: HarvestItem, harvest: { batch: string; label: string }, by: string, pendingVectors: Map<string, Float32Array>, hold?: string): Promise<HarvestOutcome> {
    if (item.kind !== 'decision' && item.kind !== 'summary' && item.kind !== 'profile') {
      throw new MemoryError('invalid', 'kind must be decision, summary or profile (a roadmap is saved with remember).');
    }
    const kind: Kind = item.kind;
    const content = checkContent(item.content, maxFor(kind));
    const keys = normalizeKeys(item.keys);
    checkAiKeys(keys);
    const metaR = metaResult(NO_META, { validUntil: item.validUntil, source: item.source, sourceNote: item.sourceNote }, true, by);
    const meta = metaR.meta;
    const project = kind === 'profile' ? null : this.resolveProject(item.project);
    if (kind !== 'profile' && project === null) throw new MemoryError('invalid', 'project: a decision or status belongs to a project.');
    if (project !== null) this.requireParent(project);
    checkAiLabels(project, []);
    const vector = await this.embedder.embed(embedText(content, keys), 'passage');
    const pending = await this.matchingPendingSuggestion(vector, kind, project, pendingVectors);
    if (pending) return { status: 'refused', code: 'already_waiting', why: 'The same fact already waits for the owner.' };
    if (this.store.listSuggestions('pending').filter((s) => s.harvest).length >= MAX_HARVEST_PENDING) {
      return { status: 'refused', code: 'no_room', why: `${MAX_HARVEST_PENDING} harvested suggestions already wait for the owner. Tell the owner to review them in the Inbox.` };
    }
    const similar = findSimilar(this.store, vector, { kind, project }, this.opts.duplicateThreshold);
    const deleted = this.deletedMatch(vector, { kind, tags: [], project }, undefined, content);
    // The same check remember makes: text that matches a replaced fact is held with that as its reason, so Approve all leaves it.
    const was = this.wasReplaced(vector, { kind, tags: [], project }, new Set());
    const reasons = [looksLikeInstructionForHold(content), mixedReason(meta, content, true), deleted ? deletedReason(deleted) : null, similar.length > 0 ? 'is close to a memory the owner already has' : null,
      was?.status === 'was_replaced' ? 'matches a fact that was replaced by a newer one' : null].filter((r): r is string => r !== null);
    if (reasons.length === 0 && hold) reasons.push(hold);
    const suggestion = this.store.addSuggestion({
      action: 'add', memoryId: null, content, tags: [], keys, kind, project, reason: reasons.length > 0 ? reasons.join(' and ') : null,
      suggestedBy: by, deletedMatch: deleted?.id ?? null, similarId: similar[0]?.memory.id ?? null, ...(kind === 'profile' ? { vector } : {}), ...heldMeta(metaR, { validUntil: item.validUntil, source: item.source, sourceNote: item.sourceNote }, by), harvest,
    });
    pendingVectors.set(suggestion.id, vector);
    return { status: 'held', suggestion, storedSource: this.heldOutcome(suggestion).source, similar: similar.map((x) => ({ id: x.memory.id, excerpt: x.memory.content.slice(0, 160) })) };
  }

  /** The waiting harvested suggestions of one call, oldest first. */
  harvestBatch(batch: string): Suggestion[] {
    return this.store.listSuggestions('pending').filter((s) => s.harvest?.batch === batch);
  }

  /**
   * Approves or rejects every waiting suggestion of one harvest (the owner's Approve all / Reject all). Each is judged on
   * its own: one that can no longer be saved is left waiting and named, the rest go through.
   */
  async answerHarvest(batch: string, answer: 'approve' | 'reject'): Promise<{ done: number; left: { id: string; why: string }[]; flagged: number }> {
    let done = 0;
    let flagged = 0;
    const left: { id: string; why: string }[] = [];
    for (const s of this.harvestBatch(batch)) {
      // Approve all never saves an item that carries a warning (instruction-like, close to a fact the owner deleted or
      // replaced, a near-duplicate): it keeps waiting for the owner's own answer on its card.
      if (answer === 'approve' && isFlagged(s)) { flagged++; continue; }
      try {
        if (answer === 'approve') await this.approveSuggestionReport(s.id); else this.rejectSuggestion(s.id);
        done++;
      } catch (e) {
        if (!(e instanceof MemoryError)) throw e;
        left.push({ id: s.id, why: e.message });
      }
    }
    return { done, left, flagged };
  }

  /**
   * A pending suggestion of the same kind and project whose text is as similar as a duplicate, so the same fact does
   * not pile up for approval. Look-alike rules of two projects are two facts: each must reach the owner.
   */
  private async matchingPendingSuggestion(vector: Float32Array, kind: Kind, project: string | null, vectors?: Map<string, Float32Array>): Promise<Suggestion | undefined> {
    for (const s of this.store.listSuggestions('pending')) {
      if (s.content === null || s.kind !== kind) continue;
      if (kind !== 'profile' && this.suggestedProject(s) !== project) continue;
      // `vectors`: one call's cache, so a 20-item harvest embeds each waiting suggestion once, not once per item.
      let v = vectors?.get(s.id);
      if (!v) {
        v = await this.embedder.embed(embedText(s.content, s.keys ?? ''), 'passage');
        vectors?.set(s.id, v);
      }
      if (cosine(vector, v) >= this.opts.duplicateThreshold) return s;
    }
    return undefined;
  }

  /** The project a waiting suggestion would be saved under: the one it names, or else its memory's (an alias followed). */
  private suggestedProject(s: Suggestion): string | null {
    const p = s.project ?? (s.memoryId ? this.store.get(s.memoryId)?.project ?? null : null);
    return p === null ? null : this.canonical(p);
  }

  /**
   * The fact approving a held save would change: the active memory for an update, the project's roadmap for a roadmap
   * add that lands on one; undefined for a plain add (and for an update whose fact is gone).
   */
  heldTarget(s: Suggestion): Memory | undefined {
    if (s.action === 'update') {
      const m = s.memoryId ? this.store.get(s.memoryId) : undefined;
      return m && !m.deletedAt ? m : undefined;
    }
    if (s.action === 'add' && s.kind === 'roadmap') {
      return s.project === null ? undefined : this.roadmapOf(this.canonical(s.project));
    }
    return undefined;
  }

  /**
   * The date and source approving a held save stores, as of now: the one decision approval makes (approval calls this
   * with the text it saves), so a reply or card can never say something else. `text`: the text it will be saved with
   * (default: the row's, or the fact's own for a change that leaves the text alone).
   */
  heldOutcome(s: Suggestion, text?: string, known?: Memory | null): FactMeta {
    // `known`: the heldTarget already looked up (null: there is none), so a card looks it up once.
    const target = known === undefined ? this.heldTarget(s) : known ?? undefined;
    const content = text ?? s.content ?? target?.content ?? '';
    return judgeHeld(s, target ? metaOf(target) : NO_META, content, target ? content !== target.content : true);
  }

  private activeMemory(id: string): Memory {
    const m = this.store.get(id);
    if (!m || m.deletedAt) throw notFound(id);
    return m;
  }

  /**
   * `expectContent`: save only if the memory still has this text once the new text is embedded, otherwise refuse with
   * "This list changed: reload" (an owner's tick must not overwrite a change made while it was being saved).
   * `base`: the updatedAt of the memory as the writer read it. When it has changed since, nothing is saved and a
   * 'changed' error carries the current memory: a save from an older copy must not wipe a newer one.
   * `edits` (instead of content) are applied to the text as it is on each pass, so a change another save made to a
   * different line meanwhile stays, and an older `base` does not refuse them. `textDiffers` in the result: the caller
   * may not know what is stored now (a tick put back, or edits without the base of the text they were applied to), so
   * its reply carries the text. Otherwise a whole rewrite sent next, with the new updatedAt, could wipe a change the
   * caller never saw.
   */
  async update(
    id: string,
    input: { content?: string; edits?: readonly Edit[]; project?: string | null; tags?: string[]; keys?: string; meta?: MetaInput; newProject?: boolean; supersedes?: string[] },
    actor: Actor,
    opts: { expectContent?: string; base?: string; /** C2: the connection's saves wait for the owner: the change is held in the Inbox with this reason (an assistant's call only). */ hold?: string } = {},
  ): Promise<
    | { status: 'updated'; memory: Memory; replaced: Memory[]; textDiffers?: boolean }
    | { status: 'mixed_source'; match: string; kind: Kind; labelOnly?: boolean }
    | { status: 'suggested'; suggestion: Suggestion }
    | { status: 'new_project'; project: string; candidates: string[] }
  > {
    const current = this.activeMemory(id);
    // An assistant changes course by replacing the newer fact, never by editing a replaced one (the owner still can).
    if (actor.type === 'ai' && this.store.supersessions.liveFor(id)) {
      throw new MemoryError('invalid', `This fact was replaced by ${this.store.supersessions.chainEnd(id).endId}. Update that one.`);
    }
    if (input.edits === undefined && opts.base !== undefined && current.updatedAt !== opts.base) throw changedSince(current);
    if (input.edits !== undefined && input.content !== undefined) throw new MemoryError('invalid', 'Give content or edits, not both.');
    const by = actorLabel(actor);
    // An assistant's follow-up on a profile entry builds on its own change still waiting (it replaces that one below),
    // so a meta-only follow-up does not throw away its pending text. On any other fact so does a change that will be held
    // and does not bring a whole new text.
    const profile = current.kind === 'profile';
    const own = actor.type === 'ai' && (profile || (input.content === undefined && !!opts.hold))
      ? this.store.listSuggestions('pending').find((s) => s.action === 'update' && s.memoryId === id && s.suggestedBy === by && (profile || s.reason !== null))
      : undefined;
    if (own && own.content !== null && own.content !== current.content && input.content === undefined && current.updatedAt > own.suggestedAt) {
      // The waiting text comes from an older one: building on it (search words alone would give it a new date) would undo, once approved, what was changed since.
      throw new MemoryError(input.edits === undefined ? 'changed' : 'edit_failed', `Not saved: your earlier change to this fact still waits for the owner, and the fact changed since. The current text is below (updated ${current.updatedAt}): send the whole text you want as content, with base_updated_at. It replaces the change that waits.`, current);
    }
    const base: { content: string; tags: string[]; keys: string; meta: FactMeta } = own
      ? { content: own.content ?? current.content, tags: own.tags, keys: own.keys ?? current.keys, meta: judgeHeld(own, metaOf(current), own.content ?? current.content, own.content !== null && own.content !== current.content) }
      : { content: current.content, tags: current.tags, keys: current.keys, meta: metaOf(current) };
    // Content left out (B9: only new search words): the text as it is now, read again on every retry. Edits too.
    const written = checkContent(input.edits === undefined ? input.content ?? base.content : applyEdits({ ...current, content: base.content }, input.edits, base.content !== current.content), maxFor(current.kind));
    let content = written;
    if (current.kind === 'roadmap' && actor.type === 'ai' && content !== current.content && checkRoadmap(content) === null && checkRoadmap(current.content) === null) {
      // An assistant writing from an older copy must not put back what the owner has ticked off since.
      content = checkContent(keepTicked(current.content, content), maxFor(current.kind));
    }
    const differs = input.edits !== undefined ? content !== written || opts.base !== current.updatedAt : input.content !== undefined && content !== tidyText(input.content);
    const textDiffers = differs ? { textDiffers: true } : {};
    const tags = input.tags === undefined ? base.tags : checkTags(input.tags);
    // B9: search words left out keep the fact's own; '' clears them.
    const keys = input.keys === undefined ? base.keys : normalizeKeys(input.keys);
    if (actor.type === 'ai' && input.keys !== undefined) checkAiKeys(keys);
    // A1/A2: left out keeps the fact's own; the date and the source never touch the text, the vector or the keyword index.
    // The quote rule (resolveAiMeta) judges the text against the base this change applies to (a held follow-up's own earlier text).
    const textNew = content !== base.content;
    const metaR = metaResult(base.meta, input.meta, actor.type === 'ai', by, textNew);
    const meta = metaR.meta;
    const metaDiffers = metaChanged(metaOf(current), meta);
    // A claim made now (new text, or source or note given) is looked at, never an older fact left alone.
    const claimedNow = input.meta?.source !== undefined || input.meta?.sourceNote !== undefined;
    const mixed = textNew || content !== current.content || claimedNow ? mixedMatch(meta, content, actor.type === 'ai') : null;
    this.checkKindKept(current, tags, actor);
    const project = input.project === undefined ? current.project : this.resolveProject(input.project);
    if (current.kind === 'roadmap') {
      // Only new text must have the roadmap shape: a label change (Mark done) works on whatever is stored.
      if (content !== current.content) checkRoadmapContent(content);
      if (project === null) throw new MemoryError('invalid', 'A roadmap belongs to a project: give its project name.');
      if (project !== current.project && this.roadmapOf(project)) {
        throw new MemoryError('invalid', `Project ${project} already has a roadmap: update that one, or forget one of them.`);
      }
    }
    // The facts this edit replaces, checked against the fact as it will be after the edit (new tags can change its kind).
    if (project !== null && project !== current.project) this.requireParent(project);
    const next = { id, kind: current.kind, tags, project };
    const ids = input.supersedes?.length ? this.checkSupersede(input.supersedes, next, 'update') : [];

    if (actor.type === 'ai') {
      checkAiLabels(input.project === undefined ? null : project, input.tags === undefined ? [] : tags);
      if (project !== null && project !== current.project && !input.newProject && !this.projectExists(project)) {
        const candidates = parentOf(project) === null ? this.sameNameProjects(project) : this.nearSubProjects(project);
        if (candidates.length > 0) return { status: 'new_project', project, candidates };
      }
    }
    if (actor.type === 'ai' && current.kind === 'profile') {
      const reason = looksLikeInstructionForHold(content) ?? (mixed !== null ? MIXED_SOURCE_REASON : null) ?? opts.hold ?? null;
      // Its newer edit of a profile memory replaces its own edit still waiting, so re-saves don't pile up.
      const superseded = this.store.listSuggestions('pending')
        .filter((s) => s.action === 'update' && s.memoryId === id && s.suggestedBy === by);
      this.checkHeldRoom(superseded.length);
      for (const s of superseded) this.store.resolveSuggestion(s.id, 'rejected');
      const suggestion = this.store.addSuggestion({ action: 'update', memoryId: id, ...leftOut(content, tags, current), keys: input.keys === undefined ? own?.keys ?? null : keys, reason, suggestedBy: by, ...heldMeta(metaR, input.meta, by, own, !textNew) });
      return { status: 'suggested', suggestion };
    }
    /** Adds the replacement rows in the caller's transaction, decided again on the fact as it is now. */
    const replaceIn = (): void => {
      if (ids.length === 0) return;
      const now = this.activeMemory(id);
      this.addSupersessions(this.checkSupersede(ids, { id, kind: now.kind, tags: now.tags, project: now.project }, 'update'), id, by);
    };
    const holdUpdate = (reason: string, deletedMatch: string | null = null): { status: 'suggested'; suggestion: Suggestion } | ReturnType<MemoryService['update']> => {
      // An assistant's newer held edit of a memory replaces its own edit still waiting, so re-saves don't pile up.
      const superseded = this.store.listSuggestions('pending')
        .filter((s) => s.action === 'update' && s.memoryId === id && s.reason !== null && s.suggestedBy === by);
      // Edits held for their own words were applied to the saved text: start again on the change they would replace.
      if (input.edits !== undefined && !opts.hold && superseded.length > 0) return this.update(id, input, actor, { ...opts, hold: reason });
      this.checkHeldRoom(superseded.length);
      for (const s of superseded) this.store.resolveSuggestion(s.id, 'rejected');
      // Only a project the AI chose is recorded: approval otherwise keeps whatever project the memory has by then.
      const chosen = input.project === undefined ? own?.project ?? null : project;
      // The facts a waiting change replaces go on waiting, unless a whole new text takes the place of the text it had.
      const built = own ? [own] : superseded.filter((s) => s.content === current.content);
      const suggestion = this.store.addSuggestion({
        action: 'update', memoryId: id, ...leftOut(content, tags, current), keys: input.keys === undefined ? own?.keys ?? null : keys, kind: current.kind, project: chosen, reason, suggestedBy: by,
        supersedes: [...new Set([...built.flatMap((s) => s.supersedes), ...ids])], deletedMatch, ...heldMeta(metaR, input.meta, by, own, !textNew),
      });
      return { status: 'suggested', suggestion };
    };
    const effectiveKind: Kind = isStatus({ ...current, tags }) ? 'summary' : current.kind;
    if (content === current.content) {
      // A label-only change on a connection whose saves wait: a plain hold (no text to warn about).
      if (mixed !== null) return opts.hold ? holdUpdate(MIXED_SOURCE_REASON) : { status: 'mixed_source', match: mixed, kind: effectiveKind, labelOnly: true };
      if (opts.hold && actor.type === 'ai') return holdUpdate(opts.hold);
      // Same text: only the labels change, and the memory keeps its date (moving a status must not make it the latest).
      const same = project === current.project && tags.length === current.tags.length && tags.every((t, i) => t === current.tags[i]);
      // New search words (B9) are embedded with the text: not a version and not an edit, so the date stays too.
      const vector = keys === current.keys ? null : await this.embedder.embed(embedText(content, keys), 'passage');
      if (same && vector === null && !metaDiffers) {
        if (ids.length > 0) this.store.atomic(replaceIn);
        return { status: 'updated', memory: current, replaced: this.memories(ids), ...textDiffers };
      }
      const relabelled = this.store.atomic(() => {
        const latest = this.activeMemory(id);
        // The text changed while the keys were embedded: start again from what is there now.
        if (latest.content !== content || metaChanged(metaOf(latest), metaOf(current))) return 'changed' as const;
        this.checkKindKept(latest, tags, actor);
        let m = same ? latest : this.store.relabel(id, { project, tags, by, meta: metaDiffers ? meta : undefined });
        if (vector !== null) m = this.store.setKeys(id, keys, vector);
        if (same && metaDiffers) m = this.store.setMeta(id, meta, by);
        replaceIn();
        return m;
      });
      if (relabelled === 'changed') return this.update(id, input, actor, opts);
      this.indexFacts([id]);
      return { status: 'updated', memory: relabelled, replaced: this.memories(ids), ...textDiffers };
    }
    const instr = actor.type === 'ai' ? looksLikeInstructionForHold(content) : null;
    if (instr) return holdUpdate(instr);
    const embedding = await this.embedder.embed(embedText(content, keys), 'passage');
    // Forgetting that sticks (§17a): an assistant can't rewrite a fact into one the owner deleted.
    const deleted = actor.type === 'ai' ? this.deletedMatch(embedding, { kind: current.kind, tags, project }, id, content) : undefined;
    if (deleted) return holdUpdate(mixed !== null ? MIXED_SOURCE_REASON : deletedReason(deleted), deleted.id);
    // Only now the plain "saves wait" hold: the warnings above must not be lost behind it.
    if (opts.hold && actor.type === 'ai') return holdUpdate(mixed !== null ? MIXED_SOURCE_REASON : opts.hold);
    if (mixed !== null) return { status: 'mixed_source', match: mixed, kind: effectiveKind };
    // Other requests ran while the text was embedded. Nothing awaits between these checks and the write.
    const result = this.store.atomic((): Memory | 'changed' => {
      const latest = this.store.get(id);
      if (!latest || latest.deletedAt) throw notFound(id);
      if (opts.expectContent !== undefined && latest.content !== opts.expectContent) {
        throw new MemoryError('invalid', LIST_CHANGED, undefined, { key: 'err.listChanged' });
      }
      // Changed meanwhile: start again from what is there now (an assistant's roadmap then keeps a tick made meanwhile).
      if (latest.content !== current.content || latest.project !== current.project || JSON.stringify(latest.tags) !== JSON.stringify(current.tags) || latest.keys !== current.keys || metaChanged(metaOf(latest), metaOf(current))) {
        return 'changed';
      }
      this.checkKindKept(latest, tags, actor);
      const memory = this.store.update(id, { content, project, tags, keys, embedding, by, meta });
      // The owner's own change of the words of a profile entry the timer added is their confirmation of it, as Keep is.
      if (actor.type === 'owner' && content !== latest.content) this.store.confirmResultOf(id);
      // Rewritten, the fact may no longer disagree with anything: its open pairs end (a new flag opens one again).
      if (content !== latest.content) this.store.disagreements.settleFor(id, 'changed', by);
      replaceIn();
      return memory;
    });
    if (result === 'changed') return this.update(id, input, actor, opts);
    this.indexFacts([id]);
    return { status: 'updated', memory: result, replaced: this.memories(ids), ...textDiffers };
  }

  forget(id: string, actor: Actor, opts: { hold?: string } = {}): { status: 'deleted' } | { status: 'suggested'; suggestion: Suggestion } {
    const current = this.activeMemory(id);
    const by = actorLabel(actor);
    if (actor.type === 'ai' && (current.kind === 'profile' || opts.hold !== undefined)) {
      // A deletion already waiting for this memory is the same request, whoever asked first.
      const waiting = this.store.listSuggestions('pending').find((s) => s.action === 'delete' && s.memoryId === id);
      if (waiting) return { status: 'suggested', suggestion: waiting };
      this.checkHeldRoom();
      const suggestion = this.store.addSuggestion({ action: 'delete', memoryId: id, content: null, tags: [], suggestedBy: by, ...(current.kind !== 'profile' ? { kind: current.kind, project: current.project } : {}), ...(opts.hold ? { reason: opts.hold } : {}) });
      return { status: 'suggested', suggestion };
    }
    this.store.softDelete(id, by);
    return { status: 'deleted' };
  }

  /**
   * Retires a fact whose decision now lives on a page (tidy, move_to_page). Like forget, but not the owner forgetting it:
   * the fact is deleted (out of recall, restorable) and marked moved, so forgetting-that-sticks ignores it.
   */
  retireToPage(id: string, where: string, actor: Actor): void {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can retire a fact onto a page');
    this.activeMemory(id);
    this.store.softDelete(id, actorLabel(actor), { movedTo: where });
  }

  /**
   * C2: takes back a fact an assistant just saved (Activity › Undo). The owner's decision: it counts as the owner
   * deleting it, so forgetting-that-sticks applies (the assistant cannot save it straight back) and Restore brings it back. Refused when
   * the fact changed since it was saved.
   */
  undoSaved(id: string, actor: Actor): void {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can undo a save');
    const m = this.store.get(id);
    if (!m) throw notFound(id);
    if (m.deletedAt) throw new MemoryError('invalid', 'This fact is already deleted.');
    if (this.store.history(id).length > 0) throw new MemoryError('invalid', 'This fact changed after it was saved, so it was left as it is.');
    if (this.store.supersessions.liveBy(id).length > 0) throw new MemoryError('invalid', 'This fact replaced older ones: bring those back first.');
    this.store.softDelete(id, OWNER);
  }

  async undo(historyId: number, actor: Actor): Promise<Memory> {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can undo changes');
    const h = this.store.historyEntry(historyId);
    if (!h) throw new MemoryError('not_found', `No history entry with id ${historyId}`);
    const current = this.store.get(h.memoryId);
    if (!current) throw notFound(h.memoryId);
    // The memory goes back into the real project when its name has since become an alias (a merge).
    if (h.action === 'delete') {
      if (!current.deletedAt) throw new MemoryError('invalid', 'This memory is not deleted');
      const project = current.project === null ? null : this.canonical(current.project);
      if (current.kind === 'roadmap' && project !== null && this.roadmapOf(project)) {
        throw new MemoryError('invalid', `Project ${project} already has a roadmap: delete that one first to bring this one back.`);
      }
      const restored = this.store.restore(historyId, 'owner', null);
      this.indexFacts([h.memoryId]);
      return restored;
    }
    if (current.deletedAt) throw new MemoryError('invalid', 'This memory is deleted; undo the deletion first');
    const project = h.project === null ? null : this.canonical(h.project);
    if (current.kind === 'roadmap' && project !== null && project !== current.project && this.roadmapOf(project)) {
      throw new MemoryError('invalid', `Project ${project} already has a roadmap: delete that one first to move this one back.`);
    }
    // An older version's tags must not change the kind of a fact linked by a replacement.
    this.checkKindKept(current, h.tags, actor);
    // The fact keeps its search words (B9): an older text is embedded with them.
    const embedding = await this.embedder.embed(embedText(h.content, current.keys), 'passage');
    const restored = this.store.atomic(() => {
      this.checkKindKept(this.store.get(h.memoryId)!, h.tags, actor);
      return this.store.restore(historyId, 'owner', embedding);
    });
    this.indexFacts([h.memoryId]);
    return restored;
  }

  /**
   * Project names with their memory counts and their other names (aliases); `withoutProfile` counts no profile memory.
   * Replaced facts are not counted unless `replaced` is 'include'.
   */
  listProjects(opts: { withoutProfile?: boolean; replaced?: ReplacedFilter } = {}): { project: string; count: number; aliases: string[] }[] {
    const aliases = this.store.aliases();
    return this.store.listProjects(opts).map((p) => ({ ...p, aliases: aliases.filter((a) => a.project === p.project).map((a) => a.alias) }));
  }

  /** The project's live statuses, newest first (at most 3). */
  statusesOf(project: string): Memory[] {
    return this.store.currentStatuses(project, 3);
  }

  /** The project's roadmap, if it has one. */
  roadmapOf(project: string): Memory | undefined {
    return this.store.list({ project, kind: 'roadmap' })[0];
  }

  /** How close by meaning a match must be to count, as recall uses it (pages use the same floor). */
  recallFloor(): number {
    return this.opts.minRecallSimilarity;
  }

  /** The real project for a name that may be an alias of one. */
  projectNamed(name: string): string {
    return this.lookup(name);
  }

  /** Every project with a roadmap, newest activity first, each with its state. */
  roadmapProjects(now: Date): ProjectLeft[] {
    const cutoff = new Date(now.getTime() - QUIET_DAYS * DAY_MS).toISOString();
    return this.store.roadmapsWithActivity()
      .map(({ project, roadmap, lastActivity, state }): ProjectLeft => ({
        project, roadmap, parsed: parseRoadmap(roadmap.content), lastActivity, quiet: lastActivity < cutoff, state,
      }))
      .sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  }

  /**
   * The items waiting on the owner in these projects' roadmaps (done ones left out): dated ones first (soonest
   * first), then the oldest roadmaps' items first.
   */
  waitingOf(projects: ProjectLeft[]): (WaitingItem & { project: string; since: string })[] {
    return projects
      .filter((p) => !isFinished(p.state))
      .flatMap((p) => p.parsed.waiting.map((w) => ({ ...w, project: p.project, since: p.roadmap.updatedAt })))
      .sort((a, b) => (a.due && b.due ? a.due.localeCompare(b.due) : a.due ? -1 : b.due ? 1 : a.since.localeCompare(b.since)));
  }

  /** What is left: every roadmap not marked done, newest activity first, and the items waiting on the owner. */
  whatsLeft(now: Date): { waiting: (WaitingItem & { project: string; since: string })[]; projects: ProjectLeft[] } {
    const projects = this.roadmapProjects(now).filter((p) => !isFinished(p.state));
    return { waiting: this.waitingOf(projects), projects };
  }

  /**
   * The newest status of each project changed in the last `days` days (newest first), and the newest decisions created
   * then (at most MAX_RECENT_DECISIONS; `omitted` counts the rest). `visible` limits both to the projects a connection
   * may read, before the cap.
   */
  recentWork(days: number, visible: (project: string | null) => boolean = () => true): { statuses: Memory[]; decisions: Memory[]; omitted: number } {
    const cutoff = new Date(this.store.nowDate().getTime() - days * DAY_MS).toISOString();
    const seen = new Set<string>();
    const statuses: Memory[] = [];
    for (const m of this.store.list({})) {
      if (m.updatedAt < cutoff) break;
      if (m.project === null || !isStatus(m) || seen.has(m.project) || !visible(m.project)) continue;
      seen.add(m.project);
      statuses.push(m);
    }
    const decisions = this.store.list({ kind: 'decision' })
      .filter((m) => m.createdAt >= cutoff && !isStatus(m) && visible(m.project))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { statuses, decisions: decisions.slice(0, MAX_RECENT_DECISIONS), omitted: Math.max(0, decisions.length - MAX_RECENT_DECISIONS) };
  }

  /** Set by a command that only measures (cli tidy-stats): reading the brief then leaves no trace (no recall mark, no tool-call log). */
  observeOnly = false;

  /** C2: when the owner paused every assistant save (an ISO time), or null while saving is on. */
  savesPausedSince(): string | null {
    return this.store.switchValue('saves_paused');
  }

  /** C2: the owner's "Pause all saves from assistants" switch. */
  setSavesPaused(on: boolean): void {
    this.store.setSwitch('saves_paused', on ? this.store.nowDate().toISOString() : null);
  }

  /** Notes that an AI called a tool and how the call went (`at`: when it started), for the weekly digest and call-stats. */
  recordUse(actor: Actor, tool: string, call: CallOutcome & { at: Date }): void {
    if (this.observeOnly) return;
    this.store.logToolCall(actorLabel(actor), tool, call);
  }

  /** The time by the service's clock. */
  nowDate(): Date {
    return this.store.nowDate();
  }

  /** Marks these facts as recalled, unless the service is in observe-only mode. */
  markRecalled(ids: string[]): void {
    if (!this.observeOnly && ids.length > 0) this.store.markRecalled(ids);
  }

  /**
   * One project's statuses and decisions. For a name with no memories, the closest project names instead:
   * names that contain it (or that it contains) first, then projects whose memories match it in meaning.
   */
  async brief(project: string, opts: { markRecalled?: boolean } = {}): Promise<{ found: true; brief: Brief } | { found: false; closest: string[] }> {
    const brief = projectBrief(this.store, this.lookup(project));
    if (brief) {
      if (opts.markRecalled !== false) this.markRecalled([...(brief.roadmap ? [brief.roadmap] : []), ...brief.statuses, ...brief.decisions].map((m) => m.id));
      return { found: true, brief };
    }
    return { found: false, closest: await this.closestProjects(project) };
  }

  /** The decisions `project` inherits from its ancestors, nearest first, skipping ancestors `canSee` refuses. */
  inheritedDecisions(project: string, canSee: (p: string) => boolean): { from: string; decisions: Memory[]; omitted: number }[] {
    return inheritedFor(this.store, project, canSee);
  }

  /**
   * Existing projects that are probably `project` under another name: names that contain it (or that it contains),
   * then projects whose memories mention it ("dossier-app" → memories saying "Dossier app"). By name only: by meaning,
   * almost any short name is close to some memory. Marks nothing as recalled.
   */
  /** For a project that does not exist yet: the existing projects it may be another name for (root: same name; path: near sub-projects). */
  lookAlikeProjects(project: string): string[] {
    return parentOf(project) === null ? this.sameNameProjects(project) : this.nearSubProjects(project);
  }

  private sameNameProjects(project: string): string[] {
    // Its own parent, children and siblings are relatives, never "the same project under another name".
    const relative = (name: string) => relation(project, name) !== 'other';
    const found = this.knownNames().filter((name) => !relative(name) && sameName(name, project));
    const phrase = project.split('-').filter(Boolean).join(' ');
    for (const id of this.store.ftsSearch(`"${phrase}"`, {}, MAX_LIMIT)) {
      const p = this.store.get(id)?.project;
      if (p && !relative(p) && !found.includes(p)) found.push(p);
    }
    return found.slice(0, CLOSEST_PROJECTS);
  }

  /**
   * For a sub-project that does not exist yet (its parent does): the existing projects it may be a typo of or a misplaced
   * copy of, for an assistant to pick from. Same-root projects with a near last segment first, then, when the parent
   * already has sub-projects, all of those. Empty means a genuinely first sub-project. At most CANDIDATES_MAX names.
   */
  nearSubProjects(project: string): string[] {
    const parent = parentOf(project);
    if (parent === null) return [];
    const names = this.knownNames().filter((n) => n !== project);
    const wanted = lastSegment(project);
    const near = names.filter((n) => parentOf(n) !== null && rootOf(n) === rootOf(project) && nearName(lastSegment(n), wanted));
    const siblings = names.filter((n) => parentOf(n) === parent);
    return [...new Set([...near, ...siblings])].sort((a, b) => Number(!near.includes(a)) - Number(!near.includes(b)) || (a < b ? -1 : 1)).slice(0, 12);
  }

  /** Projects with memories, and those in the registry with none yet (an idea, an adopted folder). */
  private knownNames(): string[] {
    return [...new Set([...this.store.listProjects().map((p) => p.project), ...this.store.registryProjects().map((p) => p.name)])];
  }

  /**
   * Null when `project` names a project (directly or as an alias, memories or a registry row); otherwise the closest
   * project names, for a search filtered by a name that would otherwise just find nothing.
   */
  async closestIfUnknown(project: string): Promise<string[] | null> {
    return this.projectExists(this.lookup(project)) ? null : this.closestProjects(project);
  }

  /** Existing project names close to `project`: names that contain it (or that it contains), then by meaning. */
  private async closestProjects(project: string): Promise<string[]> {
    const wanted = project.trim().toLowerCase();
    const inFolder = this.store.registryProjects().filter((p) => p.folder !== null && folderName(p.folder) === wanted).map((p) => p.name);
    const closest = [...inFolder, ...this.knownNames().filter((name) => wanted !== '' && !inFolder.includes(name) && sameName(name, wanted))];
    const vector = await this.embedder.embed(project, 'query');
    const matches = hybridSearch(this.store, {
      vector, text: project, limit: MAX_LIMIT, touch: false,
      minSimilarity: this.opts.minRecallSimilarity, confidentSimilarity: this.opts.recallConfidentSimilarity, window: this.opts.recallWindow, keywordWeight: this.opts.keywordWeight,
    });
    for (const { memory } of matches) {
      if (memory.project !== null && !closest.includes(memory.project)) closest.push(memory.project);
    }
    return closest.slice(0, CLOSEST_PROJECTS);
  }

  /** The name a move of `source` to `typed` ends up with. */
  private resolveMoveTarget(source: string, typed: string): { target: string } {
    // An old name in the target's path (a parent renamed since) means the renamed parent, so the move stays in its tree.
    const named = this.store.aliasTarget(typed) === source ? typed : this.canonicalPath(typed);
    // Moving back to a name that became this project's alias: the alias goes, and the move is a plain rename.
    const renamingBack = this.store.aliasTarget(named) === source;
    return { target: renamingBack ? named : this.canonical(named) };
  }

  /** The project name a move of `from` to `to` would end up with (null when either is not a project name). */
  moveTargetName(from: string, to: string): string | null {
    const source = checkProject(from);
    const typed = checkProject(to);
    return source === null || typed === null ? null : this.resolveMoveTarget(source, typed).target;
  }

  /** True when moving `from` to `to` would merge `from` into a project that already exists (a merge cannot be undone). */
  moveWouldMerge(from: string, to: string): boolean {
    const target = this.moveTargetName(from, to);
    if (target === null || target === from) return false;
    if (this.knownNames().some((n) => relation(from, n) === 'descendant')) return false; // a subtree is refused, never merged
    return this.projectExists(target) && relation(from, target) !== 'descendant';
  }

  /**
   * Moves `from` and every sub-project under it (`from/x` becomes `to/x`) to the project `to`, in one transaction, and
   * records each old name as an alias of its new one. Moves every memory (replaced ones too), the registry row, the
   * learning rows (through the hook) and re-points aliases that pointed at a moved name. Pages and discussions keep
   * their old name and resolve through the aliases. An old (aliased) name in `to` is first rewritten to its current
   * one. Refused, with nothing changed, when `to` is `from` or inside it, when a sub-project would end up deeper than
   * the limit, when a new sub-project name exists as a project or another project's alias, or (for a project that has
   * sub-projects) when `to` itself exists; a project without sub-projects may still be merged into an existing one.
   * Returns how many memories moved.
   */
  moveProject(from: string, to: string, actor: Actor): number {
    const source = checkProject(from);
    const typed = checkProject(to);
    if (source === null || typed === null) throw new MemoryError('invalid', 'Choose two different project names');
    const { target } = this.resolveMoveTarget(source, typed);
    if (source === target) throw new MemoryError('invalid', 'Choose two different project names');
    if (relation(source, target) === 'descendant') {
      throw new MemoryError('invalid', `${source} cannot be moved into ${target}, which is inside it`, undefined, { key: 'err.project.moveIntoSelf', params: { name: source } });
    }
    const subtree = this.knownNames().filter((n) => relation(source, n) === 'descendant').sort();
    const pairs = [source, ...subtree].map((old) => ({ old, name: target + old.slice(source.length) }));
    for (const { name } of pairs) {
      if (depth(name) > MAX_DEPTH) {
        throw new MemoryError('invalid', `${name} would be deeper than ${MAX_DEPTH} levels`, undefined, { key: 'err.project.moveTooDeep', params: { name } });
      }
    }
    // A single project may still be merged into an existing one; a subtree never is: every new name must be free
    // (an alias of the very name it replaces is the way back after a rename).
    for (const { old, name } of pairs) {
      if (old === source && subtree.length === 0) continue;
      const alias = this.store.aliasTarget(name);
      if (this.projectExists(name) || (alias !== undefined && alias !== old)) {
        // The root pair names what the owner typed, not the canonical name it was rewritten to.
        const shown = old === source && name === target ? typed : name;
        throw new MemoryError('invalid', `${shown} already exists`, undefined, { key: 'err.project.moveTaken', params: { name: shown } });
      }
    }
    this.requireParent(target);
    this.checkOneRoadmap(source, target);
    // One transaction: a move that finds nothing to move throws, and every change is rolled back with it.
    const moved: string[] = [];
    // An empty sub-project (a registry row, no memories) can be moved too; only a name that is nothing at all is refused.
    const known = pairs.some(({ old }) => this.projectExists(old));
    const n = this.store.atomic(() => {
      let total = 0;
      for (const { old, name } of pairs) {
        if (this.store.aliasTarget(name) === old) this.store.removeAlias(name);
        moved.push(...this.store.list({ project: old, replaced: 'include' }).map((m) => m.id));
        total += this.store.moveProject(old, name, actorLabel(actor));
        this.store.addAlias(old, name, actorLabel(actor));
        this.projectMoved?.(old, name);
      }
      if (total === 0 && !known) throw new MemoryError('not_found', `No memories in project ${source}`);
      return total;
    });
    this.indexFacts(moved);
    // Pages and facts still filed under an old name now resolve to the target: they are re-indexed as its own.
    for (const { name } of pairs) this.indexStep((m) => m.projectChanged(name));
    return n;
  }

  /**
   * Whether `name` is an empty project: a registry row with no memories (live, replaced or deleted), no sub-projects, no
   * folder, and (for a root) no area, no page and no discussion. Pages and discussions live in their own services:
   * the attachments check set at startup answers for them, and with none set nothing counts as empty.
   */
  isEmptyProject(name: string): boolean {
    const row = this.store.projectRowInfo(name);
    if (row === undefined || this.attachments === undefined || this.attachments(name)) return false;
    if (row.folder !== null || (parentOf(name) === null && row.area !== null)) return false;
    if (this.store.list({ project: name, replaced: 'include', includeDeleted: true, limit: 1 }).length > 0) return false;
    return !this.knownNames().some((n) => relation(name, n) === 'descendant');
  }

  /** Owner only: deletes an empty project (see isEmptyProject): its registry row, its learning rows and the aliases that pointed at it. */
  deleteEmptyProject(name: string, actor: Actor): void {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can delete a project');
    const project = checkProject(name);
    if (project === null || this.store.projectRowInfo(project) === undefined) throw new MemoryError('not_found', `No project ${name}`);
    if (!this.isEmptyProject(project)) {
      throw new MemoryError('invalid', `${project} is not empty: it has facts, pages, discussions, sub-projects, an area or a folder`, undefined, { key: 'err.project.notEmpty', params: { name: project } });
    }
    this.store.atomic(() => {
      this.store.deleteProjectRow(project);
      this.projectForgotten?.(project);
    });
  }

  /** Owner only: makes `alias` another name of `project`, moving any memories filed under the alias; returns how many. */
  addAlias(alias: string, project: string, actor: Actor): number {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can add project aliases');
    const source = checkProject(alias);
    const named = checkProject(project);
    const target = named === null ? null : this.canonical(named);
    if (source === null || target === null || source === target) throw new MemoryError('invalid', 'Choose two different project names');
    if (!this.projectExists(target)) throw new MemoryError('not_found', `No project ${target}: an alias must point at an existing project`);
    this.checkOneRoadmap(source, target);
    let ids: string[] = [];
    const moved = this.store.atomic(() => {
      ids = this.store.list({ project: source, replaced: 'include' }).map((m) => m.id);
      const moved = this.store.moveProject(source, target, actorLabel(actor));
      this.store.addAlias(source, target, actorLabel(actor));
      return moved;
    });
    this.indexFacts(ids);
    this.indexStep((m) => m.projectChanged(target));
    this.projectMoved?.(source, target);
    return moved;
  }

  /**
   * Moves facts to other projects in one transaction, each keeping its id with the change in its history, then
   * refreshes the meaning index as an edit of the project does. The caller has validated every target.
   */
  moveFacts(moves: { id: string; project: string; from?: string }[], by: string): void {
    if (moves.length === 0) return;
    this.store.atomic(() => {
      for (const m of moves) this.store.relabel(m.id, { project: m.project, tags: this.activeMemory(m.id).tags, by });
    });
    this.indexFacts(moves.map((m) => m.id));
    for (const name of new Set(moves.flatMap((m) => [m.project, ...(m.from ? [m.from] : [])]))) this.indexStep((x) => x.projectChanged(name));
  }

  aliases(): { alias: string; project: string }[] {
    return this.store.aliases();
  }

  /**
   * Moving `source` into `target` must not leave two roadmaps in one project. A first roadmap waiting for approval
   * counts: approved after the merge, it would replace the other project's roadmap without saying so.
   */
  private checkOneRoadmap(source: string, target: string): void {
    const live = (p: string) => this.roadmapOf(p) !== undefined;
    const waiting = (p: string) => this.store.listSuggestions('pending')
      .some((s) => s.action === 'add' && s.kind === 'roadmap' && s.project !== null && this.canonical(s.project) === p);
    if ((live(source) || waiting(source)) && (live(target) || waiting(target))) {
      if (waiting(source) || waiting(target)) {
        throw new MemoryError('invalid', `${source} and ${target} both have a roadmap, and one of them is waiting for your approval: approve or reject it in your Inbox first, then merge what is left into one of them.`);
      }
      throw new MemoryError('invalid', `${source} and ${target} both have a roadmap: merge what is left into one of them and delete the other first.`);
    }
  }

  removeAlias(alias: string): void {
    if (!this.store.removeAlias(alias)) throw new MemoryError('not_found', `No project alias ${alias}`);
  }

  pendingSuggestions(): Suggestion[] {
    return this.store.listSuggestions('pending');
  }

  private pendingSuggestion(id: string): Suggestion {
    const s = this.store.getSuggestion(id);
    if (!s) throw new MemoryError('not_found', `No suggestion with id ${id}`);
    if (s.status !== 'pending') throw new MemoryError('invalid', `Suggestion ${id} is already ${s.status}`);
    return s;
  }

  /** The live roadmap a waiting roadmap suggestion would replace: the one it edits, or its project's (an alias followed). */
  private roadmapReplacedBy(s: Suggestion): Memory | undefined {
    if (s.action === 'update') {
      const m = s.memoryId ? this.store.get(s.memoryId) : undefined;
      return m && !m.deletedAt && m.kind === 'roadmap' ? m : undefined;
    }
    return s.action === 'add' && s.kind === 'roadmap' && s.project !== null ? this.roadmapOf(this.canonical(s.project)) : undefined;
  }

  async approveSuggestion(id: string, editedContent?: string): Promise<Memory | null> {
    return (await this.approveSuggestionReport(id, editedContent)).memory;
  }

  /**
   * Approves a waiting suggestion (`by`: the owner's button, or the timer's sweep). A held save's `supersedes` ids are checked again: those that no longer qualify (one
   * replaced, deleted or moved meanwhile) are skipped and named in `notReplaced`, while the fact is still saved.
   */
  async approveSuggestionReport(id: string, editedContent?: string, by: 'owner' | 'timer' = 'owner'): Promise<{ memory: Memory | null; notReplaced: { id: string; why: string }[] }> {
    const first = this.pendingSuggestion(id);
    let content: string | null = null;
    let embedding: Float32Array | null = null;
    let roadmap = false;
    let replaced: string | undefined;
    // B9: the search words the save carries, or (an update that gave none) the fact's own as they are now.
    let keys = first.keys ?? '';
    if (first.action !== 'delete') {
      content = checkContent(editedContent ?? first.content ?? '', maxFor(first.kind));
      const target = first.memoryId ? this.store.get(first.memoryId) : undefined;
      if (first.keys === null && target) keys = target.keys;
      roadmap = (target?.kind ?? first.kind) === 'roadmap';
      if (roadmap) {
        checkRoadmapContent(content);
        // The suggestion was written before the owner ticked items off while it waited: those stay done.
        replaced = this.roadmapReplacedBy(first)?.content;
        if (replaced !== undefined && checkRoadmap(replaced) === null) content = keepTicked(replaced, content);
      }
      embedding = await this.embedder.embed(embedText(content, keys), 'passage');
    }
    // Everything below is synchronous: re-check after the await, then apply and resolve atomically.
    const notReplaced: { id: string; why: string }[] = [];
    const result = this.store.atomic((): Memory | null | 'changed' => {
      const s = this.pendingSuggestion(id);
      // The fact's text or tags changed while this was embedded, and the suggestion keeps them: start again from what is there.
      if (s.action === 'update' && ((editedContent === undefined && s.content !== first.content) || JSON.stringify(s.tags) !== JSON.stringify(first.tags))) return 'changed';
      // The roadmap changed while the text was embedded: start again from what is there now.
      if (roadmap && this.roadmapReplacedBy(s)?.content !== replaced) return 'changed';
      // The fact's own search words changed meanwhile, and this update keeps them: embed them again.
      if (s.action === 'update' && s.keys === null && s.memoryId && (this.store.get(s.memoryId)?.keys ?? '') !== keys) return 'changed';
      // A project merged into another while this waited: the memory goes to the project it was merged into.
      // A name typed under an old name of a renamed parent goes into the renamed tree, and a sub-project still needs its parent.
      const chosen = s.project === null ? null : this.canonicalPath(s.project);
      if (chosen !== null && s.action !== 'delete' && s.kind !== 'profile') this.requireParent(chosen);
      let applied: Memory | null;
      if (s.action === 'delete') {
        this.store.softDelete(this.activeMemory(s.memoryId ?? '').id, s.suggestedBy);
        applied = null;
      } else if (s.action === 'add') {
        // A roadmap saved meanwhile for the same project is the one this approval updates (one per project).
        const existing = s.kind === 'roadmap' && chosen !== null ? this.roadmapOf(chosen) : undefined;
        applied = existing
          ? this.store.update(existing.id, { content: content!, project: existing.project, tags: s.tags, keys, embedding: embedding!, by: s.suggestedBy, meta: this.heldOutcome(s, content!) })
          : this.store.insert({ kind: s.kind, content: content!, project: chosen, tags: s.tags, keys, embedding: embedding!, by: s.suggestedBy, meta: this.heldOutcome(s, content!) });
      } else {
        const target = this.activeMemory(s.memoryId ?? '');
        // The owner approves this: a fact linked by a replacement since it was held keeps its kind.
        this.checkKindKept(target, s.tags, { type: 'owner' });
        const project = s.kind === 'profile' ? target.project : (chosen ?? target.project);
        // Only new search words (B9): not a version and not an edit, as when an assistant changes them directly.
        const keysOnly = content === target.content && project === target.project && JSON.stringify(s.tags) === JSON.stringify(target.tags);
        const meta = this.heldOutcome(s, content!);
        applied = keysOnly
          ? this.store.setKeys(target.id, keys, embedding!)
          : this.store.update(target.id, { content: content!, project, tags: s.tags, keys, embedding: embedding!, by: s.suggestedBy, meta });
        // Approved with the owner's own words instead of the suggestion's: that is their confirmation of an entry the timer added.
        if (!keysOnly && by === 'owner' && editedContent !== undefined && checkContent(editedContent, maxFor(first.kind)) !== checkContent(first.content ?? '', maxFor(first.kind))) this.store.confirmResultOf(target.id);
        if (keysOnly && metaChanged(metaOf(target), meta)) applied = this.store.setMeta(target.id, meta, s.suggestedBy);
      }
      if (applied) {
        // Each id on its own: one that no longer qualifies is skipped and named, the others are still replaced.
        for (const old of [...new Set(s.supersedes)]) {
          try {
            this.addSupersessions(this.checkSupersede([old], applied, 'owner'), applied.id, s.suggestedBy);
          } catch (e) {
            if (!(e instanceof MemoryError)) throw e;
            notReplaced.push({ id: old, why: e.message });
          }
        }
      }
      this.store.resolveSuggestion(id, 'approved', by, applied?.id);
      return applied;
    });
    if (result === 'changed') return this.approveSuggestionReport(id, editedContent, by);
    if (result) this.indexFacts([result.id]);
    return { memory: result, notReplaced };
  }

  // ---- Superseded facts (section 16) ----

  /**
   * The seven checks before `oldIds` are replaced by `next` (the replacing fact as it will be saved; `id` unset for a
   * fact not saved yet). Throws MemoryError with the plain message of the first that fails; returns the ids, deduped.
   * Synchronous, so a caller runs it once before any await and again inside the block that writes.
   */
  private checkSupersede(
    oldIds: readonly string[],
    next: { id?: string; kind: Kind; tags: string[]; project: string | null },
    from: 'remember' | 'update' | 'owner',
  ): string[] {
    const ids = [...new Set(oldIds)];
    if (ids.length > MAX_SUPERSEDES) throw new MemoryError('invalid', `At most ${MAX_SUPERSEDES} facts can be replaced in one save.`);
    if (next.id !== undefined) {
      const live = this.store.supersessions.liveFor(next.id);
      if (live) {
        const end = this.store.supersessions.chainEnd(next.id).endId;
        throw new MemoryError('invalid', `This fact was replaced by ${end}. ${from === 'update' ? 'Update' : 'Use'} that one.`);
      }
    }
    const nextKind = replaceableKind(next);
    const nextProject = next.project === null ? null : this.canonical(next.project);
    for (const id of ids) {
      if (id === next.id) throw new MemoryError('invalid', 'A fact can\'t replace itself.');
      const old = this.store.get(id);
      if (!old || old.deletedAt) throw notFound(id);
      const live = this.store.supersessions.liveFor(id);
      if (live && from === 'update' && live.newId === next.id) throw new MemoryError('invalid', `${id} was already replaced by this fact on ${day(live.createdAt)}: there is nothing to do for it. If this call held anything else, that was not saved: send it again without this id.`);
      if (live) throw new MemoryError('invalid', `Already replaced by ${live.newId} on ${day(live.createdAt)}. Replace that one instead.`);
      const oldKind = replaceableKind(old);
      if (oldKind === null || nextKind === null) throw new MemoryError('invalid', NEVER_REPLACED);
      if (oldKind !== nextKind) throw new MemoryError('invalid', SAME_KIND_ONLY);
      const oldProject = old.project === null ? null : this.canonical(old.project);
      if (oldProject !== nextProject) {
        throw new MemoryError('invalid', `Both facts must be in the same project (${oldProject ?? 'no project'} vs ${nextProject ?? 'no project'}).`);
      }
    }
    return ids;
  }

  /** Adds the rows inside the caller's synchronous block; a unique-index failure reads as check 2. */
  private addSupersessions(ids: readonly string[], newId: string, by: string): Supersession[] {
    return ids.map((id) => {
      try {
        return this.store.supersessions.add(id, newId, by);
      } catch (e) {
        const live = this.store.supersessions.liveFor(id);
        if (live && e instanceof Error && /UNIQUE constraint failed: supersessions/.test(e.message)) {
          throw new MemoryError('invalid', `Already replaced by ${live.newId} on ${day(live.createdAt)}. Replace that one instead.`);
        }
        throw e;
      }
    });
  }

  /** The stored replacing fact, as checkSupersede reads it. */
  private replacingFact(newId: string): { id: string; kind: Kind; tags: string[]; project: string | null } {
    const m = this.activeMemory(newId);
    return { id: m.id, kind: m.kind, tags: m.tags, project: m.project };
  }

  /** B2: the size and secret checks of a save, without saving (a proposed merge text). */
  checkContentOf(content: string, kind: Kind): string {
    return checkContent(content, maxFor(kind));
  }

  /** B2: the same checks supersede() makes, without writing: throws the reason a proposal could not be applied. */
  checkReplacement(oldIds: readonly string[], next: { id?: string; kind: Kind; tags: string[]; project: string | null }): string[] {
    return this.checkSupersede(oldIds, next, 'owner');
  }

  /**
   * B2: an approved tidy merge. One new fact (source inferred, set by the proposing app; valid_until the latest of the
   * originals' when all of them had one, else none) that replaces every original, saved together or not at all.
   */
  async mergeFacts(input: { ids: readonly string[]; content: string; kind: Kind; by: string; replacedBy: string }): Promise<{ memory: Memory; rows: Supersession[] }> {
    const kind = checkKind(input.kind);
    const content = checkContent(input.content, maxFor(kind));
    const olds = input.ids.map((id) => this.activeMemory(id));
    const project = olds[0]?.project ?? null;
    const tags: string[] = [];
    this.checkSupersede(input.ids, { kind, tags, project }, 'owner');
    const dates = olds.map((m) => m.validUntil ?? null);
    const validUntil = dates.every((d) => d !== null) ? dates.reduce((a, b) => (a! > b! ? a : b)) : null;
    let keys = '';
    try { keys = normalizeKeys([...new Set(olds.flatMap((m) => m.keys.split(/\s+/)).filter((w) => w !== ''))].join(' ')); } catch { keys = ''; }
    const embedding = await this.embedder.embed(embedText(content, keys), 'passage');
    const meta: FactMeta = { validUntil, source: 'inferred', sourceNote: null, sourceBy: input.by };
    const made = this.store.atomic(() => {
      // Read again inside the transaction: nothing may have changed while the text was being embedded.
      const ids = this.checkSupersede(input.ids, { kind, tags, project }, 'owner');
      const saved = this.store.insert({ kind, content, project, tags, keys, embedding, by: input.by, meta });
      return { memory: saved, rows: this.addSupersessions(ids, saved.id, input.replacedBy) };
    });
    this.indexFacts([made.memory.id]);
    return made;
  }

  /**
   * `newId` replaces `oldIds` (the owner's picker, Tidy up, or an assistant through remember and update_memory). The
   * checks run once now and again in the same transaction as the insert. Nothing is re-indexed: the graph and search
   * read the supersessions table itself.
   */
  supersede(oldIds: readonly string[], newId: string, actor: Actor, from: 'remember' | 'update' | 'owner' = 'owner'): Supersession[] {
    this.checkSupersede(oldIds, this.replacingFact(newId), from);
    return this.store.atomic(() => {
      const ids = this.checkSupersede(oldIds, this.replacingFact(newId), from);
      return this.addSupersessions(ids, newId, actorLabel(actor));
    });
  }

  /**
   * Links two current facts with a typed relationship. It applies at once, for the owner and for an assistant; the note
   * reaches assistants, so it gets the checks any text an assistant saves gets.
   */
  link(srcId: string, relation: Relation, dstId: string, actor: Actor, opts: { note?: string } = {}): Edge {
    const note = opts.note?.trim() || null;
    if (note !== null) checkLinkText('note', note, actor);
    try {
      return this.store.edges.add({ srcId, relation, dstId, note }, actor);
    } catch (e) {
      if (e instanceof EdgeError) throw new MemoryError(e.code, e.message);
      throw e;
    }
  }

  /** How many links a fact has only from these it just replaced: whoever replaced them can tell whether each still holds. */
  inheritedLinks(id: string, replaced: readonly string[]): number {
    return this.store.edges.broughtBy(replaced, id);
  }

  /** Takes a relationship back; one already taken back is returned as it is. */
  unlink(edgeId: string, actor: Actor): Edge {
    this.store.edges.undo(edgeId, actor);
    const edge = this.store.edges.get(edgeId);
    if (!edge) throw new MemoryError('not_found', `No relationship with id ${edgeId}`);
    return edge;
  }

  // ---- Suggested links (src/memory/edgeSuggestions.ts) ----

  /**
   * A link an assistant inferred: unlike link(), this makes nothing. It waits until the owner answers, with no timer.
   * The same one already waiting comes back as it is; one the owner rejected is not suggested again.
   */
  suggestLink(srcId: string, relation: Relation, dstId: string, actor: Actor, opts: { note?: string; reason: string }): EdgeSuggestion {
    const reason = opts.reason.trim();
    if (reason === '') throw new MemoryError('invalid', 'Say in a few words why the two facts are related.');
    checkLinkText('reason', reason, actor);
    const note = opts.note?.trim() || null;
    if (note !== null) checkLinkText('note', note, actor);
    return this.store.atomic(() => {
      if (this.liveEdge(srcId, relation, dstId)) throw new MemoryError('invalid', 'These two facts are already linked this way: there is nothing to suggest.');
      const standing = this.store.edgeSuggestions.standing(srcId, relation, dstId);
      if (standing?.status === 'pending') return standing;
      if (standing) throw new MemoryError('invalid', 'The owner already rejected this link: do not suggest it again.');
      if (this.store.edgeSuggestions.pendingCount() >= MAX_PENDING_EDGE_SUGGESTIONS) {
        throw new MemoryError('invalid', `${MAX_PENDING_EDGE_SUGGESTIONS} suggested links already wait for the owner. Ask the owner to answer them first.`);
      }
      return this.store.edgeSuggestions.add({ srcId, relation, dstId, note, reason }, actorLabel(actor));
    });
  }

  /** Suggested links waiting for the owner, oldest first (one whose fact has since gone stays until answered). */
  pendingEdgeSuggestions(): EdgeSuggestion[] {
    return this.store.edgeSuggestions.pending();
  }

  /** How many suggested links wait, without reading them. */
  pendingEdgeSuggestionCount(): number {
    return this.store.edgeSuggestions.pendingCount();
  }

  edgeSuggestion(id: string): EdgeSuggestion | undefined {
    return this.store.edgeSuggestions.get(id);
  }

  /**
   * Owner only: the suggested link is made through link(), so it is an ordinary one that can be removed, and `result`
   * names it. When the two are linked this way already, `result` stays null, so an Undo cannot remove what this approval
   * did not make (link() is still called: it makes sure the link does not hang on a replacement). When a fact has been
   * deleted, or the two have become one, this throws and the suggestion keeps waiting.
   */
  approveEdgeSuggestion(id: string, actor: Actor): EdgeSuggestion {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can approve a suggested link.');
    return this.store.atomic(() => {
      const s = this.pendingEdgeSuggestion(id);
      const linked = this.liveEdge(s.srcId, s.relation, s.dstId) !== undefined;
      const edge = this.link(s.srcId, s.relation, s.dstId, actor, { note: s.note ?? undefined });
      this.store.edgeSuggestions.setStatus(id, 'approved', linked ? null : { edgeId: edge.id }, actorLabel(actor));
      return this.store.edgeSuggestions.get(id)!;
    });
  }

  /** Owner only: nothing is linked, and the row stays 'rejected' so this link is not suggested again. */
  rejectEdgeSuggestion(id: string, actor: Actor): EdgeSuggestion {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can reject a suggested link.');
    return this.store.atomic(() => {
      this.pendingEdgeSuggestion(id);
      this.store.edgeSuggestions.setStatus(id, 'rejected', null, actorLabel(actor));
      return this.store.edgeSuggestions.get(id)!;
    });
  }

  /**
   * Owner only: Undo of an approval. The row that approval made is taken back, and only that one, and the suggestion
   * waits again. Refused when the two were linked this way before it (`result` is null), or still are without that row:
   * by one made after it was removed, or by one that reads the same now that a fact was replaced.
   */
  undoApproveEdgeSuggestion(id: string, actor: Actor): EdgeSuggestion {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can undo an answer to a suggested link.');
    return this.store.atomic(() => {
      const s = this.store.edgeSuggestions.get(id);
      if (s?.status !== 'approved' || !s.result) throw new MemoryError('invalid', 'That can no longer be undone.', undefined, { key: 'err.link.cannotUndo' });
      this.store.edges.undo(s.result.edgeId, actor, { alone: true });
      // Two facts of which one was deleted, or that became one, have no live link (and liveEdge() refuses them): that Undo goes ahead.
      const linkable = s.srcId !== s.dstId && [s.srcId, s.dstId].every((f) => this.store.get(f)?.deletedAt === null);
      // Throwing rolls that back.
      if (linkable && this.liveEdge(s.srcId, s.relation, s.dstId)) throw new MemoryError('invalid', 'That can no longer be undone.', undefined, { key: 'err.link.cannotUndo' });
      return this.waitsAgain(s, actor);
    });
  }

  /** Owner only: Undo of a rejection, so the suggestion waits again. */
  undoRejectEdgeSuggestion(id: string, actor: Actor): EdgeSuggestion {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can undo an answer to a suggested link.');
    return this.store.atomic(() => {
      const s = this.store.edgeSuggestions.get(id);
      if (s?.status !== 'rejected') throw new MemoryError('invalid', 'That can no longer be undone.', undefined, { key: 'err.link.cannotUndo' });
      return this.waitsAgain(s, actor);
    });
  }

  /** Puts an answered suggestion back to waiting, unless the same link already waits (there is one waiting per link). */
  private waitsAgain(s: EdgeSuggestion, actor: Actor): EdgeSuggestion {
    const all = this.store.edgeSuggestions;
    // Once the two are one fact, standing() would take a link between any two of the facts it replaced for this one.
    if (s.srcId === s.dstId ? all.twinWaits(s.id) : all.standing(s.srcId, s.relation, s.dstId)?.status === 'pending') {
      throw new MemoryError('invalid', 'That can no longer be undone: the same link waits in the Inbox again.', undefined, { key: 'err.link.waitsAgain' });
    }
    all.setStatus(s.id, 'pending', null, actorLabel(actor));
    return all.get(s.id)!;
  }

  private pendingEdgeSuggestion(id: string): EdgeSuggestion {
    const s = this.store.edgeSuggestions.get(id);
    if (!s) throw new MemoryError('not_found', `No suggested link with id ${id}`);
    if (s.status !== 'pending') throw new MemoryError('invalid', `Suggested link ${id} is already ${s.status}`);
    return s;
  }

  /** The live edge that already says this, after link()'s own checks of the relation and the two facts. */
  private liveEdge(srcId: string, relation: Relation, dstId: string): Edge | undefined {
    try {
      return this.store.edges.find(srcId, relation, dstId);
    } catch (e) {
      if (e instanceof EdgeError) throw new MemoryError(e.code, e.message);
      throw e;
    }
  }

  /**
   * The facts connected to this one, nearest first; a replaced start gives those of the fact that replaced it (`via`
   * names that one). `projects` limits them as it limits recall: a read-only connection's projects, never a profile
   * fact. A start it may not read is reported like one that does not exist.
   */
  connections(id: string, opts: TraverseOptions = {}): Connection[] {
    const start = this.store.get(id);
    if (!start || start.deletedAt || (opts.projects && (start.kind === 'profile' || !canRead(opts.projects, start.project)))) throw notFound(id);
    let reached;
    try {
      reached = this.store.edges.traverse(this.store.supersessions.chainEnds([id]).get(id)!, opts);
    } catch (e) {
      if (e instanceof EdgeError) throw new MemoryError(e.code, e.message);
      throw e;
    }
    return reached.map((r) => {
      const m = this.store.get(r.id)!;
      const last = r.path.at(-1)!;
      const out = last.dstId === r.id;
      return { id: m.id, edgeId: last.id, kind: m.kind, content: m.content, project: m.project, updatedAt: m.updatedAt, relation: r.relation, direction: out ? 'out' : 'in', via: out ? last.srcId : last.dstId, hop: r.hop };
    });
  }

  /**
   * An assistant (or the owner) says two live facts can't both be true (B1). Never a roadmap; the pair is stored
   * once. A pair the owner already called "both right" is not offered again.
   */
  flagDisagreement(a: string, b: string, why: string, actor: Actor): { status: 'flagged' | 'already_flagged' | 'dismissed_before'; disagreement: Disagreement } {
    const reason = why.trim();
    if (a === b) throw new MemoryError('invalid', 'A fact cannot disagree with itself: give two different ids.');
    if (reason === '') throw new MemoryError('invalid', 'Say in a few words why the two facts cannot both be true.');
    if (reason.length > MAX_WHY) throw new MemoryError('invalid', `The reason is too long: at most ${MAX_WHY} characters.`);
    // The reason reaches every assistant with the two facts: it gets the checks any text an assistant saves gets.
    const secret = looksLikeSecret(reason);
    if (secret) throw new MemoryError('secret_detected', `The reason looks like it holds a secret (${secret}): say only what the two facts disagree about.`);
    const instruction = actor.type === 'ai' ? looksLikeInstruction(reason) : null;
    if (instruction) throw new MemoryError('invalid', `The reason reads like an instruction to assistants (it ${instruction}): say only what the two facts disagree about.`);
    for (const id of [a, b]) {
      const m = this.activeMemory(id);
      if (m.kind === 'roadmap') throw new MemoryError('invalid', 'A roadmap cannot be flagged: update it instead.');
      if (this.store.supersessions.liveFor(id)) throw new MemoryError('invalid', `${id} was already replaced by a newer fact.`);
    }
    const by = actorLabel(actor);
    return this.store.atomic(() => {
      const known = this.store.disagreements.forPair(a, b);
      if (!known) return { status: 'flagged' as const, disagreement: this.store.disagreements.add(a, b, reason, by) };
      if (known.settledAt === null) return { status: 'already_flagged' as const, disagreement: known };
      if (known.settledHow === 'both') return { status: 'dismissed_before' as const, disagreement: known };
      return { status: 'flagged' as const, disagreement: this.store.disagreements.reopen(known.id, reason, by) };
    });
  }


  /** Open pairs, newest first, both facts live (a pair whose fact went away is settled as "gone" here); one project's when given. */
  openDisagreements(project?: string): (Disagreement & { factA: Memory; factB: Memory })[] {
    const out: (Disagreement & { factA: Memory; factB: Memory })[] = [];
    const wanted = project === undefined ? undefined : this.canonical(project);
    // Pairs whose fact went away are settled in one statement; the rest are open with both facts live.
    this.store.settleGoneDisagreements();
    for (const d of this.store.disagreements.open()) {
      const factA = this.store.get(d.a);
      const factB = this.store.get(d.b);
      if (!factA || !factB) continue;
      const projects = [factA.project, factB.project].map((p) => (p === null ? null : this.canonical(p)));
      if (wanted !== undefined && !projects.includes(wanted)) continue;
      out.push({ ...d, factA, factB });
    }
    return out;
  }

  /** The live facts this one disagrees with, in open pairs. */
  disagreesWith(id: string): { id: string; memory: Memory; why: string }[] {
    return this.openDisagreements()
      .filter((d) => d.a === id || d.b === id)
      .map((d) => ({ id: d.id, memory: d.a === id ? d.factB : d.factA, why: d.why }));
  }

  /**
   * After a save (B1): up to `limit` live facts of the same kind and project that are close to this one but not the
   * same fact (between the recall-confident floor and the duplicate threshold), closest first. Never statuses or
   * roadmaps, never a pair already flagged; the saving assistant judges whether one of them disagrees.
   */
  closeFacts(id: string, limit = 3, nudge = false): { memory: Memory; similarity: number }[] {
    // The nudge after a save is stricter than the floor, so only facts that really look like the new one are listed: the
    // profile's own cut-off (embeddingProfile.ts), else 40% of the way from the floor to the duplicate threshold.
    const cut = nudge ? this.closeNudgeCut() : this.opts.closeFacts ?? this.opts.recallConfidentSimilarity;
    const m = this.store.get(id);
    if (!m || m.deletedAt || m.kind === 'roadmap' || isStatus(m)) return [];
    const project = (x: Memory) => (x.project === null ? null : this.canonical(x.project));
    const mine = project(m);
    // Only the fact's own project (its aliases included) is read; a fact with no project compares with its kind's.
    const names = mine === null ? undefined : [mine, ...this.aliases().filter((a) => a.project === mine).map((a) => a.alias)];
    // The projects filter leaves out profile facts, so a profile fact filed under a project reads its kind and filters below.
    const all = this.store.activeEmbeddings(names === undefined || m.kind === 'profile' ? { kind: m.kind } : { kind: m.kind, scope: { exact: names, prefix: null } });
    const self = all.find((e) => e.id === id);
    if (!self) return [];
    return all
      .filter((e) => e.id !== id)
      .map((e) => ({ id: e.id, similarity: cosine(self.embedding, e.embedding) }))
      .filter((x) => x.similarity >= cut && x.similarity < this.opts.duplicateThreshold)
      .sort((x, y) => y.similarity - x.similarity)
      .map((x) => ({ memory: this.store.get(x.id)!, similarity: x.similarity }))
      .filter((x) => x.memory && !isStatus(x.memory) && project(x.memory) === mine && !this.store.disagreements.forPair(id, x.memory.id))
      .slice(0, limit);
  }

  /** The save nudge's cut-off for close facts. */
  closeNudgeCut(): number {
    if (this.opts.closeNudge !== undefined) return this.opts.closeNudge;
    const floor = this.opts.closeFacts ?? this.opts.recallConfidentSimilarity;
    return floor + 0.4 * (this.opts.duplicateThreshold - floor);
  }

  /** Every fact in an open disagreement, with the facts it disagrees with (and their projects, to check visibility). */
  disagreementIndex(): Map<string, { id: string; why: string; project: string | null }[]> {
    const index = new Map<string, { id: string; why: string; project: string | null }[]>();
    const add = (id: string, other: Memory, why: string) => index.set(id, [...(index.get(id) ?? []), { id: other.id, why, project: other.project === null ? null : this.canonical(other.project) }]);
    for (const d of this.openDisagreements()) { add(d.a, d.factB, d.why); add(d.b, d.factA, d.why); }
    return index;
  }

  /**
   * Owner only. 'a' or 'b': that fact is right, and the other is replaced by it (or deleted, when the two can't
   * replace each other: profile facts, different projects or kinds). 'both': dismissed for good.
   */
  settleDisagreement(id: string, how: 'a' | 'b' | 'both', actor: Actor): Disagreement {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can settle a disagreement.');
    const d = this.store.disagreements.get(id);
    if (!d) throw new MemoryError('not_found', `No disagreement with id ${id}`);
    const open = this.openDisagreements().find((x) => x.id === id);
    if (!open) throw new MemoryError('invalid', 'This disagreement was already settled.');
    // One change: the replacement (or deletion) and the settle land together or not at all.
    return this.store.atomic(() => {
      if (how !== 'both') {
        const [right, wrong] = how === 'a' ? [open.factA, open.factB] : [open.factB, open.factA];
        if (this.canReplacePair(right, wrong)) this.supersede([wrong.id], right.id, actor);
        else this.store.softDelete(wrong.id, actorLabel(actor));
      }
      this.store.disagreements.settle(id, how, actorLabel(actor));
      return this.store.disagreements.get(id)!;
    });
  }

  /** Owner only: the replaced fact comes back (its row gets undone_at). Returns the fact brought back. */
  undoSupersession(rowId: number, actor: Actor): Memory {
    if (actor.type !== 'owner') throw new MemoryError('invalid', 'Only the owner can bring a replaced fact back.');
    const row = this.store.atomic(() => {
      const r = this.store.supersessions.get(rowId);
      if (!r) throw new MemoryError('not_found', `No replacement with id ${rowId}`);
      if (r.undoneAt !== null) throw new MemoryError('invalid', 'This was already brought back.');
      this.undoReplacement(r);
      return r;
    });
    // Its vector did not change, so only a forced re-index puts it back into the graph's threads.
    this.indexStep((m) => m.factsBroughtBack([row.oldId]));
    return this.store.get(row.oldId)!;
  }

  /** Undoes a replacement in the caller's transaction: the older fact is current again, with the links it had. */
  private undoReplacement(r: Supersession): void {
    this.store.edges.putBack(r);
    this.store.supersessions.undo(r.id, OWNER);
  }

  /** The facts each result replaced directly, oldest first, excluding deleted or undone rows. */
  replacesOfMany(ids: string[]): Map<string, Memory[]> {
    const rows = this.store.supersessions.liveByMany(ids);
    const old = this.store.getMany(rows.map((r) => r.oldId));
    const out = new Map<string, Memory[]>();
    for (const { newId, oldId } of rows) {
      const m = old.get(oldId);
      if (!m || m.deletedAt !== null) continue;
      const group = out.get(newId) ?? [];
      group.push(m);
      out.set(newId, group);
    }
    return out;
  }

  replacesOf(id: string): Memory[] {
    return this.replacesOfMany([id]).get(id) ?? [];
  }

  /** What replaced a fact: its live row and the end of its chain (`end` null when that fact is deleted); null when current. */
  replacement(id: string): { row: Supersession; endId: string; end: Memory | null; steps: number } | null {
    const row = this.store.supersessions.liveFor(id);
    if (!row) return null;
    const { endId, steps } = this.store.supersessions.chainEnd(id);
    const end = this.store.get(endId);
    return { row, endId, end: end && !end.deletedAt ? end : null, steps };
  }

  /** Whether one of two facts can replace the other (Tidy up): the same replaceable kind in the same real project. */
  canReplacePair(a: Memory, b: Memory): boolean {
    const kind = replaceableKind(a);
    const project = (m: Memory) => (m.project === null ? null : this.canonical(m.project));
    return kind !== null && kind === replaceableKind(b) && project(a) === project(b);
  }

  /**
   * The owner's picker on a current fact's page: current facts of the same replaceable kind under the same real project
   * (its aliases included), the fact itself left out. At most 10, most alike first by one cosine pass; `all`: every
   * one, newest first. Null when the fact is deleted, replaced or can't be replaced.
   */
  pickerChoices(id: string, all: boolean): { choices: Memory[]; total: number; kind: Replaceable; project: string | null } | null {
    const m = this.store.get(id);
    const kind = m ? replaceableKind(m) : null;
    if (!m || m.deletedAt || kind === null || this.store.supersessions.liveFor(id)) return null;
    const project = m.project === null ? null : this.canonical(m.project);
    // Only this project's names are read, and embeddings only for the facts scored: the cost follows the project.
    const names = project === null ? null : [project, ...this.store.aliases().filter((x) => x.project === project).map((x) => x.alias)];
    const same = this.store.currentDecisionsAndStatuses(names).filter((x) => x.id !== id && replaceableKind(x) === kind);
    if (all) return { choices: [...same].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), total: same.length, kind, project };
    const vectors = this.store.embeddingsOf([id, ...same.map((x) => x.id)]);
    const mine = vectors.get(id);
    const scored = same.map((x) => ({ x, sim: mine && vectors.has(x.id) ? cosine(mine, vectors.get(x.id)!) : -1 }))
      .sort((a, b) => b.sim - a.sim || b.x.createdAt.localeCompare(a.x.createdAt));
    return { choices: scored.slice(0, PICKER_CHOICES).map((s) => s.x), total: same.length, kind, project };
  }

  /** Waiting again is refused when the Inbox has no room (as for a new save) or another waiting item is about the same fact. */
  private checkCanReopen(s: Suggestion): void {
    const pending = this.store.listSuggestions('pending');
    if (pending.length >= MAX_HELD_PENDING) {
      throw new MemoryError('invalid', `That can no longer be undone: ${MAX_HELD_PENDING} items already wait in the Inbox. Answer some first.`);
    }
    if (s.memoryId !== null && pending.some((p) => p.id !== s.id && p.memoryId === s.memoryId)) {
      throw new MemoryError('invalid', 'That can no longer be undone: another suggestion about the same fact waits in the Inbox now.');
    }
  }

  /** Undo a rejection: the suggestion waits again. */
  undoRejectSuggestion(id: string): void {
    const s = this.store.getSuggestion(id);
    if (!s || s.status !== 'rejected') throw new MemoryError('invalid', 'That suggestion was not rejected.');
    this.checkCanReopen(s);
    this.store.reopenSuggestion(id);
  }

  /** Whether the fact an addition created is still exactly as it was made: live, never edited, replaced or replacing, no history. */
  private untouchedAdd(memoryId: string): boolean {
    const m = this.store.get(memoryId);
    return !!m && !m.deletedAt && m.updatedAt === m.createdAt && !this.store.supersessions.liveFor(memoryId) && this.store.supersessions.liveBy(memoryId).length === 0 && this.store.history(memoryId).length === 0;
  }

  /**
   * Undo an approval of a plain addition: the fact it created goes (deleted, as Forget does) and the suggestion waits
   * again. Refused once that fact was edited, replaced, or became the replacement of another fact since (or any history
   * row refers to it).
   */
  undoApprovedAdd(id: string, memoryId: string): void {
    const s = this.store.getSuggestion(id);
    if (!s || s.status !== 'approved' || s.action !== 'add' || !this.untouchedAdd(memoryId)) {
      throw new MemoryError('invalid', 'That can no longer be undone: the fact changed since.');
    }
    this.checkCanReopen(s);
    this.store.atomic(() => {
      this.store.softDelete(memoryId, 'owner', { undone: true });
      this.store.reopenSuggestion(id);
    });
  }

  /**
   * B2: takes back an approved tidy merge: the replacements are undone and the merged fact goes (deleted, as Forget does).
   * Refused once the merged fact was edited, replaced, or replaced something else since, or a replacement was already undone.
   */
  undoMerge(mergedId: string, rowIds: readonly number[]): void {
    const m = this.store.get(mergedId);
    const rows = rowIds.map((id) => this.store.supersessions.get(id));
    const live = this.store.supersessions.liveBy(mergedId);
    const clean = m && !m.deletedAt && m.updatedAt === m.createdAt && this.store.history(mergedId).length === 0
      && this.store.supersessions.liveFor(mergedId) === undefined
      && rows.every((r) => r && r.undoneAt === null && r.newId === mergedId) && live.length === rows.length;
    if (!clean) throw new MemoryError('invalid', 'That can no longer be undone: the merged fact or the facts it replaced changed since.');
    this.store.atomic(() => {
      for (const r of rows) this.undoReplacement(r!);
      this.store.softDelete(mergedId, 'owner', { undone: true });
    });
    this.indexStep((x) => x.factsBroughtBack(rows.map((r) => r!.oldId)));
  }

  rejectSuggestion(id: string): void {
    this.pendingSuggestion(id);
    this.store.resolveSuggestion(id, 'rejected');
  }

  // ---- Settling by itself (src/memory/settle.ts) ----

  private settling = false;

  /**
   * The hourly sweep: a new profile entry nothing warns about, waiting 3 days, is added (at most 5 in any 24 hours);
   * every other suggestion waiting 30 days is dropped. Both go through the paths the owner's buttons use and are stamped
   * as the timer's. Does nothing while the owner has turned self-settling off, while saves are paused, or while another
   * sweep runs. A suggestion answered meanwhile is skipped, and the timer's own answer only lands on one still waiting.
   */
  async settleWaiting(now: Date): Promise<{ applied: number; expired: number }> {
    const done = { applied: 0, expired: 0 };
    if (!selfSettleOn(this.store) || this.settling || this.savesPausedSince() !== null) return done;
    this.settling = true;
    try {
      const due = this.store.listSuggestions('pending').filter((s) => settlePlan(s, now).due)
        .sort((a, b) => a.waitingSince.localeCompare(b.waitingSince));
      let room = MAX_TIMER_ADDS_PER_DAY - this.store.countTimerAdds(new Date(now.getTime() - 86_400_000).toISOString());
      for (const first of due) {
        // Re-read just before acting: the owner may have answered (or reopened it) since the list was read.
        const s = this.store.getSuggestion(first.id);
        if (!s || s.status !== 'pending') continue;
        const plan = settlePlan(s, now);
        if (!plan.due) continue;
        try {
          if (plan.then === 'apply') {
            // More than 5 in a day keep waiting (they are not dropped): the rest go on a later day.
            if (room <= 0) continue;
            // Things may have changed in the 3 days: an addition that is now close to a fact, to one the owner deleted or
            // rejected, or to one that was replaced is not added; it is dropped instead. Without the search model the
            // checks cannot be made: it keeps waiting.
            const warned = await this.addNowWarned(s);
            if (warned === 'unready') continue;
            // While the checks ran the owner may have answered, paused saving or turned self-settling off: the fresh row decides.
            const fresh = this.store.getSuggestion(s.id);
            if (!fresh || fresh.status !== 'pending' || !selfSettleOn(this.store) || this.savesPausedSince() !== null) continue;
            const again = settlePlan(fresh, now);
            if (again.then !== 'apply' || !again.due) continue;
            if (warned === 'warned') {
              if (this.store.resolveByTimerIfPending(s.id, 'rejected')) done.expired++;
              continue;
            }
            await this.approveSuggestionReport(s.id, undefined, 'timer');
            done.applied++;
            room--;
            continue;
          }
          if (this.store.resolveByTimerIfPending(s.id, 'rejected')) done.expired++;
        } catch (e) {
          if (e instanceof MemoryError) {
            // Answered meanwhile (by the owner): nothing to do. Otherwise it can no longer be applied: it is dropped.
            if (this.store.resolveByTimerIfPending(s.id, 'rejected')) done.expired++;
          } else {
            // Names no content: the error's type and the suggestion's id only.
            console.error(`Settling waiting suggestion ${s.id} failed (${e instanceof Error ? e.name : typeof e}); it keeps waiting.`);
          }
        }
      }
    } finally {
      this.settling = false;
    }
    return done;
  }

  /** The owner turns self-settling on or off. Turned back on, every waiting suggestion starts its clock again, so nothing settles at once. */
  setSelfSettle(on: boolean): void {
    const was = selfSettleOn(this.store);
    this.store.setSwitch(SETTLE_SWITCH, on ? null : 'off');
    if (on && !was) this.store.restartWaitingClocks();
  }

  /**
   * Whether `content` is, after case, spacing and trailing punctuation, the same as any profile addition the owner said no
   * to in the last 180 days (rejected by them, or approved, undone or brought back by them and then dropped by the timer),
   * or as close to one as `findSimilar` counts as similar. The vector each was held with is on its row; a row with none
   * (from before that column), with a zero one (held while the search model was loading) or with one of another length
   * (the search model was switched) is embedded now and keeps the result: at most `embedAtMost` rows, the latest first.
   */
  private async likeRejected(content: string, vector: Float32Array, embedAtMost = REJECTED_EMBED_ON_DEMAND): Promise<boolean> {
    const since = new Date(this.store.nowDate().getTime() - REJECTED_LOOKBACK_DAYS * 86_400_000).toISOString();
    const norm = (x: string) => x.toLowerCase().replace(/\s+/g, ' ').replace(/[\s.!?;:,]+$/u, '').trim();
    const rows = this.store.refusedAdds(since);
    const want = norm(content);
    if (rows.some((r) => norm(r.content) === want)) return true;
    if (isZeroVector(vector)) return false;
    let embedded = 0;
    for (const r of rows) {
      let v = r.vector;
      // No vector, a zero one (held while the search model was loading) or one of another length (the model was switched): made again.
      if (v === null || v.length !== vector.length || isZeroVector(v)) {
        if (embedded >= embedAtMost) continue;
        embedded++;
        v = await this.embedder.embed(embedText(r.content, ''), 'passage');
        if (isZeroVector(v)) continue;
        this.store.setSuggestionVector(r.id, v);
      }
      if (v.length !== vector.length) continue;
      if (cosine(vector, v) >= this.opts.duplicateThreshold) return true;
    }
    return false;
  }

  /**
   * Whether a plain addition is, now, close to a live fact, close to one the owner deleted, close to a suggestion the
   * owner rejected, or matches a fact that was replaced. 'unready': the search model is not loaded, so nothing was checked.
   */
  private async addNowWarned(s: Suggestion): Promise<'ok' | 'warned' | 'unready'> {
    if (s.content === null) return 'ok';
    const vector = await this.embedder.embed(embedText(s.content, s.keys ?? ''), 'passage');
    if (isZeroVector(vector)) return 'unready';
    const project = s.project === null ? null : this.canonical(s.project);
    if (findSimilar(this.store, vector, { kind: s.kind, project: project ?? undefined }, this.opts.duplicateThreshold).length > 0) return 'warned';
    if (this.deletedMatch(vector, { kind: s.kind, tags: s.tags, project }, undefined, s.content)) return 'warned';
    // The sweep is what adds, and nobody waits for it: every refused row is compared, however many must be embedded first.
    if (await this.likeRejected(s.content, vector, Infinity)) return 'warned';
    return this.wasReplaced(vector, { kind: s.kind, tags: s.tags, project }, new Set(s.supersedes)) !== undefined ? 'warned' : 'ok';
  }

  /** What the timer settled in the last 30 days (added or dropped), newest first. */
  settledByTimer(now: Date): Suggestion[] {
    return this.store.listSettledByTimer(new Date(now.getTime() - SETTLED_SHOWN_DAYS * 86_400_000).toISOString());
  }

  private settledBy(id: string, status: Suggestion['status']): Suggestion {
    const s = this.store.getSuggestion(id);
    if (!s || s.resolvedBy !== 'timer' || s.status !== status) throw new MemoryError('invalid', 'That suggestion was not settled by itself.');
    return s;
  }

  /** The owner confirms what the timer settled (Keep, or Leave it dropped): it counts as their answer from now on. */
  keepSettled(id: string): void {
    const s = this.store.getSuggestion(id);
    if (!s || s.resolvedBy !== 'timer' || s.status === 'pending') throw new MemoryError('invalid', 'That suggestion was not settled by itself.');
    this.store.confirmSettled(id);
  }

  /** Takes back an addition the timer made: the fact goes, unless it changed since (then refused, nothing done). */
  undoSettledAdd(id: string): void {
    const s = this.settledBy(id, 'approved');
    if (s.action !== 'add' || s.resultMemoryId === null || !this.untouchedAdd(s.resultMemoryId)) {
      throw new MemoryError('invalid', 'That can no longer be undone: the fact changed since.');
    }
    const memoryId = s.resultMemoryId;
    // Deleted as the owner's own Forget is (not as an undo): a later suggestion of the same text is then "close to a fact you deleted".
    this.store.atomic(() => {
      this.store.softDelete(memoryId, 'owner');
      this.store.resolveSuggestion(id, 'rejected', 'owner');
    });
  }

  /** A suggestion the timer dropped waits again (refused when the Inbox has no room), with a fresh settle clock. */
  bringBack(id: string): void {
    const s = this.settledBy(id, 'rejected');
    this.checkCanReopen(s);
    this.store.reopenSuggestion(id);
  }

  /** Live profile facts the timer added that the owner has not kept: assistants are told they are unconfirmed. */
  unconfirmedProfileIds(): Set<string> {
    return this.store.unconfirmedProfileIds();
  }

  /** Whether self-settling is on (Settings), read each time. */
  selfSettleOn(): boolean {
    return selfSettleOn(this.store);
  }

  needsALook(now: Date): { duplicates: { a: Memory; b: Memory; similarity: number }[]; stale: Memory[] } {
    return { duplicates: this.duplicates(), stale: this.stale(now) };
  }

  /** Pairs of memories of one kind that say nearly the same thing, closest first: compares every pair, so it is slow. */
  duplicates(): { a: Memory; b: Memory; similarity: number }[] {
    return this.scanDuplicates();
  }

  /** The same scan over the approved profile entries only (Brain health, A4): a handful of entries, so cheap. */
  profileDuplicates(): { a: Memory; b: Memory; similarity: number }[] {
    return this.scanDuplicates('profile');
  }

  private scanDuplicates(only?: Kind): { a: Memory; b: Memory; similarity: number }[] {
    const duplicates: { a: Memory; b: Memory; similarity: number }[] = [];
    // Roadmaps are one per project and share their four-line shape, so they are never duplicates of each other.
    for (const kind of KINDS.filter((k) => k !== 'roadmap' && (only === undefined || k === only))) {
      const es = this.store.activeEmbeddings({ kind });
      for (let i = 0; i < es.length; i++) {
        for (let j = i + 1; j < es.length; j++) {
          const similarity = cosine(es[i]!.embedding, es[j]!.embedding);
          if (similarity < this.opts.duplicateThreshold) continue;
          if (this.store.isDismissed(es[i]!.id, es[j]!.id)) continue;
          // A pair an assistant flagged as disagreeing (open, or settled "both are right") is for Facts that disagree, not here.
          const flagged = this.store.disagreements.forPair(es[i]!.id, es[j]!.id);
          if (flagged && (flagged.settledAt === null || flagged.settledHow === 'both')) continue;
          const a = this.store.get(es[i]!.id);
          const b = this.store.get(es[j]!.id);
          if (a && b) duplicates.push({ a, b, similarity });
        }
      }
    }
    return duplicates.sort((x, y) => y.similarity - x.similarity);
  }

  /** Memories neither edited nor recalled for STALE_DAYS. */
  stale(now: Date): Memory[] {
    const cutoff = now.getTime() - STALE_DAYS * DAY_MS;
    return this.store.list({}).filter((m) =>
      Date.parse(m.updatedAt) < cutoff && Date.parse(m.lastRecalledAt ?? m.createdAt) < cutoff);
  }
}
