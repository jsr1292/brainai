import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import QRCode from 'qrcode';
import { systemClock } from './clock.js';
import { loadConfig } from './config.js';
import { openDb, type DB } from './db.js';
import { OwnerAuth } from './auth/owner.js';
import { RedirectAllowlist } from './auth/redirects.js';
import { ClientsStore } from './auth/clientsStore.js';
import { MemoryOAuthProvider } from './auth/provider.js';
import { generateTotpSecret, otpauthUri } from './auth/totp.js';
import { createLocalEmbedder } from './memory/embedder.js';
import { ensureEmbeddings, modelOf } from './memory/reembed.js';
import { startReranker, type Reranker } from './memory/reranker.js';
import { exportMarkdown } from './memory/exportMarkdown.js';
import { formatTidyStats, tidyStats } from './memory/tidyStats.js';
import { callStats, formatCallStats } from './memory/callStats.js';
import { comparePaired, formatReport, runRecallTest } from './memory/recallTest.js';
import { PAGE_HITS } from './mcp/assistantRecall.js';
import { formatSearchReport, formatSectionReport, parseTestFile, runSearchTest, runSectionTest } from './mcp/searchTest.js';
import { DEFAULT_LIMIT, MemoryService } from './memory/service.js';
import { MemoryStore } from './memory/store.js';
import { exportTree, writeTree } from './pages/exportTree.js';
import type { Embedder } from './memory/embedder.js';
import { SkillService } from './skills/service.js';
import { PageService } from './pages/service.js';
import { MeaningIndex, THREAD_FLOOR, THREAD_KINDS } from './graph/threads.js';
import { PageStore } from './pages/store.js';
import { freshnessReport } from './pages/freshnessReport.js';
import { pageView, pagesHomeView, type NavEntry } from './web/pageViews.js';
import { ProjectStore } from './projects/store.js';
import { checklist, serverTunnel, webAppNames } from './saved/checklist.js';
import { factsAndPages, makeSavedCopy } from './saved/savedCopy.js';
import { plural } from './web/dashboardViews.js';
import { restoreInto } from './saved/restore.js';
import { shown } from './saved/shown.js';
import { readPorts, usualPort } from './desktop/homePort.js';
import { prepareEnv, disconnect, tracesOfThisBrain, type ToolEnv, type ToolId } from './desktop/tools.js';
import { runClaudeBridge } from './desktop/claudeBridge.js';
import { toolPathFor } from './desktop/toolPath.js';
import { BackupCopy } from './desktop/backupCopy.js';
import { removeClaudeHooks, takeToolsOut } from './desktop/removeTools.js';

// One readline for the whole process: piped stdin delivers all lines at once, so a
// per-prompt interface would lose the lines after the first.
let muted = false;
let reader: { rl: Interface; lines: string[]; waiting: ((l: string | null) => void)[]; closed: boolean } | undefined;

