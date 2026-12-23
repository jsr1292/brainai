import { DEVICE_DAYS } from './auth/sessions.js';
import Database from 'better-sqlite3';
import { busy } from './busyMarker.js';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export type DB = Database.Database;

const MIGRATION_1 = `
CREATE TABLE memories(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('profile','decision','summary')),
  content TEXT NOT NULL,
  project TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  embedding BLOB NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
  last_recalled_at TEXT,
  deleted_at TEXT, deleted_by TEXT
);
CREATE INDEX memories_kind ON memories(kind) WHERE deleted_at IS NULL;
CREATE VIRTUAL TABLE memories_fts USING fts5(memory_id UNINDEXED, content, project, tags,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE TABLE memory_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL REFERENCES memories(id),
  action TEXT NOT NULL CHECK(action IN ('update','delete','restore')),
  content TEXT NOT NULL, project TEXT, tags TEXT NOT NULL,
  changed_at TEXT NOT NULL, changed_by TEXT NOT NULL
);
CREATE TABLE profile_suggestions(
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK(action IN ('add','update','delete')),
  memory_id TEXT REFERENCES memories(id),
  content TEXT, tags TEXT NOT NULL DEFAULT '[]',
  suggested_at TEXT NOT NULL, suggested_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  resolved_at TEXT
);
CREATE TABLE owner(id INTEGER PRIMARY KEY CHECK(id = 1), password_hash TEXT, totp_secret TEXT, totp_last_step INTEGER);
CREATE TABLE sessions(token_hash TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, user_agent TEXT,
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE redirect_allowlist(entry TEXT PRIMARY KEY, added_at TEXT NOT NULL);
CREATE TABLE oauth_clients(client_id TEXT PRIMARY KEY, client_name TEXT, metadata TEXT NOT NULL,
  is_cimd INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, fetched_at TEXT);
CREATE TABLE oauth_pending(id TEXT PRIMARY KEY, client_id TEXT NOT NULL, params TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE oauth_grants(id TEXT PRIMARY KEY, client_id TEXT NOT NULL, created_at TEXT NOT NULL,
  last_used_at TEXT, revoked_at TEXT);
CREATE TABLE oauth_codes(code_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
  client_id TEXT NOT NULL, code_challenge TEXT NOT NULL, redirect_uri TEXT NOT NULL, resource TEXT,
  expires_at TEXT NOT NULL, used_at TEXT);
CREATE TABLE oauth_tokens(token_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
  type TEXT NOT NULL CHECK(type IN ('access','refresh')), resource TEXT,
  expires_at TEXT NOT NULL, revoked_at TEXT);
INSERT INTO redirect_allowlist(entry, added_at) VALUES
  ('https://claude.ai/api/mcp/auth_callback', datetime('now')),
  ('https://claude.com/api/mcp/auth_callback', datetime('now')),
  ('loopback', datetime('now'));
`;

/** Duplicate pairs the owner chose to keep ("Keep both"); ids are stored sorted. */
const MIGRATION_2 = `
CREATE TABLE dismissed_pairs(a TEXT, b TEXT, PRIMARY KEY(a, b));
`;

/** When a refresh token was used up by rotation, as opposed to revoked, so a replay soon after can be forgiven. */
const MIGRATION_3 = `
ALTER TABLE oauth_tokens ADD COLUMN rotated_at TEXT;
`;

/** Project pairs the owner said are different projects ("Different projects"); names are stored sorted. */
const MIGRATION_4 = `
CREATE TABLE dismissed_projects(a TEXT, b TEXT, PRIMARY KEY(a, b));
`;

/** One row per MCP tool call (who and which tool, never the arguments), counted in the weekly digest. */
const MIGRATION_5 = `
CREATE TABLE tool_calls(at TEXT NOT NULL, client TEXT NOT NULL, tool TEXT NOT NULL);
CREATE INDEX tool_calls_at ON tool_calls(at);
`;

/**
 * Keyword search matches word forms ("battery" finds "batteries"): the full-text index is rebuilt with the Porter
 * stemmer. It is English-only but applied to queries and memories alike, so Spanish words still match themselves.
 */
const MIGRATION_6 = `
DROP TABLE memories_fts;
CREATE VIRTUAL TABLE memories_fts USING fts5(memory_id UNINDEXED, content, project, tags,
  tokenize = 'porter unicode61 remove_diacritics 2');
INSERT INTO memories_fts(memory_id, content, project, tags)
  SELECT m.id, m.content, COALESCE(m.project, ''),
    COALESCE((SELECT group_concat(value, ' ') FROM json_each(m.tags)), '')
  FROM memories m WHERE m.deleted_at IS NULL;
`;

/**
 * Discussions: several assistants answer one question in rounds. Replies are unique per voice (author + model) per
 * round. Clients get a display name and grants an access level ('full' or 'discussions' only).
 */
const MIGRATION_7 = `
CREATE TABLE discussions(id TEXT PRIMARY KEY, title TEXT NOT NULL, question TEXT NOT NULL, project TEXT,
  opened_by TEXT NOT NULL, opened_model TEXT NOT NULL, opened_at TEXT NOT NULL, round INTEGER NOT NULL DEFAULT 1,
  ask TEXT NOT NULL DEFAULT '[]', include_limited INTEGER NOT NULL DEFAULT 1,
  closed_at TEXT, decision TEXT, decision_memory_id TEXT, deleted_at TEXT);
CREATE TABLE discussion_posts(id INTEGER PRIMARY KEY, discussion_id TEXT NOT NULL REFERENCES discussions(id),
  round INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL, model TEXT NOT NULL, voice_key TEXT NOT NULL,
  text TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE UNIQUE INDEX discussion_one_reply ON discussion_posts(discussion_id, round, voice_key) WHERE kind = 'reply';
CREATE TABLE discussion_files(discussion_id TEXT NOT NULL REFERENCES discussions(id), name TEXT NOT NULL,
  content TEXT NOT NULL, size INTEGER NOT NULL, added_by TEXT NOT NULL, added_at TEXT NOT NULL, PRIMARY KEY(discussion_id, name));
ALTER TABLE oauth_clients ADD COLUMN display_name TEXT;
ALTER TABLE oauth_grants ADD COLUMN access TEXT NOT NULL DEFAULT 'full';
`;

/** The reply a file came with (NULL: attached when the discussion was opened), so round 1 can hide reply files. */
const MIGRATION_8 = `
ALTER TABLE discussion_files ADD COLUMN post_id INTEGER REFERENCES discussion_posts(id);
`;

/**
 * Suggestions are no longer only for the profile: a memory that reads like an instruction to assistants is held too,
 * so a suggestion records the kind and project to save it under and why it was held (NULL: a profile change).
 */
const MIGRATION_9 = `
ALTER TABLE profile_suggestions ADD COLUMN kind TEXT NOT NULL DEFAULT 'profile';
ALTER TABLE profile_suggestions ADD COLUMN project TEXT;
ALTER TABLE profile_suggestions ADD COLUMN reason TEXT;
`;

/**
 * Other names of a project (an alias always points at a real project name), and devices the owner has logged in
 * from (hashed cookie tokens), which skip the login limit shared by all addresses.
 */
const MIGRATION_10 = `
CREATE TABLE project_aliases(alias TEXT PRIMARY KEY, project TEXT NOT NULL, added_at TEXT NOT NULL, added_by TEXT NOT NULL);
CREATE TABLE known_devices(token_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_used_at TEXT NOT NULL);
`;

/**
 * Memories can be roadmaps (one per project: what is left). SQLite cannot change a CHECK constraint in place, so the
 * table is rebuilt (sqlite.org/lang_altertable.html, "other kinds of table schema changes"), with foreign keys off
 * so memory_history and profile_suggestions keep pointing at it; rowid order (the tie-break of list order) is kept.
 */
