/*
 * Where each project stands on the five areas, and what the owner has learned (spec
 * docs/superpowers/specs/2026-11-11-learning-layer-and-projects-page-design.md). "Work is safe" is read from the Mac's
 * folder report; the other four are set by assistants (or the owner) with a note. Nothing runs in the background:
 * everything is worked out when it is read.
 */
import { SayableError, type Say } from '../i18n/errors.js';
import type { Clock } from '../clock.js';
import type { DB } from '../db.js';
import { notPushed, REPORT_FRESH_DAYS, type FolderMatch } from '../folders/match.js';
import { looksLikeInstruction } from '../memory/instructionLike.js';
import { looksLikeSecret } from '../memory/secrets.js';
import { isLifeArea, projectAreas } from '../projects/service.js';
import type { Area, Project } from '../projects/types.js';
import { LearningStore, type CheckRow } from './store.js';
import {
  CHECK_AREAS, LESSON_LEVELS, MAX_NOTE, MAX_TOPIC, SNOOZE_DAYS, UPKEEP_DAYS,
  type AreaState, type CheckArea, type CheckStatus, type HandbookTopic, type LessonLevel, type ShownStatus,
} from './types.js';

const DAY_MS = 86_400_000;
/** The handbook's own project: it holds what was learned, so it is never checked against the five areas itself. */
export const HANDBOOK_PROJECT = 'developer-handbook';
/** How bad a status is, for "the worse of the report and the hand status wins". */
const SEVERITY: Record<CheckStatus, number> = { not_needed: 0, done: 1, look: 2, todo: 3 };

/** A hand status holds until the folder report gets worse. "Not needed" always holds. */
function handHolds(hand: Pick<CheckRow, 'status' | 'reportAtSet'>, report: CheckStatus | null): boolean {
  return hand.status === 'not_needed' || report === null || SEVERITY[report] <= SEVERITY[hand.reportAtSet ?? hand.status];
}

/** First unsnoozed area that still needs attention, in learning order. */
export function nextAreaOf(areas: AreaState[] | null): CheckArea | null {
  return areas?.find((a) => (a.status === 'todo' || a.status === 'look') && a.snoozedUntil === null)?.area ?? null;
}

export class LearningError extends SayableError {
  constructor(readonly code: 'invalid' | 'not_found', message: string, say?: Say) { super(message, say); }
}

/** A title as a stable key: lower case, no accents, words joined by "-". */
export const topicSlug = (title: string): string =>
  title.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

const TEXT_KEYS = {
  note: { long: 'err.learning.note.long', instruction: 'err.learning.note.instruction', secret: 'err.learning.note.secret' },
  'topic title': { long: 'err.learning.topic.long', instruction: 'err.learning.topic.instruction', secret: 'err.learning.topic.secret' },
} as const;

function checkText(what: 'note' | 'topic title', text: string, max: number): void {
  const keys = TEXT_KEYS[what];
  if (text.length > max) throw new LearningError('invalid', `The ${what} is at most ${max} characters; this one has ${text.length}.`, { key: keys.long, params: { max, length: text.length } });
  // Notes and titles are shown to every assistant in project_brief: the full check, as for memories, and no secrets.
  const reason = looksLikeInstruction(text);
  if (reason) throw new LearningError('invalid', `The ${what} reads like an instruction to AI assistants (${reason}). Describe it plainly.`, { key: keys.instruction, params: { reason } });
  const secret = looksLikeSecret(text);
  if (secret) throw new LearningError('invalid', `The ${what} looks like it holds a secret (${secret}): never save passwords, keys or tokens.`, { key: keys.secret, params: { reason: secret } });
}

export class LearningService {
  private readonly store: LearningStore;

  constructor(
    private db: DB,
    private now: Clock,
    private folders: { match(): FolderMatch },
    private projects: { get(name: string): Project | undefined; named(name: string): string; list?(): Project[]; areaOf?(name: string): Area | null },
  ) {
    this.store = new LearningStore(db);
  }

  /** Open or parked projects that are not an area of life (finances, health…); ideas and finished ones have none. */
  inScope(p: Project, area = this.projects.areaOf?.(p.name) ?? p.area): boolean {
    return (p.state === 'open' || p.state === 'parked') && !isLifeArea(p, area) && p.name !== HANDBOOK_PROJECT;
  }

  private project(name: string): Project | undefined {
    return this.projects.get(this.projects.named(name));
  }