function getReader() {
  if (reader) return reader;
  const output = new Writable({ write(chunk, _enc, cb) { if (!muted) process.stdout.write(chunk); cb(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: !!process.stdin.isTTY });
  const r = { rl, lines: [] as string[], waiting: [] as ((l: string | null) => void)[], closed: false };
  rl.on('line', (l) => { const w = r.waiting.shift(); if (w) w(l); else r.lines.push(l); });
  rl.on('close', () => { r.closed = true; for (const w of r.waiting.splice(0)) w(null); });
  return (reader = r);
}

/** Reads one line. On a TTY, hidden input is not echoed; otherwise plain line reading. */
export async function prompt(question: string, opts: { hidden?: boolean } = {}): Promise<string> {
  const r = getReader();
  process.stdout.write(question);
  const hide = !!opts.hidden && !!process.stdin.isTTY;
  muted = hide;
  const line = await new Promise<string | null>((resolve) => {
    const queued = r.lines.shift();
    if (queued !== undefined) resolve(queued);
    else if (r.closed) resolve(null);
    else r.waiting.push(resolve);
  });
  muted = false;
  if (hide) process.stdout.write('\n');
  if (line === null) throw new Error('Input closed before a value was entered');
  return line;
}

export interface CliContext { db: DB; owner: OwnerAuth; args?: string[]; embedder?: Embedder; reranker?: Reranker; /** The database file (absent in tests on :memory:). */ dbPath?: string }

async function setPassword({ owner }: CliContext): Promise<void> {
  const pw = await prompt('New password (min 12 characters): ', { hidden: true });
  const again = await prompt('Repeat password: ', { hidden: true });
  if (pw !== again) throw new Error('Passwords do not match');
  await owner.setPassword(pw);
  console.log('Password saved. Every browser is signed out: log in again with the new password.');
}

async function setupTotp({ owner }: CliContext): Promise<void> {
  const secret = generateTotpSecret();
  console.log(await QRCode.toString(otpauthUri(secret, 'owner', 'BrainAI'), { type: 'terminal', small: true }));
  console.log(`Scan the QR code, or enter this secret manually: ${secret}`);
  const code = (await prompt('Current 6-digit code: ')).trim();
  // Verify against a scratch DB so a wrong code never replaces a working secret.
  const scratch = new OwnerAuth(openDb(':memory:'), systemClock);
  scratch.setTotpSecret(secret);
  if (!scratch.verifyTotp(code)) throw new Error('Code did not match. Nothing was saved.');
  owner.setTotpSecret(secret);
  console.log('Authenticator saved. Every browser is signed out: log in again with a code from the new entry.');
}

async function redirects({ db, args = [] }: CliContext): Promise<void> {
  const list = new RedirectAllowlist(db);
  const [sub, entry] = args;
  if (sub === 'list') for (const e of list.list()) console.log(e);
  else if (sub === 'add' && entry) { list.add(entry); console.log(`Added ${entry}`); }
  else if (sub === 'remove' && entry) { list.remove(entry); console.log(`Removed ${entry}`); }
  else throw new Error('Usage: redirects list | add <entry> | remove <entry>');
}

/** Project aliases: another name a project is saved, briefed and searched under. Adding one moves its memories. */
async function aliases({ db, args = [] }: CliContext): Promise<void> {
  // Aliases never embed text, so no model is loaded.
  const noEmbedder = { embed: async (): Promise<Float32Array> => { throw new Error('not used'); } };
  const service = new MemoryService(new MemoryStore(db, systemClock), noEmbedder, { duplicateThreshold: 1, minRecallSimilarity: 1, recallConfidentSimilarity: 1 });
  const [sub, alias, project] = args;
  if (sub === 'list') for (const a of service.aliases()) console.log(`${a.alias} -> ${a.project}`);
  else if (sub === 'add' && alias && project) {
    const moved = service.addAlias(alias, project, { type: 'owner' });
    console.log(`${alias} is now another name of ${project} (${moved} ${moved === 1 ? 'memory' : 'memories'} moved).`);
  } else if (sub === 'remove' && alias) { service.removeAlias(alias); console.log(`Removed ${alias}`); }
  else throw new Error('Usage: aliases list | add <alias> <project> | remove <alias>');
}

const CLI_UNUSED_RESOURCE = new URL('http://localhost/mcp');

async function clients({ db, args = [] }: CliContext): Promise<void> {
  const allowlist = new RedirectAllowlist(db);
  // Only grant listing and revocation run here, which never use the resource URL.
  const provider = new MemoryOAuthProvider(db, new ClientsStore(db, allowlist, systemClock), allowlist, systemClock, CLI_UNUSED_RESOURCE);
  const [sub, grantId] = args;
  if (sub === 'list') {
    for (const g of provider.listGrants()) {
      const status = g.revokedAt ? `revoked ${g.revokedAt}` : 'active';
      console.log(`${g.id}\t${g.clientName}\tcreated ${g.createdAt}\tlast used ${g.lastUsedAt ?? 'never'}\t${status}`);
    }
  } else if (sub === 'revoke' && grantId) {
    provider.revokeGrant(grantId);
    console.log(`Revoked ${grantId}`);
  } else if (sub === 'purge-unused') {
    // The way out when anonymous registrations reached the daily cap and a real app can't register.
    // A registration whose sign-in is waiting on the consent page is kept.
    const n = db.prepare(`DELETE FROM oauth_clients WHERE is_cimd = 0
      AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.client_id)
      AND NOT EXISTS (SELECT 1 FROM oauth_pending p WHERE p.client_id = oauth_clients.client_id AND p.expires_at > ?)`)
      .run(systemClock().toISOString()).changes;
    console.log(`Deleted ${n} unused ${n === 1 ? 'registration' : 'registrations'}.`);
  } else throw new Error('Usage: clients list | revoke <grantId> | purge-unused');
}

/**
 * Scores recall against a file of questions (default: recall-test.json in the data folder). Changes nothing.
 * `--json <file>` writes the scores and each question's rank; `--against <file>` (an earlier --json) lists the
 * questions gained and lost within the first result and within the limit. `--no-alt` leaves out each question's other
 * phrasings (`alt`), to measure what they add. A file may also hold real searches with every fact they needed, asked as the
 * assistant asked them, and page sections (src/mcp/searchTest.ts): each kind gets a report of its own.
 */
async function recallTest({ db, args = [], embedder: given, reranker, dbPath }: CliContext): Promise<void> {
  const config = loadConfig(process.env);
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`Usage: cli recall-test [file] [--json <out>] [--against <earlier json>] [--limit <1-20>] [--no-alt] [--reembed] [--alt-pool-weight <n>] [--alt-rerank-margin <n|inf>] [--alt-pool-reserve <n>]`);
    return v;
  };
  const jsonOut = flag('--json');
  const against = flag('--against');
  // B9: assistants get up to 12 results; --limit 12 measures that (the default stays 8, comparable with earlier runs).
  const limitArg = flag('--limit');
  const limit = limitArg === undefined ? DEFAULT_LIMIT : Number(limitArg);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error(`recall-test --limit must be a whole number from 1 to 20; got ${limitArg}`);
  // Step 2 B1: try other weights for the assistant's extra phrasings without changing the defaults.
  const num = (name: string, fallback: number, allowInf: boolean): number => {
    const v = flag(name);
    if (v === undefined) return fallback;
    const trimmed = v.trim();
    const n = allowInf && trimmed.toLowerCase() === 'inf' ? Infinity : Number(trimmed);
    if (trimmed === '' || !(n >= 0) || (!allowInf && !Number.isFinite(n))) {
      throw new Error(`recall-test ${name} must be a number from 0${allowInf ? ' (or inf)' : ''}; got ${v}`);
    }
    return n;
  };
  const altPoolWeight = num('--alt-pool-weight', config.embedModel.altPoolWeight, false);
  const altRerankMargin = num('--alt-rerank-margin', config.embedModel.altRerankMargin, true);
  const reserveArg = flag('--alt-pool-reserve');
  const altPoolReserve = reserveArg === undefined ? config.embedModel.altPoolReserve : Number(reserveArg);
  if (!Number.isInteger(altPoolReserve) || altPoolReserve < 0) throw new Error(`recall-test --alt-pool-reserve must be a whole number from 0; got ${reserveArg}`);
  const file = args.find((a, i) => !a.startsWith('--') && !['--json', '--against', '--limit', '--alt-pool-weight', '--alt-rerank-margin', '--alt-pool-reserve'].includes(args[i - 1] ?? ''));
  const { questions, searches, sections } = parseTestFile(readFileSync(file ?? join(config.dataDir, 'recall-test.json'), 'utf8'));
  const embedder = given ?? await createLocalEmbedder({ modelDir: config.modelDir, allowRemote: false, model: config.embedModel });
  // The questions are asked with the configured model. A brain made by another one is never switched behind the
  // owner's back (it may be the live one, with the server running): only on a copy, with --reembed.
  const made = modelOf(db);
  if (made !== null && made.model !== config.embedModel.id && !args.includes('--reembed')) {
    throw new Error(`recall-test: this brain's vectors were made by ${made.model}, not ${config.embedModel.id}. Run it on a copy with --reembed (it rebuilds the copy's vectors), or set EMBED_MODEL=${made.model} to test the model it has.`);
  }
  await ensureEmbeddings(db, dbPath ?? ':memory:', embedder, config.embedModel);
  const store = new MemoryStore(db, systemClock);
  // What assistants get: the server's reranker setting.
  const used = reranker ?? await startReranker(config);
  const service = new MemoryService(store, embedder, {
    duplicateThreshold: config.duplicateThreshold,
    minRecallSimilarity: config.minRecallSimilarity,
    recallConfidentSimilarity: config.recallConfidentSimilarity,
    recallWindow: config.recallWindow,
    keywordWeight: config.embedModel.keywordWeight,
    rerankPrior: config.embedModel.rerankPrior,
    ownerSaidWeight: config.ownerSaidWeight ?? config.embedModel.ownerSaidWeight,
    closeFacts: config.embedModel.closeFacts,
    deletedMargin: config.embedModel.deletedMargin,
    altPoolWeight,
    altRerankMargin,
    altPoolReserve,
    keywordPlaces: config.embedModel.keywordPlaces,
    linkExpansion: config.linkExpansion,
    reranker: used,
  });
  const how = { alt: !args.includes('--no-alt') };
  const out: Record<string, unknown> = {};
  const before = against === undefined ? undefined : JSON.parse(readFileSync(against, 'utf8')) as { perQuestion?: Ranked[]; perSection?: Ranked[]; perSearch?: Reached[] };
  const changes = (was: Ranked[] | undefined, now: Ranked[], k: number): void => {
    if (was === undefined) return;
    const { gained, lost } = comparePaired(was, now, k);
    console.log(`\nGained within ${k}: ${gained.length}${gained.map((q) => `\n  "${q}"`).join('')}`);
    console.log(`Lost within ${k}: ${lost.length}${lost.map((q) => `\n  "${q}"`).join('')}`);
  };
  if (questions.length > 0 || searches.length + sections.length === 0) {
    const report = await runRecallTest(service, questions, limit, how);
    console.log(formatReport(report));
    const perQuestion = report.results.map((r) => ({ id: r.q, rank: r.rank }));
    Object.assign(out, { limit: report.limit, summary: report.summary, byTag: report.byTag, perQuestion });
    for (const k of [1, report.limit]) changes(before?.perQuestion, perQuestion, k);
  }
  if (searches.length > 0) {
    const report = await runSearchTest(service, searches, how);
    console.log(formatSearchReport(report));
    const perSearch = report.results.map((r) => ({ id: r.q, needed: r.needed, inFull: r.inFull, withinReach: r.withinReach }));
    Object.assign(out, { searches: report.summary, searchesByTag: report.byTag, perSearch });
    if (before?.perSearch) {
      const was = new Map(before.perSearch.map((r) => [r.id, r]));
      for (const [what, of] of [['in full', (r: Reached) => r.inFull], ['within reach', (r: Reached) => r.withinReach]] as const) {
        const both = perSearch.filter((r) => was.has(r.id)).map((r) => ({ id: r.id, by: of(r) - of(was.get(r.id)!) }));
        const [more, fewer] = [both.filter((r) => r.by > 0), both.filter((r) => r.by < 0)];
        console.log(`\nMore needed facts ${what}: ${more.length} searches; fewer: ${fewer.length}${fewer.map((r) => `\n  "${r.id}" (${r.by})`).join('')}`);
      }
    }
  }
  if (sections.length > 0) {
    const pages = new PageService(new PageStore(db, systemClock), embedder, service, new ProjectStore(db, systemClock), store, systemClock,
      { keywordWeight: config.embedModel.keywordWeight, reranker: used, ranking: () => config.embedModel });
    const report = await runSectionTest(service, pages, sections, how);
    console.log(formatSectionReport(report));
    const perSection = report.results.map((r) => ({ id: r.q, rank: r.rank }));
    Object.assign(out, { sections: report.summary, sectionsByTag: report.byTag, perSection });
    for (const k of [1, PAGE_HITS]) changes(before?.perSection, perSection, k);
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(out, null, 2));
}
type Ranked = { id: string; rank: number | null };
type Reached = { id: string; inFull: number; withinReach: number };