const MIGRATION_11 = `
CREATE TABLE memories_new(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('profile','decision','summary','roadmap')),
  content TEXT NOT NULL,
  project TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  embedding BLOB NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
  last_recalled_at TEXT,
  deleted_at TEXT, deleted_by TEXT
);
INSERT INTO memories_new(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by, last_recalled_at, deleted_at, deleted_by)
  SELECT id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by, last_recalled_at, deleted_at, deleted_by
  FROM memories ORDER BY rowid;
DROP TABLE memories;
ALTER TABLE memories_new RENAME TO memories;
CREATE INDEX memories_kind ON memories(kind) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX memories_one_roadmap ON memories(project) WHERE kind = 'roadmap' AND deleted_at IS NULL;
`;

/** The projects a read-only grant (access 'projects') may read, as a JSON array; NULL for other access levels. */
const MIGRATION_12 = `
ALTER TABLE oauth_grants ADD COLUMN projects TEXT;
`;

/**
 * Projects become first-class: one row per project with its area, one-line description, owner-set state and pin.
 * Filled from the live non-profile memories; a roadmap's "done"/"parked" tags become the state and leave the tags.
 */
const MIGRATION_13 = `
CREATE TABLE projects(
  name TEXT PRIMARY KEY,
  one_liner TEXT,
  area TEXT CHECK(area IN ('apps','home','tools','work','personal')),
  state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('idea','open','parked','done','archived')),
  state_changed_at TEXT NOT NULL,
  pinned_at TEXT,
  folder TEXT,
  remotes TEXT NOT NULL DEFAULT '[]',
  url TEXT,
  snoozed_until TEXT,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
);
INSERT INTO projects(name, area, state, state_changed_at, created_at, created_by, updated_at, updated_by)
SELECT p.project,
  CASE WHEN p.project IN ('career','finances','investments','health','leisure','preferences') THEN 'personal' END,
  COALESCE((SELECT CASE
      WHEN EXISTS (SELECT 1 FROM json_each(r.tags) WHERE value = 'done') THEN 'done'
      WHEN EXISTS (SELECT 1 FROM json_each(r.tags) WHERE value = 'parked') THEN 'parked' END
    FROM memories r WHERE r.project = p.project AND r.kind = 'roadmap' AND r.deleted_at IS NULL), 'open'),
  strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'migration',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'migration'
FROM (SELECT DISTINCT COALESCE(a.project, m.project) AS project FROM memories m LEFT JOIN project_aliases a ON a.alias = m.project
      WHERE m.project IS NOT NULL AND m.kind != 'profile' AND m.deleted_at IS NULL) p;
UPDATE memories SET tags = (SELECT json_group_array(value) FROM json_each(memories.tags) WHERE value NOT IN ('parked','done'))
WHERE kind = 'roadmap';
UPDATE memories_fts SET tags = COALESCE((SELECT group_concat(j.value, ' ') FROM memories m, json_each(m.tags) j WHERE m.id = memories_fts.memory_id), '')
WHERE memory_id IN (SELECT id FROM memories WHERE kind = 'roadmap');
`;

/**
 * Growth: what assistants noticed about how the owner works. Kept apart from memories, so it never reaches recall,
 * briefs or the profile. A repeat of the same moment adds an evidence row instead of a new observation.
 */
const MIGRATION_14 = `
CREATE TABLE observations(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('strength','improve')),
  area TEXT NOT NULL CHECK(area IN ('planning','briefing','testing','reviewing','understanding','finishing','git','security','deploying','product')),
  project TEXT,
  summary TEXT NOT NULL,
  practise TEXT,
  embedding BLOB NOT NULL,
  evidence_count INTEGER NOT NULL DEFAULT 1,
  reaction TEXT CHECK(reaction IN ('agree','disagree','dismiss')),
  reacted_at TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  last_evidence_at TEXT NOT NULL
);
CREATE INDEX observations_match ON observations(kind, area, project);
CREATE TABLE observation_evidence(
  id INTEGER PRIMARY KEY,
  observation_id TEXT NOT NULL REFERENCES observations(id),
  what TEXT NOT NULL,
  project TEXT,
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL
);
CREATE INDEX observation_evidence_of ON observation_evidence(observation_id);
`;

/**
 * Pages: long documents. Every version is kept; the current version's sections are embedded and indexed for search;
 * [[links]] are resolved at save. A page with a project takes its project's area, so `area` is only for the others.
 */
const MIGRATION_15 = `
CREATE TABLE pages(
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  project TEXT,
  area TEXT CHECK(area IN ('start','apps','home','tools','work','personal')),
  body TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
  deleted_at TEXT
);
CREATE UNIQUE INDEX pages_live_title ON pages(title_key) WHERE deleted_at IS NULL;
CREATE INDEX pages_project ON pages(project) WHERE deleted_at IS NULL;
CREATE TABLE page_versions(
  page_id TEXT NOT NULL REFERENCES pages(id),
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  project TEXT,
  area TEXT,
  body TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  saved_by TEXT NOT NULL,
  PRIMARY KEY(page_id, version)
);
CREATE TABLE page_sections(
  page_id TEXT NOT NULL REFERENCES pages(id),
  anchor TEXT NOT NULL,
  position INTEGER NOT NULL,
  heading TEXT NOT NULL,
  level INTEGER NOT NULL,
  text TEXT NOT NULL,
  embedding BLOB NOT NULL,
  instruction_like INTEGER NOT NULL,
  PRIMARY KEY(page_id, anchor)
);
CREATE VIRTUAL TABLE page_sections_fts USING fts5(page_id UNINDEXED, anchor UNINDEXED, heading, text,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE TABLE page_links(
  from_page TEXT NOT NULL REFERENCES pages(id),
  kind TEXT NOT NULL CHECK(kind IN ('page','project','fact')),
  target TEXT NOT NULL,
  PRIMARY KEY(from_page, kind, target)
);
CREATE INDEX page_links_target ON page_links(kind, target);
`;

/** Notes for the AIs: the owner asks for a page (or one section) to be updated; an assistant resolves it with a reply. */
const MIGRATION_16 = `
CREATE TABLE notes(
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id),
  anchor TEXT,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','withdrawn')),
  reply TEXT,
  resolved_at TEXT,
  resolved_by TEXT
);
CREATE INDEX notes_page ON notes(page_id, status);
`;

/** The Mac's folder reports: a device token per Mac (only its hash), its latest report, and folders the owner ignores. */
const MIGRATION_17 = `
CREATE TABLE device_tokens(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_report_at TEXT,
  revoked_at TEXT
);
CREATE TABLE folder_reports(
  device_id TEXT PRIMARY KEY REFERENCES device_tokens(id),
  received_at TEXT NOT NULL,
  folders TEXT NOT NULL
);
CREATE TABLE ignored_folders(
  name TEXT PRIMARY KEY,
  ignored_at TEXT NOT NULL
);
`;

/**
 * The move from Outline: every exported document, the page it became (or why it was not moved, so nothing goes
 * missing unseen), and whether the owner checked it.
 */
const MIGRATION_18 = `
CREATE TABLE page_imports(
  outline_id TEXT PRIMARY KEY,
  page_id TEXT REFERENCES pages(id),
  collection TEXT NOT NULL,
  title TEXT NOT NULL,
  original TEXT NOT NULL,
  outline_updated_at TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  checked_at TEXT,
  status TEXT NOT NULL DEFAULT 'imported' CHECK(status IN ('imported','refused','conflict')),
  reason TEXT
);
`;