  /** What the folder report says about work being safe, or null when the project has no reported folder or the report is stale. */
  private reported(name: string, folders: FolderMatch = this.folders.match()): CheckStatus | null {
    const f = folders.byProject.get(name);
    if (!f) return null;
    const at = f.reportedAt ?? folders.receivedAt;
    if (at && this.now().getTime() - Date.parse(at) > REPORT_FRESH_DAYS * DAY_MS) return null;
    if (!f.git) return 'todo';
    return notPushed(f, this.now()) ? 'look' : 'done';
  }

  /** The five areas, in learning order; null for a project out of scope or not in the registry. */
  areas(name: string, folders?: FolderMatch): AreaState[] | null {
    const p = this.project(name);
    if (!p || !this.inScope(p)) return null;
    return this.areaStates(p.name, this.store.checks(p.name), this.store.snoozes(p.name), folders);
  }

  private areaStates(name: string, checks: CheckRow[], snoozes: Map<CheckArea, string> | undefined, folders?: FolderMatch): AreaState[] {
    const now = this.now();
    const hand = new Map(checks.map((r) => [r.area, r]));
    return CHECK_AREAS.map((area): AreaState => {
      const h = hand.get(area);
      const until = snoozes?.get(area);
      const snoozedUntil = until && until > now.toISOString() ? until : null;
      const base = { area, snoozedUntil, automatic: h?.automatic ?? false };
      const fromHand = (r: CheckRow, status: ShownStatus = r.status): AreaState => ({ ...base, status, note: r.note, setBy: r.setBy, setAt: r.setAt, source: 'hand' });
      if (area === 'safe') {
        const report = this.reported(name, folders);
        if (h && handHolds(h, report)) return fromHand(h);
        if (report !== null) return { ...base, status: report, note: null, setBy: null, setAt: null, source: 'report' };
        return { ...base, status: 'unknown', note: null, setBy: null, setAt: null, source: 'none' };
      }
      if (!h) return { ...base, status: 'todo', note: null, setBy: null, setAt: null, source: 'none' };
      const stale = area === 'upkeep' && h.status === 'done' && !h.automatic && now.getTime() - Date.parse(h.setAt) > UPKEEP_DAYS * DAY_MS;
      return fromHand(h, stale ? 'look' : h.status);
    });
  }

  set(name: string, area: CheckArea, s: { status: CheckStatus; note?: string; automatic?: boolean }, by: string): AreaState {
    const p = this.project(name);
    if (!p) throw new LearningError('not_found', `There is no project ${JSON.stringify(name)}.`, { key: 'err.learning.noProject', params: { name: JSON.stringify(name) } });
    if (!this.inScope(p)) throw new LearningError('invalid', `${p.name} has no five areas: only open or parked projects that are not an area of life do.`, { key: 'err.learning.noAreas', params: { name: p.name } });
    const note = s.note?.trim() || null;
    if (note !== null) checkText('note', note, MAX_NOTE);
    if (s.status === 'not_needed' && note === null) throw new LearningError('invalid', 'Say in the note why this area is not needed for this project (the reason).', { key: 'err.learning.noteReason' });
    const old = this.store.checks(p.name).find((r) => r.area === area);
    this.store.put({
      project: p.name, area, status: s.status, note, automatic: s.automatic ?? old?.automatic ?? false, setBy: by, setAt: this.now().toISOString(),
      reportAtSet: area === 'safe' ? this.reported(p.name) : null,
    });
    return this.areas(p.name)!.find((a) => a.area === area)!;
  }

  /** "Not now" for an area of a project: it is not suggested again for SNOOZE_DAYS. Returns until when. */
  notNow(name: string, area: CheckArea, by: string): string {
    const p = this.project(name);
    if (!p) throw new LearningError('not_found', `There is no project ${JSON.stringify(name)}.`, { key: 'err.learning.noProject', params: { name: JSON.stringify(name) } });
    const until = new Date(this.now().getTime() + SNOOZE_DAYS * DAY_MS).toISOString();
    this.store.snooze(p.name, area, until, by);
    return until;
  }

  /** The area to bring up next for a project: the first not started or worth-a-look one in learning order, not snoozed. */
  nextArea(name: string, folders?: FolderMatch): CheckArea | null {
    return nextAreaOf(this.areas(name, folders));
  }