/** Writes every active memory as Markdown to the given file, or prints it. Changes nothing. */
async function exportCommand({ db, args = [] }: CliContext): Promise<void> {
  const markdown = exportMarkdown(new MemoryStore(db, systemClock), 'BrainAI', systemClock());
  if (args[0]) {
    writeFileSync(args[0], markdown);
    console.log(`Exported to ${args[0]}`);
  } else process.stdout.write(markdown);
}


/**
 * Writes every page and fact as Markdown into a folder (scripts/export-brain.sh commits it to git). It only reads, so it
 * needs no embedding model: the page service gets one that refuses to be used.
 */
async function exportBrain({ db, args = [] }: CliContext): Promise<void> {
  const dir = args[0];
  if (!dir) throw new Error('Usage: cli export-brain <folder>');
  const memoryStore = new MemoryStore(db, systemClock);
  const noModel: Embedder = { embed: async () => { throw new Error('export-brain never embeds'); } };
  const memories = new MemoryService(memoryStore, noModel, { duplicateThreshold: 1, minRecallSimilarity: 1, recallConfidentSimilarity: 1 });
  const pages = new PageService(new PageStore(db, systemClock), noModel, memories, new ProjectStore(db, systemClock), memoryStore, systemClock);
  const tree = exportTree({ pages, memoryStore, memories, skills: new SkillService(db, systemClock) }, systemClock());
  const r = writeTree(dir, tree);
  const pageFiles = [...tree.keys()].filter((k) => k.startsWith('pages/')).length;
  const factFiles = [...tree.keys()].filter((k) => k.startsWith('facts/')).length;
  console.log(`export-brain: ${pageFiles} pages, ${factFiles} fact files (written ${r.written}, removed ${r.removed})`);
  if (r.skipped.length > 0) console.log(`export-brain: left alone, because the path has a link on the way or a name that is not allowed (it climbs out of the folder, or holds a backslash or colon): ${r.skipped.slice(0, 10).map((p) => shown(p)).join(', ')}${r.skipped.length > 10 ? ` and ${r.skipped.length - 10} more` : ''}`);
}

