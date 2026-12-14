import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACK_ERRORS, backError, backFrom, factBackDefault, safeBack, SAFE_BACK, SUGGESTION_BACK, suggestionBack, withBackError, withFrom, type Back, type BackLookups } from './back.js';

const look: BackLookups = {
  pageTitle: (id) => id === '11111111-2222-3333-4444-555555555555' ? 'wildlog — wine cellar' : undefined,
  projectName: (name) => ['wildlog', 'WildLog'].includes(name) ? 'wildlog' : undefined,
  discussionTitle: (id) => id === 'd1' ? 'Which icon?' : undefined,
};

test('each allowed origin gives its label, address and tab', () => {
  const cases: [string, Back][] = [
    ['/facts', { href: '/facts', labelKey: 'shell.nav.facts', tab: 'facts' }],
    ['/facts?project=wildlog&kind=decision&page=2', { href: '/facts?kind=decision&project=wildlog&page=2', labelKey: 'shell.nav.facts', tab: 'facts' }],
    ['/facts?kind=profile', { href: '/facts?kind=profile', labelKey: 'shell.back.aboutYou', tab: 'facts' }],
    ['/facts?show=replaced', { href: '/facts?show=replaced', labelKey: 'shell.nav.facts', tab: 'facts' }],
    ['/facts/tidy', { href: '/facts/tidy', labelKey: 'shell.back.tidy', tab: 'facts' }],
    ['/pages', { href: '/pages', labelKey: 'shell.nav.pages', tab: 'pages' }],
    ['/pages/11111111-2222-3333-4444-555555555555', { href: '/pages/11111111-2222-3333-4444-555555555555', label: 'wildlog — wine cellar', tab: 'pages' }],
    ['/memories/11111111-2222-3333-4444-555555555555', { href: '/memories/11111111-2222-3333-4444-555555555555', labelKey: 'shell.back.fact', tab: 'facts' }],
    ['/', { href: '/', labelKey: 'shell.nav.projects', tab: 'projects' }],
    ['/?project=WildLog', { href: '/?project=wildlog#panel', label: 'wildlog', tab: 'projects' }],
    ['/discussions/d1', { href: '/discussions/d1', labelKey: 'shell.back.discussion', tab: 'projects' }],
    ['/approvals', { href: '/approvals', labelKey: 'shell.nav.inbox', tab: 'inbox' }],
    ['/review', { href: '/review', labelKey: 'shell.nav.lastWeek', tab: 'week' }],
    ['/review/now', { href: '/review/now', labelKey: 'shell.nav.soFar', tab: 'week' }],
    ['/graph', { href: '/graph', labelKey: 'shell.nav.graph', tab: 'graph' }],
    ['/graph?view=list', { href: '/graph?view=list', labelKey: 'shell.nav.graph', tab: 'graph' }],
    ['/graph?view=3d&project=WildLog', { href: '/graph?project=wildlog&view=3d', labelKey: 'shell.nav.graph', tab: 'graph' }],
    ['/search?q=wine%20cellar', { href: '/search?q=wine%20cellar', labelKey: 'shell.back.search', tab: null }],
  ];
  for (const [from, want] of cases) assert.deepEqual(backFrom(from, look), want, from);
});
test('anything else is ignored, and a label is never URL text', () => {
  for (const bad of ['//evil.example/facts', 'https://evil.example/', '/facts?from=/facts', '/facts?evil=1', '/facts?kind=nonsense',
    '/facts?page=99999', '/pages/22222222-2222-3333-4444-555555555555', '/?project=nobody', '/discussions/zz', '/settings',
    '/review/all', '/review/../settings', '/graph?view=map', '/graph?project=nobody', '/discussions/d1?x=1', '/search?q=a&from=/x', '/memories/x', '\\evil', 'javascript:alert(1)', '', ['/facts'], undefined])
    assert.equal(backFrom(bad, look), undefined, String(bad));
  assert.equal(backFrom('/search?q=' + 'x'.repeat(500), look)!.href, '/search?q=' + 'x'.repeat(200));
  assert.equal(backFrom('/facts?q=%3Cscript%3E', look)!.labelKey, 'shell.nav.facts');
});
test('a fact with no origin goes back to its project, else to Facts', () => {
  assert.deepEqual(factBackDefault({ project: 'WildLog' }, look), { href: '/?project=wildlog#panel', label: 'wildlog', tab: 'projects' });
  assert.deepEqual(factBackDefault({ project: 'gone' }, look), { href: '/facts', labelKey: 'shell.nav.facts', tab: 'facts' });
  assert.deepEqual(factBackDefault({ project: null }, look), { href: '/facts', labelKey: 'shell.nav.facts', tab: 'facts' });
});
test('approvals return only to Projects or Approvals', () => {
  assert.equal(suggestionBack('/approvals'), '/approvals');
  for (const v of ['/', '/settings', '//evil', '/pages/11111111-2222-3333-4444-555555555555', undefined, ['/approvals']]) assert.equal(suggestionBack(v), '/');
  assert.equal(SAFE_BACK.test('/'), false); assert.equal(SAFE_BACK.test('/approvals'), false);
});
test('withFrom appends the origin once, encoded', () => {
  assert.equal(withFrom('/memories/x', '/facts?kind=profile'), '/memories/x?from=%2Ffacts%3Fkind%3Dprofile');
  assert.equal(withFrom('/pages/x#stack', '/'), '/pages/x?from=%2F#stack');
  assert.equal(withFrom('/memories/x', undefined), '/memories/x');
});

