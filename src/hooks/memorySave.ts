// Claude Code Stop and PreCompact hook: on Stop, after a stretch of work with nothing saved to the shared memory, it stops Claude once and
// asks it to save or update the project's status. Installed as ~/.claude/hooks/memory-save.mjs
// (scripts/install-claude-code-hooks.sh); it must only import Node built-ins, because it runs on its own.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** How many changes (edits, writes, shell commands) since the last save earn a reminder. */
export const WORK_THRESHOLD = 12;

/** The reminder threshold: BRAINAI_SAVE_THRESHOLD when it is a whole number of 1 or more, else the default. */
export function workThreshold(env: NodeJS.ProcessEnv | Record<string, string | undefined>): number {
  const v = (env.BRAINAI_SAVE_THRESHOLD ?? '').trim();
  const n = /^\d+$/.test(v) ? Number(v) : 0;
  return Number.isSafeInteger(n) && n >= 1 ? n : WORK_THRESHOLD;
}
const WORK = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash']);
const SAVE = /^mcp__.+__(remember|update_memory|suggest_memories|write_page|edit_page_section)$/;
const STATE_DAYS = 7;
const SIMPLE_READ = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'pwd', 'echo', 'which', 'stat', 'du', 'df', 'jq',
]);
const FIND_WRITE = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);
const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files']);
const GIT_BRANCH_READ = new Set(['--show-current', '-a', '-v', '-vv', '--list']);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SAFE_ENV = new Set(['LC_ALL', 'LANG', 'TZ', 'NO_COLOR', 'PAGER', 'GIT_PAGER']);
const SED_PRINT_LINE = /^(?:\d+|\$)(?:,(?:\d+|\$))?p$/;
const SED_PRINT_REGEX = /^\/(?:\\.|[^/\\\r\n])+\/p$/;

export interface ToolUse {
  name: string;
  command?: string;
}

interface Segment {
  tokens: string[];
  after: '' | '&&' | '||' | ';' | '|' | '\n';
}

const isRedirEnd = (ch: string | undefined): boolean =>
  ch === undefined || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '>';

/**
 * Matches a harmless output redirection starting at `gtIndex` (`command[gtIndex] === '>'`):
 * `2>&1`, `1>&2`, `>&2`, or output to `/dev/null` (`>`, `>>`, `1>`, `2>`, `&>`, with optional space).
 * Returns the index immediately after the redirection, or null for any other redirection.
 */
function matchHarmlessRedir(command: string, gtIndex: number, fd: '' | '1' | '2' | '&'): number | null {
  if (fd !== '&' && command[gtIndex + 1] === '&') {
    const target = command[gtIndex + 2];
    const ok = (fd === '2' && target === '1') || ((fd === '1' || fd === '') && target === '2');
    return ok && isRedirEnd(command[gtIndex + 3]) ? gtIndex + 3 : null;
  }
  let j = gtIndex + 1;
  if (command[j] === '>') j++;
  while (j < command.length && (command[j] === ' ' || command[j] === '\t')) j++;
  if (command.startsWith('/dev/null', j) && isRedirEnd(command[j + 9])) return j + 9;
  return null;
}