/** Growth's daily cap counts per connection (its OAuth client id), not per connection name, which is not unique. */
const MIGRATION_19 = `
ALTER TABLE observations ADD COLUMN created_by_client TEXT;
CREATE INDEX observations_by_client ON observations(created_by_client, created_at);
`;

/**
 * Weekly reviews: one stored week per Monday, built once from history at full scope and shown filtered. Also the
 * indexes week lookups need (memory_history had none), shared with the "may be out of date" flags.
 */
const MIGRATION_20 = `
CREATE TABLE weekly_reviews(
  monday TEXT PRIMARY KEY, format INTEGER NOT NULL, body TEXT NOT NULL,
  built_at TEXT NOT NULL, built_by TEXT NOT NULL, opened_at TEXT, dismissed_at TEXT
);
CREATE INDEX memory_history_memory ON memory_history(memory_id, changed_at);
CREATE INDEX memory_history_changed ON memory_history(changed_at);
CREATE INDEX memory_history_project ON memory_history(project, changed_at);
CREATE INDEX memories_created ON memories(created_at);
CREATE INDEX memories_project_kind ON memories(project, kind, created_at) WHERE deleted_at IS NULL;
CREATE INDEX page_versions_saved ON page_versions(saved_at);
CREATE INDEX observation_evidence_added ON observation_evidence(added_at);
`;

/**
 * The graph (round 2 section 15): where each project runs, and the meaning links between facts and page sections of
 * different projects, worked out once per save. kind 'm' = fact (id = memory id, anchor ''), 's' = page section
 * (id = page id, anchor = section anchor). A pair is stored once, smaller key first. Projects are never stored here: an
 * item's project is looked up when reading, through project_aliases.
 */
const MIGRATION_21 = `
ALTER TABLE projects ADD COLUMN runs_on TEXT NOT NULL DEFAULT '[]';
CREATE TABLE meaning_links(
  a_kind TEXT NOT NULL CHECK (a_kind IN ('m','s')), a_id TEXT NOT NULL, a_anchor TEXT NOT NULL DEFAULT '',
  b_kind TEXT NOT NULL CHECK (b_kind IN ('m','s')), b_id TEXT NOT NULL, b_anchor TEXT NOT NULL DEFAULT '',
  similarity REAL NOT NULL,
  PRIMARY KEY(a_kind, a_id, a_anchor, b_kind, b_id, b_anchor)
);
CREATE INDEX meaning_links_b ON meaning_links(b_kind, b_id, b_anchor);
CREATE TABLE meaning_indexed(
  kind TEXT NOT NULL CHECK (kind IN ('m','s')), id TEXT NOT NULL, anchor TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL, indexed_at TEXT NOT NULL,
  PRIMARY KEY(kind, id, anchor)
);
`;

/**
 * Superseded facts (round 2 section 16): which fact replaced which. A fact is replaced while it has a row here with
 * undone_at NULL; undoing sets undone_at, replacing again adds a row. Held saves keep the ids they would replace.
 */
const MIGRATION_22 = `
-- Any later migration that rebuilds \`memories\` (as migration 11 did) must add 'supersessions' to its foreignKeysOff list.
CREATE TABLE supersessions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  old_id TEXT NOT NULL REFERENCES memories(id),
  new_id TEXT NOT NULL REFERENCES memories(id),
  created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  undone_at TEXT, undone_by TEXT,
  CHECK(old_id != new_id)
);
-- At most one live replacement per fact: a second save that tries fails here, not silently.
CREATE UNIQUE INDEX supersessions_live ON supersessions(old_id) WHERE undone_at IS NULL;
CREATE INDEX supersessions_by_new ON supersessions(new_id) WHERE undone_at IS NULL;
ALTER TABLE profile_suggestions ADD COLUMN supersedes TEXT NOT NULL DEFAULT '[]';
`;

/**
 * May be out of date (round 2 section 13): when each page was last brought up to date, how and by whom. The flag
 * itself is never stored; it is worked out from the facts when a page is shown. page_checks holds the owner's
 * "Still true" taps, with the values before each one for a one-level Undo.
 */
/**
 * Each connection keeps its own name (oauth_grants.name). Every install of an app such as Codex shares one client
 * (one client ID document), so a name kept on the client renamed all of them at once. Each connection starts with
 * the name its app shows today; the client's display_name stays as the name a new consent of that app suggests.
 */
const MIGRATION_24 = `
ALTER TABLE oauth_grants ADD COLUMN name TEXT;
UPDATE oauth_grants SET name = (SELECT COALESCE(c.display_name, c.client_name) FROM oauth_clients c WHERE c.client_id = oauth_grants.client_id);
`;

/**
 * Pictures and diagrams in pages (round 2 section 12; the spec's "migration 23", renumbered). images: one row per
 * stored file, named by the hash of its cleaned bytes. page_images: the current version's pictures, filled at save
 * like page_links. image_upload_links: assistants' one-use upload links (batch I4). diagram_checks: what the owner's
 * browser saw when it drew each diagram (batch I3).
 */
const MIGRATION_25 = `
CREATE TABLE images(
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('jpeg','png','webp','gif')),
  bytes INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
  frames INTEGER NOT NULL DEFAULT 1,
  alt TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  page_id TEXT REFERENCES pages(id),
  removed_at TEXT, removed_by TEXT
);
CREATE TABLE page_images(
  page_id TEXT NOT NULL REFERENCES pages(id), image_id TEXT NOT NULL,
  PRIMARY KEY(page_id, image_id)
);
CREATE INDEX page_images_image ON page_images(image_id);
CREATE TABLE image_upload_links(
  token_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL, page_id TEXT NOT NULL REFERENCES pages(id),
  alt TEXT NOT NULL, title TEXT, created_by TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, image_id TEXT
);
CREATE TABLE diagram_checks(
  page_id TEXT NOT NULL REFERENCES pages(id), block INTEGER NOT NULL,
  version INTEGER NOT NULL, source_hash TEXT NOT NULL,
  error TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY(page_id, block)
);
`;

const MIGRATION_23 = `
ALTER TABLE pages ADD COLUMN caught_up_at TEXT;
ALTER TABLE pages ADD COLUMN caught_up_how TEXT
  CHECK(caught_up_how IN ('created','saved','key_decisions','still_true','restored','imported','migrated'));
ALTER TABLE pages ADD COLUMN caught_up_by TEXT;
ALTER TABLE page_versions ADD COLUMN caught_up_at TEXT;
CREATE TABLE page_checks(
  page_id TEXT NOT NULL REFERENCES pages(id),
  checked_at TEXT NOT NULL,
  prev_at TEXT NOT NULL, prev_how TEXT NOT NULL, prev_by TEXT NOT NULL,
  undone_at TEXT,
  PRIMARY KEY(page_id, checked_at)
);
-- Unsaved imports (version 1 with an imported page_imports row) start from Outline's date, written as the app
-- writes times (milliseconds and Z), so string comparison with memories.created_at is exact.
UPDATE pages SET caught_up_at = (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', MAX(i.outline_updated_at)) FROM page_imports i
    WHERE i.page_id = pages.id AND i.status = 'imported'),
  caught_up_how = 'imported', caught_up_by = updated_by
  WHERE version = 1 AND EXISTS (SELECT 1 FROM page_imports i WHERE i.page_id = pages.id AND i.status = 'imported');
UPDATE pages SET caught_up_at = updated_at, caught_up_how = 'migrated', caught_up_by = updated_by WHERE caught_up_at IS NULL;
`;

/** Forgetting that sticks (round 2 §17a): which deleted fact a held save matched, so the card can quote it. */
const MIGRATION_26 = `
ALTER TABLE profile_suggestions ADD COLUMN deleted_match TEXT REFERENCES memories(id);
`;