/**
 * Makes the saved folder (archive, Markdown, README) inside <parentDir> and prints its path on the last line. It runs on
 * a server, so the checklist is the server's: the web apps from the grants and the tunnel from PUBLIC_URL's host.
 * Like export-brain it only reads, so nothing here needs an embedding model.
 */
async function saveCopy({ db, args = [], dbPath }: CliContext): Promise<void> {
  // --app: the desktop app's own brain (the Windows uninstaller's copy before it deletes the data): the app's checklist.
  const app = args.includes('--app');
  const parent = args.filter((a) => a !== '--app')[0] ?? (app ? process.env.BRAINAI_COPY_TO : undefined);
  if (!parent) throw new Error('Usage: cli save-copy <parentDir> [--app] (--app may take the folder from BRAINAI_COPY_TO)');
  if (!dbPath) throw new Error('save-copy needs the database file');
  const memoryStore = new MemoryStore(db, systemClock);
  const noModel: Embedder = { embed: async () => { throw new Error('save-copy never embeds'); } };
  const memories = new MemoryService(memoryStore, noModel, { duplicateThreshold: 1, minRecallSimilarity: 1, recallConfidentSimilarity: 1 });
  const pages = new PageService(new PageStore(db, systemClock), noModel, memories, new ProjectStore(db, systemClock), memoryStore, systemClock);
  const kept: string[] = [];
  let tunnel: { hostname: string | null; deleted: boolean } | null = app ? null : serverTunnel(process.env.PUBLIC_URL);
  if (app) {
    // As the in-app Remove: a Cloudflare route in reach.json is a name the owner must delete in their DNS, and a second backup folder still has copies.
    try {
      const reach = JSON.parse(readFileSync(join(dirname(dbPath), 'reach.json'), 'utf8')) as { via?: unknown; url?: unknown };
      if (reach.via === 'cloudflare' && typeof reach.url === 'string') tunnel = { hostname: new URL(reach.url).hostname || null, deleted: false };
    } catch { /* no Reach, or an unreadable file */ }
    const second = new BackupCopy(dirname(dbPath)).folder();
    if (second) kept.push(`Your second backup folder still has copies of your brain: ${second}`);
  }
  const lines = checklist({ install: app ? 'app' : 'server', webApps: webAppNames(db), tunnel, leftTools: [], kept });
  const r = await makeSavedCopy({ db, dataDir: dirname(dbPath), pages, memoryStore, memories, skills: new SkillService(db, systemClock) }, parent, systemClock(), lines);
  console.log(`save-copy: ${plural(r.facts, 'fact', 'facts')}, ${plural(r.pages, 'page', 'pages')}`);
  console.log(r.folder);
}

