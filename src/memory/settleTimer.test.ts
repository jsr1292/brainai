import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startCleanupTimer } from './settleTimer.js';

test('the clean-up at start-up does not settle suggestions; the first hourly tick does', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const calls: boolean[] = [];
  const timer = startCleanupTimer((settle) => calls.push(settle), 3_600_000);
  assert.deepEqual(calls, [false]);
  t.mock.timers.tick(3_599_999);
  assert.deepEqual(calls, [false]);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [false, true]);
  t.mock.timers.tick(3_600_000);
  assert.deepEqual(calls, [false, true, true]);
  clearInterval(timer);
});
