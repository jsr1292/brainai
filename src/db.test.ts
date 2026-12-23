import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { openDb, purgeExpired, tighten } from './db.js';

test('openDb creates every table and seeds the redirect allowlist', () => {
  const db = openDb(':memory:');
  const names = db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table')`).all().map((r: any) => r.name);
  for (const t of ['memories', 'memories_fts', 'memory_history', 'profile_suggestions', 'owner', 'sessions',
    'redirect_allowlist', 'oauth_clients', 'oauth_pending', 'oauth_grants', 'oauth_codes', 'oauth_tokens']) {
    assert.ok(names.includes(t), `missing ${t}`);
  }
  const entries = db.prepare('SELECT entry FROM redirect_allowlist ORDER BY entry').all().map((r: any) => r.entry);
  assert.deepEqual(entries, ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', 'loopback']);
});

test('openDb is idempotent on an existing file', (t) => {
  const path = join(tmpdir(), `memtest-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  openDb(path).close();
  const db = openDb(path);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 52);
  assert.equal((db.prepare('SELECT count(*) c FROM redirect_allowlist').get() as any).c, 3);
});

test('schema is at version 52: a link can wait for the owner before it is made', () => {
  const db = openDb(':memory:');
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 52);
});

test('migration 47 changes no rows: a brain at 46 keeps every table as it was', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-47-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const counts = (db: any) => {
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[];
    return Object.fromEntries(tables.map(({ name }) => [name, (db.prepare(`SELECT count(*) c FROM "${name}"`).get() as any).c]));
  };
  const old = openDb(path, { upTo: 46 });
  assert.equal((old.prepare('SELECT version FROM schema_version').get() as any).version, 46);
  const before = counts(old);
  old.close();
  const db = openDb(path);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 52);
  // Migrations 51 and 52 each add one table, empty; every table there was before holds what it held.
  const { edges, edge_suggestions, ...rest } = counts(db);
  assert.equal(edges, 0);
  assert.equal(edge_suggestions, 0);
  assert.deepEqual(rest, before);
  db.close();
});

test('migration 48: a suggestion already waiting at the upgrade starts its settle clock then and never applies by itself; answered rows keep the owner', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-48-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const old = openDb(path, { upTo: 47 });
  const longAgo = new Date(Date.now() - 60 * 86_400_000).toISOString();
  old.prepare("INSERT INTO profile_suggestions(id, action, content, tags, suggested_at, suggested_by) VALUES ('s1', 'add', 'Old and waiting', '[]', ?, 'Codex')").run(longAgo);
  old.prepare("INSERT INTO profile_suggestions(id, action, content, tags, suggested_at, suggested_by, status, resolved_at) VALUES ('s2', 'add', 'Answered', '[]', ?, 'Codex', 'approved', ?)").run(longAgo, longAgo);
  old.prepare("INSERT INTO profile_suggestions(id, action, content, tags, suggested_at, suggested_by, status, resolved_at) VALUES ('s3', 'add', 'Turned down', '[]', ?, 'Codex', 'rejected', ?)").run(longAgo, longAgo);
  old.close();
  const before = Date.now();
  const db = openDb(path);
  const { MemoryStore } = await import('./memory/store.js');
  const { settlePlan } = await import('./memory/settle.js');
  const store = new MemoryStore(db, () => new Date());
  const waiting = store.getSuggestion('s1')!;
  assert.ok(Date.parse(waiting.waitingSince) >= before - 1000, 'the clock starts at the migration');
  assert.equal(waiting.suggestedAt, longAgo);
  assert.equal(settlePlan(waiting, new Date()).due, false);
  const answered = store.getSuggestion('s2')!;
  assert.equal(answered.resolvedBy, 'owner');
  assert.equal(answered.resultMemoryId, null);
  assert.equal(answered.ownerTouched, false);
  const turnedDown = store.getSuggestion('s3')!;
  assert.equal(turnedDown.ownerTouched, false);
  assert.equal(turnedDown.resolvedBy, 'owner');
  assert.equal(answered.resolvedBy, 'owner');
  assert.equal(waiting.ownerTouched, true, 'made under the old promise: dropped, never added');
  assert.equal(settlePlan(waiting, new Date(Date.now() + 5 * 86_400_000)).then, 'expire');
  assert.equal(waiting.similarId, null);
  assert.equal(store.suggestionVector('s1'), null, 'older rows have no vector');
  store.setSuggestionVector('s1', new Float32Array([1, 2]));
  assert.deepEqual([...store.suggestionVector('s1')!], [1, 2]);
  assert.equal(answered.waitingSince, longAgo, 'a row with no waiting_since reads as suggested_at');
  db.close();
});

test('an opened database file keeps WAL mode and syncs fully (synchronous=FULL, 2)', (t) => {
  const path = join(tmpdir(), `memtest-sync-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const db = openDb(path);
  assert.equal(db.pragma('synchronous', { simple: true }), 2);
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
  db.close();
});

test('purgeExpired removes expired sessions, pending, codes and long-expired tokens only', () => {
  const db = openDb(':memory:');
  const now = new Date('2026-06-01T00:00:00Z');
  const past = '2026-05-31T23:00:00.000Z';
  const future = '2026-06-01T01:00:00.000Z';
  const longAgo = '2026-04-01T00:00:00.000Z';
  db.prepare("INSERT INTO sessions VALUES ('h1','s1',NULL,?,?,?), ('h2','s2',NULL,?,?,?)").run(past, past, past, past, past, future);
  db.prepare("INSERT INTO oauth_pending VALUES ('p1','c','{}',?), ('p2','c','{}',?)").run(past, future);
  db.prepare("INSERT INTO oauth_grants(id, client_id, created_at) VALUES ('g','c',?)").run(past);
  db.prepare(`INSERT INTO oauth_codes(code_hash, grant_id, client_id, code_challenge, redirect_uri, expires_at, used_at) VALUES
    ('expired','g','c','x','r',?,NULL), ('usedExpired','g','c','x','r',?,?), ('live','g','c','x','r',?,NULL)`).run(past, past, past, future);
  db.prepare(`INSERT INTO oauth_tokens(token_hash, grant_id, type, expires_at) VALUES
    ('old','g','refresh',?), ('recent','g','access',?), ('live','g','access',?)`).run(longAgo, past, future);

  purgeExpired(db, now);

  const col = (sql: string) => db.prepare(sql).all().map((r: any) => Object.values(r)[0]);
  assert.deepEqual(col('SELECT id FROM sessions'), ['s2']);
  assert.deepEqual(col('SELECT id FROM oauth_pending'), ['p2']);
  assert.deepEqual(col('SELECT code_hash FROM oauth_codes'), ['live']);
  assert.deepEqual(col('SELECT token_hash FROM oauth_tokens ORDER BY token_hash'), ['live', 'recent']);
  assert.deepEqual(col('SELECT id FROM oauth_grants'), ['g']);
});

test('purgeExpired deletes week-old registered clients that never got a grant', () => {
  const db = openDb(':memory:');
  const now = new Date('2026-06-01T00:00:00Z');
  const old = '2026-05-20T00:00:00.000Z';
  const recent = '2026-05-30T00:00:00.000Z';
  const add = db.prepare("INSERT INTO oauth_clients(client_id, metadata, is_cimd, created_at) VALUES (?, '{}', ?, ?)");
  add.run('oldUnused', 0, old);
  add.run('oldGranted', 0, old);
  add.run('recentUnused', 0, recent);
  add.run('https://claude.ai/c.json', 1, old);
  db.prepare("INSERT INTO oauth_grants(id, client_id, created_at) VALUES ('g','oldGranted',?)").run(old);
  purgeExpired(db, now);
  const ids = db.prepare('SELECT client_id FROM oauth_clients ORDER BY client_id').all().map((r: any) => r.client_id);
  assert.deepEqual(ids, ['https://claude.ai/c.json', 'oldGranted', 'recentUnused']);
});

test('migration 7 gives existing grants full access', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO oauth_grants(id, client_id, created_at) VALUES ('g','c','2026-10-19T00:00:00Z')").run();
  assert.equal((db.prepare("SELECT access FROM oauth_grants WHERE id = 'g'").get() as any).access, 'full');
});

test('migration 8 records which reply a discussion file came with; earlier files count as opening files', () => {
  const db = openDb(':memory:');
  const cols = (db.prepare('PRAGMA table_info(discussion_files)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('post_id'));
});

test('migration 9 treats existing suggestions as profile changes', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO profile_suggestions(id, action, tags, suggested_at, suggested_by) VALUES ('s', 'add', '[]', '2026-10-19T00:00:00Z', 'Grok')").run();
  assert.deepEqual({ ...(db.prepare("SELECT kind, project, reason FROM profile_suggestions WHERE id = 's'").get() as object) }, { kind: 'profile', project: null, reason: null });
});

test('migration 11 lets memories be roadmaps and keeps every memory, its history and its suggestions', (t) => {
  const path = join(tmpdir(), `memtest-m11-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const old = openDb(path, { upTo: 10 });
  assert.throws(() => old.prepare(`INSERT INTO memories(id, kind, content, tags, embedding, created_at, created_by, updated_at, updated_by)
    VALUES ('r0', 'roadmap', 'Now: x', '[]', x'00', 'a', 'b', 'c', 'd')`).run(), /CHECK/);
  old.prepare(`INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by, last_recalled_at)
    VALUES ('m1', 'decision', 'Use SQLite', 'wildlog', '["db"]', x'0102', '2026-10-01', 'Claude', '2026-10-02', 'Grok', '2026-10-03')`).run();
  old.prepare("INSERT INTO memory_history(memory_id, action, content, project, tags, changed_at, changed_by) VALUES ('m1', 'update', 'Use files', 'wildlog', '[]', 'x', 'y')").run();
  old.prepare("INSERT INTO profile_suggestions(id, action, memory_id, content, tags, suggested_at, suggested_by) VALUES ('s1', 'update', 'm1', 'c', '[]', 'x', 'y')").run();
  old.close();

  const db = openDb(path, { upTo: 11 });
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 11);
  assert.deepEqual({ ...(db.prepare("SELECT id, kind, content, project, tags, hex(embedding) AS e, created_at, updated_by, last_recalled_at FROM memories WHERE id = 'm1'").get() as any) },
    { id: 'm1', kind: 'decision', content: 'Use SQLite', project: 'wildlog', tags: '["db"]', e: '0102', created_at: '2026-10-01', updated_by: 'Grok', last_recalled_at: '2026-10-03' });
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  db.prepare(`INSERT INTO memories(id, kind, content, tags, embedding, created_at, created_by, updated_at, updated_by)
    VALUES ('r1', 'roadmap', 'Now: x', '[]', x'00', 'a', 'b', 'c', 'd')`).run();
  assert.throws(() => db.prepare("INSERT INTO memory_history(memory_id, action, content, project, tags, changed_at, changed_by) VALUES ('nope', 'update', 'c', null, '[]', 'x', 'y')").run(), /FOREIGN KEY/);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'memories_kind'").get());
  db.close();
});

test('migration 11 checks only the tables that point at memories, and allows one active roadmap per project', (t) => {
  const path = join(tmpdir(), `memtest-m11b-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const old = openDb(path, { upTo: 10 });
  old.pragma('foreign_keys = OFF');
  old.prepare("INSERT INTO oauth_codes(code_hash, grant_id, client_id, code_challenge, redirect_uri, expires_at) VALUES ('h', 'missing', 'c', 'x', 'r', 'z')").run();
  old.close();
  const db = openDb(path, { upTo: 11 });
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 11);
  const ins = (id: string, deleted: string | null) => db.prepare(`INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by, deleted_at)
    VALUES (?, 'roadmap', 'Now: x', 'p', '[]', x'00', 'a', 'b', 'c', 'd', ?)`).run(id, deleted);
  ins('r1', null);
  ins('r0', 'gone');
  assert.throws(() => ins('r2', null), /UNIQUE/);
  db.close();
});

test('migration 12 gives existing grants no project list, keeping their access level', (t) => {
  const path = join(tmpdir(), `memtest-m12-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const old = openDb(path, { upTo: 11 });
  old.prepare("INSERT INTO oauth_grants(id, client_id, created_at, access) VALUES ('g1', 'c1', 'x', 'discussions')").run();
  old.close();
  const db = openDb(path);
  assert.deepEqual({ ...(db.prepare("SELECT access, projects FROM oauth_grants WHERE id = 'g1'").get() as any) }, { access: 'discussions', projects: null });
  db.close();
});

test('migration 13 backfills projects from memories and moves parked/done out of roadmap tags', (t) => {
  const path = join(tmpdir(), `memtest-m13-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const old = openDb(path, { upTo: 12 });
  const ins = old.prepare(`INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by, deleted_at)
    VALUES (?, ?, ?, ?, ?, x'00', '2026-10-01', 'Claude', '2026-10-02', 'Claude', ?)`);
  ins.run('m1', 'decision', 'Use SQLite', 'wildlog', '[]', null);
  ins.run('m2', 'roadmap', 'Now: x', 'pine-lodge', '["parked","x"]', null);
  ins.run('m3', 'roadmap', 'Now: y', 'castle3d', '["done"]', null);
  ins.run('m4', 'summary', 'Job hunt', 'career', '[]', null);
  ins.run('m5', 'profile', 'Lives in Berlin', null, '[]', null);
  ins.run('m6', 'decision', 'Old', 'gone', '[]', '2026-10-05');
  ins.run('m7', 'decision', 'Finished the logo', 'wildlog', '["done","x"]', null);
  ins.run('m8', 'roadmap', 'Now: old', 'trellis', '["done"]', '2026-10-06');
  ins.run('m9', 'decision', 'trellis moves to Postgres', 'trellis', '[]', null);
  ins.run('m10', 'roadmap', 'Now: z', 'vpn', '["parked","done"]', null);
  ins.run('m11', 'profile', 'Likes karting', 'someproj', '[]', null);
  ins.run('m12', 'decision', 'Coyote plays from Jellyfin', 'coyote', '[]', null);
  old.prepare("INSERT INTO project_aliases(alias, project, added_at, added_by) VALUES ('coyote', 'inflow', 'x', 'owner')").run();
  old.prepare("INSERT INTO memories_fts(memory_id, content, project, tags) VALUES ('m2', 'Now: x', 'pine-lodge', 'parked x')").run();
  old.close();

  const db = openDb(path);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 52);
  const rows = db.prepare('SELECT name, state, area, created_by FROM projects ORDER BY name').all().map((r: any) => ({ ...r }));
  assert.deepEqual(rows, [
    { name: 'career', state: 'open', area: 'personal', created_by: 'migration' },
    { name: 'castle3d', state: 'done', area: null, created_by: 'migration' },
    { name: 'inflow', state: 'open', area: null, created_by: 'migration' },
    { name: 'pine-lodge', state: 'parked', area: null, created_by: 'migration' },
    { name: 'trellis', state: 'open', area: null, created_by: 'migration' },
    { name: 'vpn', state: 'done', area: null, created_by: 'migration' },
    { name: 'wildlog', state: 'open', area: null, created_by: 'migration' },
  ]);
  const tags = (id: string) => JSON.parse((db.prepare('SELECT tags FROM memories WHERE id = ?').get(id) as any).tags);
  assert.deepEqual(tags('m2'), ['x']);
  assert.deepEqual(tags('m3'), []);
  assert.deepEqual(tags('m7'), ['done', 'x'], 'only roadmaps lose the tags');
  assert.equal((db.prepare("SELECT tags FROM memories_fts WHERE memory_id = 'm2'").get() as any).tags, 'x', 'search no longer finds the old tag');
  db.close();
});

test('migration 20 adds weekly_reviews and the shared indexes and keeps existing rows', (t) => {
  const path = join(tmpdir(), `memtest-m20-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const old = openDb(path, { upTo: 19 });
  old.prepare(`INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by)
    VALUES ('m1', 'decision', 'Use SQLite', 'wildlog', '[]', x'00', '2026-10-01T10:00:00.000Z', 'Claude', '2026-10-02T10:00:00.000Z', 'Claude')`).run();
  old.prepare(`INSERT INTO memory_history(memory_id, action, content, project, tags, changed_at, changed_by)
    VALUES ('m1', 'update', 'Use files', 'wildlog', '[]', '2026-10-02T10:00:00.000Z', 'Claude')`).run();
  old.close();

  const db = openDb(path);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 52);
  const names = db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'index')`).all().map((r: any) => r.name);
  assert.ok(names.includes('weekly_reviews'));
  for (const i of ['memory_history_memory', 'memory_history_changed', 'memory_history_project', 'memories_created',
    'memories_project_kind', 'page_versions_saved', 'observation_evidence_added']) assert.ok(names.includes(i), `missing ${i}`);
  assert.equal((db.prepare("SELECT content FROM memories WHERE id = 'm1'").get() as any).content, 'Use SQLite');
  assert.equal((db.prepare('SELECT count(*) AS n FROM memory_history').get() as any).n, 1);
  db.close();
});