test('SAFE_BACK accepts a page and the review addresses only', () => {
  for (const ok of ['/review', '/review/now', '/review/2026-10-26', '/pages/11111111-2222-3333-4444-555555555555']) assert.ok(SAFE_BACK.test(ok), ok);
  for (const bad of ['//evil.example', 'https://x', '/review/../settings', '/review?x=1', '/review/2026-10-26/open', '/settings', '/review/all', '/pages/x', '']) {
    assert.equal(SAFE_BACK.test(bad), false, bad);
    assert.equal(safeBack(bad), undefined, bad);
  }
  assert.equal(safeBack('/review/now'), '/review/now');
  assert.equal(safeBack(['/review']), undefined);
  assert.equal(safeBack(undefined), undefined);
});

test('only fixed error lines come back, picked by code', () => {
  assert.equal(backError('changed'), 'That changed since this page was made. This is how it stands now.');
  assert.equal(backError('failed'), BACK_ERRORS.failed);
  assert.equal(backError('<script>'), undefined);
  assert.equal(backError(['changed']), undefined);
  assert.equal(backError(undefined), undefined);
  assert.equal(withBackError('/review', 'changed'), '/review?error=changed');
});

test('a back link to a sub-project path longer than 63 characters is kept', () => {
  const deep = `${'a'.repeat(40)}/${'b'.repeat(40)}/${'c'.repeat(40)}`;
  const lookDeep: BackLookups = { ...look, projectName: (n) => n === deep ? deep : look.projectName(n) };
  assert.deepEqual(backFrom('/facts?project=' + encodeURIComponent(deep), lookDeep), { href: '/facts?project=' + encodeURIComponent(deep), labelKey: 'shell.nav.facts', tab: 'facts' });
  assert.equal(backFrom('/?project=' + encodeURIComponent(deep), lookDeep)!.label, deep);
  assert.equal(backFrom('/facts?project=' + encodeURIComponent('a/b/c/d'), lookDeep), undefined, 'four segments is not a project path');
  assert.equal(backFrom('/facts?project=' + 'x'.repeat(64), lookDeep), undefined, 'a segment over 63 is not one either');
});

test('an empty project in a Facts back link is kept as before; a 63-character one, an upper-case one, a 64-character segment and four segments behave', () => {
  assert.deepEqual(backFrom('/facts?kind=decision&project=', look), { href: '/facts?kind=decision&project=', labelKey: 'shell.nav.facts', tab: 'facts' });
  assert.deepEqual(backFrom('/facts?q=a&project=', look), { href: '/facts?q=a&project=', labelKey: 'shell.nav.facts', tab: 'facts' });
  assert.ok(backFrom('/facts?project=' + 'a'.repeat(63), look));
  assert.ok(backFrom('/facts?project=WildLog', look), 'upper case is accepted, as the lookup is case-insensitive');
  assert.equal(backFrom('/facts?project=' + 'a'.repeat(64), look), undefined);
  assert.equal(backFrom('/facts?project=a/b/c/d', look), undefined);
  assert.equal(backFrom('/?project=', look), undefined, 'an empty project on Projects still finds no name, as before');
});

test('on Projects the lookup decides the name: a folder-style name is kept, and only a 192-character one is refused', () => {
  const lookMine: BackLookups = { ...look, projectName: (n) => n === 'my_app' || n === 'my app.v2' ? n : look.projectName(n) };
  assert.equal(backFrom('/?project=my_app', lookMine)!.label, 'my_app');
  assert.equal(backFrom('/?project=' + encodeURIComponent('my app.v2'), lookMine)!.label, 'my app.v2');
  const long = 'a'.repeat(192);
  assert.equal(backFrom('/?project=' + long, { ...look, projectName: () => long }), undefined);
  assert.ok(backFrom('/?project=' + 'a'.repeat(191), { ...look, projectName: (n) => n }));
});
