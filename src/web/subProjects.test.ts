import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loggedIn, startTestApp } from '../testing/helpers.js';
import { projectChoices } from './dashboardViews.js';

const owner = { type: 'owner' } as const;
const ROOT = 'conciliaciones', GROUP = 'conciliaciones/grupo-x', OTHER = 'conciliaciones/grupo-y', BRANCH = 'conciliaciones/grupo-x/sucursal-1';
const form = (body: Record<string, string>) => ({ method: 'POST', body: new URLSearchParams(body) });

async function start(t: TestContext) {
  const app = await startTestApp();
  t.after(() => app.close());
  const { registry, service } = app.deps;
  registry.create(ROOT, { state: 'open', area: 'work' }, 'owner');
  registry.create(GROUP, { state: 'open' }, 'owner');
  registry.create(OTHER, { state: 'open' }, 'owner');
  registry.create(BRANCH, { state: 'open' }, 'owner');
  await service.remember({ kind: 'decision', content: 'Every branch closes the month on day 3', project: ROOT }, owner);
  await service.remember({ kind: 'decision', content: 'Group X rounds to cents', project: GROUP }, owner);
  await service.remember({ kind: 'decision', content: 'Sucursal one has its own bank file', project: BRANCH }, owner);
  return { app, f: await loggedIn(app) };
}
const panel = async (f: Awaited<ReturnType<typeof start>>['f'], name: string) => {
  const res = await f(`/?project=${encodeURIComponent(name)}`);
  assert.equal(res.status, 200);
  return res.text();
};

test('a sub-project page has a breadcrumb that links each ancestor', async (t) => {
  const { f } = await start(t);
  const body = await panel(f, BRANCH);
  assert.match(body, /<nav class="pcrumb[^"]*" aria-label="Where this project sits"><a href="\/\?project=conciliaciones#panel">conciliaciones<\/a>[^<]*<a href="\/\?project=conciliaciones%2Fgrupo-x#panel">grupo-x<\/a>[^<]*<span aria-current="page">sucursal-1<\/span><\/nav>/);
});

test('a project route matches an encoded slash: the actions on a sub-project reach it', async (t) => {
  const { f } = await start(t);
  const res = await f(`/projects/${encodeURIComponent(GROUP)}/pin`, form({}));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/?project=conciliaciones%2Fgrupo-x#panel');
});