test('migration 21 adds runs_on and the meaning tables and keeps existing projects', (t) => {
  const path = join(tmpdir(), `memtest-m21-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const old = openDb(path, { upTo: 20 });
  old.prepare(`INSERT INTO projects(name, state, state_changed_at, created_at, created_by, updated_at, updated_by)
    VALUES ('wildlog', 'open', '2026-10-01T10:00:00.000Z', '2026-10-01T10:00:00.000Z', 'owner', '2026-10-01T10:00:00.000Z', 'owner')`).run();
  old.close();

  const db = openDb(path);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 52);
  assert.equal((db.prepare("SELECT runs_on FROM projects WHERE name = 'wildlog'").get() as any).runs_on, '[]');
  const names = db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'index')`).all().map((r: any) => r.name);
  for (const n of ['meaning_links', 'meaning_indexed', 'meaning_links_b']) assert.ok(names.includes(n), `missing ${n}`);
  db.close();
});

test('migration 22 adds supersessions and keeps waiting suggestions', (t) => {
  const path = join(tmpdir(), `memtest-m22-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const old = openDb(path, { upTo: 21 });
  for (const id of ['a', 'b', 'c']) {
    old.prepare(`INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by)
      VALUES (?, 'decision', 'x', 'wildlog', '[]', x'00', '2026-10-01', 'owner', '2026-10-01', 'owner')`).run(id);
  }
  old.prepare("INSERT INTO profile_suggestions(id, action, content, tags, suggested_at, suggested_by) VALUES ('s', 'add', 'c', '[]', '2026-10-19T00:00:00Z', 'Grok')").run();
  old.close();

  const db = openDb(path);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 52);
  assert.equal((db.prepare("SELECT supersedes FROM profile_suggestions WHERE id = 's'").get() as any).supersedes, '[]');
  const names = db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'index')`).all().map((r: any) => r.name);
  for (const n of ['supersessions', 'supersessions_live', 'supersessions_by_new']) assert.ok(names.includes(n), `missing ${n}`);
  const add = db.prepare("INSERT INTO supersessions(old_id, new_id, created_at, created_by) VALUES (?, ?, '2026-10-20', 'owner')");
  add.run('a', 'b');
  assert.throws(() => add.run('a', 'c'), /UNIQUE/);
  assert.throws(() => add.run('b', 'b'), /CHECK/);
  db.prepare("UPDATE supersessions SET undone_at = '2026-10-21', undone_by = 'owner' WHERE old_id = 'a'").run();
  add.run('a', 'c');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM supersessions WHERE old_id = 'a'").get() as any).n, 2);
  db.close();
});

