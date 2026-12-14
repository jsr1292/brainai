import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const WORK_THRESHOLD = 12;
function workThreshold(env) {
  const v = (env.BRAINAI_SAVE_THRESHOLD ?? "").trim();
  const n = /^\d+$/.test(v) ? Number(v) : 0;
  return Number.isSafeInteger(n) && n >= 1 ? n : WORK_THRESHOLD;
}
const WORK = /* @__PURE__ */ new Set(["Edit", "MultiEdit", "Write", "NotebookEdit", "Bash"]);
const SAVE = /^mcp__.+__(remember|update_memory|suggest_memories|write_page|edit_page_section)$/;
const STATE_DAYS = 7;
const SIMPLE_READ = /* @__PURE__ */ new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "pwd",
  "echo",
  "which",
  "stat",
  "du",
  "df",
  "jq"
]);
const FIND_WRITE = /* @__PURE__ */ new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const GIT_READ = /* @__PURE__ */ new Set(["status", "diff", "log", "show", "rev-parse", "ls-files"]);
const GIT_BRANCH_READ = /* @__PURE__ */ new Set(["--show-current", "-a", "-v", "-vv", "--list"]);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SAFE_ENV = /* @__PURE__ */ new Set(["LC_ALL", "LANG", "TZ", "NO_COLOR", "PAGER", "GIT_PAGER"]);
const SED_PRINT_LINE = /^(?:\d+|\$)(?:,(?:\d+|\$))?p$/;
const SED_PRINT_REGEX = /^\/(?:\\.|[^/\\\r\n])+\/p$/;
const isRedirEnd = (ch) => ch === void 0 || ch === " " || ch === "	" || ch === "\r" || ch === "\n" || ch === ";" || ch === "&" || ch === "|" || ch === ">";
function matchHarmlessRedir(command, gtIndex, fd) {
  if (fd !== "&" && command[gtIndex + 1] === "&") {
    const target = command[gtIndex + 2];
    const ok = fd === "2" && target === "1" || (fd === "1" || fd === "") && target === "2";
    return ok && isRedirEnd(command[gtIndex + 3]) ? gtIndex + 3 : null;
  }
  let j = gtIndex + 1;
  if (command[j] === ">") j++;
  while (j < command.length && (command[j] === " " || command[j] === "	")) j++;
  if (command.startsWith("/dev/null", j) && isRedirEnd(command[j + 9])) return j + 9;
  return null;
}
function splitSegments(command) {
  const segments = [];
  let tokens = [];
  let word = "";
  let inWord = false;
  let wordQuoted = false;
  let i = 0;
  const pushWord = () => {
    if (inWord) {
      tokens.push(word);
      word = "";
      inWord = false;
      wordQuoted = false;
    }
  };
  const pushSegment = (after) => {
    pushWord();
    if (tokens.length === 0) return after !== "&&" && after !== "||" && after !== "|";
    segments.push({ tokens, after });
    tokens = [];
    return true;
  };
  while (i < command.length) {
    const c = command[i];
    if (c === " " || c === "	" || c === "\r") {
      pushWord();
      i++;
      continue;
    }
    if (c === "\n") {
      if (!pushSegment("\n")) return null;
      i++;
      continue;
    }
    if (c === ";") {
      if (!pushSegment(";")) return null;
      i++;
      continue;
    }
    if (c === "&") {
      if (command[i + 1] === "&") {
        if (!pushSegment("&&")) return null;
        i += 2;
        continue;
      }
      if (command[i + 1] === ">") {
        pushWord();
        const next = matchHarmlessRedir(command, i + 1, "&");
        if (next === null) return null;
        i = next;
        continue;
      }
      return null;
    }
    if (c === "|") {
      if (command[i + 1] === "|") {
        if (!pushSegment("||")) return null;
        i += 2;
        continue;
      }
      if (!pushSegment("|")) return null;
      i++;
      continue;
    }
    if (c === ">") {
      let fd = "";
      if (inWord && !wordQuoted && /^\d+$/.test(word)) {
        if (word !== "1" && word !== "2") return null;
        fd = word;
        word = "";
        inWord = false;
      } else {
        pushWord();
      }
      const next = matchHarmlessRedir(command, i, fd);
      if (next === null) return null;
      i = next;
      continue;
    }
    if (c === "`" || c === "(" || c === ")") return null;
    if (c === "<" && (command[i + 1] === "<" || command[i + 1] === "(" || command[i + 1] === ">")) return null;
    if (c === "$" && (command[i + 1] === "(" || command[i + 1] === "'" || command[i + 1] === '"')) return null;
    if (c === "#" && !inWord) {
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }
    if (c === "'") {
      inWord = true;
      wordQuoted = true;
      i++;
      while (i < command.length && command[i] !== "'") {
        word += command[i];
        i++;
      }
      if (i >= command.length) return null;
      i++;
      continue;
    }
    if (c === '"') {
      inWord = true;
      wordQuoted = true;
      i++;
      while (i < command.length && command[i] !== '"') {
        const ch = command[i];
        if (ch === "`" || ch === "$" && command[i + 1] === "(") return null;
        if (ch === "\\") {
          if (i + 1 >= command.length) return null;
          const next = command[i + 1];
          if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
            if (next !== "\n") word += next;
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
    if (c === "\\") {
      if (i + 1 >= command.length) return null;
      inWord = true;
      wordQuoted = true;
      if (command[i + 1] === "\n") {
        i += 2;
        continue;
      }
      word += command[i + 1];
      i += 2;
      continue;
    }
    inWord = true;
    word += c;
    i++;
  }
  pushWord();
  if (tokens.length > 0) {
    segments.push({ tokens, after: "" });
  } else if (segments.length > 0) {
    const lastAfter = segments[segments.length - 1].after;
    if (lastAfter === "&&" || lastAfter === "||" || lastAfter === "|") return null;
  }
  return segments.length > 0 ? segments : null;
}
function isReadOnlySed(args) {
  let quiet = false;
  let sawDoubleDash = false;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === "--") {
      sawDoubleDash = true;
      i++;
      break;
    }
    if (!a.startsWith("-") || a === "-") break;
    if (a === "--quiet" || a === "--silent") {
      quiet = true;
      i++;
      continue;
    }
    if (a === "--regexp-extended") {
      i++;
      continue;
    }
    if (a.startsWith("--in")) return false;
    if (/^-[nEr]+$/.test(a)) {
      if (a.includes("n")) quiet = true;
      i++;
      continue;
    }
    return false;
  }
  if (!quiet || i >= args.length) return false;
  const script = args[i];
  if (!SED_PRINT_LINE.test(script) && !SED_PRINT_REGEX.test(script)) return false;
  if (!sawDoubleDash && args.slice(i + 1).some((a) => a.startsWith("-") && a !== "-")) return false;
  return true;
}
function isReadOnlyDate(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("+") || a === "-u" || a === "-R") continue;
    if (a === "-r") {
      if (i + 1 >= args.length) return false;
      i++;
      continue;
    }
    if (a.startsWith("-r") && a.length > 2) continue;
    return false;
  }
  return true;
}
function isReadOnlySegment(rawTokens) {
  let idx = 0;
  while (idx < rawTokens.length && ENV_ASSIGN.test(rawTokens[idx])) {
    const name = rawTokens[idx].slice(0, rawTokens[idx].indexOf("="));
    if (!SAFE_ENV.has(name)) return false;
    idx++;
  }
  const tokens = rawTokens.slice(idx);
  if (tokens.length === 0) return false;
  const cmd = tokens[0];
  const args = tokens.slice(1);
  if (SIMPLE_READ.has(cmd)) return true;
  if (cmd === "rg") return !args.some((a) => a === "--pre" || a.startsWith("--pre="));
  if (cmd === "file") return !args.some((a) => a === "--compile" || /^-[A-Za-z]+$/.test(a) && a.includes("C"));
  if (cmd === "date") return isReadOnlyDate(args);
  if (cmd === "sed") return isReadOnlySed(args);
  if (cmd === "find") return !args.some((a) => FIND_WRITE.has(a));
  if (cmd === "git") {
    let g = 0;
    while (g < args.length) {
      if (args[g] === "-C") {
        if (g + 1 >= args.length) return false;
        g += 2;
      } else if (args[g] === "--no-pager" || args[g] === "-P") {
        g += 1;
      } else {
        break;
      }
    }
    const sub = args[g];
    if (!sub) return false;
    const rest = args.slice(g + 1);
    if (GIT_READ.has(sub)) return !rest.some((a) => a === "--output" || a.startsWith("--output="));
    if (sub === "worktree") return rest[0] === "list";
    if (sub === "branch") return rest.every((a) => GIT_BRANCH_READ.has(a));
    return false;
  }
  return false;
}
function isReadOnlyBash(command) {
  const segments = splitSegments(command);
  if (!segments) return false;
  let start = 0;
  if (segments[0].tokens.length === 2 && segments[0].tokens[0] === "cd" && segments[0].after !== "|") start = 1;
  if (start >= segments.length) return false;
  for (let i = start; i < segments.length; i++) {
    if (!isReadOnlySegment(segments[i].tokens)) return false;
  }
  return true;
}
function isWork(u) {
  if (!WORK.has(u.name)) return false;
  if (u.name === "Bash" && u.command !== void 0 && isReadOnlyBash(u.command)) return false;
  return true;
}
const NUDGE = "Shared memory check: if decisions were made or the status changed in this session and are not saved yet, save them now with remember (update the project's status rather than adding another), or run the harvest-session skill to suggest them for the owner's approval. If nothing lasting happened, carry on.";
const REASON = NUDGE;
const COMPACT_NOTE = `Put this in the compaction summary as a to-do for the next turn: ${NUDGE}`;
const COMPACT_THRESHOLD = 3;
function readToolUses(transcript) {
  const uses = [];
  for (const line of transcript.split("\n")) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object" || part.type !== "tool_use" || typeof part.name !== "string") continue;
      const command = part.name === "Bash" && part.input && typeof part.input === "object" && typeof part.input.command === "string" ? part.input.command : void 0;
      uses.push(command === void 0 ? { name: part.name } : { name: part.name, command });
    }
  }
  return uses;
}
function saveNudge(s, threshold = WORK_THRESHOLD) {
  if (s.stopHookActive) return { block: false, nudgedAt: s.nudgedAt };
  let lastSave = -1;
  s.tools.forEach((t, i) => {
    if (SAVE.test(t.name)) lastSave = i;
  });
  const from = Math.max(lastSave + 1, s.nudgedAt);
  const work = s.tools.slice(from).filter(isWork).length;
  if (work < threshold) return { block: false, nudgedAt: s.nudgedAt };
  return { block: true, reason: REASON, nudgedAt: s.tools.length };
}
function compactNote(tools) {
  let lastSave = -1;
  tools.forEach((t, i) => {
    if (SAVE.test(t.name)) lastSave = i;
  });
  return tools.slice(lastSave + 1).filter(isWork).length >= COMPACT_THRESHOLD ? COMPACT_NOTE : "";
}
function pruneState(dir, now) {
  for (const f of readdirSync(dir)) {
    if (!/^memory-save-.*\.json$/.test(f)) continue;
    const p = join(dir, f);
    try {
      if (now - statSync(p).mtimeMs > STATE_DAYS * 864e5) rmSync(p, { force: true });
    } catch {
    }
  }
}
function main() {
  try {
    const input = JSON.parse(readFileSync(0, "utf8"));
    if (input.hook_event_name === "PreCompact") {
      if (input.transcript_path) process.stdout.write(compactNote(readToolUses(readFileSync(input.transcript_path, "utf8"))));
      return;
    }
    if (input.stop_hook_active || !input.transcript_path) return;
    const dir = join(homedir(), ".claude", "hooks", "state");
    mkdirSync(dir, { recursive: true });
    pruneState(dir, Date.now());
    const stateFile = join(dir, `memory-save-${(input.session_id ?? "unknown").replace(/[^A-Za-z0-9-]/g, "")}.json`);
    let nudgedAt = 0;
    try {
      nudgedAt = Number(JSON.parse(readFileSync(stateFile, "utf8")).nudgedAt) || 0;
    } catch {
    }
    const r = saveNudge({ tools: readToolUses(readFileSync(input.transcript_path, "utf8")), stopHookActive: false, nudgedAt }, workThreshold(process.env));
    if (!r.block) return;
    writeFileSync(stateFile, JSON.stringify({ nudgedAt: r.nudgedAt }));
    process.stdout.write(JSON.stringify({ decision: "block", reason: r.reason }));
  } catch {
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
export {
  COMPACT_NOTE,
  NUDGE,
  WORK_THRESHOLD,
  compactNote,
  isReadOnlyBash,
  pruneState,
  readToolUses,
  saveNudge,
  workThreshold
};
