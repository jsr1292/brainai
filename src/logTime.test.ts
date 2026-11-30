import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installLogTime, logStamp } from './logTime.js';

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} /;

const withTz = (tz: string, fn: () => void) => {
  const before = process.env.TZ;
  process.env.TZ = tz;
  try { fn(); } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
};

test('logStamp is ISO 8601 with the offset, seconds precision', () => {
  withTz('Europe/Berlin', () => {
    assert.equal(logStamp(new Date('2026-11-27T06:55:36.789Z')), '2026-11-27T07:55:36+01:00');
    assert.equal(logStamp(new Date('2026-07-01T06:00:00Z')), '2026-07-01T08:00:00+02:00');
  });
});

test('logStamp keeps half-hour offsets, east and west', () => {
  withTz('Asia/Kolkata', () => assert.equal(logStamp(new Date('2026-11-27T06:55:36Z')), '2026-11-27T12:25:36+05:30'));
  withTz('America/St_Johns', () => assert.equal(logStamp(new Date('2026-11-27T06:55:36Z')), '2026-11-27T03:25:36-03:30'));
});

test('installing twice stamps a line once', () => {
  const { lines, target } = capture();
  installLogTime({ LOCAL_MODE: 'true' }, target);
  installLogTime({ LOCAL_MODE: 'true' }, target);
  target.log('once');
  assert.equal(String(lines[0]![0]).match(/\d{4}-\d\d-\d\dT/g)?.length, 1);
});

function capture() {
  const lines: unknown[][] = [];
  const target = { log: (...a: unknown[]) => { lines.push(a); }, info: (...a: unknown[]) => { lines.push(a); }, warn: (...a: unknown[]) => { lines.push(a); }, error: (...a: unknown[]) => { lines.push(a); } };
  return { lines, target };
}

test('in the app every line of a multi-line message starts with the time', () => {
  const { lines, target } = capture();
  installLogTime({ LOCAL_MODE: 'true' }, target);
  target.log('first\nsecond %s', 'x');
  target.error('boom');
  target.warn('a');
  target.info('b');
  assert.equal(lines.length, 4);
  const text = String(lines[0]![0]);
  assert.equal(text.split('\n').length, 2);
  for (const l of text.split('\n')) assert.match(l, STAMP);
  assert.match(text, /second x$/);
  assert.equal(lines[0]!.length, 1);
  for (const l of lines.slice(1)) assert.match(String(l[0]), STAMP);
});

test('without LOCAL_MODE nothing changes', () => {
  const { lines, target } = capture();
  const before = target.log;
  installLogTime({}, target);
  assert.equal(target.log, before);
  installLogTime({ LOCAL_MODE: 'false' }, target);
  assert.equal(target.log, before);
  target.log('plain');
  assert.deepEqual(lines, [['plain']]);
});

test('an error object is formatted and every line of its trace gets the time', () => {
  const { lines, target } = capture();
  installLogTime({ LOCAL_MODE: 'true' }, target);
  const err = new Error('x');
  target.error(err);
  const out = String(lines[0]![0]).split('\n');
  assert.ok(out.length > 1);
  for (const l of out) assert.match(l, STAMP);
});