test('migration 23 starts unsaved Outline imports from Outline\'s date, in milliseconds, and every other page from its last save', (t) => {
  const path = join(tmpdir(), `memtest-m23-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const old = openDb(path, { upTo: 22 });
  const page = old.prepare(`INSERT INTO pages(id, title, title_key, project, area, body, version, created_at, created_by, updated_at, updated_by)
    VALUES (?, ?, ?, NULL, 'start', 'Body.', ?, '2026-11-01T08:00:00.000Z', ?, ?, ?)`);
  const version = old.prepare(`INSERT INTO page_versions(page_id, version, title, project, area, body, saved_at, saved_by)
    VALUES (?, ?, ?, NULL, 'start', 'Body.', ?, ?)`);
  const imp = old.prepare(`INSERT INTO page_imports(outline_id, page_id, collection, title, original, outline_updated_at, imported_at)
    VALUES (?, ?, 'Apps', ?, 'Body.', '2026-10-21T09:00:00Z', '2026-11-01T08:00:00.000Z')`);
  page.run('A', 'A', 'a', 1, 'Outline import', '2026-11-01T08:00:00.000Z', 'Outline import');
  version.run('A', 1, 'A', '2026-11-01T08:00:00.000Z', 'Outline import');
  imp.run('oa', 'A', 'A');
  page.run('B', 'B', 'b', 2, 'Outline import', '2026-11-02T08:00:00.000Z', 'owner');
  version.run('B', 1, 'B', '2026-11-01T08:00:00.000Z', 'Outline import');
  version.run('B', 2, 'B', '2026-11-02T08:00:00.000Z', 'owner');
  imp.run('ob', 'B', 'B');
  page.run('C', 'C', 'c', 1, 'Claude Code', '2026-11-03T08:00:00.000Z', 'Claude Code');
  version.run('C', 1, 'C', '2026-11-03T08:00:00.000Z', 'Claude Code');
  old.close();

  const db = openDb(path);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 52);
  const row = (id: string) => ({ ...(db.prepare('SELECT caught_up_at, caught_up_how, caught_up_by FROM pages WHERE id = ?').get(id) as any) });
  assert.deepEqual(row('A'), { caught_up_at: '2026-10-21T09:00:00.000Z', caught_up_how: 'imported', caught_up_by: 'Outline import' });
  assert.deepEqual(row('B'), { caught_up_at: '2026-11-02T08:00:00.000Z', caught_up_how: 'migrated', caught_up_by: 'owner' });
  assert.deepEqual(row('C'), { caught_up_at: '2026-11-03T08:00:00.000Z', caught_up_how: 'migrated', caught_up_by: 'Claude Code' });
  assert.equal((db.prepare("SELECT caught_up_at FROM page_versions WHERE page_id = 'A' AND version = 1").get() as any).caught_up_at, null);
  assert.deepEqual(db.prepare('SELECT * FROM page_checks').all(), []);
  db.close();
});

test('caught_up_how accepts only the seven ways a page is brought up to date', () => {
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO pages(id, title, title_key, project, area, body, version, created_at, created_by, updated_at, updated_by, caught_up_at, caught_up_how, caught_up_by)
    VALUES ('p', 'P', 'p', NULL, 'start', 'B', 1, 'x', 'owner', 'x', 'owner', 'x', 'created', 'owner')`).run();
  for (const how of ['created', 'saved', 'key_decisions', 'still_true', 'restored', 'imported', 'migrated']) {
    db.prepare('UPDATE pages SET caught_up_how = ?').run(how);
  }
  assert.throws(() => db.prepare("UPDATE pages SET caught_up_how = 'guessed'").run(), /CHECK constraint failed/);
});

