/*
 * The phone tab bar's glass lens (2026-12-10): press the bar and slide, and a glass bubble lifts off the current tab and
 * follows the finger, showing the labels under it about 20% larger; let go and it settles on that tab and opens it.
 * A quick tap is untouched (the link's own click). Phone widths only, never with Reduce Motion, and the links stay the
 * only thing assistive tech sees: the bubble is aria-hidden and drawn from copies of the labels.
 * Safari cannot bend the page through a backdrop, so the magnifying is a scaled copy of the row inside the bubble.
 */
(() => {
  'use strict';
  const SCALE = 1.2;       // how much larger the labels look inside the bubble
  const HOLD_MS = 170;     // a press this long lifts the bubble without moving
  const SLOP = 6;          // px of movement that lifts it sooner (and turns a tap into a slide)
  const LEAVE = 72;        // px above the bar where letting go cancels
  const SNAP_MS = 190;

  /** Which of `count` equal cells x falls in, x measured from the bar's content-box left edge of width `width`. */
  function cellAt(x, width, count) {
    if (!(width > 0) || count < 1) return 0;
    return Math.min(count - 1, Math.max(0, Math.floor((x / width) * count)));
  }
  /** The bubble's left edge (bar coordinates) for a finger at x: its centre follows the finger but stops on the first
   *  and last tabs' centres, so an end label sits exactly in the middle of the bubble. */
  function lensLeft(x, lensWidth, firstCentre, lastCentre) {
    return Math.min(lastCentre, Math.max(firstCentre, x)) - lensWidth / 2;
  }
  /** The copy row's transform: a bar point p is drawn at the bubble's centre + (p - centre) * scale. */
  function rowTransform(centreX, centreY, lensWidth, lensHeight, scale) {
    return `translate(${(lensWidth / 2 - centreX * scale).toFixed(2)}px, ${(lensHeight / 2 - centreY * scale).toFixed(2)}px) scale(${scale})`;
  }
  globalThis.TabLens = { cellAt, lensLeft, rowTransform };

  if (typeof document === 'undefined' || typeof matchMedia !== 'function') return;
  const phone = matchMedia('(max-width: 719px)');
  const still = matchMedia('(prefers-reduced-motion: reduce)');

  let bar = null, links = [], lens = null, row = null, press = null, swallow = false;

  function setup() {
    bar = document.querySelector('nav.tabs');
    if (!bar || bar.dataset.lens) return;
    bar.dataset.lens = '1';
    links = [...bar.querySelectorAll('a[href]')];
    bar.addEventListener('pointerdown', down);
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', cancel);
    bar.addEventListener('lostpointercapture', () => { if (press && !press.done) cancel(); });
    // A slide ends in our own navigation: the click the browser sends after it must not open the tab it started on.
    bar.addEventListener('click', (e) => { if (swallow) { swallow = false; e.preventDefault(); e.stopPropagation(); } }, true);
  }

  function build() {
    lens = document.createElement('div');
    lens.className = 'tab-lens';
    lens.setAttribute('aria-hidden', 'true');
    row = document.createElement('div');
    row.className = 'tab-lens-row';
    for (const a of links) {
      const s = document.createElement('span');
      for (const n of a.childNodes) s.append(n.cloneNode(true));
      row.append(s);
    }
    lens.append(row);
    bar.append(lens);
  }

  /** The bar's geometry, read once per press: content box (inside the 6px padding) and one cell. */
  function measure() {
    const r = bar.getBoundingClientRect();
    const cs = getComputedStyle(bar);
    const padL = parseFloat(cs.paddingLeft) || 0, padR = parseFloat(cs.paddingRight) || 0;
    const inner = r.width - padL - padR;
    const cell = inner / links.length;
    return { left: r.left, top: r.top, width: r.width, height: r.height, padL, inner, cell };
  }

  function down(e) {
    swallow = false;                                   // a click still owed by an earlier slide never eats this press
    if (!phone.matches || still.matches || !e.isPrimary || e.button !== 0 || links.length < 2) return;
    // A link drag would take the pointer (pointercancel) as soon as the finger moves. Phone only: wider screens keep
    // dragging a tab to a new window or the bookmarks.
    for (const a of links) a.draggable = false;
    const g = measure();
    press = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, g, on: false, done: false, timer: 0 };
    press.timer = setTimeout(() => { if (press && !press.on) lift(); }, HOLD_MS);
  }

  function move(e) {
    if (!press || press.done || e.pointerId !== press.id) return;
    press.x = e.clientX; press.y = e.clientY;
    if (!press.on) {
      const dx = press.x - press.x0, dy = press.y - press.y0;
      if (Math.hypot(dx, dy) <= SLOP) return;
      // Up or down is not a slide along the bar: let it go, and nothing opens.
      if (Math.abs(dx) < Math.abs(dy)) { clearTimeout(press.timer); press = null; return; }
      lift();
    }
    draw();
  }

  function lift() {
    if (!press || press.on) return;
    clearTimeout(press.timer);
    press.on = true;
    if (!lens) build();
    clearMarks();                                      // a slide whose page never came must not leave its marks
    try { bar.setPointerCapture(press.id); } catch { /* the pointer is already gone */ }
    const g = press.g;
    press.w = g.cell + 14;
    press.h = g.height + 10;
    lens.style.width = `${press.w}px`;
    lens.style.height = `${press.h}px`;
    row.style.width = `${g.width}px`;
    row.style.height = `${g.height}px`;
    bar.classList.add('lensing');
    // Start on the finger, small, then grow: the bubble lifts off the tab under it.
    draw(0.86);
    void lens.offsetWidth;
    lens.classList.add('on');
    draw();
  }

  function draw(scale = 1) {
    const g = press.g;
    const x = press.x - g.left;                       // finger in bar coordinates
    const left = lensLeft(x, press.w, g.padL + g.cell / 2, g.padL + g.inner - g.cell / 2);
    const centreX = left + press.w / 2;
    lens.style.transform = `translate3d(${left.toFixed(2)}px, -5px, 0) scale(${scale})`;
    row.style.transform = rowTransform(centreX, g.height / 2, press.w, press.h, SCALE);
    press.i = cellAt(x - g.padL, g.inner, links.length);
    lens.classList.toggle('away', press.g.top - press.y > LEAVE);
  }

  function up(e) {
    if (!press || e.pointerId !== press.id) return;
    clearTimeout(press.timer);
    if (!press.on) { press = null; return; }          // a tap: the link's own click opens it
    swallow = true;
    setTimeout(() => { swallow = false; }, 400);
    if (press.g.top - press.y > LEAVE) { settle(-1); return; }
    settle(press.i ?? 0);
  }

  function cancel() {
    if (!press) return;
    clearTimeout(press.timer);
    if (press.on) settle(-1); else press = null;
  }

  /** Glide onto cell i and open it; i = -1 puts everything back. */
  function settle(i) {
    const p = press;
    p.done = true;
    const g = p.g;
    const target = i >= 0 ? links[i] : null;
    const back = links.findIndex((a) => a.getAttribute('aria-current') === 'page');
    const k = i >= 0 ? i : back;
    lens.classList.add('settle');
    if (k >= 0) {
      const left = g.padL + g.cell * k + g.cell / 2 - p.w / 2;
      lens.style.transform = `translate3d(${left.toFixed(2)}px, -5px, 0) scale(0.92)`;
      row.style.transform = rowTransform(left + p.w / 2, g.height / 2, p.w, p.h, SCALE);
    }
    if (target) target.classList.add('lens-pick');
    lens.classList.remove('on');
    setTimeout(() => {
      // The lit tab opens too when this is one of its inner pages (a project, a fact): it goes to its main page.
      if (target && target.href !== location.href.split('#')[0]) { location.href = target.href; return; }
      if (press && press !== p) return;                // a new press began meanwhile: leave it be
      reset();
    }, SNAP_MS);
  }

  function clearMarks() {
    links.forEach((a) => a.classList.remove('lens-pick'));
    if (lens) lens.classList.remove('on', 'settle', 'away');
  }

  function reset() {
    press = null;
    if (!bar) return;
    bar.classList.remove('lensing');
    clearMarks();
  }

  // Coming back to a page kept in memory (Back), the bar must not still be mid-slide.
  addEventListener('pageshow', (e) => { if (e.persisted) reset(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup); else setup();
})();
