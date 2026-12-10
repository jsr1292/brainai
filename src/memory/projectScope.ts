/** Which project names a search over a project's tree may return. Pure: no database. */
import { ancestorsOf, relation } from '../projects/tree.js';

/** `exact`: whole names; `prefix`: names starting with it (always `<project>/`, so `a-old` is never inside `a`). */
export interface ProjectScope { exact: string[]; prefix: string | null }

/** `exact` is the project plus, when asked, its ancestors (nearest first); `prefix` is `project/` when descendants are asked. */
export function scopeFor(project: string, opts: { ancestors: boolean; descendants: boolean }): ProjectScope {
  return { exact: [project, ...(opts.ancestors ? ancestorsOf(project) : [])], prefix: opts.descendants ? `${project}/` : null };
}

export function inScope(scope: ProjectScope, name: string | null): boolean {
  if (name === null) return false;
  return scope.exact.includes(name) || (scope.prefix !== null && name.startsWith(scope.prefix));
}

export type RecallLevel = 'this' | 'inherited' | 'sub';

/** What a result's project is to the project asked about: own, inherited from an ancestor, or from a sub-project. Null outside the tree. */
export function levelOf(project: string, name: string | null): RecallLevel | null {
  if (name === null) return null;
  const r = relation(project, name);
  return r === 'self' ? 'this' : r === 'ancestor' ? 'inherited' : r === 'descendant' ? 'sub' : null;
}

/** How far `name` is from `project`: 0 itself, 1 its parent, 2 its grandparent, -1 a sub-project; null outside the tree. */
export function distanceOf(project: string, name: string | null): number | null {
  if (name === null) return null;
  const r = relation(project, name);
  return r === 'self' ? 0 : r === 'ancestor' ? ancestorsOf(project).indexOf(name) + 1 : r === 'descendant' ? -1 : null;
}