test('migration 24 gives every connection the name its app shows today, so a later rename of the app changes none of them', (t) => {
  const path = join(tmpdir(), `memtest-m24-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const old = openDb(path, { upTo: 23 });
  const client = old.prepare('INSERT INTO oauth_clients(client_id, client_name, metadata, is_cimd, created_at, display_name) VALUES (?, ?, ?, 0, ?, ?)');
  client.run('codex', 'Codex', '{}', '2026-10-22T13:54:00.000Z', 'WorkCodex');
  client.run('grok', 'Grok', '{}', '2026-10-19T14:32:00.000Z', null);
  client.run('anon', null, '{}', '2026-10-19T14:32:00.000Z', null);
  const grant = old.prepare("INSERT INTO oauth_grants(id, client_id, created_at, access, projects) VALUES (?, ?, '2026-10-22T13:54:00.000Z', 'full', NULL)");
  for (const [id, c] of [['g1', 'codex'], ['g2', 'codex'], ['g3', 'grok'], ['g4', 'anon']]) grant.run(id, c);
  old.close();
  const db = openDb(path);
  const names = db.prepare('SELECT id, name FROM oauth_grants ORDER BY id').all() as { id: string; name: string | null }[];
  assert.deepEqual(names.map((r) => [r.id, r.name]), [['g1', 'WorkCodex'], ['g2', 'WorkCodex'], ['g3', 'Grok'], ['g4', null]]);
  db.close();
});

test('migration 25 adds the picture and diagram tables and keeps existing pages', (t) => {
  const path = join(tmpdir(), `memtest-m25-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  const old = openDb(path, { upTo: 24 });
  old.prepare(`INSERT INTO pages(id, title, title_key, project, area, body, version, created_at, created_by, updated_at, updated_by, caught_up_at, caught_up_how, caught_up_by)
    VALUES ('P', 'P', 'p', NULL, 'start', 'Body.', 1, '2026-11-01T08:00:00.000Z', 'owner', '2026-11-01T08:00:00.000Z', 'owner', '2026-11-01T08:00:00.000Z', 'created', 'owner')`).run();
  old.close();
  const db = openDb(path);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as any).version, 52);
  assert.equal((db.prepare("SELECT title FROM pages WHERE id = 'P'").get() as any).title, 'P');
  assert.deepEqual((db.prepare('PRAGMA table_info(images)').all() as { name: string }[]).map((c) => c.name),
    ['id', 'type', 'bytes', 'width', 'height', 'frames', 'alt', 'created_at', 'created_by', 'page_id', 'removed_at', 'removed_by']);
  assert.throws(() => db.prepare("INSERT INTO images(id, type, bytes, width, height, created_at, created_by) VALUES ('x', 'svg', 1, 1, 1, 'now', 'owner')").run(), /CHECK constraint failed/);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'page_images_image'").get());
  for (const table of ['page_images', 'image_upload_links', 'diagram_checks']) assert.ok(db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', table), table);
  db.close();
});