/** Guided setup (round 2 §17b): the setup text each connection reports, and the tools it last listed. */
const MIGRATION_27 = `
ALTER TABLE oauth_grants ADD COLUMN setup_version INTEGER;
ALTER TABLE oauth_grants ADD COLUMN setup_seen_at TEXT;
ALTER TABLE oauth_grants ADD COLUMN tool_names TEXT;
ALTER TABLE oauth_grants ADD COLUMN tools_seen_at TEXT;
`;

/** Shared skills (round 2 §17c): the owner's how-tos every assistant can load, Off until the owner turns them on. */
const MIGRATION_28 = `
CREATE TABLE skills(id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL, version INTEGER NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
  last_loaded_at TEXT, last_loaded_by TEXT, deleted_at TEXT);
CREATE UNIQUE INDEX skills_live_name ON skills(name) WHERE deleted_at IS NULL;
CREATE TABLE skill_versions(skill_id TEXT NOT NULL REFERENCES skills(id), version INTEGER NOT NULL, name TEXT NOT NULL,
  description TEXT NOT NULL, body TEXT NOT NULL, files TEXT NOT NULL, saved_at TEXT NOT NULL, saved_by TEXT NOT NULL,
  PRIMARY KEY (skill_id, version));
CREATE TABLE skill_files(skill_id TEXT NOT NULL REFERENCES skills(id), path TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (skill_id, path));
CREATE TABLE skill_proposals(id TEXT PRIMARY KEY, skill_id TEXT REFERENCES skills(id), name TEXT NOT NULL, description TEXT NOT NULL,
  body TEXT NOT NULL, files TEXT NOT NULL, base_version INTEGER, proposed_by TEXT NOT NULL, proposed_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','added','applied','rejected')));
`;

/** The Mac skills sync (round 2 §17c): what each device reports, and each shared skill's agreed hashes per device. */
const MIGRATION_29 = `
CREATE TABLE device_skills(device_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, hash TEXT NOT NULL,
  files INTEGER NOT NULL, bytes INTEGER NOT NULL, shareable TEXT, content TEXT, reported_at TEXT NOT NULL,
  PRIMARY KEY (device_id, name));
CREATE TABLE skill_links(skill_id TEXT NOT NULL REFERENCES skills(id), device_id TEXT NOT NULL, mac_name TEXT NOT NULL,
  mac_hash TEXT NOT NULL, brain_hash TEXT NOT NULL, force_write INTEGER NOT NULL DEFAULT 0, linked_at TEXT NOT NULL,
  PRIMARY KEY (skill_id, device_id));
`;

/** B1: two facts an assistant says can't both be true, until the owner settles them (src/memory/disagreements.ts). */
const MIGRATION_30 = `
CREATE TABLE disagreements(id TEXT PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL, pair TEXT NOT NULL UNIQUE,
  why TEXT NOT NULL, flagged_by TEXT NOT NULL, created_at TEXT NOT NULL, settled_at TEXT, settled_by TEXT,
  settled_how TEXT CHECK (settled_how IN ('a', 'b', 'both', 'gone', 'changed')), CHECK (a <> b));
`;

/** B4: a project's everyday names, which recall uses to find its facts (src/projects/store.ts checkNicknames). */
const MIGRATION_31 = `
ALTER TABLE projects ADD COLUMN nicknames TEXT NOT NULL DEFAULT '[]';
`;

/** B9: search words on a fact ('' for none); on a held save, NULL means "keep the fact's own". */
const MIGRATION_32 = `
ALTER TABLE memories ADD COLUMN keys TEXT NOT NULL DEFAULT '';
ALTER TABLE profile_suggestions ADD COLUMN keys TEXT;
`;

/**
 * Which embedding model made the stored vectors (facts, page sections, observations). A brain that already has vectors
 * was made by e5, the only model before this; an empty one gets the configured model at its first start
 * (src/memory/reembed.ts), which also re-embeds everything once whenever the configured model differs.
 */
const MIGRATION_33 = `
CREATE TABLE embedding_model(id INTEGER PRIMARY KEY CHECK(id = 1), model TEXT NOT NULL, dim INTEGER NOT NULL, embedded_at TEXT NOT NULL);
-- Vectors a re-embed has computed so far (in batches), so a stopped start resumes instead of starting over; emptied
-- once the switch is written. text_hash: a text edited between two attempts is embedded again.
CREATE TABLE embedding_staging(model TEXT NOT NULL, tbl TEXT NOT NULL, key TEXT NOT NULL, text_hash TEXT NOT NULL, embedding BLOB NOT NULL,
  PRIMARY KEY(model, tbl, key));
INSERT INTO embedding_model(id, model, dim, embedded_at)
  SELECT 1, 'e5', 384, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE EXISTS (SELECT 1 FROM memories) OR EXISTS (SELECT 1 FROM page_sections) OR EXISTS (SELECT 1 FROM observations);
`;

/**
 * The learning layer (spec 2026-11-11-learning-layer-and-projects-page): each project's hand-set status in the five
 * areas with every change kept, "not now" snoozes, and the owner's handbook topics. Work is safe is computed from the
 * Mac's folder report and only stored when set by hand.
 */
const MIGRATION_34 = `
CREATE TABLE project_checks(project TEXT NOT NULL, area TEXT NOT NULL CHECK(area IN ('safe','finish','auto','alerts','upkeep')),
  status TEXT NOT NULL CHECK(status IN ('done','look','todo','not_needed')), note TEXT, automatic INTEGER NOT NULL DEFAULT 0,
  set_by TEXT NOT NULL, set_at TEXT NOT NULL, PRIMARY KEY(project, area));
CREATE TABLE project_check_history(project TEXT NOT NULL, area TEXT NOT NULL, status TEXT NOT NULL, note TEXT, set_by TEXT NOT NULL, set_at TEXT NOT NULL);
CREATE INDEX project_check_history_at ON project_check_history(set_at);
CREATE TABLE check_snoozes(project TEXT NOT NULL, area TEXT NOT NULL, until TEXT NOT NULL, set_by TEXT NOT NULL, PRIMARY KEY(project, area));
CREATE TABLE handbook_topics(slug TEXT PRIMARY KEY, title TEXT NOT NULL, level TEXT NOT NULL CHECK(level IN ('seen','helped','alone')),
  page_id TEXT, projects TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL);
`;

/** The Map's weekly counts: how many projects stood where in each area, recorded when the Map is viewed (no job). */
const MIGRATION_35 = `
CREATE TABLE map_snapshots(week TEXT NOT NULL, area TEXT NOT NULL, status TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(week, area, status));
`;

/** Work is safe only: what the folder report said when the status was set by hand, so a later report overrides it only when worse. */
const MIGRATION_36 = `
ALTER TABLE project_checks ADD COLUMN report_at_set TEXT;
`;

/**
 * Rows saved while no search model was ready (src/models/switchable.ts) hold a zero vector of the stored size; each one
 * is listed here until a model embeds it. Triggers keep the list: a zero vector written lists the row, a real one or the
 * row's removal takes it off. Keys as embedding_staging's: a fact's or observation's id, a section's page id and anchor.
 * A later migration that rebuilds memories, page_sections or observations (a table copy, as migration 11 did) drops
 * these triggers with the old table: it must create them again, or placeholders saved after it are never embedded.
 *
 * BrainAI's own database triggers: migration 37 creates them, and openDb checks them on every open (ensureOwnTriggers),
 * because a restore or import drops every trigger of the incoming file (saved/backupFile.ts stripSignIn: the file is
 * untrusted) and migrations only run once per schema version.
 */
