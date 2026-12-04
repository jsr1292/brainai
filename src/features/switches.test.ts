import { test } from 'node:test';
import assert from 'node:assert/strict';
import type Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../db.js';
import { DISCUSSIONS_SWITCH, SKILLS_SWITCH, discussionsOn, sharedSkillsOn } from './switches.js';

const switchOf = (db: Database.Database, name: string) =>
  (db.prepare('SELECT value FROM brain_switches WHERE name = ?').get(name) as { value: string } | undefined)?.value ?? null;

function migrateFrom45(t: test.TestContext, setup: (db: Database.Database) => void): Database.Database {
  const dir = mkdtempSync(join(tmpdir(), 'switches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const old = openDb(path, { upTo: 45 });
  setup(old);
  old.close();
  const db = openDb(path);
  t.after(() => db.close());
  return db;
}

test('switches helpers read discussions and shared_skills from store', () => {
  assert.equal(DISCUSSIONS_SWITCH, 'discussions');
  assert.equal(SKILLS_SWITCH, 'shared_skills');
  const values = new Map<string, string>();
  const store = { switchValue: (name: string) => values.get(name) ?? null };
  assert.equal(discussionsOn(store), false);
  assert.equal(sharedSkillsOn(store), false);
  values.set(DISCUSSIONS_SWITCH, 'on');
  assert.equal(discussionsOn(store), true);
  assert.equal(sharedSkillsOn(store), false);
  values.set(SKILLS_SWITCH, 'on');
  assert.equal(sharedSkillsOn(store), true);
  values.set(DISCUSSIONS_SWITCH, 'off');
  assert.equal(discussionsOn(store), false);
});

test('migration 46: a fresh brain has both discussions and shared_skills off', () => {
  const db = openDb(':memory:');
  assert.equal(switchOf(db, DISCUSSIONS_SWITCH), null);
  assert.equal(switchOf(db, SKILLS_SWITCH), null);
});

test('migration 46: a brain with a live discussion gets discussions on', (t) => {
  const db = migrateFrom45(t, (old) => {
    old.exec(`INSERT INTO discussions(id, title, question, opened_by, opened_model, opened_at)
      VALUES ('d1', 'Title', 'Question?', 'Claude', 'Opus', '2026-01-01T00:00:00Z')`);
  });
  assert.equal(switchOf(db, DISCUSSIONS_SWITCH), 'on');
  assert.equal(switchOf(db, SKILLS_SWITCH), null);
});

test('migration 46: a brain whose only discussion is deleted stays off', (t) => {
  const db = migrateFrom45(t, (old) => {
    old.exec(`INSERT INTO discussions(id, title, question, opened_by, opened_model, opened_at, deleted_at)
      VALUES ('d1', 'Title', 'Question?', 'Claude', 'Opus', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z')`);
  });
  assert.equal(switchOf(db, DISCUSSIONS_SWITCH), null);
  assert.equal(switchOf(db, SKILLS_SWITCH), null);
});

test('migration 46: a brain with a loaded skill gets shared_skills on', (t) => {
  const db = migrateFrom45(t, (old) => {
    old.exec(`INSERT INTO skills(id, name, description, body, enabled, origin, version, created_at, created_by, updated_at, updated_by, last_loaded_at)
      VALUES ('s1', 'my-skill', 'desc', 'body', 1, 'owner', 1, '2026-01-01', 'owner', '2026-01-01', 'owner', '2026-01-02')`);
  });
  assert.equal(switchOf(db, SKILLS_SWITCH), 'on');
  assert.equal(switchOf(db, DISCUSSIONS_SWITCH), null);
});

test('migration 46: a brain with a non-builtin skill proposal gets shared_skills on', (t) => {
  const db = migrateFrom45(t, (old) => {
    old.exec(`INSERT INTO skill_proposals(id, name, description, body, files, proposed_by, proposed_at, builtin)
      VALUES ('p1', 'my-prop', 'desc', 'body', '[]', 'Claude', '2026-01-01', 0)`);
  });
  assert.equal(switchOf(db, SKILLS_SWITCH), 'on');
  assert.equal(switchOf(db, DISCUSSIONS_SWITCH), null);
});

test('migration 46: a brain with only built-in skills never enabled or loaded stays off', (t) => {
  const db = migrateFrom45(t, (old) => {
    old.exec(`INSERT INTO skills(id, name, description, body, enabled, origin, version, created_at, created_by, updated_at, updated_by, last_loaded_at)
      VALUES ('s1', 'harvest-session', 'desc', 'body', 0, 'builtin', 1, '2026-01-01', 'owner', '2026-01-01', 'owner', NULL)`);
    old.exec(`INSERT INTO skill_proposals(id, name, description, body, files, proposed_by, proposed_at, builtin)
      VALUES ('p1', 'harvest-session', 'desc', 'body', '[]', 'BrainAI', '2026-01-01', 1)`);
  });
  assert.equal(switchOf(db, SKILLS_SWITCH), null);
  assert.equal(switchOf(db, DISCUSSIONS_SWITCH), null);
});

test('migration 46: a brain with an enabled, live skill never loaded gets shared_skills on', (t) => {
  const db = migrateFrom45(t, (old) => {
    old.exec(`INSERT INTO skills(id, name, description, body, enabled, origin, version, created_at, created_by, updated_at, updated_by, last_loaded_at, deleted_at)
      VALUES ('s1', 'my-skill', 'desc', 'body', 1, 'here', 1, '2026-01-01', 'owner', '2026-01-01', 'owner', NULL, NULL)`);
  });
  assert.equal(switchOf(db, SKILLS_SWITCH), 'on');
  assert.equal(switchOf(db, DISCUSSIONS_SWITCH), null);
});

test('migration 46: a brain whose only enabled skill is deleted and never loaded stays off', (t) => {
  const db = migrateFrom45(t, (old) => {
    old.exec(`INSERT INTO skills(id, name, description, body, enabled, origin, version, created_at, created_by, updated_at, updated_by, last_loaded_at, deleted_at)
      VALUES ('s1', 'old-skill', 'desc', 'body', 1, 'here', 1, '2026-01-01', 'owner', '2026-01-01', 'owner', NULL, '2026-01-02')`);
  });
  assert.equal(switchOf(db, SKILLS_SWITCH), null);
  assert.equal(switchOf(db, DISCUSSIONS_SWITCH), null);
});

test('migration 46: a brain with a deleted skill that was previously loaded gets shared_skills on', (t) => {
  const db = migrateFrom45(t, (old) => {
    old.exec(`INSERT INTO skills(id, name, description, body, enabled, origin, version, created_at, created_by, updated_at, updated_by, last_loaded_at, deleted_at)
      VALUES ('s1', 'old-skill', 'desc', 'body', 0, 'here', 1, '2026-01-01', 'owner', '2026-01-01', 'owner', '2026-01-02', '2026-01-03')`);
  });
  assert.equal(switchOf(db, SKILLS_SWITCH), 'on');
  assert.equal(switchOf(db, DISCUSSIONS_SWITCH), null);
});

test('migration 46: a brain with both a live discussion and a loaded skill gets both switches on', (t) => {
  const db = migrateFrom45(t, (old) => {
    old.exec(`INSERT INTO discussions(id, title, question, opened_by, opened_model, opened_at)
      VALUES ('d1', 'Title', 'Question?', 'Claude', 'Opus', '2026-01-01T00:00:00Z')`);
    old.exec(`INSERT INTO skills(id, name, description, body, enabled, origin, version, created_at, created_by, updated_at, updated_by, last_loaded_at)
      VALUES ('s1', 'my-skill', 'desc', 'body', 1, 'owner', 1, '2026-01-01', 'owner', '2026-01-01', 'owner', '2026-01-02')`);
  });
  assert.equal(switchOf(db, DISCUSSIONS_SWITCH), 'on');
  assert.equal(switchOf(db, SKILLS_SWITCH), 'on');
});
