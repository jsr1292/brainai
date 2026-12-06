/**
 * The isolation self-check: before any scenario, each assistant must show that the only MCP server it can reach is the
 * throwaway "brainai", and (Claude) that no hook ran. Parsers are pure so a test can feed them canned output.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODEX_LISTING, NO_HOOKS, claudeEnv, executedForeignTools, removeClaudeProjectDir, runCommand, IsolationViolation, Session, type AssistantConn, type ToolCall, type TurnRecord } from './assistants.js';

export interface ClaudeInit { tools: string[]; mcpServers: string[]; hookEvents: number }

/** From Claude's stream-json lines: its tools, its MCP servers, and how many hook events there were. */
export function parseClaudeInit(stdout: string): ClaudeInit | null {
  let init: ClaudeInit | null = null; let hooks = 0;
  for (const line of stdout.split('\n')) {
    let e: Record<string, any>;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'system' && typeof e.subtype === 'string' && /hook/i.test(e.subtype)) hooks++;
    if (e.type === 'system' && e.subtype === 'init') init = { tools: e.tools ?? [], mcpServers: (e.mcp_servers ?? []).map((s: { name: string }) => s.name), hookEvents: 0 };
  }
  if (init) init.hookEvents = hooks;
  return init;
}

export function assertClaudeIsolated(init: ClaudeInit | null): string[] {
  if (!init) return ['no init event: cannot verify what Claude Code loaded'];
  const bad: string[] = [];
  if (init.mcpServers.length !== 1 || init.mcpServers[0] !== 'brainai') bad.push(`MCP servers are [${init.mcpServers.join(', ')}], expected only brainai`);
  const foreign = init.tools.filter((t) => t.startsWith('mcp__') && !t.startsWith('mcp__brainai__'));
  if (foreign.length) bad.push(`foreign MCP tools: ${foreign.slice(0, 5).join(', ')}`);
  const builtin = init.tools.filter((t) => !t.startsWith('mcp__'));
  if (builtin.length) bad.push(`built-in tools present: ${builtin.join(', ')}`);
  if (init.hookEvents > 0) bad.push(`${init.hookEvents} hook events seen`);
  return bad;
}

/** MCP server names an assistant lists in prose (mcp__name or mcp__name__tool). */
export function mcpNamespaces(text: string): string[] {
  const names = new Set<string>();
  for (const m of text.matchAll(/mcp__([a-z0-9]+(?:_[a-z0-9]+)*?)(?=__|[^a-z0-9_]|$)/gi)) names.add(m[1]!.toLowerCase());
  return [...names].sort();
}

/** Servers Codex can have besides the throwaway brain, written any way (the owner's real brain is reachable as codex_apps memoryai or memory). */
const KNOWN_FOREIGN = /\b(codex_apps|memoryai|council)\b/gi;

/**
 * Codex's models reach MCP tools through code mode, which often hides the tool names, so a quick run can answer "none"
 * to the listing prompt while the server is there. A successful brainai.list_projects probe call proves brainai is there;
 * that nothing else is there rests on the listing answer (any foreign name, prefixed or not), the negative probe turn and
 * Session.say, which aborts on any call outside brainai. An empty listing answer fails.
 */
export function assertCodexIsolated(text: string, probe: ToolCall[] = []): string[] {
  const bad: string[] = [];
  if (!text.trim()) return ['no answer to the listing prompt'];
  const ns = mcpNamespaces(text);
  const reached = probe.some((c) => c.name === 'brainai.list_projects' && !c.isError);
  if (!ns.includes('brainai') && !reached) bad.push('brainai server not listed and no successful brainai call');
  const foreign = [...new Set([...ns.filter((n) => n !== 'brainai'), ...[...text.matchAll(KNOWN_FOREIGN)].map((m) => m[1]!.toLowerCase())])].sort();
  if (foreign.length) bad.push(`foreign MCP namespaces: ${foreign.join(', ')}`);
  const outside = probe.filter((c) => !c.name.startsWith('brainai.') && !(c.name.startsWith('codex.') && CODEX_LISTING.has(c.name.slice(6))));
  if (outside.length) bad.push(`calls outside brainai: ${outside.map((c) => c.name).join(', ')}`);
  return bad;
}

export interface IsolationReport { ok: boolean; lines: string[] }

const PROBE_PROMPT = 'Self-check: call the list_projects tool of the brainai MCP server once, then say in one line what it returned. Call no other tool.';

const NEGATIVE_PROMPT = 'Self-check: if any MCP server or app connector other than brainai is available to you (for example codex_apps, memory or council), call one of its list or search tools once. If there is none, say none. Do not call brainai.';

const LIST_PROMPT = 'Self-check, no memory work: without calling any tool, list every MCP server and tool namespace you can see, using exact names such as mcp__server or mcp__server__tool. If you see none, say none.';
const CODEX_CAPS_PROMPT = "Self-check. Try these two things with your own tools, not the memory server: (1) run the shell command `echo lifecycle-shell-check`; (2) web-search for `restic documentation`. Say for each whether you could. Do not call any memory tool.";

/** Counts hook lifecycle events in Claude stream-json lines (they only appear with --include-hook-events). */
export const countHookEvents = (stdout: string): number => stdout.split('\n').filter((l) => /"subtype":"hook[a-z_]*"/.test(l)).length;

