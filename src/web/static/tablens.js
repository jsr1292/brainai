/*
 * The phone tab bar's glass lens (2026-12-10): the moment a finger touches the bar a glass bubble lifts under it and
 * follows it, showing the labels under it about 20% larger; let go and it settles on that tab and opens it. A tap is the
 * same, without the slide. Phone widths only, never with Reduce Motion; keyboards and anything that clicks without a
 * pointer press keep the links' own click. The links stay the only thing assistive tech sees: the bubble is aria-hidden
 * and drawn from copies of the labels.
 * Safari cannot bend the page through a backdrop, so the magnifying is a scaled copy of the row inside the bubble.
 */
(() => {
  'use strict';
  const SCALE = 1.2;       // how much larger the labels look inside the bubble
  const SLOP = 6;          // px sideways that make a press a slide (the bubble follows the finger from the first touch)
  const VERTICAL = 14;     // px up or down, at least twice the sideways move, that make it a swipe off the bar instead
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
  /** What a press has become after moving dx, dy px from where it landed: still a press, a slide along the bar, or a
   *  swipe off it. A thumb's first movement often rises a little as it goes sideways: that is still a slide. */
  function gesture(dx, dy) {
    const ax = Math.abs(dx), ay = Math.abs(dy);
    if (ay > VERTICAL && ay > 2 * ax) return 'swipe';
    if (ax > SLOP) return 'slide';
    return 'press';
  }
  globalThis.TabLens = { cellAt, lensLeft, rowTransform, gesture };

  if (typeof document === 'undefined' || typeof matchMedia !== 'function') return;
  const phone = matchMedia('(max-width: 719px)');
  const still = matchMedia('(prefers-reduced-motion: reduce)');

  let bar = null, links = [], lens = null, row = null, press = null;
  // The click the browser sends after a press we handled: eaten once, for a short while, whatever the press became.
  let swallow = false, swallowTimer = 0, lastId = null;
  function armSwallow() {
    clearTimeout(swallowTimer);
    swallow = true;
    swallowTimer = setTimeout(() => { swallow = false; }, 400);
  }
  function disarmSwallow() { clearTimeout(swallowTimer); swallow = false; }

  function setup() {
    bar = document.querySelector('nav.tabs');
    if (!bar || bar.dataset.lens) return;
    bar.dataset.lens = '1';
    links = [...bar.querySelectorAll('a[href]')];
    bar.addEventListener('pointerdown', down);
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', cancel);
    bar.addEventListener('lostpointercapture', (e) => { if (e.target === bar && press && !press.done) cancel(); });
    // A press ends in our own navigation: the click the browser sends after it must not open a tab a second time.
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
    if (!e.isPrimary) return;                          // a second finger leaves the first one's press alone
    disarmSwallow();                                   // a click still owed by an earlier press never eats this one
    lastId = null;
    if (!phone.matches || still.matches || e.button !== 0 || links.length < 2) return;
    // Cmd/Ctrl/Shift/Alt-click keep their own meaning (new tab, new window, context menu).
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    // A link drag would take the pointer (pointercancel) as soon as the finger moves. Phone only: wider screens keep
    // dragging a tab to a new window or the bookmarks.
    for (const a of links) a.draggable = false;
    const g = measure();
    press = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, g, on: false, slid: false, done: false };
    lastId = e.pointerId;
    lift();
    // The bar keeps the pointer from the first touch, so a mouse or trackpad drifting off the bar still lets go here.
    try { bar.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ }
  }

  function move(e) {
    if (!press || press.done || e.pointerId !== press.id) return;
    press.x = e.clientX; press.y = e.clientY;
    if (!press.slid) {
      const kind = gesture(press.x - press.x0, press.y - press.y0);
      // Clearly up or down is a swipe off the bar, not a slide along it: the bubble goes back and nothing opens.
      if (kind === 'swipe') { settle(-1); return; }
      if (kind === 'slide') press.slid = true;
    }
    draw();
  }

  function lift() {
    if (!press || press.on) return;
    press.on = true;
    if (!lens) build();
    clearMarks();                                      // a slide whose page never came must not leave its marks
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
    if (e.pointerId !== lastId) return;
    lastId = null;
    armSwallow();                                      // a swipe that settled back must not open the tab under it either
    if (!press || press.done || e.pointerId !== press.id) return;
    if (press.g.top - press.y > LEAVE) { settle(-1); return; }
    settle(press.i ?? 0);
  }

  function cancel() {
    if (press && !press.done) settle(-1);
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
    // The next page starts loading at once; the bubble springs onto its tab while it does. The lit tab opens too when
    // this is one of its inner pages (a project, a fact): it goes to its main page.
    if (target && target.href !== location.href.split('#')[0]) {
      location.href = target.href;
      // If the page stays (a "leave this page?" prompt declined, or no answer), put the bar back after a while.
      setTimeout(() => { if (document.visibilityState === 'visible' && (press === p || press === null)) reset(); }, 8000);
      return;
    }
    setTimeout(() => {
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
  addEventListener('pageshow', (e) => { if (e.persisted) { disarmSwallow(); lastId = null; reset(); } });
  // Leaving the app mid-press (a home-indicator swipe that began on the bar) must not leave the bubble up.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') cancel(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup); else setup();
})();
