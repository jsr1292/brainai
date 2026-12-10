import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse, propIn } from '../testing/css.js';
import { html, page } from './html.js';

const script = readFileSync(new URL('./static/tablens.js', import.meta.url), 'utf8');
const rules = parse(readFileSync(new URL('./static/style.css', import.meta.url), 'utf8'));
const PHONE = '@media (max-width: 719px)';
const prop = (selector: string, name: string) => propIn(rules, selector, name, PHONE);

/** The script's pure geometry, from a run with no document (it returns before touching the page). */
function geometry() {
  const ctx: Record<string, unknown> = {};
  ctx.globalThis = ctx;
  runInNewContext(script, ctx);
  return ctx.TabLens as {
    cellAt: (x: number, width: number, count: number) => number;
    lensLeft: (x: number, lensWidth: number, firstCentre: number, lastCentre: number) => number;
    rowTransform: (cx: number, cy: number, w: number, h: number, scale: number) => string;
    gesture: (dx: number, dy: number) => 'press' | 'slide' | 'swipe';
  };
}

test('the tab under the finger is the cell it is in, clamped to the bar', () => {
  const { cellAt } = geometry();
  assert.equal(cellAt(0, 340, 4), 0);
  assert.equal(cellAt(84.9, 340, 4), 0);
  assert.equal(cellAt(85, 340, 4), 1);
  assert.equal(cellAt(339, 340, 4), 3);
  assert.equal(cellAt(-40, 340, 4), 0, 'left of the bar');
  assert.equal(cellAt(500, 340, 4), 3, 'right of the bar');
  assert.equal(cellAt(10, 0, 4), 0, 'no width yet');
});

test('the bubble follows the finger and stops with an end tab exactly in its middle', () => {
  const { lensLeft } = geometry();
  // A 352px bar with 6px padding: four 85px cells, centres 48.5 and 303.5; the bubble is 99px wide.
  assert.equal(lensLeft(180, 99, 48.5, 303.5), 130.5, 'centred on the finger');
  assert.equal(lensLeft(0, 99, 48.5, 303.5), -1, 'left end: centred on the first tab');
  assert.equal(lensLeft(400, 99, 48.5, 303.5), 254, 'right end: centred on the last tab');
});

test('the copy row puts the label under the finger at the bubble centre, magnified', () => {
  const { rowTransform } = geometry();
  const t = rowTransform(200, 28, 100, 66, 1.2);
  assert.equal(t, 'translate(-190.00px, -0.60px) scale(1.2)');
  // A bar point p lands at translate + 1.2 p: the centre (200, 28) lands on the bubble centre (50, 33).
  const [tx, ty] = t.match(/-?[\d.]+/g)!.map(Number);
  assert.equal(Math.round((tx! + 1.2 * 200) * 100) / 100, 50);
  assert.equal(Math.round((ty! + 1.2 * 28) * 100) / 100, 33);
});

test('a thumb that rises a little as it starts sideways is sliding; only a clearly vertical move is a swipe', () => {
  const { gesture } = geometry();
  // The owner's case (2026-12-10): sliding at once, the first movement went up about as much as sideways, and 1.13.3
  // dropped the press, so the bubble only worked after holding first.
  assert.equal(gesture(7, -7), 'slide');
  assert.equal(gesture(8, -12), 'slide');
  assert.equal(gesture(30, -9), 'slide');
  assert.equal(gesture(3, -4), 'press', 'a tap\'s wobble');
  assert.equal(gesture(0, 0), 'press');
  assert.equal(gesture(5, -20), 'swipe', 'up off the bar');
  assert.equal(gesture(-2, 30), 'swipe', 'down');
  assert.equal(gesture(10, -15), 'slide', 'not twice as vertical as sideways');
});

test('the bar is the slide\'s surface on the phone, and the bubble is hidden until a press lifts it', () => {
  assert.equal(prop('.tabs', 'touch-action'), 'none');
  assert.equal(prop('.tabs a', '-webkit-touch-callout'), 'none', 'no link preview on a long press');
  assert.equal(prop('.tabs a', '-webkit-user-drag'), 'none', 'a link drag would cancel the slide');
  assert.equal(prop('.tab-lens', 'opacity'), '0');
  assert.equal(prop('.tab-lens', 'pointer-events'), 'none');
  assert.equal(prop('.tab-lens.on', 'opacity'), '1');
  assert.equal(prop('.tab-lens-row', 'grid-template-columns'), 'repeat(4, 1fr)', 'the same cells as the bar');
  assert.equal(prop('.tab-lens-row', 'padding'), prop('.tabs', 'padding'));
  assert.equal(prop('.tab-lens-row', 'gap'), prop('.tabs', 'gap'));
  assert.equal(prop('.tabs.lensing a[aria-current="page"]', 'background'), 'transparent');
  // The chosen tab lights, the current one too (it outranks the stepped-back current pill), and no grey pressed pill.
  for (const sel of ['nav.tabs.lensing a.lens-pick', 'nav.tabs.lensing a.lens-pick[aria-current="page"]']) {
    assert.equal(prop(sel, 'background'), 'var(--primary)', sel);
    assert.equal(prop(sel, 'color'), 'var(--primary-fg)', sel);
  }
  assert.equal(prop('.tabs.lensing a:active', 'background'), 'transparent');
  // Nothing about the lens outside the phone query.
  for (const r of rules) if (r.selectors.some((s) => s.includes('tab-lens') || s.includes('lensing'))) assert.equal(r.media, PHONE, r.selectors.join(', '));
});

test('the script keeps out of Reduce Motion and wide screens, lifts on the first touch, and only the links are announced', () => {
  assert.doesNotMatch(script, /HOLD_MS/, 'no hold timer');
  assert.match(script, /if \(e\.metaKey \|\| e\.ctrlKey \|\| e\.shiftKey \|\| e\.altKey\) return;/, 'modifier clicks keep their meaning');
  assert.match(script, /lift\(\);\n    \/\/ The bar keeps the pointer[^\n]*\n    try \{ bar\.setPointerCapture\(e\.pointerId\)/, 'pointerdown lifts the bubble at once (no hold before a slide) and the bar captures the pointer');
  assert.match(script, /if \(e\.pointerId !== lastId\) return;\n    lastId = null;\n    armSwallow\(\);/, 'every press we handled eats its click, a swipe included');
  assert.match(script, /visibilitychange[^\n]*cancel\(\)/, 'backgrounding the app puts the bubble back');
  assert.match(script, /target\.href !== location\.href\.split\('#'\)\[0\]/, 'the lit tab opens its main page from an inner page');
  assert.match(script, /matchMedia\('\(max-width: 719px\)'\)/);
  assert.match(script, /matchMedia\('\(prefers-reduced-motion: reduce\)'\)/);
  assert.match(script, /if \(!phone\.matches \|\| still\.matches/);
  assert.match(script, /setAttribute\('aria-hidden', 'true'\)/);
  assert.doesNotMatch(script, /innerHTML/, 'the copies are cloned nodes, never parsed markup');
});

test('every page with the tab bar loads the lens script after app.js', () => {
  const out = page('x', html`<p>x</p>`, { nav: true, tab: 'projects' });
  const app = out.indexOf('/static/app.js?v='), lens = out.indexOf('/static/tablens.js?v=');
  assert.ok(app > 0 && lens > app, 'tablens.js after app.js');
  assert.match(out, /<script src="\/static\/tablens\.js\?v=[0-9a-f]{10}" defer><\/script>/);
});