test('migration 26 adds deleted_match to suggestions', (t) => {
  const path = join(tmpdir(), `memtest-m26-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  openDb(path, { upTo: 25 }).close();
  const db = openDb(path);
  const cols = (db.prepare('PRAGMA table_info(profile_suggestions)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('deleted_match'), cols.join(','));
  db.close();
});

test('migration 27 adds the setup and tool columns to grants', (t) => {
  const path = join(tmpdir(), `memtest-m27-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  openDb(path, { upTo: 26 }).close();
  const db = openDb(path);
  const cols = (db.prepare('PRAGMA table_info(oauth_grants)').all() as { name: string }[]).map((c) => c.name);
  for (const c of ['setup_version', 'setup_seen_at', 'tool_names', 'tools_seen_at']) assert.ok(cols.includes(c), c);
  db.close();
});

test('migration 28 adds the skill tables', (t) => {
  const path = join(tmpdir(), `memtest-m28-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  openDb(path, { upTo: 27 }).close();
  const db = openDb(path);
  for (const table of ['skills', 'skill_versions', 'skill_files', 'skill_proposals']) assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table);
  db.close();
});

test('migration 29 adds device_skills and skill_links', (t) => {
  const path = join(tmpdir(), `memtest-m29-${process.pid}.db`);
  t.after(() => { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); });
  openDb(path, { upTo: 28 }).close();
  const db = openDb(path);
  for (const table of ['device_skills', 'skill_links']) assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table);
  db.close();
});

test('before migrating a file database, the brain copies it to pre-migrate/, keeping the newest 3; a failed copy stops the migration', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-premigrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  openDb(path, { upTo: 25 }).close();
  const db = openDb(path, { upTo: 26 });
  db.close();
  const copies = () => readdirSync(join(dir, 'pre-migrate')).sort();
  assert.equal(copies().length, 1);
  assert.match(copies()[0]!, /^pre-migrate-25-to-26-\d{8}-\d{6}\.db$/);
  const copy = openDb(join(dir, 'pre-migrate', copies()[0]!), { upTo: 25 });
  assert.equal((copy.prepare('SELECT version FROM schema_version').get() as { version: number }).version, 25);
  copy.close();
  for (const to of [27, 28, 29]) openDb(path, { upTo: to }).close();
  assert.equal(copies().length, 3, 'only the newest 3 are kept');
  openDb(path).close();
  assert.equal(copies().length, 3, 'nothing pending: no copy');
  const fresh = join(dir, 'fresh.db');
  openDb(fresh).close();
  assert.equal(copies().length, 3, 'a new, empty database has nothing to copy');
});

test('a pre-migration copy holds the sign-in data, so only its owner can read it', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-premigrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  openDb(path, { upTo: 25 }).close();
  openDb(path, { upTo: 26 }).close();
  const folder = join(dir, 'pre-migrate');
  const copy = join(folder, readdirSync(folder)[0]!);
  assert.equal(statSync(copy).mode & 0o077, 0, 'the copy is not readable by group or others');
  assert.equal(statSync(folder).mode & 0o077, 0, 'nor is the folder that holds it, when the brain made it');
});

test('opening a database tightens it, its side files and older pre-migrate copies to owner only', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-private-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  openDb(path, { upTo: 25 }).close();
  // What an older version left: everything readable by others, in a folder made the old way.
  mkdirSync(join(dir, 'pre-migrate'), { mode: 0o755 });
  chmodSync(join(dir, 'pre-migrate'), 0o755);
  const old = join(dir, 'pre-migrate', 'pre-migrate-20-to-25-20260101-000000.db');
  writeFileSync(old, 'x', { mode: 0o644 });
  chmodSync(path, 0o644);
  const db = openDb(path, { upTo: 26 });
  try {
    for (const f of [path, path + '-wal', path + '-shm', join(dir, 'pre-migrate'), old, ...readdirSync(join(dir, 'pre-migrate')).map((n) => join(dir, 'pre-migrate', n))]) {
      if (existsSync(f)) assert.equal(statSync(f).mode & 0o077, 0, `${f} is private`);
    }
  } finally { db.close(); }
});

test('every open narrows pre-migrate and its copies, even when no migration runs, and touches nothing else', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'brain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  openDb(path).close();
  const folder = join(dir, 'pre-migrate');
  mkdirSync(folder);
  chmodSync(folder, 0o755);
  const copy = join(folder, 'pre-migrate-36-to-37-20261113-222010.db');
  const notes = join(folder, 'notes.txt');
  writeFileSync(copy, 'x');
  writeFileSync(notes, 'x');
  chmodSync(copy, 0o644);
  chmodSync(notes, 0o644);
  openDb(path).close();
  const mode = (p: string) => statSync(p).mode & 0o777;
  assert.equal(mode(folder), 0o700);
  assert.equal(mode(copy), 0o600);
  assert.equal(mode(notes), 0o644);
});

test('tighten never loosens and never throws', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-tighten-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(tighten(join(dir, 'missing')), false);
  const f = join(dir, 'f');
  writeFileSync(f, 'x');
  chmodSync(f, 0o400);
  assert.equal(tighten(f), true);
  assert.equal(statSync(f).mode & 0o777, 0o400, 'a stricter mode is left as it is');
  chmodSync(f, 0o664);
  assert.equal(tighten(f), true);
  assert.equal(statSync(f).mode & 0o777, 0o600);
});

test('a pre-migration copy that cannot be written stops the migration', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-premigrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  openDb(path, { upTo: 28 }).close();
  writeFileSync(join(dir, 'pre-migrate'), 'a file where the folder should be');
  assert.throws(() => openDb(path), /Could not back up the database before migrating it \(version 28 to 52\).*Nothing was changed\./);
  rmSync(join(dir, 'pre-migrate'));
  mkdirSync(join(dir, 'pre-migrate'));
  // A copy that fails its check is removed, never kept as if it were good.
  chmodSync(join(dir, 'pre-migrate'), 0o500);
  t.after(() => { if (existsSync(join(dir, 'pre-migrate'))) chmodSync(join(dir, 'pre-migrate'), 0o700); });
  assert.throws(() => openDb(path), /Could not back up/);
  chmodSync(join(dir, 'pre-migrate'), 0o700);
  assert.deepEqual(readdirSync(join(dir, 'pre-migrate')), []);
  const db = openDb(path, { upTo: 28 });
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, 28);
  db.close();
});

test('migration 31 gives every existing project an empty nickname list', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-m31-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const before = openDb(path, { upTo: 30 });
  before.prepare("INSERT INTO projects(name, state, state_changed_at, created_at, created_by, updated_at, updated_by) VALUES ('garden', 'open', 'x', 'x', 'owner', 'x', 'owner')").run();
  before.close();
  const db = openDb(path);
  assert.equal((db.prepare("SELECT nicknames FROM projects WHERE name = 'garden'").get() as { nicknames: string }).nicknames, '[]');
  db.close();
});

test('migration 32 gives every existing fact empty search words and leaves held saves without any', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-m32-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const before = openDb(path, { upTo: 31 });
  before.prepare("INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by) VALUES ('m1', 'decision', 'The beds', NULL, '[]', x'00', 'x', 'owner', 'x', 'owner')").run();
  before.prepare("INSERT INTO profile_suggestions(id, action, memory_id, content, tags, kind, project, reason, suggested_at, suggested_by) VALUES ('s1', 'add', NULL, 'Likes tea', '[]', 'profile', NULL, NULL, 'x', 'Claude')").run();
  before.close();
  const db = openDb(path);
  assert.equal((db.prepare("SELECT keys FROM memories WHERE id = 'm1'").get() as { keys: string }).keys, '');
  assert.equal((db.prepare("SELECT keys FROM profile_suggestions WHERE id = 's1'").get() as { keys: string | null }).keys, null);
  db.close();
});

test('migration 37 lists rows saved with a placeholder vector as waiting for a model, and forgets them once embedded or gone', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-m37-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const before = openDb(path, { upTo: 36 });
  const fact = before.prepare("INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by) VALUES (?, 'decision', 'The beds', NULL, '[]', ?, 'x', 'owner', 'x', 'owner')");
  fact.run('old', Buffer.alloc(16));
  before.close();
  const db = openDb(path);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, 52);
  const waiting = () => db.prepare('SELECT tbl, key FROM embedding_pending ORDER BY tbl, key').all();
  assert.deepEqual(waiting(), [], 'rows from before the migration are left as they are');
  const real = Buffer.from(new Float32Array([0, 0.6, 0.8, 0]).buffer);
  const insert = db.prepare("INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by) VALUES (?, 'decision', 'The beds', NULL, '[]', ?, 'x', 'owner', 'x', 'owner')");
  insert.run('m1', Buffer.alloc(16));
  insert.run('m2', real);
  db.prepare("INSERT INTO pages(id, title, title_key, project, body, version, created_at, created_by, updated_at, updated_by) VALUES ('p1', 'Garden', 'garden', NULL, '', 1, 'x', 'owner', 'x', 'owner')").run();
  const section = db.prepare("INSERT INTO page_sections(page_id, anchor, position, heading, level, text, embedding, instruction_like) VALUES ('p1', ?, 0, 'Beds', 2, 'Raised beds', ?, 0)");
  section.run('beds', Buffer.alloc(16));
  db.prepare("INSERT INTO observations(id, kind, area, project, summary, practise, embedding, created_at, created_by, last_evidence_at) VALUES ('o1', 'strength', 'testing', NULL, 'Wrote the test first', NULL, ?, 'x', 'x', 'x')").run(Buffer.alloc(16));
  assert.deepEqual(waiting(), [{ tbl: 'm', key: 'm1' }, { tbl: 'o', key: 'o1' }, { tbl: 's', key: 'p1\nbeds' }]);
  db.prepare("UPDATE page_sections SET anchor = 'raised-beds' WHERE page_id = 'p1'").run();
  assert.deepEqual(waiting().at(-1), { tbl: 's', key: 'p1\nraised-beds' }, 'a renamed section keeps waiting under its new name');
  db.prepare("UPDATE memories SET embedding = ? WHERE id = 'm1'").run(real);
  db.prepare("UPDATE memories SET embedding = ? WHERE id = 'm2'").run(Buffer.alloc(16));
  db.prepare("DELETE FROM observations WHERE id = 'o1'").run();
  db.prepare("DELETE FROM page_sections WHERE page_id = 'p1'").run();
  assert.deepEqual(waiting(), [{ tbl: 'm', key: 'm2' }]);
  db.close();
});

test('migration 38 adds valid_until, source, source_note and source_by to facts, history and held saves without touching the old rows or the triggers', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-m38-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const before = openDb(path, { upTo: 37 });
  before.prepare("INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by) VALUES ('old', 'decision', 'The beds', NULL, '[]', ?, 'x', 'owner', 'x', 'owner')").run(Buffer.alloc(16));
  before.prepare("INSERT INTO memory_history(memory_id, action, content, project, tags, changed_at, changed_by) VALUES ('old', 'update', 'Before', NULL, '[]', 'x', 'owner')").run();
  before.prepare("INSERT INTO profile_suggestions(id, action, content, suggested_at, suggested_by) VALUES ('s1', 'add', 'x', 'x', 'Claude')").run();
  const triggersBefore = (before.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  const tables = ['memories', 'memory_history', 'profile_suggestions'];
  const rootpages = (d: ReturnType<typeof openDb>) => Object.fromEntries(tables.map((n) => [n, (d.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?").get(n) as { rootpage: number }).rootpage]));
  const pagesBefore = rootpages(before);
  before.close();
  const logged: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  let db: ReturnType<typeof openDb>;
  try { db = openDb(path); } finally { console.log = log; }
  assert.deepEqual(rootpages(db), pagesBefore, 'ADD COLUMN only: no table was rebuilt, so each keeps its root page');
  assert.ok(!logged.some((l) => /restored \d+ of BrainAI's own database triggers/.test(l)), `no trigger had to be put back: ${logged.join(' | ')}`);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, 52);
  for (const table of tables) {
    const cols = (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
    for (const c of ['valid_until', 'source', 'source_note', 'source_by']) assert.ok(cols.includes(c), `${table}.${c}`);
  }
  assert.deepEqual(db.prepare("SELECT valid_until, source, source_note, source_by FROM memories WHERE id = 'old'").get(), { valid_until: null, source: null, source_note: null, source_by: null });
  assert.deepEqual(db.prepare('SELECT valid_until, source, source_note, source_by FROM memory_history').get(), { valid_until: null, source: null, source_note: null, source_by: null });
  assert.deepEqual(db.prepare('SELECT valid_until, source, source_note, source_by FROM profile_suggestions').get(), { valid_until: null, source: null, source_note: null, source_by: null });
  assert.deepEqual((db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as { name: string }[]).map((r) => r.name), triggersBefore, 'no table was rebuilt: migration 37\'s triggers are all still there');
  db.close();
});

// ---- BrainAI's own triggers survive a restore (they are dropped from an imported file, see saved/backupFile.ts) ----
const OWN_TRIGGER_NAMES = ['memories_pending_insert', 'memories_pending_update', 'memories_pending_delete', 'sections_pending_insert',
  'sections_pending_update', 'sections_pending_delete', 'observations_pending_insert', 'observations_pending_update', 'observations_pending_delete'];

function triggerRows(db: ReturnType<typeof openDb>) {
  return db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as { name: string; sql: string }[];
}
const FACT = "INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by) VALUES (?, 'decision', 'The beds', NULL, '[]', ?, 'x', 'owner', 'x', 'owner')";
function addOneOfEach(db: ReturnType<typeof openDb>, embedding: Buffer) {
  db.prepare(FACT).run('m1', embedding);
  db.prepare("INSERT INTO pages(id, title, title_key, project, body, version, created_at, created_by, updated_at, updated_by) VALUES ('p1', 'Garden', 'garden', NULL, '', 1, 'x', 'owner', 'x', 'owner')").run();
  db.prepare("INSERT INTO page_sections(page_id, anchor, position, heading, level, text, embedding, instruction_like) VALUES ('p1', 'beds', 0, 'Beds', 2, 'Raised beds', ?, 0)").run(embedding);
  db.prepare("INSERT INTO observations(id, kind, area, project, summary, practise, embedding, created_at, created_by, last_evidence_at) VALUES ('o1', 'strength', 'testing', NULL, 'Wrote the test first', NULL, ?, 'x', 'x', 'x')").run(embedding);
}
function dropTriggers(path: string) {
  const raw = new Database(path);
  for (const r of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as { name: string }[]) raw.exec(`DROP TRIGGER "${r.name}"`);
  raw.close();
}

test('a fresh database gets exactly the nine own triggers, with the SQL migration 37 always made', () => {
  const db = openDb(':memory:');
  const rows = triggerRows(db).filter((r) => r.name.includes('pending'));
  assert.deepEqual(rows.map((r) => r.name), [...OWN_TRIGGER_NAMES].sort());
  assert.equal(createHash('sha256').update(rows.map((r) => r.name + '\n' + r.sql).join('\n--\n')).digest('hex'),
    '4cb82fc3501b168cad74619df93d9d7e4449b6ab42d23e6c1f4e8d3f4e65124b');
  db.close();
});

test('openDb puts back own triggers a restore dropped and lists the placeholder rows they missed, once', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-trg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const first = openDb(path);
  const real = Buffer.from(new Float32Array([0, 0.6, 0.8, 0]).buffer);
  addOneOfEach(first, real);
  first.close();
  dropTriggers(path);
  const raw = new Database(path);
  raw.prepare("UPDATE memories SET embedding = ?").run(Buffer.alloc(16));
  raw.prepare("UPDATE page_sections SET embedding = ?").run(Buffer.alloc(16));
  raw.prepare("UPDATE observations SET embedding = ?").run(Buffer.alloc(16));
  raw.prepare("INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by) VALUES ('m2', 'decision', 'Real', NULL, '[]', ?, 'x', 'owner', 'x', 'owner')").run(real);
  assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM embedding_pending').get() as { n: number }).n, 0);
  raw.close();

  const logged: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  let db;
  try { db = openDb(path); } finally { console.log = log; }
  assert.deepEqual(triggerRows(db).map((r) => r.name), [...OWN_TRIGGER_NAMES].sort());
  assert.deepEqual(db.prepare('SELECT tbl, key FROM embedding_pending ORDER BY tbl, key').all(), [{ tbl: 'm', key: 'm1' }, { tbl: 'o', key: 'o1' }, { tbl: 's', key: 'p1\nbeds' }]);
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /restored triggers|triggers/);
  const snapshot = JSON.stringify([triggerRows(db), db.prepare('SELECT * FROM embedding_pending').all()]);
  db.close();

  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  try { db = openDb(path); } finally { console.log = log; }
  assert.equal(logged.length, 1, 'a second open says nothing');
  assert.equal(JSON.stringify([triggerRows(db), db.prepare('SELECT * FROM embedding_pending').all()]), snapshot);
  db.close();
});

test('an own trigger whose SQL differs is replaced by ours; other triggers are left alone', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-trg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const first = openDb(path);
  const ours = triggerRows(first);
  first.close();
  const raw = new Database(path);
  raw.exec('DROP TRIGGER memories_pending_delete');
  raw.exec("CREATE TRIGGER memories_pending_delete AFTER DELETE ON memories BEGIN SELECT 1; END");
  raw.exec("CREATE TRIGGER someone_elses AFTER DELETE ON memories BEGIN SELECT 1; END");
  raw.close();
  const db = openDb(path);
  const now = triggerRows(db);
  assert.deepEqual(now.filter((r) => r.name !== 'someone_elses'), ours);
  assert.ok(now.some((r) => r.name === 'someone_elses'));
  db.close();
});

test('migration 42 adds saves_wait to grants (off for every old grant, without a table rebuild) and the brain_switches table', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-m42-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const before = openDb(path, { upTo: 41 });
  before.prepare("INSERT INTO oauth_grants(id, client_id, created_at) VALUES ('g-old', 'c', 'x')").run();
  const rootBefore = (before.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'oauth_grants'").get() as { rootpage: number }).rootpage;
  before.close();
  const db = openDb(path, { upTo: 42 });
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, 42);
  assert.equal((db.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'oauth_grants'").get() as { rootpage: number }).rootpage, rootBefore, 'ADD COLUMN only');
  assert.equal((db.prepare("SELECT saves_wait FROM oauth_grants WHERE id = 'g-old'").get() as { saves_wait: number }).saves_wait, 0, 'saves wait is off by default');
  assert.deepEqual((db.pragma('table_info(brain_switches)') as { name: string }[]).map((c) => c.name), ['name', 'value', 'set_at']);
  assert.equal((db.prepare('SELECT count(*) c FROM brain_switches').get() as { c: number }).c, 0, 'nothing is paused');
  db.close();
});

test('migration 43 adds page_file_imports (a page made from an uploaded file remembers its file name and day)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-m43-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const before = openDb(path, { upTo: 42 });
  assert.equal(before.prepare("SELECT count(*) c FROM sqlite_master WHERE name = 'page_file_imports'").pluck().get(), 0);
  before.close();
  const db = openDb(path);
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, 52);
  assert.deepEqual((db.pragma('table_info(page_file_imports)') as { name: string }[]).map((c) => c.name), ['page_id', 'file_name', 'imported_at']);
  db.close();
});

test('openDb refuses a database from a newer BrainAI, names both versions, and leaves the file byte for byte as it was', async (t) => {
  const { SchemaTooNewError, latestSchema } = await import('./db.js');
  const dir = mkdtempSync(join(tmpdir(), 'newer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  openDb(path).close();
  const raw = new Database(path);
  assert.equal(raw.pragma('journal_mode', { simple: true }), 'wal', 'a real brain is in WAL mode');
  raw.prepare('UPDATE schema_version SET version = ?').run(latestSchema() + 3);
  raw.close();
  const before = readFileSync(path);
  const files = readdirSync(dir);
  assert.throws(() => openDb(path), (e: unknown) => {
    assert.ok(e instanceof SchemaTooNewError);
    assert.match(e.message, new RegExp(`version ${latestSchema() + 3}`));
    assert.match(e.message, new RegExp(`version ${latestSchema()}`));
    assert.match(e.message, /Update BrainAI/);
    assert.match(e.message, /pre-migrate/);
    return true;
  });
  assert.ok(readFileSync(path).equals(before), 'the file was not written');
  assert.deepEqual(readdirSync(dir), files, 'no pre-migrate copy, no -wal or -shm was made');
});

test('openDb still opens a database at the newest version it knows', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'same-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  openDb(join(dir, 'memory.db')).close();
  openDb(join(dir, 'memory.db')).close();
});

test('the server process exits with code 78 and a clear log line on a database from a newer BrainAI, leaving it untouched', async (t) => {
  const { latestSchema } = await import('./db.js');
  const dir = mkdtempSync(join(tmpdir(), 'srv-newer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  openDb(path).close();
  const raw = new Database(path);
  assert.equal(raw.pragma('journal_mode', { simple: true }), 'wal', 'a real brain is in WAL mode');
  raw.prepare('UPDATE schema_version SET version = ?').run(latestSchema() + 1);
  raw.close();
  const before = readFileSync(path);
  const r = spawnSync(process.execPath, ['--import', 'tsx', join(process.cwd(), 'src/index.ts')], {
    env: { PATH: process.env.PATH ?? '', HOME: dir, DATA_DIR: dir, PORT: '3199', PUBLIC_URL: 'https://memory.example.com' }, encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(r.status, 78, r.stderr);
  assert.match(r.stderr, /BrainAI cannot start: .*newer BrainAI/);
  assert.ok(readFileSync(path).equals(before));
});

test('migration 49 adds result, code, ms and chars to tool_calls and leaves old rows with NULL', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-49-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const old = openDb(path, { upTo: 48 });
  old.prepare("INSERT INTO tool_calls(at, client, tool) VALUES ('2026-11-01T08:00:00.000Z', 'Codex', 'recall')").run();
  old.close();
  const db = openDb(path, { upTo: 49 });
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT * FROM tool_calls').all(), [
    { at: '2026-11-01T08:00:00.000Z', client: 'Codex', tool: 'recall', result: null, code: null, ms: null, chars: null },
  ]);
  assert.throws(() => db.prepare("UPDATE tool_calls SET result = 'maybe'").run(), /CHECK constraint failed/);
});

test('migration 50 adds facts, listed and best to tool_calls and leaves old rows with NULL', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-50-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const old = openDb(path, { upTo: 49 });
  old.prepare("INSERT INTO tool_calls(at, client, tool, result, code, ms, chars) VALUES ('2026-12-01T08:00:00.000Z', 'Codex', 'recall', 'ok', NULL, 120, 900)").run();
  old.close();
  const db = openDb(path);
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT * FROM tool_calls').all(), [
    { at: '2026-12-01T08:00:00.000Z', client: 'Codex', tool: 'recall', result: 'ok', code: null, ms: 120, chars: 900, facts: null, listed: null, best: null },
  ]);
});

test('migration 51 adds the edges table to a brain with facts, with its checks and one live edge per link', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-51-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const old = openDb(path, { upTo: 50 });
  const fact = old.prepare(`INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by)
    VALUES (?, 'decision', ?, 'wildlog', '[]', x'00', '2026-12-01', 'Claude', '2026-12-01', 'Claude')`);
  fact.run('a', 'Use SQLite');
  fact.run('b', 'Back up every night');
  assert.equal(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'edges'").get(), undefined);
  old.close();
  const db = openDb(path);
  t.after(() => db.close());
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, 52);
  assert.equal((db.prepare('SELECT count(*) c FROM memories').get() as { c: number }).c, 2);
  const link = db.prepare(`INSERT INTO edges(id, src_id, relation, dst_id, created_at, created_by) VALUES (?, ?, ?, ?, '2026-12-02', 'owner')`);
  link.run('e1', 'a', 'relates_to', 'b');
  assert.throws(() => link.run('e2', 'a', 'relates_to', 'b'), /UNIQUE constraint failed/);
  assert.throws(() => link.run('e3', 'a', 'supersedes', 'b'), /CHECK constraint failed/);
  assert.throws(() => link.run('e4', 'a', 'blocks', 'a'), /CHECK constraint failed/);
  assert.throws(() => link.run('e5', 'a', 'blocks', 'nobody'), /FOREIGN KEY constraint failed/);
  db.prepare("UPDATE edges SET undone_at = '2026-12-03', undone_by = 'owner' WHERE id = 'e1'").run();
  link.run('e6', 'a', 'relates_to', 'b');
  assert.deepEqual(db.prepare('SELECT id FROM edges WHERE undone_at IS NULL').all(), [{ id: 'e6' }]);
});

test('migration 52 adds the edge_suggestions table to a brain with links, with its checks and one waiting suggestion per link', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtest-52-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const old = openDb(path, { upTo: 51 });
  const fact = old.prepare(`INSERT INTO memories(id, kind, content, project, tags, embedding, created_at, created_by, updated_at, updated_by)
    VALUES (?, 'decision', ?, 'wildlog', '[]', x'00', '2026-12-01', 'Claude', '2026-12-01', 'Claude')`);
  fact.run('a', 'Use SQLite');
  fact.run('b', 'Back up every night');
  old.prepare("INSERT INTO edges(id, src_id, relation, dst_id, created_at, created_by) VALUES ('e1', 'a', 'relates_to', 'b', '2026-12-01', 'Claude')").run();
  assert.equal(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'edge_suggestions'").get(), undefined);
  old.close();
  const db = openDb(path);
  t.after(() => db.close());
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, 52);
  const count = (table: string) => (db.prepare(`SELECT count(*) c FROM ${table}`).get() as { c: number }).c;
  assert.deepEqual([count('memories'), count('edges'), count('edge_suggestions')], [2, 1, 0]);
  const add = db.prepare(`INSERT INTO edge_suggestions(id, src_id, relation, dst_id, reason, proposed_by, proposed_at) VALUES (?, ?, ?, ?, ?, 'Claude', '2026-12-02')`);
  add.run('s1', 'a', 'blocks', 'b', 'one before the other');
  assert.deepEqual(db.prepare('SELECT status, decided_at, decided_by, result FROM edge_suggestions').get(), { status: 'pending', decided_at: null, decided_by: null, result: null });
  assert.throws(() => add.run('s2', 'a', 'blocks', 'b', 'again'), /UNIQUE constraint failed/);
  assert.throws(() => add.run('s3', 'a', 'supersedes', 'b', 'r'), /CHECK constraint failed/);
  assert.throws(() => add.run('s4', 'a', 'blocks', 'a', 'r'), /CHECK constraint failed/);
  assert.throws(() => add.run('s5', 'a', 'blocks', 'nobody', 'r'), /FOREIGN KEY constraint failed/);
  assert.throws(() => add.run('s6', 'a', 'reuses', 'b', null), /NOT NULL constraint failed/);
  assert.throws(() => db.prepare("UPDATE edge_suggestions SET status = 'maybe' WHERE id = 's1'").run(), /CHECK constraint failed/);
  // Only waiting ones are unique: an answered one does not hold the place.
  db.prepare("UPDATE edge_suggestions SET status = 'rejected' WHERE id = 's1'").run();
  add.run('s7', 'a', 'blocks', 'b', 'r');
});

