import { coachingOn } from '../learning/coaching.js';
import { coachingOffView } from './coachingOff.js';
/** GET /map: every project against the five areas (spec 2026-11-11), owner only; viewing it records this week's counts. */
import { Router } from 'express';
import { nextAreaOf } from '../learning/service.js';
import { CHECK_AREAS, type CheckArea } from '../learning/types.js';
import { weekOf } from '../memory/digest.js';
import type { AppDeps } from './app.js';
import { requireOwner } from './authRoutes.js';
import { page } from './html.js';
import { t } from '../i18n/index.js';
import { isLifeArea, type ProjectCard } from '../projects/service.js';
import { mapView, type MapRow, type MapView } from './mapViews.js';

/** Weeks of history the Map shows. */
export const MAP_WEEKS = 8;

export function mapRoutes(d: AppDeps): Router {
  const router = Router();
  const owner = requireOwner(d.sessions);
  router.get('/map', owner, (_req, res) => {
    if (!coachingOn(d.store)) return void res.type('html').send(page(t('map.title'), coachingOffView(), { nav: true, tab: 'projects', back: { href: '/', labelKey: 'shell.nav.projects' } }));
    const now = d.now();
    // One read of the Mac's folder report for the whole page, not one per project.
    const folders = d.folders.match();
    const snapshot = d.learning.snapshot(weekOf(now).monday, folders);
    const home = d.projects.home(now, { folders });
    const sections = home.sections
      .map((s) => {
        const row = (c: ProjectCard): MapRow[] => {
          const areas = snapshot.get(c.project.name);
          return areas ? [{ name: c.project.name, areas, next: c.next }] : [];
        };
        // A sub-project is not a tile of its own (Home.subs): it sits on the Map right after its root, and under a root that is
        // finished or an idea too. A sub-project of an unpinned Personal root is an area of life, like its root: not on the Map.
        const kids = (c: ProjectCard): ProjectCard[] => (home.subs[c.project.name] ?? []).filter((k) => !isLifeArea(k.project, s.area));
        const shown = [...s.live, ...s.quiet, ...s.parked];
        const others = [...s.ideas, ...s.done];
        return { area: s.area, rows: [...shown.flatMap((c) => [c, ...kids(c)]), ...others.flatMap(kids)].flatMap(row) };
      })
      .filter((s) => s.rows.length > 0);
    // The next thing to learn: the earliest area in learning order that any project has waiting, on the first such project.
    let learnNext: MapView['learnNext'] = null;
    const nexts = sections.flatMap((s) => s.rows).map((r) => ({ project: r.name, area: nextAreaOf(r.areas) }))
      .filter((x): x is { project: string; area: CheckArea } => x.area !== null);
    for (const area of CHECK_AREAS) { const hit = nexts.find((x) => x.area === area); if (hit) { learnNext = hit; break; } }
    const view: MapView = { sections, total: sections.reduce((n, s) => n + s.rows.length, 0), learnNext, history: d.learning.history(MAP_WEEKS), now };
    res.type('html').send(page(t('map.title'), mapView(view), { nav: true, tab: 'projects', back: { href: '/', labelKey: 'shell.nav.projects' } }));
  });
  return router;
}
