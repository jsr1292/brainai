import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canRead } from './access.js';
import { pickedProjects } from '../web/authRoutes.js';

test('canRead: no grant list means everything is readable', () => {
  assert.equal(canRead(undefined, 'a'), true);
  assert.equal(canRead(undefined, null), true);
});

test('canRead: a grant covers its own name and its descendants', () => {
  assert.equal(canRead(['a/b'], 'a/b'), true);
  assert.equal(canRead(['a/b'], 'a/b/c'), true);
  assert.equal(canRead(['a'], 'a/b/c'), true);
});

test('canRead: a grant never covers an ancestor, a sibling or a look-alike', () => {
  assert.equal(canRead(['a/b'], 'a'), false);
  assert.equal(canRead(['a/b'], 'a/c'), false);
  assert.equal(canRead(['a'], 'a-old'), false);
  assert.equal(canRead(['a'], 'a2'), false);
  assert.equal(canRead(['a'], 'ab/c'), false);
});

test('canRead: a fact with no project is readable only without a grant list, and an empty list reads nothing', () => {
  assert.equal(canRead(['a'], null), false);
  assert.equal(canRead([], 'a'), false);
});

test('pickedProjects accepts a sub-project path that exists and refuses a malformed one', () => {
  const existing = ['conciliaciones', 'conciliaciones/grupo-x'];
  assert.deepEqual(pickedProjects({ projects: 'conciliaciones/grupo-x' }, existing), ['conciliaciones/grupo-x']);
  assert.equal(pickedProjects({ projects: 'Conciliaciones/Grupo-X' }, existing), undefined);
  assert.equal(pickedProjects({ projects: 'conciliaciones//grupo-x' }, existing), undefined);
});