/**
 * The "may be out of date" dry run: counts, ids and timings only (titles with --names, for the owner). It only reads,
 * so the page service gets an embedder that refuses to be used. Run it on a copy: opening a database migrates it.
 */
async function freshness({ db, args = [] }: CliContext): Promise<void> {
  const memoryStore = new MemoryStore(db, systemClock);
  const noModel: Embedder = { embed: async () => { throw new Error('freshness never embeds'); } };
  const memories = new MemoryService(memoryStore, noModel, { duplicateThreshold: 1, minRecallSimilarity: 1, recallConfidentSimilarity: 1 });
  const pages = new PageService(new PageStore(db, systemClock), noModel, memories, new ProjectStore(db, systemClock), memoryStore, systemClock);
  const nav = (): NavEntry[] => pages.headers().map((p) => ({ id: p.id, title: p.title, area: pages.areaOf(p) }));
  const lines = freshnessReport({ pages, memoryStore, memories }, {
    names: args.includes('--names'),
    time: args.includes('--time'),
    // What the reading view and the Pages tab render, without the parts that do not depend on the flag.
    render: {
      page: (p, flag) => pageView({
        page: p, nav: nav(), area: pages.areaOf(p), versions: p.version, sections: pages.sections(p.id), resolve: pages.resolver(),
        project: p.project === null ? null : memories.projectNamed(p.project), live: null, related: [], linkedFrom: [], notes: [], flag,
      }).value,
      home: (all, flags) => pagesHomeView({
        nav: nav(), recent: all.slice(0, 8).map((p) => ({ page: p, area: pages.areaOf(p), summary: '', stale: Boolean(flags.get(p.id)) })),
        start: all.filter((p) => p.project === null && p.area === 'start'), withoutPage: [], moved: null,
        stale: all.filter((p) => flags.get(p.id)).map((p) => ({ page: p, flag: flags.get(p.id)!, noteOpen: false })),
      }).value,
    },
  });
  for (const l of lines) console.log(l);
}

