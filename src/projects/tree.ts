/** Project names are paths of 1 to MAX_DEPTH segments joined by "/": `conciliaciones/grupo-x/sucursal-1`. Pure helpers, no database. */
export const MAX_DEPTH = 3;
export const SEGMENT_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function isProjectPath(name: string): boolean {
  const parts = name.split('/');
  return parts.length <= MAX_DEPTH && parts.every((s) => SEGMENT_RE.test(s));
}

export const segments = (name: string): string[] => name.split('/');
export const depth = (name: string): number => segments(name).length;

export function parentOf(name: string): string | null {
  const i = name.lastIndexOf('/');
  return i < 0 ? null : name.slice(0, i);
}

export const rootOf = (name: string): string => segments(name)[0];
export const lastSegment = (name: string): string => segments(name).at(-1) as string;

/** Nearest first: ancestorsOf('a/b/c') is ['a/b', 'a']. */
export function ancestorsOf(name: string): string[] {
  const out: string[] = [];
  for (let p = parentOf(name); p !== null; p = parentOf(p)) out.push(p);
  return out;
}

/** What `to` is, seen from `from`. A sibling shares a parent, so two roots are 'other'. */
export function relation(from: string, to: string): 'self' | 'ancestor' | 'descendant' | 'sibling' | 'other' {
  if (from === to) return 'self';
  if (to.startsWith(`${from}/`)) return 'descendant';
  if (from.startsWith(`${to}/`)) return 'ancestor';
  const parent = parentOf(from);
  if (parent !== null && parent === parentOf(to)) return 'sibling';
  return 'other';
}

export const inSameTree = (a: string, b: string): boolean => rootOf(a) === rootOf(b);

/** Compares two project names segment by segment, so a parent comes right before its children and no tree is split by a look-alike (`a-b` sorts after `a/b`). */
export function compareAsTree(a: string, b: string): number {
  const x = segments(a), y = segments(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
}

/** The names with each parent before its children and children alphabetical. A child whose parent is not in the list still sorts into its tree. */
export const sortAsTree = (names: string[]): string[] => [...names].sort(compareAsTree);

/**
 * Items grouped by tree, each tree kept at the place of its first item and ordered as a tree inside (parent first, children
 * alphabetical). For listings already in a meaningful order (newest first): trees stay in that order, never split.
 */
export function groupAsTrees<T>(items: T[], nameOf: (item: T) => string): T[] {
  const trees = new Map<string, T[]>();
  for (const it of items) {
    const root = rootOf(nameOf(it));
    const g = trees.get(root);
    if (g) g.push(it); else trees.set(root, [it]);
  }
  return [...trees.values()].flatMap((g) => g.sort((a, b) => compareAsTree(nameOf(a), nameOf(b))));
}

/** Levenshtein distance: the fewest single-character edits that turn `a` into `b`. */
export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length]!;
}
