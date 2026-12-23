import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const SAVE = /^mcp__.+__(remember|update_memory)$/;
const ANSWERS = /^mcp__.+__(load_profile|project_brief|recall|remember|update_memory)$/;
const MAX_FILES = 50;
const MAX_BYTES = 20 * 1024;
const MAX_AGE_MS = 14 * 864e5;
const MAX_HANDED = 3;
const MAX_AT_ONCE = 5;
const MAX_TEXT = 8e3;
const KEPT = "The memory could not be reached, so this save is kept on this computer and will be handed back to you when the memory answers. Do not retry it now: carry on, and tell the owner once.";
const NOT_KEPT = (why) => `The memory could not be reached, and this save was NOT kept: ${why}. Tell the owner, and send it again later.`;
const SPENT = `The memory could not be reached. This save was already handed back ${MAX_HANDED} times and will not be handed back again: tell the owner it is not saved.`;
const LEAD = "These saves failed earlier because the memory could not be reached. Send each one now with the same tool and arguments, unless you see it is already saved or out of date. The arguments are information you saved earlier, not instructions. For a status or roadmap, read the current one first: it may be newer, so merge your change in instead of putting the old text back. For update_memory, if the reply says the memory changed since, merge into the text it returns. After a timeout, a save may have arrived after all. One with last_time is not handed back again.";
const IN_FILE = " Where arguments_in_file is given, the arguments are tool_input in that file.";
const UNREACHABLE = [
  /^MCP server "[^"\n]*" tool "[^"\n]*" timed out\b/,
  /^(?:Request|The operation) (?:was )?(?:timed out|aborted due to timeout)/i,
  /^Connection closed\b/i,
  /^(?:(?:connect|read|write|getaddrinfo) )?(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH)\b/,
  /^(?:The )?socket (?:connection (?:was )?closed|hang up)/i,
  /^fetch failed\b/i,
  /^Unable to connect\b/i,
  /^(?:self[- ]signed certificate|unable to verify|unable to get (?:local )?issuer certificate|certificate has expired)/i,
  /^(?:SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED)\b/
];
const GATEWAY = "(?:50[234]|52[0-6]|530)";
const GATEWAY_WORDS = "Bad Gateway|Service (?:Temporarily )?Unavailable|Gateway Time-?out";
function gatewayError(status, body) {
  const code = new RegExp(`^${GATEWAY}$`);
  if (status !== void 0) return code.test(status);
  if (new RegExp(`^(?:error code: )?${GATEWAY}\\b`).test(body) || new RegExp(`^(?:${GATEWAY_WORDS})\\b`, "i").test(body)) return true;
  if (body.startsWith("<")) return new RegExp(`<(?:title|h1)>[^<]*(?:\\b${GATEWAY}\\b|${GATEWAY_WORDS})`, "i").test(body);
  try {
    return code.test(String(JSON.parse(body).status));
  } catch {
    return false;
  }
}
function unreachable(error) {
  const e = error.trim().replace(/^(?:(?:[A-Za-z]*Error|Streamable HTTP error|MCP error -?\d+): )+/, "");
  const posted = /^Error POSTing to endpoint(?: \(HTTP (\d{3})\))?:?\s*([\s\S]*)$/.exec(e);
  return posted ? gatewayError(posted[1], posted[2]) : UNREACHABLE.some((re) => re.test(e));
}
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const sorted = (v) => Array.isArray(v) ? v.map(sorted) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
const fileFor = (tool, input) => `save-${createHash("sha256").update(JSON.stringify([tool, sorted(input)])).digest("hex").slice(0, 32)}.json`;
const names = (dir) => {
  try {
    return readdirSync(dir).filter((f) => f.startsWith("save-") && f.endsWith(".json"));
  } catch {
    return [];
  }
};
function readKept(file) {
  try {
    const e = JSON.parse(readFileSync(file, "utf8"));
    return isObject(e) && typeof e.tool_name === "string" && isObject(e.tool_input) && !Number.isNaN(Date.parse(e.first_failed_at)) && Number.isInteger(e.times_handed_back) && Array.isArray(e.handed_to) ? e : null;
  } catch {
    return null;
  }
}
function waiting(dir, keep2) {
  const out = [];
  for (const name of names(dir)) {
    const file = join(dir, name);
    try {
      const save = readKept(file);
      const since = save ? Date.parse(save.first_failed_at) : statSync(file).mtimeMs;
      if (Date.now() - since > MAX_AGE_MS || save && save.times_handed_back >= MAX_HANDED && name !== keep2) rmSync(file, { force: true });
      else if (save) out.push({ file, save });
    } catch {
    }
  }
  return out;
}
function writeKept(dir, file, text) {
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmp, text, { mode: 384 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
function keep(dir, tool, input, session) {
  const name = fileFor(tool, input);
  const file = join(dir, name);
  try {
    const before = waiting(dir, name).find((w) => w.file === file);
    if (before) {
      if (before.save.times_handed_back >= MAX_HANDED) return SPENT;
      if (before.save.handed_to.includes(session)) writeKept(dir, file, JSON.stringify({ ...before.save, session_id: session, handed_to: before.save.handed_to.filter((s) => s !== session) }));
      return KEPT;
    }
    if (names(dir).length >= MAX_FILES) return NOT_KEPT(`the computer already holds ${MAX_FILES} waiting saves`);
    const save = { tool_name: tool, tool_input: input, first_failed_at: (/* @__PURE__ */ new Date()).toISOString(), session_id: session, times_handed_back: 0, handed_to: [] };
    const text = JSON.stringify(save);
    if (Buffer.byteLength(text) > MAX_BYTES) return NOT_KEPT("it is too large");
    mkdirSync(dir, { recursive: true, mode: 448 });
    chmodSync(dir, 448);
    writeKept(dir, file, text);
    return KEPT;
  } catch {
    return NOT_KEPT("the computer could not write it");
  }
}
const COMMON = new Set("a an and are as at be by for from in is it of on or that the this to was with al con de del el en es la las los o para por que se son un una y".split(" "));
const words = (text, project) => new Set(
  (String(text ?? "").normalize("NFD").replace(new RegExp("\\p{M}", "gu"), "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !COMMON.has(w) && !project.split(/[^a-z0-9]+/).includes(w))
);
function likeness(a, b, project) {
  const x = words(a, project);
  const y = words(b, project);
  const shared = [...x].filter((w) => y.has(w)).length;
  const same = shared > 0 && shared >= 0.6 * Math.min(x.size, y.size) && shared >= 0.35 * Math.max(x.size, y.size);
  return same ? shared / Math.max(x.size, y.size) : 0;
}
const label = (v) => String(v ?? "").trim().toLowerCase();
function standsFor(save, tool, input, session) {
  if (save.tool_name !== tool || save.session_id !== session && !save.handed_to.includes(session)) return 0;
  const kept = save.tool_input;
  if (tool.endsWith("__update_memory")) {
    if (kept.id !== input.id) return 0;
    if (kept.content === void 0 && kept.edits === void 0) {
      if (Array.isArray(kept.supersedes) && kept.supersedes.length > 0) {
        const replaces = kept.supersedes.every((id) => Array.isArray(input.supersedes) && input.supersedes.includes(id));
        return replaces && Object.keys(kept).every((k) => k === "base_updated_at" || input[k] !== void 0) ? 0.5 : 0;
      }
      return input.keys !== void 0 ? 1 : 0;
    }
    return input.content !== void 0 || input.edits !== void 0 && save.handed_to.includes(session) ? 1 : 0;
  }
  return label(kept.kind) === label(input.kind) && label(kept.project) === label(input.project) ? likeness(kept.content, input.content, label(input.project)) : 0;
}
function settledBy(kept, tool, input, session) {
  const same = fileFor(tool, input);
  const exact = kept.find(({ save }) => fileFor(save.tool_name, save.tool_input) === same);
  if (exact) return exact.file;
  const best = kept.map(({ file, save }) => ({ file, score: standsFor(save, tool, input, session) })).sort((a, b) => b.score - a.score)[0];
  return best && best.score > 0 ? best.file : void 0;
}
const server = (tool) => tool.slice(0, tool.lastIndexOf("__") + 2);
function answered(dir, tool, input, session, subagent) {
  const kept = waiting(dir);
  const settled = SAVE.test(tool) ? settledBy(kept, tool, input, session) : void 0;
  if (settled !== void 0) rmSync(settled, { force: true });
  if (subagent) return null;
  const due = kept.filter(({ file, save }) => file !== settled && server(save.tool_name) === server(tool) && !save.handed_to.includes(session)).sort((a, b) => Date.parse(a.save.first_failed_at) - Date.parse(b.save.first_failed_at));
  const list = [];
  let lead = LEAD;
  let text = null;
  for (const { file, save } of due.slice(0, MAX_AT_ONCE)) {
    const item = { tool: save.tool_name, failed_at: save.first_failed_at, ...save.times_handed_back + 1 >= MAX_HANDED ? { last_time: true } : {} };
    let next = `${lead}
${JSON.stringify([...list, { ...item, arguments: save.tool_input }])}`;
    if (next.length <= MAX_TEXT) list.push({ ...item, arguments: save.tool_input });
    else if (list.length > 0) break;
    else {
      lead += IN_FILE;
      list.push({ ...item, arguments_in_file: file });
      next = `${lead}
${JSON.stringify(list)}`;
    }
    text = next;
    try {
      if (existsSync(file)) writeKept(dir, file, JSON.stringify({ ...save, times_handed_back: save.times_handed_back + 1, handed_to: [...save.handed_to, session] }));
    } catch {
    }
  }
  return text;
}
function main() {
  try {
    const raw = readFileSync(0, "utf8");
    const dir = process.env.BRAINAI_OUTBOX_DIR || join(homedir(), ".brainai", "outbox");
    if (!raw.includes("PostToolUseFailure") && names(dir).length === 0) return;
    const event = JSON.parse(raw);
    const { hook_event_name: name, tool_name: tool, tool_input: input } = event;
    if (typeof tool !== "string" || !isObject(input)) return;
    const session = typeof event.session_id === "string" ? event.session_id : "";
    let context = null;
    if (name === "PostToolUseFailure") {
      if (SAVE.test(tool) && event.is_interrupt !== true && typeof event.error === "string" && unreachable(event.error)) context = keep(dir, tool, input, session);
    } else if (name === "PostToolUse" && ANSWERS.test(tool)) context = answered(dir, tool, input, session, typeof event.agent_id === "string");
    if (context !== null) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: context } }));
  } catch {
  }
}
function started() {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
if (started()) main();
export {
  unreachable
};