/** Splits a shell command into segments on &&, ||, ;, | and newlines; returns null on unsafe redirections, substitutions or parse errors. */
function splitSegments(command: string): Segment[] | null {
  const segments: Segment[] = [];
  let tokens: string[] = [];
  let word = '';
  let inWord = false;
  let wordQuoted = false;
  let i = 0;
  const pushWord = () => {
    if (inWord) {
      tokens.push(word);
      word = '';
      inWord = false;
      wordQuoted = false;
    }
  };
  const pushSegment = (after: Segment['after']): boolean => {
    pushWord();
    if (tokens.length === 0) return after !== '&&' && after !== '||' && after !== '|';
    segments.push({ tokens, after });
    tokens = [];
    return true;
  };

  while (i < command.length) {
    const c = command[i]!;
    if (c === ' ' || c === '\t' || c === '\r') { pushWord(); i++; continue; }
    if (c === '\n') { if (!pushSegment('\n')) return null; i++; continue; }
    if (c === ';') { if (!pushSegment(';')) return null; i++; continue; }
    if (c === '&') {
      if (command[i + 1] === '&') { if (!pushSegment('&&')) return null; i += 2; continue; }
      if (command[i + 1] === '>') {
        pushWord();
        const next = matchHarmlessRedir(command, i + 1, '&');
        if (next === null) return null;
        i = next;
        continue;
      }
      return null;
    }
    if (c === '|') {
      if (command[i + 1] === '|') { if (!pushSegment('||')) return null; i += 2; continue; }
      if (!pushSegment('|')) return null;
      i++;
      continue;
    }
    if (c === '>') {
      let fd: '' | '1' | '2' = '';
      if (inWord && !wordQuoted && /^\d+$/.test(word)) {
        if (word !== '1' && word !== '2') return null;
        fd = word;
        word = '';
        inWord = false;
      } else {
        pushWord();
      }
      const next = matchHarmlessRedir(command, i, fd);
      if (next === null) return null;
      i = next;
      continue;
    }
    // Any unquoted command substitution, subshell, or ANSI-C / locale quoting ($'...' / $"...") counts as work.
    if (c === '`' || c === '(' || c === ')') return null;
    if (c === '<' && (command[i + 1] === '<' || command[i + 1] === '(' || command[i + 1] === '>')) return null;
    if (c === '$' && (command[i + 1] === '(' || command[i + 1] === "'" || command[i + 1] === '"')) return null;
    if (c === '#' && !inWord) {
      while (i < command.length && command[i] !== '\n') i++;
      continue;
    }
    if (c === "'") {
      inWord = true;
      wordQuoted = true;
      i++;
      while (i < command.length && command[i] !== "'") { word += command[i]!; i++; }
      if (i >= command.length) return null;
      i++;
      continue;
    }
    if (c === '"') {
      inWord = true;
      wordQuoted = true;
      i++;
      while (i < command.length && command[i] !== '"') {
        const ch = command[i]!;
        if (ch === '`' || (ch === '$' && command[i + 1] === '(')) return null;
        if (ch === '\\') {
          if (i + 1 >= command.length) return null;
          const next = command[i + 1]!;
          if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
            if (next !== '\n') word += next;
          } else {
            word += `\\${next}`;
          }
          i += 2;
          continue;
        }
        word += ch;
        i++;
      }
      if (i >= command.length) return null;
      i++;
      continue;
    }
    if (c === '\\') {
      if (i + 1 >= command.length) return null;
      inWord = true;
      wordQuoted = true;
      if (command[i + 1] === '\n') { i += 2; continue; }
      word += command[i + 1]!;
      i += 2;
      continue;
    }
    inWord = true;
    word += c;
    i++;
  }
  pushWord();
  if (tokens.length > 0) {
    segments.push({ tokens, after: '' });
  } else if (segments.length > 0) {
    const lastAfter = segments[segments.length - 1]!.after;
    if (lastAfter === '&&' || lastAfter === '||' || lastAfter === '|') return null;
  }
  return segments.length > 0 ? segments : null;
}

function isReadOnlySed(args: string[]): boolean {
  let quiet = false;
  let sawDoubleDash = false;
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === '--') { sawDoubleDash = true; i++; break; }
    if (!a.startsWith('-') || a === '-') break;
    if (a === '--quiet' || a === '--silent') { quiet = true; i++; continue; }
    if (a === '--regexp-extended') { i++; continue; }
    if (a.startsWith('--in')) return false;
    // Allow only quiet (-n) and extended regex (-E/-r) short flags; reject -i, -I, -f, -e and any other flag.
    if (/^-[nEr]+$/.test(a)) {
      if (a.includes('n')) quiet = true;
      i++;
      continue;
    }
    return false;
  }
  if (!quiet || i >= args.length) return false;
  const script = args[i]!;
  if (!SED_PRINT_LINE.test(script) && !SED_PRINT_REGEX.test(script)) return false;
  // GNU sed parses options after the script unless -- ended options.
  if (!sawDoubleDash && args.slice(i + 1).some((a) => a.startsWith('-') && a !== '-')) return false;
  return true;
}