export const OWN_TRIGGERS: { name: string; sql: string }[] = [
  {
    name: 'memories_pending_insert',
    sql: `CREATE TRIGGER memories_pending_insert AFTER INSERT ON memories WHEN NEW.embedding = zeroblob(length(NEW.embedding))
BEGIN INSERT OR IGNORE INTO embedding_pending(tbl, key) VALUES ('m', NEW.id); END`,
  },
  {
    name: 'memories_pending_update',
    sql: `CREATE TRIGGER memories_pending_update AFTER UPDATE OF id, embedding ON memories
BEGIN
  DELETE FROM embedding_pending WHERE tbl = 'm' AND key = OLD.id;
  INSERT OR IGNORE INTO embedding_pending(tbl, key) SELECT 'm', NEW.id WHERE NEW.embedding = zeroblob(length(NEW.embedding));
END`,
  },
  {
    name: 'memories_pending_delete',
    sql: `CREATE TRIGGER memories_pending_delete AFTER DELETE ON memories
BEGIN DELETE FROM embedding_pending WHERE tbl = 'm' AND key = OLD.id; END`,
  },
  {
    name: 'sections_pending_insert',
    sql: `CREATE TRIGGER sections_pending_insert AFTER INSERT ON page_sections WHEN NEW.embedding = zeroblob(length(NEW.embedding))
BEGIN INSERT OR IGNORE INTO embedding_pending(tbl, key) VALUES ('s', NEW.page_id || char(10) || NEW.anchor); END`,
  },
  {
    name: 'sections_pending_update',
    sql: `CREATE TRIGGER sections_pending_update AFTER UPDATE OF page_id, anchor, embedding ON page_sections
BEGIN
  DELETE FROM embedding_pending WHERE tbl = 's' AND key = OLD.page_id || char(10) || OLD.anchor;
  INSERT OR IGNORE INTO embedding_pending(tbl, key) SELECT 's', NEW.page_id || char(10) || NEW.anchor WHERE NEW.embedding = zeroblob(length(NEW.embedding));
END`,
  },
  {
    name: 'sections_pending_delete',
    sql: `CREATE TRIGGER sections_pending_delete AFTER DELETE ON page_sections
BEGIN DELETE FROM embedding_pending WHERE tbl = 's' AND key = OLD.page_id || char(10) || OLD.anchor; END`,
  },
  {
    name: 'observations_pending_insert',
    sql: `CREATE TRIGGER observations_pending_insert AFTER INSERT ON observations WHEN NEW.embedding = zeroblob(length(NEW.embedding))
BEGIN INSERT OR IGNORE INTO embedding_pending(tbl, key) VALUES ('o', NEW.id); END`,
  },
  {
    name: 'observations_pending_update',
    sql: `CREATE TRIGGER observations_pending_update AFTER UPDATE OF id, embedding ON observations
BEGIN
  DELETE FROM embedding_pending WHERE tbl = 'o' AND key = OLD.id;
  INSERT OR IGNORE INTO embedding_pending(tbl, key) SELECT 'o', NEW.id WHERE NEW.embedding = zeroblob(length(NEW.embedding));
END`,
  },
  {
    name: 'observations_pending_delete',
    sql: `CREATE TRIGGER observations_pending_delete AFTER DELETE ON observations
BEGIN DELETE FROM embedding_pending WHERE tbl = 'o' AND key = OLD.id; END`,
  },
];

const MIGRATION_37 = `
CREATE TABLE embedding_pending(tbl TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY(tbl, key));
${OWN_TRIGGERS.map((t) => t.sql + ';').join('\n')}
`;

/**
 * A12 (A1, A2): when a fact stops being true (valid_until, YYYY-MM-DD) and where it came from (source, with a short
 * source_note, and source_by: who set the source, 'owner' or the assistant's app name). ADD COLUMN only, never a table rebuild: a rebuild would drop migration 37's triggers (see OWN_TRIGGERS).
 * History keeps them so "Undo to this" restores them; a held save keeps them so approving it saves them. In a held
 * save, NULL means "the assistant gave none" and an empty string means "clear it" (an update).
 */
const MIGRATION_38 = `
ALTER TABLE memories ADD COLUMN valid_until TEXT;
ALTER TABLE memories ADD COLUMN source TEXT;
ALTER TABLE memories ADD COLUMN source_note TEXT;
ALTER TABLE memory_history ADD COLUMN valid_until TEXT;
ALTER TABLE memory_history ADD COLUMN source TEXT;
ALTER TABLE memory_history ADD COLUMN source_note TEXT;
ALTER TABLE profile_suggestions ADD COLUMN valid_until TEXT;
ALTER TABLE profile_suggestions ADD COLUMN source TEXT;
ALTER TABLE profile_suggestions ADD COLUMN source_note TEXT;
ALTER TABLE memories ADD COLUMN source_by TEXT;
ALTER TABLE memory_history ADD COLUMN source_by TEXT;
ALTER TABLE profile_suggestions ADD COLUMN source_by TEXT;
`;

/** B1: held saves that an assistant harvested from a session (suggest_memories), and the built-in skills already offered to the owner. */
const MIGRATION_39 = `
ALTER TABLE profile_suggestions ADD COLUMN harvest_batch TEXT;
ALTER TABLE profile_suggestions ADD COLUMN harvest_label TEXT;
CREATE TABLE builtin_skills_offered(name TEXT PRIMARY KEY, offered_at TEXT NOT NULL);
`;

/**
 * B2: assistant-run tidy sessions. tidy_proposals: what an assistant proposed for a cluster of facts, waiting for the
 * owner (payload = the proposal as JSON, stamps = each fact's updated_at when it was proposed, result = what an
 * approval did, for Undo). tidy_looked: facts the owner marked as looked at; a fact stays out of the clusters
 * until its updated_at differs from the stamp. Nothing here touches memories.
 */
const MIGRATION_40 = `
CREATE TABLE tidy_proposals(
  id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, stamps TEXT NOT NULL,
  reason TEXT NOT NULL, proposed_by TEXT NOT NULL, proposed_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_at TEXT, result TEXT
);
CREATE INDEX tidy_proposals_pending ON tidy_proposals(status, proposed_at);
CREATE TABLE tidy_looked(fact_id TEXT PRIMARY KEY, stamp TEXT NOT NULL, looked_at TEXT NOT NULL, looked_by TEXT NOT NULL);
`;

/** Phase B fixes: the existing fact a harvested near-duplicate is close to, and the built-in mark of a skill proposal (set only by the server). */
const MIGRATION_41 = `
ALTER TABLE profile_suggestions ADD COLUMN similar_id TEXT;
ALTER TABLE skill_proposals ADD COLUMN builtin INTEGER NOT NULL DEFAULT 0;
`;

/**
 * C2: control over what assistants save. oauth_grants.saves_wait: 1 = this connection's saves wait in the Inbox for the
 * owner ("Saves wait for me"). brain_switches: the owner's global switches by name; 'saves_paused' (value = when it was
 * switched on) stops every assistant write.
 */
const MIGRATION_42 = `
ALTER TABLE oauth_grants ADD COLUMN saves_wait INTEGER NOT NULL DEFAULT 0;
CREATE TABLE brain_switches(name TEXT PRIMARY KEY, value TEXT NOT NULL, set_at TEXT NOT NULL);
`;

/** C14: a page made from an uploaded file says so (its file name and the day), whoever reads it. */
const MIGRATION_43 = `
CREATE TABLE page_file_imports(
  page_id TEXT PRIMARY KEY REFERENCES pages(id),
  file_name TEXT NOT NULL,
  imported_at TEXT NOT NULL
);
`;

