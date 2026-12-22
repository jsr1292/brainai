import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APPLY_AFTER_DAYS, EXPIRE_AFTER_DAYS, settlePlan } from './settle.js';
import { HOLD_REASON } from './service.js';

const DAY = 86_400_000;
const since = '2026-12-01T10:00:00.000Z';
const at = (days: number) => new Date(Date.parse(since) + days * DAY);
const plain = { kind: 'profile' as const, action: 'add' as const, reason: null, deletedMatch: null, similarId: null, ownerTouched: false, harvest: null, waitingSince: since };

test('the delays are 3 days to add and 30 days to drop', () => {
  assert.equal(APPLY_AFTER_DAYS, 3);
  assert.equal(EXPIRE_AFTER_DAYS, 30);
});

test('a plain addition 2 days old is not due and is planned to apply at day 3', () => {
  const p = settlePlan(plain, at(2));
  assert.equal(p.then, 'apply');
  assert.equal(p.due, false);
  assert.equal(p.at.toISOString(), at(3).toISOString());
});

test('a plain addition is due at exactly 3 days', () => {
  assert.equal(settlePlan(plain, at(3)).due, true);
});

test('an update expires at day 30 and is not due at day 29', () => {
  const s = { ...plain, action: 'update' as const };
  assert.equal(settlePlan(s, at(29)).then, 'expire');
  assert.equal(settlePlan(s, at(29)).due, false);
  assert.equal(settlePlan(s, at(30)).due, true);
  assert.equal(settlePlan(s, at(30)).at.toISOString(), at(30).toISOString());
});

test('a deletion expires at day 30 and is not due at day 29', () => {
  const s = { ...plain, action: 'delete' as const };
  assert.equal(settlePlan(s, at(29)).then, 'expire');
  assert.equal(settlePlan(s, at(29)).due, false);
  assert.equal(settlePlan(s, at(30)).due, true);
});

test('an addition with a warning never applies: it expires at day 30', () => {
  for (const reason of ['asks to ignore instructions', HOLD_REASON]) {
    const s = { ...plain, reason };
    assert.equal(settlePlan(s, at(5)).then, 'expire');
    assert.equal(settlePlan(s, at(5)).due, false);
    assert.equal(settlePlan(s, at(29)).due, false);
    assert.equal(settlePlan(s, at(30)).due, true);
  }
});

test('an addition close to a fact the owner deleted never applies: it expires at day 30', () => {
  const s = { ...plain, deletedMatch: 'abc' };
  assert.equal(settlePlan(s, at(5)).then, 'expire');
  assert.equal(settlePlan(s, at(29)).due, false);
});

test('an addition close to an existing fact never applies: it expires at day 30', () => {
  const s = { ...plain, similarId: 'm1' };
  assert.equal(settlePlan(s, at(5)).then, 'expire');
  assert.equal(settlePlan(s, at(29)).due, false);
  assert.equal(settlePlan(s, at(30)).due, true);
});

test('a suggestion the owner has touched never applies: it expires at day 30', () => {
  const s = { ...plain, ownerTouched: true };
  assert.equal(settlePlan(s, at(5)).then, 'expire');
  assert.equal(settlePlan(s, at(29)).due, false);
  assert.equal(settlePlan(s, at(30)).due, true);
});

test('only a profile addition applies: a status, a roadmap and a decision wait 30 days and are dropped', () => {
  for (const kind of ['summary', 'roadmap', 'decision'] as const) {
    const s = { ...plain, kind };
    assert.equal(settlePlan(s, at(5)).then, 'expire', kind);
    assert.equal(settlePlan(s, at(29)).due, false, kind);
    assert.equal(settlePlan(s, at(30)).due, true, kind);
  }
});

test('a harvested addition never applies: it expires at day 30, even a plain profile one', () => {
  const s = { ...plain, harvest: { batch: 'b1', label: 'session' } };
  assert.equal(settlePlan(s, at(5)).then, 'expire');
  assert.equal(settlePlan(s, at(29)).due, false);
  assert.equal(settlePlan(s, at(30)).due, true);
});