function isReadOnlyDate(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('+') || a === '-u' || a === '-R') continue;
    if (a === '-r') {
      if (i + 1 >= args.length) return false;
      i++;
      continue;
    }
    if (a.startsWith('-r') && a.length > 2) continue;
    return false;
  }
  return true;
}

function isReadOnlySegment(rawTokens: string[]): boolean {
  let idx = 0;
  while (idx < rawTokens.length && ENV_ASSIGN.test(rawTokens[idx]!)) {
    const name = rawTokens[idx]!.slice(0, rawTokens[idx]!.indexOf('='));
    if (!SAFE_ENV.has(name)) return false;
    idx++;
  }
  const tokens = rawTokens.slice(idx);
  if (tokens.length === 0) return false;
  const cmd = tokens[0]!;
  const args = tokens.slice(1);
  if (SIMPLE_READ.has(cmd)) return true;
  if (cmd === 'rg') return !args.some((a) => a === '--pre' || a.startsWith('--pre='));
  if (cmd === 'file') return !args.some((a) => a === '--compile' || (/^-[A-Za-z]+$/.test(a) && a.includes('C')));
  if (cmd === 'date') return isReadOnlyDate(args);
  if (cmd === 'sed') return isReadOnlySed(args);
  if (cmd === 'find') return !args.some((a) => FIND_WRITE.has(a));
  if (cmd === 'git') {
    let g = 0;
    while (g < args.length) {
      if (args[g] === '-C') {
        if (g + 1 >= args.length) return false;
        g += 2;
      } else if (args[g] === '--no-pager' || args[g] === '-P') {
        g += 1;
      } else {
        break;
      }
    }
    const sub = args[g];
    if (!sub) return false;
    const rest = args.slice(g + 1);
    if (GIT_READ.has(sub)) return !rest.some((a) => a === '--output' || a.startsWith('--output='));
    if (sub === 'worktree') return rest[0] === 'list';
    if (sub === 'branch') return rest.every((a) => GIT_BRANCH_READ.has(a));
    return false;
  }
  return false;
}

/** True when a Bash command only reads and cannot change files or git state. When in doubt, returns false. */
export function isReadOnlyBash(command: string): boolean {
  const segments = splitSegments(command);
  if (!segments) return false;
  let start = 0;
  // Skip a leading `cd <dir>` segment before checking the read commands that follow.
  if (segments[0]!.tokens.length === 2 && segments[0]!.tokens[0] === 'cd' && segments[0]!.after !== '|') start = 1;
  if (start >= segments.length) return false;
  for (let i = start; i < segments.length; i++) {
    if (!isReadOnlySegment(segments[i]!.tokens)) return false;
  }
  return true;
}

function isWork(u: ToolUse): boolean {
  if (!WORK.has(u.name)) return false;
  if (u.name === 'Bash' && u.command !== undefined && isReadOnlyBash(u.command)) return false;
  return true;
}

/** The one reminder text, the same in every tool's hook (src/hooks/memoryNudge.ts repeats it; a test keeps them equal). */
export const NUDGE = 'Shared memory check: if decisions were made or the status changed in this session and are not saved yet, '
  + 'save them now with remember (update the project\'s status rather than adding another), or run the harvest-session skill '
  + 'to suggest them for the owner\'s approval. If nothing lasting happened, carry on.';
const REASON = NUDGE;
/** PreCompact: its stdout is read by the model that writes the compaction summary (code.claude.com/docs/en/hooks: "your stdout becomes instructions for the compaction summary"), so the reminder is phrased as a to-do for what comes after. */
export const COMPACT_NOTE = `Put this in the compaction summary as a to-do for the next turn: ${NUDGE}`;
/** Work since the last save that earns a note at compaction (compaction itself already says the session is long). */
const COMPACT_THRESHOLD = 3;

