import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const WORKTREE_FOLDER = /^(.+?)\/(?:\.worktrees|\.claude\/worktrees)\/[^/]+(?:\/|$)/;
function projectNameFor(cwd, gitTop, home) {
  let dir = resolve(gitTop ?? cwd);
  const nested = WORKTREE_FOLDER.exec(dir);
  if (nested) dir = nested[1];
  if (dir === resolve(home) || dir === "/") return null;
  const name = basename(dir).normalize("NFD").replace(new RegExp("\\p{M}", "gu"), "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return name === "" ? null : name;
}
function startContext(source, project) {
  const again = source === "compact" ? "The conversation was just compacted. If the owner's profile or the project briefing is no longer in your context, load it again: " : "Shared memory: before your first reply, ";
  const brief = project === null ? "call the memory tool load_profile." : `call the memory tools load_profile and project_brief with project "${project}" (this session is in the folder ${project}). If project_brief finds no such project, use the closest name it suggests when that is clearly the same project; otherwise carry on without a briefing. Save this session's memories under project "${project}" (or the name the briefing used).`;
  return `${again}${brief} If the memory tools are missing or fail, tell the owner right away.`;
}
function repoRoot(cwd) {
  const git = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 2e3, stdio: ["ignore", "pipe", "ignore"] }).trim();
  let top;
  try {
    top = git("rev-parse", "--show-toplevel");
  } catch {
    return null;
  }
  if (top === "") return null;
  try {
    const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
    return basename(common) === ".git" ? dirname(common) : top;
  } catch {
    return top;
  }
}
async function repoRootAsync(cwd, deadline) {
  const git = (...args) => new Promise((ok, no) => {
    const left = deadline - Date.now();
    if (left <= 0) return no(new Error("out of time"));
    execFile("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: left }, (err, out) => err ? no(err) : ok(out.trim()));
  });
  let top;
  try {
    top = await git("rev-parse", "--show-toplevel");
  } catch {
    return null;
  }
  if (top === "") return null;
  try {
    const common = await git("rev-parse", "--path-format=absolute", "--git-common-dir");
    return basename(common) === ".git" ? dirname(common) : top;
  } catch {
    return top;
  }
}
const PROBE_MS = 1500;
const LOOPBACK = /* @__PURE__ */ new Set(["localhost", "127.0.0.1", "[::1]"]);
function brainaiUrl(env, home) {
  try {
    const dir = env.CLAUDE_CONFIG_DIR;
    const file = dir && isAbsolute(dir) ? join(dir, ".claude.json") : join(home, ".claude.json");
    const entry = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")).mcpServers?.brainai;
    if (!entry || typeof entry.url !== "string" || entry.type !== void 0 && entry.type !== "http") return null;
    const url = new URL(entry.url);
    return url.protocol === "http:" && LOOPBACK.has(url.hostname) ? `${url.origin}${url.pathname}` : null;
  } catch {
    return null;
  }
}
const loopbackLookup = ((_host, options, callback) => {
  if (options?.all) callback(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
  else callback(null, "127.0.0.1", 4);
});
function probeBrainai(url, timeoutMs = PROBE_MS) {
  return new Promise((done) => {
    let finished = false;
    const finish = (up) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req?.destroy();
      done(up);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    let req;
    try {
      req = httpRequest(url, { method: "POST", headers: { "content-length": "0" }, agent: false, lookup: loopbackLookup, autoSelectFamily: true }, (res) => {
        res.resume();
        finish(true);
      });
      req.on("error", () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
  });
}
function downNote(url) {
  return `BrainAI did not answer at ${url} when this session started (it may still be starting). Tell the owner before anything else: BrainAI isn't running yet; once it is, run /mcp, choose brainai and pick Reconnect.`;
}
const DOWN_MESSAGE = "BrainAI isn't answering yet. When it's running, type /mcp, choose brainai and pick Reconnect.";
async function main() {
  const deadline = Date.now() + PROBE_MS;
  let input = {};
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
  }
  const cwd = input.cwd ?? process.cwd();
  const url = brainaiUrl(process.env, homedir());
  const [up, top] = await Promise.all([url === null ? true : probeBrainai(url, Math.max(1, deadline - Date.now())), repoRootAsync(cwd, deadline)]);
  let context = startContext(input.source ?? "startup", projectNameFor(cwd, top, homedir()));
  const out = {};
  if (url !== null && !up) {
    context += ` ${downNote(url)}`;
    out.systemMessage = DOWN_MESSAGE;
  }
  return JSON.stringify({ ...out, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const plain = () => JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: startContext("startup", null) } });
  main().catch(plain).then((json) => process.stdout.write(json, () => process.exit(0)));
}
export {
  DOWN_MESSAGE,
  brainaiUrl,
  downNote,
  probeBrainai,
  projectNameFor,
  repoRoot,
  repoRootAsync,
  startContext
};
