/**
 * What needs doing across all projects, for an upkeep run (tidy_session without a project). Read only and worked out
 * when asked: never on a timer or a page load. Ids, names and titles only; the assistant reads the facts it needs.
 */
import type { Clock } from '../clock.js';
import { textAfter } from '../pages/freshness.js';
import type { PageService } from '../pages/service.js';
import type { ProjectStore } from '../projects/store.js';
import type { MemoryService } from './service.js';
import type { MemoryStore } from './store.js';
import { replaceableKind } from './supersessions.js';
import { MAX_PENDING_TIDY, type TidyService } from './tidyService.js';
import type { HistoryEntry, Memory } from './types.js';

export const MAX_PAGES = 10;
/**
 * An edit of Key decisions marks the page as caught up, so the assistant must see every newer decision: a page with more
 * than this shows only how many, and waits for the owner.
 */
export const MAX_DECISION_IDS = 150;
/** Over all pages, so the list stays readable in one reply: a page whose decisions no longer fit shows only how many. */
export const MAX_LISTED_IDS = 400;
export const MAX_STATUS_PROJECTS = 15;
export const MAX_STATUS_IDS = 20;
export const MAX_MISSING_KEYS = 60;
export const MAX_GROUP_PROJECTS = 10;
/** A status lags at this many newer decisions, or at one when it is older than STATUS_OLD_DAYS. */
const STATUS_NEWER = 3;
const STATUS_OLD_DAYS = 14;

export interface UpkeepPage {
  id: string; title: string; project: string | null; version: number; caught_up: string; count: number;
  decisions: string[]; more?: number; linked: { id: string; why: 'changed' | 'replaced' | 'removed'; replaced_by?: string }[];
}
export interface UpkeepStatus { id: string; project: string; updatedAt: string; count: number; decisions: string[] }
export interface UpkeepList {
  pages: { items: UpkeepPage[]; total: number };
  statuses: { items: UpkeepStatus[]; total: number };
  missing_keys: { ids: string[]; total: number };
  groups: { items: { project: string; groups: number }[]; total: number };
  waiting: { count: number; limit: number };
  /** Given back for the next part, when any of the lists goes on. */
  cursor?: string;
}

const slice = <T>(all: T[], part: number, size: number): T[] => all.slice(part * size, (part + 1) * size);

export class Upkeep {
  constructor(private d: { store: MemoryStore; service: MemoryService; pages: PageService; registry: ProjectStore; tidy: TidyService; now: Clock }) {}

  /** One part of the list, from 0. Work that was looked at and left as it is stays listed, so it must not hide the rest. */
  list(part = 0): UpkeepList {
    const { service, registry, tidy } = this.d;
    // Projects with facts, under their real names, the archived ones left out.
    const projects = [...new Set(service.listProjects({ withoutProfile: true }).map((p) => service.projectNamed(p.project)))]
      .filter((p) => !this.archived(p));
    const groups = projects.map((project) => ({ project, groups: tidy.groupCount(project) })).filter((g) => g.groups > 0)
      .sort((a, b) => b.groups - a.groups || a.project.localeCompare(b.project));
    const pages = this.pages(part);
    const statuses = this.statuses(projects.filter((p) => (registry.get(p)?.state ?? 'open') === 'open'), part);
    const missing = this.missingKeys(part);
    const goesOn = [[pages.total, MAX_PAGES], [statuses.total, MAX_STATUS_PROJECTS], [missing.total, MAX_MISSING_KEYS], [groups.length, MAX_GROUP_PROJECTS]]
      .some(([total, size]) => total! > (part + 1) * size!);
    return {
      pages, statuses, missing_keys: missing,
      groups: { items: slice(groups, part, MAX_GROUP_PROJECTS), total: groups.length },
      waiting: { count: tidy.pendingCount(), limit: MAX_PENDING_TIDY },
      ...(goesOn ? { cursor: String(part + 1) } : {}),
    };
  }

  private archived(project: string): boolean {
    return this.d.registry.get(this.d.service.projectNamed(project))?.state === 'archived';
  }

  /** The pages the freshness rule flags, worst first. */
  private pages(part: number): UpkeepList['pages'] {
    const headers = this.d.pages.headers();
    const flags = this.d.pages.freshness.forPages(headers, { canRead: (m: Memory) => m.kind !== 'profile' });
    const flagged = headers.flatMap((p) => { const f = flags.get(p.id); return f ? [{ p, f, count: f.decisions.length + f.linked.length }] : []; })
      .sort((a, b) => b.count - a.count || a.f.since.localeCompare(b.f.since) || a.p.id.localeCompare(b.p.id));
    let room = MAX_LISTED_IDS;
    return {
      total: flagged.length,
      items: slice(flagged, part, MAX_PAGES).map(({ p, f, count }) => {
        // All of a page's ids or none: with a part of them the page could not be brought up to date anyway.
        const decisions = f.decisions.length <= Math.min(room, MAX_DECISION_IDS) ? f.decisions : [];
        room -= decisions.length;
        const more = f.decisions.length - decisions.length;
        return {
          id: p.id, title: p.title, project: f.project, version: p.version, caught_up: p.caughtUp.at, count,
          decisions: decisions.map((d) => d.id), ...(more > 0 ? { more } : {}),
          linked: f.linked.map((l) => ({ id: l.id, why: l.why, ...(l.replacedBy ? { replaced_by: l.replacedBy } : {}) })),
        };
      }),
    };
  }

  /** Open projects whose latest status is older than their decisions, worst first. */
  private statuses(projects: string[], part: number): UpkeepList['statuses'] {
    const { store, service } = this.d;
    const aliases = service.aliases();
    const old = new Date(this.d.now().getTime() - STATUS_OLD_DAYS * 86_400_000).toISOString();
    const out: UpkeepStatus[] = [];
    for (const project of projects) {
      const status = service.statusesOf(project)[0];
      if (!status) continue;
      const since = status.updatedAt;
      const names = [project, ...aliases.filter((a) => a.project === project).map((a) => a.alias)];
      // A decision that only points to a page is not news for the status.
      const decisions = store.decisionsTouchedAfter(names, since).filter((m) => replaceableKind(m) === 'decision' && !m.content.startsWith('Page:'));
      const history = new Map<string, HistoryEntry[]>();
      for (const h of store.historyAfter(decisions.map((m) => m.id), since)) history.set(h.memoryId, [...(history.get(h.memoryId) ?? []), h]);
      const newer = decisions.flatMap((m) => { const after = textAfter(m, history.get(m.id), since); return after ? [{ id: m.id, at: after.at }] : []; })
        .sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
      if (newer.length >= STATUS_NEWER || (newer.length > 0 && since < old)) {
        out.push({ id: status.id, project, updatedAt: since, count: newer.length, decisions: newer.slice(0, MAX_STATUS_IDS).map((n) => n.id) });
      }
    }
    out.sort((a, b) => b.count - a.count || a.updatedAt.localeCompare(b.updatedAt) || a.project.localeCompare(b.project));
    return { items: slice(out, part, MAX_STATUS_PROJECTS), total: out.length };
  }

  /** Current decisions and statuses without search words, newest first. */
  private missingKeys(part: number): UpkeepList['missing_keys'] {
    const without = this.d.store.list({})
      .filter((m) => m.keys === '' && replaceableKind(m) !== null && (m.project === null || !this.archived(m.project)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    return { ids: slice(without, part, MAX_MISSING_KEYS).map((m) => m.id), total: without.length };
  }
}