/**
 * Developer coaching is opt-in (brain_switches 'developer_coaching' = 'on'). A brain that already uses the learning
 * layer (areas, history, snoozes, handbook) keeps it: it gets the switch on. One growth observation alone means nothing: the
 * old operating rule 13 asked every brain to note them. A new brain has no row, so the switch is off.
 */
const MIGRATION_44 = `
INSERT OR IGNORE INTO brain_switches(name, value, set_at)
  SELECT 'developer_coaching', 'on', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE EXISTS (SELECT 1 FROM project_checks) OR EXISTS (SELECT 1 FROM project_check_history)
    OR EXISTS (SELECT 1 FROM check_snoozes) OR EXISTS (SELECT 1 FROM handbook_topics);
`;

/**
 * A new migration needs a downgrade recipe in `DOWNGRADES` (src/scripts/restoreDrill.ts), or the restore drill's test fails:
 * the drill restores a brain one schema back and forward again. Add the recipe in the same commit.
 */
/**
 * Discussions know a connection by its grant, not by the display name it chose (security review #12): who opened a
 * discussion and who wrote each post. NULL on what was written before this; those keep comparing names.
 */
const MIGRATION_45 = `
ALTER TABLE discussions ADD COLUMN opened_grant TEXT;
ALTER TABLE discussion_posts ADD COLUMN grant_id TEXT;
`;

/**
 * Discussions and Shared skills in conversations are opt-in (brain_switches 'discussions' = 'on' and
 * 'shared_skills' = 'on'). Existing brains that already use either keep it: discussions when any live discussion exists,
 * and shared_skills when any skill has been loaded, any live skill is enabled, or any non-built-in proposal exists.
 * New brains start with both off.
 */
const MIGRATION_46 = `
INSERT OR IGNORE INTO brain_switches(name, value, set_at)
  SELECT 'discussions', 'on', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE EXISTS (SELECT 1 FROM discussions WHERE deleted_at IS NULL);
INSERT OR IGNORE INTO brain_switches(name, value, set_at)
  SELECT 'shared_skills', 'on', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE EXISTS (SELECT 1 FROM skills WHERE last_loaded_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM skills WHERE enabled = 1 AND deleted_at IS NULL)
    OR EXISTS (SELECT 1 FROM skill_proposals WHERE builtin = 0);
`;

/**
 * No schema change: 1.13 allows sub-project names (`a/b`), which builds before 1.13 refuse. The bump makes those builds
 * stop at SchemaTooNewError instead of opening a brain they would misread.
 */
const MIGRATION_47 = `
SELECT 1;
`;

/**
 * Self-settling suggestions: who answered a suggestion (the owner or the timer), the fact an approval made, and when it
 * started waiting. A suggestion already waiting at the upgrade starts its clock now, so nothing settles at once; an
 * older row with no waiting_since reads as suggested_at. owner_touched: the owner answered, undid or brought it back at
 * some point; such a suggestion never applies by itself. A suggestion already waiting at the upgrade was made under the
 * old promise (nothing is saved until the owner approves), so it is marked touched: it is dropped, never added. vector:
 * the embedding a held profile addition was held with, kept so a later addition close to one the owner refused is found
 * without embedding the refused text again; null on older rows.
 */
const MIGRATION_48 = `
ALTER TABLE profile_suggestions ADD COLUMN resolved_by TEXT NOT NULL DEFAULT 'owner' CHECK (resolved_by IN ('owner','timer'));
ALTER TABLE profile_suggestions ADD COLUMN result_memory_id TEXT;
ALTER TABLE profile_suggestions ADD COLUMN waiting_since TEXT;
ALTER TABLE profile_suggestions ADD COLUMN owner_touched INTEGER NOT NULL DEFAULT 0;
ALTER TABLE profile_suggestions ADD COLUMN vector BLOB;
UPDATE profile_suggestions SET waiting_since = strftime('%Y-%m-%dT%H:%M:%fZ','now'), owner_touched = 1 WHERE status = 'pending';
`;

/**
 * The tool-call log also says how each call went: ok, refused (the assistant can fix it) or error, a short fixed code, the
 * duration and the length of the reply's text. Never any text of a call. NULL on calls logged before this.
 */
const MIGRATION_49 = `
ALTER TABLE tool_calls ADD COLUMN result TEXT CHECK (result IN ('ok','refused','error'));
ALTER TABLE tool_calls ADD COLUMN code TEXT;
ALTER TABLE tool_calls ADD COLUMN ms INTEGER;
ALTER TABLE tool_calls ADD COLUMN chars INTEGER;
`;

/**
 * What a recall found, for call-stats: how many facts it gave in full, how many more it listed in one line (NULL when it
 * read facts by their ids) and the reranker's best score (NULL when it did not run). Never the question or any text.
 * NULL for every other tool and on calls logged before this.
 */
const MIGRATION_50 = `
ALTER TABLE tool_calls ADD COLUMN facts INTEGER;
ALTER TABLE tool_calls ADD COLUMN listed INTEGER;
ALTER TABLE tool_calls ADD COLUMN best REAL;
`;

/**
 * Typed relationships between two facts (src/memory/edges.ts). An edge is live while undone_at is NULL; undoing sets it,
 * linking again adds a row. Replacing stays in supersessions and project membership on memories.project.
 */
const MIGRATION_51 = `
-- Any later migration that rebuilds \`memories\` (as migration 11 did) must add 'edges' to its foreignKeysOff list.
CREATE TABLE edges(
  id TEXT PRIMARY KEY,
  src_id TEXT NOT NULL REFERENCES memories(id),
  relation TEXT NOT NULL CHECK (relation IN ('part_of','same_as','blocks','relates_to','reuses')),
  dst_id TEXT NOT NULL REFERENCES memories(id),
  note TEXT,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  undone_at TEXT, undone_by TEXT,
  CHECK (src_id != dst_id)
);
CREATE UNIQUE INDEX edges_unique ON edges(src_id, relation, dst_id) WHERE undone_at IS NULL;
CREATE INDEX edges_src ON edges(src_id);
CREATE INDEX edges_dst ON edges(dst_id);
`;

/**
 * Links an assistant suggests instead of making (src/memory/edgeSuggestions.ts): they wait for the owner, with no timer.
 * Approving makes an ordinary edge (result = its id, for Undo); a rejected row stays, so the link is not suggested again.
 * Nothing here touches memories.
 */
const MIGRATION_52 = `
-- Any later migration that rebuilds \`memories\` (as migration 11 did) must add 'edge_suggestions' to its foreignKeysOff list.
CREATE TABLE edge_suggestions(
  id TEXT PRIMARY KEY,
  src_id TEXT NOT NULL REFERENCES memories(id),
  relation TEXT NOT NULL CHECK (relation IN ('part_of','same_as','blocks','relates_to','reuses')),
  dst_id TEXT NOT NULL REFERENCES memories(id),
  note TEXT,
  reason TEXT NOT NULL,                       -- why the assistant proposes it (shown to the owner)
  proposed_by TEXT NOT NULL, proposed_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_at TEXT, decided_by TEXT,
  result TEXT,                                -- JSON: the created edge id, for Undo
  CHECK (src_id != dst_id)
);
CREATE UNIQUE INDEX edge_suggestions_pending ON edge_suggestions(src_id, relation, dst_id) WHERE status = 'pending';
CREATE INDEX edge_suggestions_status ON edge_suggestions(status, proposed_at);
`;

