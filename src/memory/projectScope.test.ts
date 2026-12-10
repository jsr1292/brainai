import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.js';
import { createFakeEmbedder } from './fakeEmbedder.js';
import { MemoryService } from './service.js';
import { MemoryStore } from './store.js';
import { hybridSearch } from './search.js';
import { distanceOf, inScope, levelOf, scopeFor } from './projectScope.js';

const owner = { type: 'owner' } as const;
const ROOT = 'conciliaciones';
const GROUP = 'conciliaciones/grupo-x';
const S1 = 'conciliaciones/grupo-x/sucursal-1';
const S2 = 'conciliaciones/grupo-x/sucursal-2';
const OLD = 'conciliaciones-old';

async function tree() {
  const db = openDb(':memory:');
  const store = new MemoryStore(db, () => new Date());
  const service = new MemoryService(store, createFakeEmbedder(), { duplicateThreshold: 0.99, minRecallSimilarity: 0.2, recallConfidentSimilarity: 0.2 });
  for (const p of [ROOT, GROUP, S1, S2, OLD]) {
    await service.remember({ kind: 'decision', content: `Retention rule for ${p.replace(/[/-]/g, ' ')}`, project: p }, owner);
  }
  return { service, store };
}
const projectsOf = (r: { memory: { project: string | null } }[]) => r.map((x) => x.memory.project).sort();

test('scopeFor holds the project and its ancestors, and the descendants prefix only when asked', () => {
  assert.deepEqual(scopeFor(S1, { ancestors: true, descendants: true }), { exact: [S1, GROUP, ROOT], prefix: `${S1}/` });
  assert.deepEqual(scopeFor(S1, { ancestors: false, descendants: false }), { exact: [S1], prefix: null });
});

test('inScope: a look-alike name or a null project is never inside', () => {
  const s = scopeFor(ROOT, { ancestors: true, descendants: true });
  assert.ok(inScope(s, ROOT) && inScope(s, GROUP) && inScope(s, S2));
  assert.ok(!inScope(s, OLD) && !inScope(s, 'conciliaciones2') && !inScope(s, null));
});

test('levelOf says this, inherited or sub, and null for a sibling', () => {
  assert.equal(levelOf(S1, S1), 'this');
  assert.equal(levelOf(S1, ROOT), 'inherited');
  assert.equal(levelOf(ROOT, S1), 'sub');
  assert.equal(levelOf(S1, S2), null);
});

test('recall on a branch returns the branch, group and root, never a sibling or a look-alike', async () => {
  const { service } = await tree();
  const r = await service.recall({ query: 'retention rule', project: S1, limit: 20 });
  assert.deepEqual(projectsOf(r), [ROOT, GROUP, S1].sort());
});

test('recall on the root returns the whole tree, never the look-alike name', async () => {
  const { service } = await tree();
  const r = await service.recall({ query: 'retention rule', project: ROOT, limit: 20 });
  assert.deepEqual(projectsOf(r), [ROOT, GROUP, S1, S2].sort());
});

test('recall levels: own is this, ancestors inherited, and from the root the branches are sub', async () => {
  const { service } = await tree();
  const level = (r: { memory: { project: string | null }; level?: string }[]) => Object.fromEntries(r.map((x) => [x.memory.project, x.level]));
  assert.deepEqual(level(await service.recall({ query: 'retention rule', project: S1, limit: 20 })), { [S1]: 'this', [GROUP]: 'inherited', [ROOT]: 'inherited' });
  assert.deepEqual(level(await service.recall({ query: 'retention rule', project: ROOT, limit: 20 })), { [ROOT]: 'this', [GROUP]: 'sub', [S1]: 'sub', [S2]: 'sub' });
});

test('recall through an alias searches the canonical project tree', async () => {
  const { service, store } = await tree();
  store.addAlias('suc1', S1, 'x');
  const r = await service.recall({ query: 'retention rule', project: 'suc1', limit: 20 });
  assert.deepEqual(projectsOf(r), [ROOT, GROUP, S1].sort());
});

test('recall scope composes with the projects filter: a grant covers descendants, never the scope\'s ancestors', async () => {
  const { service } = await tree();
  // Granted S2 and the look-alike: asking the root is refused (not inside any grant).
  assert.deepEqual(await service.recall({ query: 'retention rule', project: ROOT, projects: [S2, OLD], limit: 20 }), []);
  // Granted GROUP: the branch's scope reaches ROOT above it, but the grant cuts ROOT out and keeps GROUP's sub-projects.
  const r = await service.recall({ query: 'retention rule', project: GROUP, projects: [GROUP], limit: 20 });
  assert.deepEqual(projectsOf(r), [GROUP, S1, S2].sort());
  // Granted ROOT covers its whole subtree and not the look-alike.
  const all = await service.recall({ query: 'retention rule', project: ROOT, projects: [ROOT], limit: 20 });
  assert.deepEqual(projectsOf(all), [ROOT, GROUP, S1, S2].sort());
});

test('the vector path respects the scope: an identical vector in a sibling is still left out', async () => {
  const store = new MemoryStore(openDb(':memory:'), () => new Date());
  const e = createFakeEmbedder();
  const content = 'Zebra quartz nonsense only the vector can match';
  for (const project of [S1, S2, OLD]) store.insert({ kind: 'decision', content, project, tags: [], embedding: await e.embed(content, 'passage'), by: 'x' });
  const hits = hybridSearch(store, { vector: await e.embed(content, 'query'), text: 'qqqq', scope: scopeFor(S1, { ancestors: true, descendants: true }), limit: 20, minSimilarity: 0.2, confidentSimilarity: 0.2 });
  assert.deepEqual(hits.map((h) => h.memory.project), [S1]);
});

test('namedProjects finds a branch by its last segment and does not add its parent as a second mention', async () => {
  const { service } = await tree();
  assert.deepEqual(service.namedProjects('what is the cutoff for sucursal-1?'), [S1]);
  assert.deepEqual(service.namedProjects('conciliaciones sucursal-1 cutoff'), [S1]);
  assert.deepEqual(service.namedProjects('conciliaciones cutoff'), [ROOT]);
});

test('distanceOf counts the levels up and marks sub-projects', () => {
  assert.equal(distanceOf('a/b/c', 'a/b/c'), 0);
  assert.equal(distanceOf('a/b/c', 'a/b'), 1);
  assert.equal(distanceOf('a/b/c', 'a'), 2);
  assert.equal(distanceOf('a', 'a/b'), -1);
  assert.equal(distanceOf('a/b', 'a-old'), null);
  assert.equal(distanceOf('a/b', null), null);
});