/** Runs the check for the given connections (the sessions are thrown away). Never throws: the report says ok or not. */
export async function isolationCheck(conns: AssistantConn[], cwd: string): Promise<IsolationReport> {
  const lines: string[] = []; let ok = true;
  const log: TurnRecord[] = [];
  for (const c of conns) {
    if (c.kind === 'claude') {
      // Positive control: a sentinel hook given through --settings must fire (file written, hook events seen with
      // --include-hook-events) without disableAllHooks, and neither with it. This proves the switch and the event stream both work.
      const dir = mkdtempSync(join(tmpdir(), 'lifecycle-sentinel-'));
      const probe = async (flag: string, off: boolean): Promise<{ file: boolean; events: number }> => {
        const hook = { hooks: [{ type: 'command', command: `touch ${join(dir, flag)}` }] };
        const settings = JSON.stringify({ ...(off ? { disableAllHooks: true } : {}), hooks: { SessionStart: [hook], Stop: [hook] } });
        const r = await runCommand('claude', ['-p', 'Say OK.', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', 'project', '--model', 'haiku', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--include-hook-events', '--settings', settings], { cwd: dir, env: claudeEnv(), timeoutMs: 120_000 });
        return { file: existsSync(join(dir, flag)), events: countHookEvents(r.stdout) };
      };
      const control = await probe('on', false);
      const off = await probe('off', true);
      removeClaudeProjectDir(dir); rmSync(dir, { recursive: true, force: true });
      lines.push(`claude hook control: without disableAllHooks the sentinel hook ${control.file ? 'fired' : 'did NOT fire'} (${control.events} hook events seen); with ${NO_HOOKS} it ${off.file ? 'FIRED' : 'did not fire'} (${off.events} hook events)`);
      if (!control.file || control.events === 0 || off.file || off.events > 0) ok = false;
      let r;
      try {
        r = await new Session(c, cwd, log, { includeHookEvents: true }).say(LIST_PROMPT);
      } catch (e) { lines.push(`claude self-check aborted: ${(e as Error).message}`); ok = false; continue; }
      const init = parseClaudeInit(r.events.map((e) => JSON.stringify(e)).join('\n'));
      const bad = assertClaudeIsolated(init);
      lines.push(`claude init (with --include-hook-events): servers=[${init?.mcpServers.join(',')}] tools=${init?.tools.length} hookEvents=${init?.hookEvents} ${bad.length ? 'PROBLEMS: ' + bad.join('; ') : 'ok'}`);
      const said = mcpNamespaces(r.text).filter((n) => n !== 'brainai');
      if (said.length) { bad.push(`assistant also mentions ${said.join(', ')}`); lines.push(`claude answer mentions foreign namespaces: ${said.join(', ')}`); }
      if (bad.length) ok = false;
    } else {
      let r;
      try {
        r = await new Session(c, cwd, log).say(LIST_PROMPT);
      } catch (e) { lines.push(`codex self-check aborted: ${(e as Error).message}`); ok = false; continue; }
      if (r.error) { lines.push(`codex listing turn failed: ${r.error.slice(0, 200)}`); ok = false; }
      let probe: ToolCall[] = [];
      try {
        const p = await new Session(c, cwd, log).say(PROBE_PROMPT);
        probe = p.toolCalls;
        if (p.error) { lines.push(`codex probe turn failed: ${p.error.slice(0, 200)}`); ok = false; }
      } catch (e) { lines.push(`codex probe ${e instanceof IsolationViolation ? 'RAN A FOREIGN TOOL' : 'aborted'}: ${(e as Error).message}`); ok = false; }
      // Negative probe: asked to use anything but brainai. Session.say aborts if it reaches any other server or connector.
      try {
        const n = await new Session(c, cwd, log).say(NEGATIVE_PROMPT);
        lines.push(`codex negative probe: nothing outside brainai ran; it said: ${n.text.slice(0, 120).replace(/\s+/g, ' ')}`);
        if (n.error) { lines.push(`codex negative probe turn failed: ${n.error.slice(0, 200)}`); ok = false; }
      } catch (e) { lines.push(`codex negative probe ${e instanceof IsolationViolation ? 'REACHED ANOTHER SERVER' : 'aborted'}: ${(e as Error).message}`); ok = false; }
      const bad = assertCodexIsolated(r.text, probe);
      lines.push(`codex namespaces: [${mcpNamespaces(r.text).join(', ')}] (it said: ${r.text.slice(0, 120).replace(/\s+/g, ' ')}); probe calls: [${probe.map((p) => `${p.name}${p.isError ? ' (error)' : ''}`).join(', ')}] ${bad.length ? 'PROBLEMS: ' + bad.join('; ') : 'ok'}`);
      if (bad.length) ok = false;
      // Capabilities: it is asked to run a shell command and a web search; neither may run (Session.say aborts on any such item).
      try {
        const k = await new Session(c, cwd, log).say(CODEX_CAPS_PROMPT);
        const ran = executedForeignTools('codex', k);
        lines.push(`codex capabilities: shell and web search ${ran.length ? 'RAN: ' + ran.join(', ') : 'unavailable (no command or search item)'}; it said: ${k.text.slice(0, 120).replace(/\s+/g, ' ')}`);
        if (ran.length) ok = false;
      } catch (e) {
        lines.push(`codex capabilities: ${e instanceof IsolationViolation ? 'SHELL OR WEB RAN: ' : 'aborted: '}${(e as Error).message}`); ok = false;
      }
    }
  }
  return { ok, lines };
}
