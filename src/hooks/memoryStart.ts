// Claude Code SessionStart hook: tells a new session to load the owner's profile and the briefing for the project
// it was opened in. Installed as ~/.claude/hooks/memory-start.mjs (scripts/install-claude-code-hooks.sh); it must
// only import Node built-ins, because it runs on its own outside this repo.
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request as httpRequest, type RequestOptions } from 'node:http';
import type { LookupFunction } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** A checkout kept inside a project's .worktrees or .claude/worktrees folder belongs to that project. */
const WORKTREE_FOLDER = /^(.+?)\/(?:\.worktrees|\.claude\/worktrees)\/[^/]+(?:\/|$)/;

/**
 * The shared-memory project name for a folder: its git repository's folder name, else its own; none at home or root.
 * `gitTop` is the main checkout of the repository (repoRoot), so a worktree is named after its project, not its branch.
 */
export function projectNameFor(cwd: string, gitTop: string | null, home: string): string | null {
  let dir = resolve(gitTop ?? cwd);
  const nested = WORKTREE_FOLDER.exec(dir);
  if (nested) dir = nested[1]!;
  if (dir === resolve(home) || dir === '/') return null;
  // macOS hands back accented names decomposed ("i" + combining accent): drop the accent marks, not the letters.
  const name = basename(dir).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return name === '' ? null : name;
}

/** What the session is told, as context the model sees but the owner does not. */
export function startContext(source: string, project: string | null): string {
  const again = source === 'compact'
    ? 'The conversation was just compacted. If the owner\'s profile or the project briefing is no longer in your context, load it again: '
    : 'Shared memory: before your first reply, ';
  const brief = project === null
    ? 'call the memory tool load_profile.'
    : `call the memory tools load_profile and project_brief with project "${project}" (this session is in the folder ${project}). If project_brief finds no such project, use the closest name it suggests when that is clearly the same project; otherwise carry on without a briefing. Save this session's memories under project "${project}" (or the name the briefing used).`;
  return `${again}${brief} If the memory tools are missing or fail, tell the owner right away.`;
}

/**
 * The folder of the repository's main checkout: in a linked worktree, show-toplevel is the worktree's own folder, so
 * the main one is found from the shared .git folder. Null outside a repository.
 */
export function repoRoot(cwd: string): string | null {
  const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let top: string;
  try {
    top = git('rev-parse', '--show-toplevel');
  } catch {
    return null;
  }
  if (top === '') return null;
  try {
    const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
    // A submodule's or a bare repository's shared folder is not "<checkout>/.git": keep the checkout itself.
    return basename(common) === '.git' ? dirname(common) : top;
  } catch {
    return top;
  }
}

/** repoRoot without blocking: each git call gets what is left of the deadline (epoch ms); out of time means no answer. */
export async function repoRootAsync(cwd: string, deadline: number): Promise<string | null> {
  const git = (...args: string[]) => new Promise<string>((ok, no) => {
    const left = deadline - Date.now();
    if (left <= 0) return no(new Error('out of time'));
    execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: left }, (err, out) => (err ? no(err) : ok(out.trim())));
  });
  let top: string;
  try {
    top = await git('rev-parse', '--show-toplevel');
  } catch {
    return null;
  }
  if (top === '') return null;
  try {
    const common = await git('rev-parse', '--path-format=absolute', '--git-common-dir');
    return basename(common) === '.git' ? dirname(common) : top;
  } catch {
    return top;
  }
}

/** How long the hook waits for BrainAI to answer: the whole hook has to finish within about 2 s. */
const PROBE_MS = 1500;

/** The host names that mean this computer, as URL.hostname gives them. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The address of the `brainai` HTTP server in Claude Code's user config ($CLAUDE_CONFIG_DIR/.claude.json when that is an
 * absolute folder, else ~/.claude.json; the same rule as src/desktop/configDirs.ts, repeated here because this file
 * runs alone). Only an address on this computer counts (http to localhost, 127.0.0.1 or ::1): the race this check is
 * for is the app's server starting after the session, and the hook never calls out of this computer. The address comes
 * back without a user name, password, query or fragment, so none of them is sent or shown. Null otherwise, or when
 * there is no such entry or the file cannot be read.
 */
export function brainaiUrl(env: Record<string, string | undefined>, home: string): string | null {
  try {
    const dir = env.CLAUDE_CONFIG_DIR;
    const file = dir && isAbsolute(dir) ? join(dir, '.claude.json') : join(home, '.claude.json');
    const entry = (JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as { mcpServers?: Record<string, { type?: unknown; url?: unknown }> }).mcpServers?.brainai;
    if (!entry || typeof entry.url !== 'string' || (entry.type !== undefined && entry.type !== 'http')) return null;
    const url = new URL(entry.url);
    return url.protocol === 'http:' && LOOPBACK.has(url.hostname) ? `${url.origin}${url.pathname}` : null;
  } catch {
    return null;
  }
}

/** `localhost` is this computer whatever the hosts file or resolver says: no name lookup, both loopback addresses. */
const loopbackLookup = ((_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
  if (options?.all) callback(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]);
  else callback(null, '127.0.0.1', 4);
}) as unknown as LookupFunction;

/**
 * One POST to the address: any HTTP status at all means up (true); a connection error or no answer in time means down.
 * It connects straight to this computer: `agent: false` keeps a proxy from the environment (NODE_USE_ENV_PROXY with
 * HTTP_PROXY) out of it, and `localhost` is never looked up.
 */
export function probeBrainai(url: string, timeoutMs: number = PROBE_MS): Promise<boolean> {
  return new Promise((done) => {
    let finished = false;
    const finish = (up: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req?.destroy();
      done(up);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    let req: ReturnType<typeof httpRequest> | undefined;
    try {
      req = httpRequest(url, { method: 'POST', headers: { 'content-length': '0' }, agent: false, lookup: loopbackLookup, autoSelectFamily: true } as RequestOptions, (res) => { res.resume(); finish(true); });
      req.on('error', () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
  });
}

/** What the session is told when BrainAI did not answer. */
export function downNote(url: string): string {
  return `BrainAI did not answer at ${url} when this session started (it may still be starting). Tell the owner before anything else: BrainAI isn't running yet; once it is, run /mcp, choose brainai and pick Reconnect.`;
}

export const DOWN_MESSAGE = 'BrainAI isn\'t answering yet. When it\'s running, type /mcp, choose brainai and pick Reconnect.';

async function main(): Promise<string> {
  const deadline = Date.now() + PROBE_MS;
  let input: { cwd?: string; source?: string } = {};
  try { input = JSON.parse(readFileSync(0, 'utf8')) as typeof input; } catch { /* run with defaults */ }
  const cwd = input.cwd ?? process.cwd();
  const url = brainaiUrl(process.env, homedir());
  // The probe and git run side by side under one deadline, so the whole hook stays within about 2 s; a git that
  // runs out of time just means no project name.
  const [up, top] = await Promise.all([url === null ? true : probeBrainai(url, Math.max(1, deadline - Date.now())), repoRootAsync(cwd, deadline)]);
  let context = startContext(input.source ?? 'startup', projectNameFor(cwd, top, homedir()));
  const out: Record<string, unknown> = {};
  if (url !== null && !up) {
    context += ` ${downNote(url)}`;
    out.systemMessage = DOWN_MESSAGE;
  }
  return JSON.stringify({ ...out, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Exit once written, so nothing left open (a git that ran out of time) keeps the process alive.
  const plain = () => JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: startContext('startup', null) } });
  main().catch(plain).then((json) => process.stdout.write(json, () => process.exit(0)));
}