  /**
   * Whether the project's work exists only on the Mac, by the folder report: the one mark the home page shows. A project
   * without five areas (done, parked as an area of life, an idea) still gets it for unpushed work: finished work that
   * exists only on the Mac is exactly what must not go unseen.
   */
  safeWarning(name: string, folders?: FolderMatch): boolean {
    const p = this.project(name);
    if (!p) return false;
    return this.safeWarnings([p], folders ?? this.folders.match(), (n) => this.projects.areaOf?.(n) ?? p.area).has(p.name);
  }

  /** Project cards already have canonical registry rows and a single folder report. */
  safeWarnings(projects: Project[], folders: FolderMatch, areaOf: (name: string) => Area | null): Set<string> {
    const warnings = new Set<string>();
    if (!folders.byProject.size) return warnings;
    const checks = this.store.safetyChecks();
    for (const p of projects) {
      const report = this.reported(p.name, folders);
      if (report !== 'look' && report !== 'todo') continue;
      const hand = checks.get(p.name);
      if (this.inScope(p, areaOf(p.name)) ? !hand || !handHolds(hand, report) : report === 'look') warnings.add(p.name);
    }
    return warnings;
  }

  recordLesson(t: { title: string; level: LessonLevel; project?: string; pageId?: string }, by: string): HandbookTopic {
    void by;
    const title = t.title.trim();
    checkText('topic title', title, MAX_TOPIC);
    const slug = topicSlug(title);
    if (slug === '') throw new LearningError('invalid', 'Give the topic a title with words in it.', { key: 'err.learning.topicWords' });
    const project = t.project === undefined ? undefined : this.projects.named(t.project);
    const old = this.store.topics().find((x) => x.slug === slug);
    const level = old && LESSON_LEVELS.indexOf(old.level) > LESSON_LEVELS.indexOf(t.level) ? old.level : t.level;
    const projects = [...(old?.projects ?? [])];
    if (project !== undefined && !projects.includes(project)) projects.push(project);
    const topic: HandbookTopic = { slug, title: old?.title ?? title, level, pageId: t.pageId ?? old?.pageId ?? null, projects, updatedAt: this.now().toISOString() };
    this.store.putTopic(topic);
    return topic;
  }

  /** Handbook topics, by title; with `project`, only those applied on it. */
  topics(project?: string): HandbookTopic[] {
    const all = this.store.topics();
    if (project === undefined) return all;
    const name = this.projects.named(project);
    return all.filter((t) => t.projects.includes(name));
  }

  moveProject(from: string, to: string): void {
    this.store.moveProject(from, to);
  }

  /** A project was deleted: its learning rows go with it. */
  forgetProject(name: string): void {
    this.store.forgetProject(name);
  }

  /** Record this week's totals and return the very same five areas for the Map's rows and next suggestion. */
  snapshot(week: string, folders: FolderMatch = this.folders.match()): Map<string, AreaState[]> {
    const projects = this.projects.list?.() ?? [];
    const areaOf = projectAreas(projects);
    const checks = new Map<string, CheckRow[]>();
    for (const row of this.store.checks()) {
      const rows = checks.get(row.project) ?? [];
      rows.push(row);
      checks.set(row.project, rows);
    }
    const snoozes = this.store.allSnoozes();
    const states = new Map<string, AreaState[]>();
    const counts = new Map<string, number>();
    for (const p of projects) {
      if (!this.inScope(p, areaOf(p.name))) continue;
      const areas = this.areaStates(p.name, checks.get(p.name) ?? [], snoozes.get(p.name), folders);
      states.set(p.name, areas);
      for (const a of areas) counts.set(`${a.area}\n${a.status}`, (counts.get(`${a.area}\n${a.status}`) ?? 0) + 1);
    }
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM map_snapshots WHERE week = ?').run(week);
      const put = this.db.prepare('INSERT INTO map_snapshots(week, area, status, count) VALUES (?, ?, ?, ?)');
      for (const [k, n] of counts) { const [area, status] = k.split('\n'); put.run(week, area, status, n); }
    })();
    return states;
  }

  /** The recorded weeks, newest `weeks` of them, oldest first. */
  history(weeks: number): { week: string; area: CheckArea; status: ShownStatus; count: number }[] {
    const kept = (this.db.prepare('SELECT DISTINCT week FROM map_snapshots ORDER BY week DESC LIMIT ?').all(weeks) as { week: string }[]).map((r) => r.week);
    if (kept.length === 0) return [];
    return this.db.prepare(`SELECT week, area, status, count FROM map_snapshots WHERE week >= ? ORDER BY week, area, status`).all(kept.at(-1)!) as
      { week: string; area: CheckArea; status: ShownStatus; count: number }[];
  }
}