/** B2: `cli tidy-stats <project>`: facts, the project_brief size and what it shortens or leaves out (compare before and after a tidy). */
async function tidyStatsCommand({ db, args = [] }: CliContext): Promise<void> {
  const project = args[0];
  if (!project || project.startsWith('--')) throw new Error('Usage: cli tidy-stats <project>');
  console.log(formatTidyStats(await tidyStats(db, project)));
}

/** `cli call-stats [days]`: how the tool calls of the last days went (default 7). Changes nothing. */
async function callStatsCommand({ db, args = [] }: CliContext): Promise<void> {
  const days = Number(args[0] ?? 7);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('Usage: cli call-stats [days] (1 to 365)');
  console.log(formatCallStats(callStats(db, days)));
}

export const COMMANDS: Record<string, (ctx: CliContext) => Promise<void>> = {
  freshness,
  'export-brain': exportBrain,
  'save-copy': saveCopy,
  'set-password': setPassword,
  'setup-totp': setupTotp,
  redirects,
  aliases,
  clients,
  'recall-test': recallTest,
  'tidy-stats': tidyStatsCommand,
  'call-stats': callStatsCommand,
  export: exportCommand,
};

/**
 * Brings a saved copy into an empty brain. It is not in COMMANDS because it must run before the database is opened:
 * opening would migrate and hold the file that is about to be replaced.
 */