const MIGRATIONS: { version: number; sql: string; foreignKeysOff?: string[] }[] = [
  { version: 1, sql: MIGRATION_1 },
  { version: 2, sql: MIGRATION_2 },
  { version: 3, sql: MIGRATION_3 },
  { version: 4, sql: MIGRATION_4 },
  { version: 5, sql: MIGRATION_5 },
  { version: 6, sql: MIGRATION_6 },
  { version: 7, sql: MIGRATION_7 },
  { version: 8, sql: MIGRATION_8 },
  { version: 9, sql: MIGRATION_9 },
  { version: 10, sql: MIGRATION_10 },
  // The tables whose foreign keys point at the rebuilt one, checked after it.
  { version: 11, sql: MIGRATION_11, foreignKeysOff: ['memory_history', 'profile_suggestions'] },
  { version: 12, sql: MIGRATION_12 },
  { version: 13, sql: MIGRATION_13 },
  { version: 14, sql: MIGRATION_14 },
  { version: 15, sql: MIGRATION_15 },
  { version: 16, sql: MIGRATION_16 },
  { version: 17, sql: MIGRATION_17 },
  { version: 18, sql: MIGRATION_18 },
  { version: 19, sql: MIGRATION_19 },
  { version: 20, sql: MIGRATION_20 },
  { version: 21, sql: MIGRATION_21 },
  { version: 22, sql: MIGRATION_22 },
  { version: 23, sql: MIGRATION_23 },
  { version: 24, sql: MIGRATION_24 },
  { version: 25, sql: MIGRATION_25 },
  { version: 26, sql: MIGRATION_26 },
  { version: 27, sql: MIGRATION_27 },
  { version: 28, sql: MIGRATION_28 },
  { version: 29, sql: MIGRATION_29 },
  { version: 30, sql: MIGRATION_30 },
  { version: 31, sql: MIGRATION_31 },
  { version: 32, sql: MIGRATION_32 },
  { version: 33, sql: MIGRATION_33 },
  { version: 34, sql: MIGRATION_34 },
  { version: 35, sql: MIGRATION_35 },
  { version: 36, sql: MIGRATION_36 },
  { version: 37, sql: MIGRATION_37 },
  { version: 38, sql: MIGRATION_38 },
  { version: 39, sql: MIGRATION_39 },
  { version: 40, sql: MIGRATION_40 },
  { version: 41, sql: MIGRATION_41 },
  { version: 42, sql: MIGRATION_42 },
  { version: 43, sql: MIGRATION_43 },
  { version: 44, sql: MIGRATION_44 },
  { version: 45, sql: MIGRATION_45 },
  { version: 46, sql: MIGRATION_46 },
  { version: 47, sql: MIGRATION_47 },
  { version: 48, sql: MIGRATION_48 },
  { version: 49, sql: MIGRATION_49 },
  { version: 50, sql: MIGRATION_50 },
  { version: 51, sql: MIGRATION_51 },
  { version: 52, sql: MIGRATION_52 },
];

/**
 * Takes group and other access off a file or folder that holds the sign-in data (the database, its side files, the
 * pre-migrate copies). Never loosens, never fatal: a network share or a folder owned by someone else may refuse, and
 * a brain that cannot be tightened must still start. Returns whether it is private now.
 */
