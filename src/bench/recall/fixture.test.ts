import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureHash, makeFixture } from './fixture.js';

test('the fixture is deterministic, seeded and distinct at production size', () => {
  const spec = makeFixture();
  assert.equal(spec.facts.length, 4000);
  assert.equal(spec.pages.length, 25);
  assert.equal(spec.projects.filter((p) => p.restricted).length, 2);
  assert.ok(spec.projects.some((p) => p.id.split('/').length === 3));
  assert.equal(new Set(spec.facts.map((f) => f.content)).size, spec.facts.length);
  assert.deepEqual(makeFixture(), spec);
  assert.equal(fixtureHash(makeFixture()), fixtureHash(spec));
  assert.notEqual(fixtureHash(makeFixture({ seed: 201 })), fixtureHash(spec));
  assert.ok(spec.pages.every((p) => p.sections.length >= 4 && p.sections.length <= 8));
  for (const [low, high] of [[50, 90], [275, 325], [975, 1000]]) {
    assert.ok(spec.facts.some((f) => f.content.length >= low && f.content.length <= high));
  }
  assert.ok(spec.facts.every((f) => f.content.length <= 1000));
  assert.ok(spec.pages.some((p) => p.sections.some((s) => s.content.length >= 1175)));
});

test('background facts vary their subjects, identifiers and lengths', () => {
  const background = makeFixture().facts.slice(69);
  for (const language of ['en', 'es']) {
    assert.ok(new Set(background.filter((fact) => fact.language === language).map((fact) => fact.topic)).size >= 40);
  }
  assert.ok(background.some((fact) => !/BX-\d+/.test(fact.content)));
  for (const [band, proportion, low, high] of [
    ['short', 0.4, 60, 160], ['medium', 0.35, 275, 325], ['long', 0.25, 800, 1000],
  ] as const) {
    const group = background.filter((fact) => fact.band === band);
    assert.ok(Math.abs(group.length / background.length - proportion) < 0.02);
    assert.ok(group.every((fact) => fact.content.length >= low && fact.content.length <= high));
  }
});
