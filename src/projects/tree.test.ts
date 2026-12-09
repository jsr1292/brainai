import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ancestorsOf, depth, inSameTree, isProjectPath, lastSegment, parentOf, relation, rootOf, segments, sortAsTree } from './tree.js';

test('isProjectPath accepts one to three lowercase segments', () => {
  for (const ok of ['a', 'a/b', 'a/b-c/d1']) assert.equal(isProjectPath(ok), true, ok);
});

test('isProjectPath refuses sloppy names and more than three levels', () => {
  for (const bad of ['A', 'a/', '/a', 'a//b', 'a/b/c/d', 'a/B', 'a b', '']) assert.equal(isProjectPath(bad), false, JSON.stringify(bad));
});

test('segments, depth, parentOf, rootOf and lastSegment read a path', () => {
  const p = 'conciliaciones/grupo-x/sucursal-1';
  assert.deepEqual(segments(p), ['conciliaciones', 'grupo-x', 'sucursal-1']);
  assert.equal(depth(p), 3);
  assert.equal(parentOf(p), 'conciliaciones/grupo-x');
  assert.equal(parentOf('conciliaciones'), null);
  assert.equal(rootOf(p), 'conciliaciones');
  assert.equal(lastSegment(p), 'sucursal-1');
});

test('ancestorsOf lists the ancestors nearest first', () => {
  assert.deepEqual(ancestorsOf('conciliaciones/grupo-x/sucursal-1'), ['conciliaciones/grupo-x', 'conciliaciones']);
  assert.deepEqual(ancestorsOf('conciliaciones'), []);
});

test('relation describes the second name relative to the first', () => {
  assert.equal(relation('a', 'a'), 'self');
  assert.equal(relation('a/b', 'a'), 'ancestor');
  assert.equal(relation('a', 'a/b/c'), 'descendant');
  assert.equal(relation('a/b', 'a/c'), 'sibling');
  assert.equal(relation('a', 'b'), 'other');
});

test('relation does not treat look-alike names as relatives', () => {
  assert.equal(relation('conciliaciones', 'conciliaciones-old'), 'other');
  assert.equal(relation('conciliaciones', 'conciliaciones2/x'), 'other');
  assert.equal(relation('a/b', 'a-b/c'), 'other');
});

test('two root projects are never siblings', () => {
  assert.equal(relation('a', 'b'), 'other');
});

test('inSameTree compares roots', () => {
  assert.equal(inSameTree('a/b', 'a/c/d'), true);
  assert.equal(inSameTree('a', 'a-old'), false);
});

test('sortAsTree puts a parent before its children and children alphabetically, never splitting a tree', () => {
  assert.deepEqual(
    sortAsTree(['conciliaciones-old', 'conciliaciones/grupo-x/sucursal-1', 'zeta', 'conciliaciones/grupo-x', 'conciliaciones', 'conciliaciones/b', 'conciliaciones2']),
    ['conciliaciones', 'conciliaciones/b', 'conciliaciones/grupo-x', 'conciliaciones/grupo-x/sucursal-1', 'conciliaciones-old', 'conciliaciones2', 'zeta'],
  );
});

test('sortAsTree lists a child by its full path when its parent is not in the list, and does not change its input', () => {
  const input = ['b/x', 'a'];
  assert.deepEqual(sortAsTree(input), ['a', 'b/x']);
  assert.deepEqual(input, ['b/x', 'a']);
});
