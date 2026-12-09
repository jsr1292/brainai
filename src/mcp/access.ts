/** The one access check. Pure: no database, and aliases are never followed (a grant names real project names). */

/**
 * Whether a connection with these grants may read `project`. No grant list (full access): always. Otherwise the project
 * must be a granted name or a descendant of one: a grant never covers ancestors, siblings or look-alikes (`a-old` is not
 * inside `a`). Callers pass the canonical project name.
 */
export function canRead(readable: readonly string[] | undefined, project: string | null): boolean {
  if (readable === undefined) return true;
  if (project === null) return false;
  return readable.some((g) => project === g || project.startsWith(`${g}/`));
}