test('the home lists a project with sub-projects once, with their count, and no tile for the children', async (t) => {
  const { f } = await start(t);
  const home = await (await f('/')).text();
  assert.equal(home.split(/<span class="pcard-name">conciliaciones<\/span>/).length - 1, 1);
  assert.doesNotMatch(home, /pcard-name">conciliaciones\//);
  assert.match(home, /<summary class="row nolead">2 sub-projects<span class="chev"><\/span><\/summary>/);
  // The children are rows inside that fold, indented by depth, each with its health dot.
  const fold = home.slice(home.indexOf('<details class="fold subs"'));
  assert.match(fold, /class="row prow psub d1"[^>]*>[\s\S]*?<span class="prow-name">grupo-x<\/span>/);
  assert.match(fold, /class="row prow psub d2"[^>]*>[\s\S]*?<span class="prow-name">sucursal-1<\/span>/);
  assert.match(fold, /<span class="pdot d-/);
});

test('the parent page has a Sub-projects section; the child page has an Inherited section, folded by default', async (t) => {
  const { f } = await start(t);
  const parent = await panel(f, ROOT);
  assert.match(parent, /<h3 id="p-subs">Sub-projects <span class="n">2<\/span><\/h3>/);
  assert.match(parent, /<a class="row prow"[^>]*href="\/\?project=conciliaciones%2Fgrupo-x#panel"/);
  assert.doesNotMatch(parent, /id="p-inherited"/);
  const child = await panel(f, BRANCH);
  assert.match(child, /<details class="fold inherited" id="p-inherited">/, 'folded: no open attribute');
  const fold = child.slice(child.indexOf('id="p-inherited"'), child.indexOf('</details>', child.indexOf('id="p-inherited"')));
  assert.match(fold, /From <a href="\/\?project=conciliaciones%2Fgrupo-x#panel">conciliaciones\/grupo-x<\/a>/);
  assert.match(fold, /Group X rounds to cents/);
  assert.match(fold, /Every branch closes the month on day 3/);
  assert.match(fold, /nearest/i, 'the nearest-wins rule is stated');
  assert.ok(fold.indexOf('conciliaciones/grupo-x<') < fold.indexOf('>conciliaciones<'), 'nearest ancestor first');
});

test('a sub-project shows its root\'s area, and offers no area field of its own', async (t) => {
  const { app, f } = await start(t);
  const child = await panel(f, GROUP);
  assert.match(child, /<span class="ring a-work"/);
  assert.doesNotMatch(child, /<select name="area"/);
  assert.match(await panel(f, ROOT), /<select name="area"/);
  const info = await f(`/projects/${encodeURIComponent(GROUP)}/info`, form({ oneLiner: 'Grupo X branches', area: 'tools' }));
  assert.equal(info.status, 303);
  assert.equal(app.deps.registry.get(GROUP)!.area, null, 'an area sent for a sub-project is ignored');
  assert.equal(app.deps.registry.areaOf(GROUP), 'work');
  assert.equal(await (await f(`/?project=${encodeURIComponent(GROUP)}`)).text().then((b) => /Grupo X branches/.test(b)), true);
});

test('New sub-project creates the project under its parent and opens it', async (t) => {
  const { app, f } = await start(t);
  const res = await f(`/projects/${encodeURIComponent(ROOT)}/sub-projects`, form({ segment: 'sucursal-9' }));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/?project=conciliaciones%2Fsucursal-9#panel');
  assert.ok(app.deps.registry.get('conciliaciones/sucursal-9'));
  assert.match(await panel(f, ROOT), /action="\/projects\/conciliaciones\/sub-projects"/);
  assert.doesNotMatch(await panel(f, BRANCH), /action="[^"]*\/sub-projects"/, 'a third-level project cannot have children');
});

test('New sub-project refuses a name that breaks the path rule, and one that already exists', async (t) => {
  const { app, f } = await start(t);
  for (const segment of ['Sucursal 3', 'a/b', '', '-x']) {
    const res = await f(`/projects/${encodeURIComponent(ROOT)}/sub-projects`, form({ segment }));
    assert.equal(res.status, 400, segment);
    assert.match(await res.text(), /lowercase letters, digits and hyphens, up to 63 characters, in up to 3 levels/, segment);
  }
  assert.equal(app.deps.registry.list().length, 4);
  const dup = await f(`/projects/${encodeURIComponent(ROOT)}/sub-projects`, form({ segment: 'grupo-x' }));
  assert.equal(dup.status, 400);
  const deep = await f(`/projects/${encodeURIComponent(BRANCH)}/sub-projects`, form({ segment: 'caja' }));
  assert.equal(deep.status, 400);
  assert.equal((await f('/projects/nope/sub-projects', form({ segment: 'x' }))).status, 404);
});

test('the graph JSON has a parent to child edge, and the project JSON answers for a path', async (t) => {
  const { f } = await start(t);
  const g = await (await f('/graph.json')).json() as { projects: { name: string }[]; tree: { parent: number; child: number }[] };
  const at = (n: string) => g.projects.findIndex((p) => p.name === n);
  assert.ok(g.tree.some((e) => e.parent === at(ROOT) && e.child === at(GROUP)));
  assert.ok(g.tree.some((e) => e.parent === at(GROUP) && e.child === at(BRANCH)));
  assert.equal(g.tree.some((e) => e.parent === at(ROOT) && e.child === at(BRANCH)), false, 'direct children only');
  const detail = await f(`/graph/projects/${encodeURIComponent(BRANCH)}.json`);
  assert.equal(detail.status, 200);
  assert.equal(((await detail.json()) as { name: string }).name, BRANCH);
});

test('the sub-projects fold is inside the tile\'s card, and the title breaks only after a slash', async (t) => {
  const { f } = await start(t);
  const home = await (await f('/')).text();
  assert.match(home, /<li class="has-subs"><a class="pcard ptile[^"]*"[\s\S]*?<\/a><details class="fold subs"[\s\S]*?<\/details><\/li>/);
  assert.match(home, /<link rel="stylesheet" href="\/static\/tree\.css\?v=\w+">/);
  assert.match(await panel(f, BRANCH), /<h2 id="panel-title"><span class="pseg">conciliaciones<\/span>\/<wbr><span class="pseg">grupo-x<\/span>\/<wbr><span class="pseg">sucursal-1<\/span><\/h2>/);
});

test('Inherited leaves out an ancestor with nothing to give, and is not drawn when nothing is inherited', async (t) => {
  const { app, f } = await start(t);
  app.deps.registry.create('conciliaciones/grupo-y/sucursal-2', { state: 'open' }, 'owner').name;
  const bare = await panel(f, 'conciliaciones/grupo-y/sucursal-2');
  const fold = bare.slice(bare.indexOf('id="p-inherited"'), bare.indexOf('</details>', bare.indexOf('id="p-inherited"')));
  assert.match(fold, /From <a[^>]*>conciliaciones<\/a>/);
  assert.doesNotMatch(fold, /conciliaciones\/grupo-y</, 'grupo-y has no decisions or pages');
  app.deps.registry.create('lonely', { state: 'open' }, 'owner');
  app.deps.registry.create('lonely/kid', { state: 'open' }, 'owner');
  assert.doesNotMatch(await panel(f, 'lonely/kid'), /id="p-inherited"/);
});

test('the desktop sheet bar rebuilds a sub-project\'s crumb as links (desk.js), and the Map labels it by its last segment', async (t) => {
  const js = readFileSync(new URL('./static/desk.js', import.meta.url), 'utf8');
  assert.match(js, /if \(kind === 'project'\) linkCrumb\(s, node\);/);
  assert.match(js, /nav\.pcrumb/);
  const { f } = await start(t);
  const page = await (await f('/map')).text();
  assert.match(page, /<a href="\/\?project=conciliaciones%2Fgrupo-x%2Fsucursal-1#p-areas" title="conciliaciones\/grupo-x\/sucursal-1" class="mproj d2">sucursal-1<\/a>/);
  assert.match(page, /<a href="[^"]*#p-areas" title="conciliaciones\/grupo-x" class="mproj d1">grupo-x<\/a>/);
});

test('the home renders when a stored discussion names a project whose old name would now be too deep', async (t) => {
  const { app, f } = await start(t);
  const { service, discussions } = app.deps;
  await service.remember({ kind: 'decision', content: 'Sucursal one closes on day 5', project: 'sucursal-1' }, owner);
  discussions.open({ name: 'Claude Code', model: 'Opus', access: 'full' }, { title: 'Which file?', question: 'Which?', project: 'sucursal-1/anything' });
  service.moveProject('sucursal-1', 'conciliaciones/grupo-x/sucursal-1', owner);
  // `sucursal-1/anything` would be four levels under the alias; reading it must not throw.
  assert.equal((await f('/')).status, 200);
  assert.equal((await f(`/?project=${encodeURIComponent(ROOT)}`)).status, 200);
});

test('the read-only project picker says a ticked project includes its sub-projects and shows them as covered', async () => {
  const out = projectChoices([ROOT, GROUP, 'conciliaciones-old', 'otro'], [ROOT]).value;
  assert.match(out, /Ticking a project also lets it read that project(?:'|&#39;)s sub-projects\./);
  assert.match(out, /<input type="checkbox" name="projects" value="conciliaciones" checked>/);
  assert.match(out, /<input type="checkbox" value="conciliaciones\/grupo-x" checked disabled> conciliaciones\/grupo-x <span class="quiet">covered by conciliaciones<\/span>/);
  assert.match(out, /name="projects" value="conciliaciones-old">/, 'a look-alike name is not covered');
  assert.match(out, /name="projects" value="otro">/);
});