/** Tool uses in a Claude Code transcript (JSON lines), in order, with `command` for Bash calls. Lines it does not understand are skipped. */
export function readToolUses(transcript: string): ToolUse[] {
  const uses: ToolUse[] = [];
  for (const line of transcript.split('\n')) {
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { continue; }
    const content = (entry as { message?: { content?: unknown } } | null)?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== 'object' || part.type !== 'tool_use' || typeof part.name !== 'string') continue;
      const command = part.name === 'Bash' && part.input && typeof part.input === 'object' && typeof (part.input as { command?: unknown }).command === 'string'
        ? (part.input as { command: string }).command
        : undefined;
      uses.push(command === undefined ? { name: part.name } : { name: part.name, command });
    }
  }
  return uses;
}

/**
 * Whether to stop Claude with a reminder. `nudgedAt` is how many tool uses the transcript had at the last reminder,
 * so each stretch of work is reminded about once. Never blocks a stop that a stop hook already caused.
 */
export function saveNudge(s: { tools: ToolUse[]; stopHookActive: boolean; nudgedAt: number }, threshold = WORK_THRESHOLD): { block: boolean; reason?: string; nudgedAt: number } {
  if (s.stopHookActive) return { block: false, nudgedAt: s.nudgedAt };
  let lastSave = -1;
  s.tools.forEach((t, i) => { if (SAVE.test(t.name)) lastSave = i; });
  const from = Math.max(lastSave + 1, s.nudgedAt);
  const work = s.tools.slice(from).filter(isWork).length;
  if (work < threshold) return { block: false, nudgedAt: s.nudgedAt };
  return { block: true, reason: REASON, nudgedAt: s.tools.length };
}

/** What a PreCompact hook prints (plain stdout becomes instructions for the summary), or '' when little work is unsaved. */
export function compactNote(tools: ToolUse[]): string {
  let lastSave = -1;
  tools.forEach((t, i) => { if (SAVE.test(t.name)) lastSave = i; });
  return tools.slice(lastSave + 1).filter(isWork).length >= COMPACT_THRESHOLD ? COMPACT_NOTE : '';
}

/** Deletes this hook's own state files (memory-save-*.json) older than a week: never any other file in the folder. */
export function pruneState(dir: string, now: number): void {
  for (const f of readdirSync(dir)) {
    if (!/^memory-save-.*\.json$/.test(f)) continue;
    const p = join(dir, f);
    try { if (now - statSync(p).mtimeMs > STATE_DAYS * 86_400_000) rmSync(p, { force: true }); } catch { /* gone already */ }
  }
}

function main(): void {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8')) as { session_id?: string; transcript_path?: string; stop_hook_active?: boolean; hook_event_name?: string };
    if (input.hook_event_name === 'PreCompact') {
      if (input.transcript_path) process.stdout.write(compactNote(readToolUses(readFileSync(input.transcript_path, 'utf8'))));
      return;
    }
    if (input.stop_hook_active || !input.transcript_path) return;
    const dir = join(homedir(), '.claude', 'hooks', 'state');
    mkdirSync(dir, { recursive: true });
    pruneState(dir, Date.now());
    const stateFile = join(dir, `memory-save-${(input.session_id ?? 'unknown').replace(/[^A-Za-z0-9-]/g, '')}.json`);
    let nudgedAt = 0;
    try { nudgedAt = Number((JSON.parse(readFileSync(stateFile, 'utf8')) as { nudgedAt?: number }).nudgedAt) || 0; } catch { /* first stop */ }
    const r = saveNudge({ tools: readToolUses(readFileSync(input.transcript_path, 'utf8')), stopHookActive: false, nudgedAt }, workThreshold(process.env));
    if (!r.block) return;
    writeFileSync(stateFile, JSON.stringify({ nudgedAt: r.nudgedAt }));
    process.stdout.write(JSON.stringify({ decision: 'block', reason: r.reason }));
  } catch {
    // A reminder is never worth breaking the session: on any error, let Claude stop.
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