export function tighten(path: string): boolean {
  try {
    const mode = statSync(path).mode & 0o777;
    if ((mode & 0o077) === 0) return true;
    chmodSync(path, mode & 0o700);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`could not make ${path} private (owner only): ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** A copy BrainAI made in <data>/pre-migrate/ before a schema update or a re-embed. */
const PRE_MIGRATE_COPY = /^pre-(?:migrate-(\d+)-to-\d+|reembed-[a-z0-9]+-to-[a-z0-9]+)-(\d{8}-\d{6})\.db$/;

/** Copies kept in <data>/pre-migrate/: the newest few, one per update that changed the database. */
const PRE_MIGRATE_KEEP = 3;

/**
 * VACUUM INTO <dir>/pre-migrate/<prefix>-<stamp>.db, checked by an integrity check; a failed copy never stays under a
 * good name. Then only the newest PRE_MIGRATE_KEEP copies (schema updates and re-embeds together) are kept.
 */
function checkedCopy(db: DB, path: string, prefix: string): void {
  busy('copying the brain before an update', () => checkedCopyWork(db, path, prefix));
}

function checkedCopyWork(db: DB, path: string, prefix: string): void {
  const dir = join(dirname(path), 'pre-migrate');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const target = join(dir, `${prefix}-${stamp}.db`);
  try {
    // A full copy: it still holds the password hash, authenticator secret and tokens (unlike a backup), so only the
    // owner may open the folder or the file, whatever the umask. The file is created private before SQLite writes
    // into it (VACUUM INTO accepts an empty file), so it is never readable, not even for a moment.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    tighten(dir);
    if (existsSync(target)) rmSync(target);
    closeSync(openSync(target, 'wx', 0o600));
    db.prepare('VACUUM INTO ?').run(target);
    tighten(target);
    const check = new Database(target, { readonly: true });
    try {
      if ((check.pragma('integrity_check', { simple: true }) as string) !== 'ok') throw new Error('the copy failed its integrity check');
    } finally { check.close(); }
  } catch (e) {
    try { rmSync(target, { force: true }); } catch { /* the folder itself may be the problem */ }
    throw e;
  }
  // Oldest first: by the time in the name, then by the schema version it came from (several updates in one second).
  const pattern = PRE_MIGRATE_COPY;
  const key = (f: string) => { const m = pattern.exec(f)!; return `${m[2]}:${(m[1] ?? '').padStart(6, '0')}`; };
  const copies = readdirSync(dir).filter((f) => pattern.test(f)).sort((a, b) => key(a).localeCompare(key(b)));
  for (const old of copies.slice(0, Math.max(0, copies.length - PRE_MIGRATE_KEEP))) rmSync(join(dir, old), { force: true });
  // Copies an older version made (readable by others) are tightened too.
  for (const kept of copies.slice(-PRE_MIGRATE_KEEP)) tighten(join(dir, kept));
}

/** The copy before a schema update; throws (and nothing migrates) if it fails. */
function backupBeforeMigrating(db: DB, path: string, from: number, to: number): void {
  try {
    checkedCopy(db, path, `pre-migrate-${from}-to-${to}`);
  } catch (e) {
    db.close();
    throw new Error(`Could not back up the database before migrating it (version ${from} to ${to}): ${e instanceof Error ? e.message : String(e)}. Nothing was changed.`);
  }
}

/** The copy before every vector is rebuilt for another embedding model (src/memory/reembed.ts); throws if it fails. */
export function backupBeforeReembedding(db: DB, path: string, from: string, to: string): void {
  try {
    checkedCopy(db, path, `pre-reembed-${from}-to-${to}`);
  } catch (e) {
    throw new Error(`Could not back up the database before re-embedding it (${from} to ${to}): ${e instanceof Error ? e.message : String(e)}. Nothing was changed.`);
  }
}

/** The highest migration version: what a database from this BrainAI is at. */
export function latestSchema(): number {
  return MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);
}

const squash = (sql: string) => sql.replace(/\s+/g, ' ').trim();

/** The tables embedding_pending lists rows of, with the key the triggers use (the keys of embedding_staging). */
const PENDING_BACKFILL = [
  "INSERT OR IGNORE INTO embedding_pending(tbl, key) SELECT 'm', id FROM memories WHERE embedding = zeroblob(length(embedding))",
  "INSERT OR IGNORE INTO embedding_pending(tbl, key) SELECT 's', page_id || char(10) || anchor FROM page_sections WHERE embedding = zeroblob(length(embedding))",
  "INSERT OR IGNORE INTO embedding_pending(tbl, key) SELECT 'o', id FROM observations WHERE embedding = zeroblob(length(embedding))",
];

/**
 * Makes sure BrainAI's own triggers (OWN_TRIGGERS) are all there with our SQL, every time the database opens: a restore
 * or import drops them (the incoming file is untrusted) and a migration never runs twice. A missing trigger, or one of
 * our names with other SQL, is (re)created; nothing else in the database is touched. When something had to be repaired,
 * the rows already holding a placeholder vector that the missing triggers never listed are listed in embedding_pending
 * (with the triggers' own condition), so a model embeds them. Returns what was done, for the log. Needs schema 37.
 */
export function ensureOwnTriggers(db: DB): { triggers: string[]; listed: number } {
  return db.transaction(() => {
    const stored = new Map((db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as { name: string; sql: string }[]).map((r) => [r.name, r.sql]));
    const triggers: string[] = [];
    for (const t of OWN_TRIGGERS) {
      const have = stored.get(t.name);
      if (have !== undefined && squash(have) === squash(t.sql)) continue;
      if (have !== undefined) db.exec(`DROP TRIGGER "${t.name}"`);
      db.exec(t.sql);
      triggers.push(t.name);
    }
    let listed = 0;
    if (triggers.length > 0) for (const sql of PENDING_BACKFILL) listed += db.prepare(sql).run().changes;
    return { triggers, listed };
  })();
}

/** The copies kept before an update hold the sign-in data too: narrowed at every open, not only when one is made. */
function tightenPreMigrate(dataDir: string): void {
  const dir = join(dataDir, 'pre-migrate');
  try {
    const names = readdirSync(dir).filter((f) => PRE_MIGRATE_COPY.test(f));
    tighten(dir);
    for (const f of names) tighten(join(dir, f));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`could not make ${dir} private (owner only): ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * This brain's own id (brain_switches 'brain_id'): made once, the first time something needs it, and kept. A value that
 * is not 32 hex digits is replaced. Backups carry it, but a restore (saved/restore.ts) drops it, so a restored brain
 * makes a new one and never shares a backup folder with the brain it came from.
 */
export function brainId(db: DB): string {
  const have = (db.prepare("SELECT value FROM brain_switches WHERE name = 'brain_id'").get() as { value: string } | undefined)?.value;
  if (have !== undefined && BRAIN_ID.test(have)) return have;
  // None yet, or a value no BrainAI wrote (it becomes a folder name, so it must be plain hex): a fresh one replaces it.
  const fresh = randomBytes(16).toString('hex');
  db.prepare("INSERT INTO brain_switches(name, value, set_at) VALUES ('brain_id', ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, set_at = excluded.set_at").run(fresh, new Date().toISOString());
  return fresh;
}
export const BRAIN_ID = /^[0-9a-f]{32}$/;

/** Exit code of a server that refuses a database from a newer BrainAI (the desktop app reads it; sysexits EX_CONFIG). */
export const EXIT_SCHEMA_TOO_NEW = 78;

/** The database was written by a newer BrainAI than this one: opening it would risk it, so nothing is opened. */
export class SchemaTooNewError extends Error {
  constructor(readonly found: number, readonly known: number) {
    super(`This brain was saved by a newer BrainAI (its database is at version ${found}; this BrainAI only knows up to version ${known}). Update BrainAI to the newest version. If you cannot, restore the copy BrainAI made before the update (the pre-migrate folder next to memory.db, usually data/pre-migrate/). Its contents were not changed.`);
    this.name = 'SchemaTooNewError';
  }
}

/** `upTo` stops at that schema version (tests of a migration start from the one before it). */
export function openDb(path: string, opts: { upTo?: number } = {}): DB {
  const db = new Database(path);
  // Before any pragma or write: a database from a newer BrainAI (a Docker rollback, an older app) is refused as it is.
  // Reading the version never writes the file; closing right away leaves the main file as it was.
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'").get() !== undefined;
    const found = has ? (db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined)?.version : undefined;
    if (found !== undefined && found > latestSchema()) throw new SchemaTooNewError(found, latestSchema());
  } catch (e) {
    db.close();
    throw e;
  }
  db.pragma('foreign_keys = ON');
  if (path !== ':memory:') {
    // The database holds the sign-in data: owner only. SQLite gives -wal and -shm the main file's mode when it creates them.
    tighten(path);
    db.pragma('journal_mode = WAL');
    // WAL with FULL: a commit is synced to the file before it returns, so a save the server confirmed survives a crash
    // of the app or the server. (A build of SQLite may default a WAL database to NORMAL; this does not depend on that.
    // macOS does not flush the drive's own cache without F_FULLFSYNC, so a power cut is not promised.)
    db.pragma('synchronous = FULL');
    for (const side of ['-wal', '-shm']) tighten(path + side);
    tightenPreMigrate(dirname(path));
  }

  db.exec('CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL)');
  db.exec('INSERT INTO schema_version(version) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM schema_version)');

  const current = (db.prepare('SELECT version FROM schema_version').get() as { version: number }).version;
  const pending = MIGRATIONS.filter((m) => m.version > current && m.version <= (opts.upTo ?? Infinity));
  // An update that changes the database first copies it next to itself, so a bad migration can always be undone.
  if (pending.length > 0 && current > 0 && path !== ':memory:') backupBeforeMigrating(db, path, current, pending.at(-1)!.version);
  for (const m of pending) {
    // A table rebuild runs with foreign keys off (the pragma does nothing inside a transaction), then checks them.
    if (m.foreignKeysOff) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(m.sql);
        for (const table of m.foreignKeysOff ?? []) {
          if (db.prepare(`PRAGMA foreign_key_check(${table})`).all().length > 0) throw new Error(`Migration ${m.version} would break foreign keys in ${table}`);
        }
        db.prepare('UPDATE schema_version SET version = ?').run(m.version);
      })();
    } finally {
      if (m.foreignKeysOff) db.pragma('foreign_keys = ON');
    }
  }
  // Only a database at schema 37 or later has the table the triggers write to (tests stop earlier with `upTo`).
  if ((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version >= 37) {
    const fixed = ensureOwnTriggers(db);
    if (fixed.triggers.length > 0) {
      console.log(`restored ${fixed.triggers.length} of BrainAI's own database triggers that a restore or import had dropped (${fixed.triggers.join(', ')}); ${fixed.listed} rows saved without a search model are now queued to be embedded`);
    }
  }
  return db;
}

/** Rotated or revoked tokens are kept this long past expiry so reuse is still detected (and revokes the grant). */
export const TOKEN_RETENTION_DAYS = 30;
/** Dynamically registered clients that never got a grant are deleted after this long. */
export const UNUSED_CLIENT_DAYS = 7;

/**
 * Deletes rows nobody can use any more. Codes go once expired (used ones included): until then a used code
 * stays so a replay is detected. Grants are never deleted; they are the owner's audit trail. Registered (non-CIMD)
 * clients that never got a grant go after UNUSED_CLIENT_DAYS, so anonymous registrations cannot pile up.
 */
export function purgeExpired(db: DB, now: Date): void {
  const nowIso = now.toISOString();
  const tokenCutoff = new Date(now.getTime() - TOKEN_RETENTION_DAYS * 86_400_000).toISOString();
  const clientCutoff = new Date(now.getTime() - UNUSED_CLIENT_DAYS * 86_400_000).toISOString();
  db.transaction(() => {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso);
    db.prepare('DELETE FROM known_devices WHERE last_used_at <= ?').run(new Date(now.getTime() - DEVICE_DAYS * 86_400_000).toISOString());
    db.prepare('DELETE FROM oauth_pending WHERE expires_at <= ?').run(nowIso);
    db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').run(nowIso);
    db.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?').run(tokenCutoff);
    db.prepare(`DELETE FROM oauth_clients WHERE is_cimd = 0 AND created_at <= ?
      AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.client_id)`).run(clientCutoff);
  })();
}