async function restoreCommand(args: string[], dataDir: string): Promise<number> {
  if (!args[0]) {
    console.error('Usage: cli restore <file>  (Stop BrainAI first. Brings a saved archive brainai-saved-….tar.gz, or a backup file memory-….db, into an empty brain.)');
    return 2;
  }
  try {
    const r = await restoreInto(args[0], dataDir);
    console.log(`Restored ${factsAndPages(r.facts, r.pages)}. Now set the password and authenticator.`);
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
}

/**
 * The Windows uninstaller's step: takes this brain's entries out of the owner's tools before the app goes, the same way
 * Settings › Remove BrainAI does (tools, their sign-ins, save reminders, Claude Code's hooks) leaving every `.brainai-backup` beside its original. The tools are looked for on the PATH the app connected them on (toolPathFor). DATA_DIR is the
 * app-data folder: the port is in its brainai.json, the server's data in its `data` folder. The database is opened lightly
 * (no migrations, no backups, no server needed). It never fails the uninstaller: no file means nothing to do, and every
 * problem goes to stderr with exit code 0.
 */
async function disconnectToolsCommand(dataDir: string): Promise<number> {
  try {
    // The usual port, not the running one: after a temporary run `port` is a one-off address and the apps are connected to `home`.
    const ports = readPorts(join(dataDir, 'brainai.json'));
    const port = usualPort(ports);
    if (port === null) return 0;
    const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
    if (!home) return 0;
    const dbFile = join(dataDir, 'data', 'memory.db');
    const mcpUrl = `http://localhost:${port}/mcp`;
    const previousUrls = ports.previous.map((p) => `http://localhost:${p}/mcp`);
    /** Runs `fn` on the brain's database, opened lightly; nothing when there is no database. */
    const withDb = <T>(fn: (db: DB) => T): T | undefined => {
      if (!existsSync(dbFile)) return undefined;
      const db = new Database(dbFile, { fileMustExist: true, timeout: 5000 });
      try { return fn(db); } finally { db.close(); }
    };
    const env: ToolEnv = {
      home,
      path: toolPathFor({ platform: process.platform, path: process.env.PATH ?? process.env.Path, home, appData: process.env.APPDATA, localAppData: process.env.LOCALAPPDATA, programFiles: process.env.ProgramFiles }),
      platform: process.platform,
      mcpUrl,
      previousUrls,
      rules: () => '',
      // Claude's desktop app: the server's data is in <app data>/data (DATA_DIR here is the app data folder), and its key
      // is revoked in that database directly, as no server is running.
      bridge: { node: process.execPath, cli: fileURLToPath(import.meta.url), dataDir: join(dataDir, 'data'), portFile: join(dataDir, 'brainai.json') },
      revokeKey: (grantId) => { try { withDb((db) => providerOn(db, mcpUrl).revokeGrant(grantId)); } catch (e) { console.error(`revoking a key: ${e instanceof Error ? e.message : String(e)}`); } },
      // The tools' own sign-ins end too, by app name, as Disconnect in the app does: a reinstall over kept data must not show them as signed in.
      endSignIns: (toolName) => {
        try {
          return withDb((db) => {
            const provider = providerOn(db, mcpUrl);
            const live = provider.listGrants().filter((g) => !g.revokedAt && g.clientName.toLowerCase().startsWith(toolName.toLowerCase()));
            for (const g of live) provider.revokeGrant(g.id);
            return live.length;
          }) ?? 0;
        } catch (e) {
          console.error(`ending ${toolName}'s sign-ins: ${e instanceof Error ? e.message : String(e)}`);
          return 0;
        }
      },
    };
    await prepareEnv(env); // a tool installed or a Node folder added since the session started, and which left-behind ports are really stale
    const kept: string[] = [];
    const handled: string[] = [];
    const step = async (what: string, fn: () => Promise<void> | void) => {
      try { await fn(); } catch (e) { console.error(`${what}: ${e instanceof Error ? e.message : String(e)}`); }
    };
    await step('tools', async () => {
      for (const l of (await takeToolsOut(env, kept)).leftTools) console.error(`${l.name}: ${l.reason}`);
    });
    await step("Claude Code's hooks", async () => { await removeClaudeHooks(env, kept, handled, { dropBackup: false }); });
    for (const k of kept) console.error(k);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
  }
  return 0;
}

/** The OAuth provider on a lightly opened database (listing and revoking grants never use the address or fetch). */
function providerOn(db: DB, mcpUrl: string): MemoryOAuthProvider {
  const allow = new RedirectAllowlist(db);
  return new MemoryOAuthProvider(db, new ClientsStore(db, allow, systemClock), allow, systemClock, new URL(mcpUrl));
}

/** `deps.embedder` and `deps.reranker` replace the local models (tests). */
export async function main(argv: string[], deps: { embedder?: Embedder; reranker?: Reranker } = {}): Promise<number> {
  const dir = process.env.DATA_DIR ?? './data';
  if (argv[0] === 'restore') return restoreCommand(argv.slice(1), dir);
  if (argv[0] === 'disconnect-tools') return disconnectToolsCommand(dir);
  // The uninstaller's copy must never create an empty brain: no database means nothing to save.
  if (argv[0] === 'save-copy' && argv.includes('--app') && !existsSync(join(dir, 'memory.db'))) {
    console.error(`save-copy --app: there is no memory.db in ${dir}; nothing to save.`);
    return 3;
  }
  // Claude's desktop app runs this; stdout carries only MCP messages. It reads BRAINAI_DATA_DIR and BRAINAI_PORT_FILE.
  if (argv[0] === 'claude-bridge') {
    await runClaudeBridge(process.env);
    return 0;
  }
  const handler = COMMANDS[argv[0] ?? ''];
  if (!handler) {
    console.error(`Usage: cli <${[...Object.keys(COMMANDS), 'restore', 'disconnect-tools', 'claude-bridge'].join('|')}>`);
    return 2;
  }
  mkdirSync(dir, { recursive: true });
  const db = openDb(`${dir}/memory.db`);
  try {
    await handler({ db, owner: new OwnerAuth(db, systemClock), args: argv.slice(1), embedder: deps.embedder, reranker: deps.reranker, dbPath: `${dir}/memory.db` });
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    db.close();
    reader?.rl.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
