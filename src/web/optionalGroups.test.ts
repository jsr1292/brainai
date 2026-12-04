import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DISCUSSIONS_SWITCH, SKILLS_SWITCH, discussionsOn, sharedSkillsOn } from '../features/switches.js';
import { loggedIn, startTestApp } from '../testing/helpers.js';
import { sessionCookie } from '../security/support.js';

async function start(t: TestContext) {
  const app = await startTestApp();
  t.after(() => app.close());
  return { app, f: await loggedIn(app) };
}

const formPost = (body: Record<string, string>) => ({
  method: 'POST',
  body: new URLSearchParams(body),
  redirect: 'manual' as const,
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
});

test('Settings › Discussions and Shared skills: owner-only POST with CSRF toggles switches and updates overview', async (t) => {
  const { app, f } = await start(t);
  assert.equal(discussionsOn(app.deps.store), false);
  assert.equal(sharedSkillsOn(app.deps.store), false);

  // Anonymous cannot toggle either switch.
  for (const [path, field] of [['/settings/discussions', 'discussions'], ['/settings/skills', 'sharedSkills']] as const) {
    const anon = await fetch(`${app.baseUrl}${path}`, {
      ...formPost({ [field]: 'on' }),
      headers: { Origin: app.baseUrl, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(anon.status, 302, path);
    assert.match(anon.headers.get('location') ?? '', /^\/login/, path);
  }
  assert.equal(discussionsOn(app.deps.store), false);
  assert.equal(sharedSkillsOn(app.deps.store), false);

  // Foreign Origin is rejected with 403 (CSRF) even when signed in.
  const cookie = await sessionCookie(app);
  for (const [path, field] of [['/settings/discussions', 'discussions'], ['/settings/skills', 'sharedSkills']] as const) {
    const bad = await fetch(`${app.baseUrl}${path}`, {
      ...formPost({ [field]: 'on' }),
      headers: { Cookie: cookie, Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(bad.status, 403, path);
  }
  assert.equal(discussionsOn(app.deps.store), false);
  assert.equal(sharedSkillsOn(app.deps.store), false);

  // Initial Settings page shows both sections next to Developer coaching, both Off.
  const initial = await (await f('/settings')).text();
  assert.ok(initial.indexOf('id="coaching"') < initial.indexOf('id="discussions"'));
  assert.ok(initial.indexOf('id="discussions"') < initial.indexOf('id="skills"'));
  assert.match(initial, /href="#discussions"><span class="txt">Discussions<\/span><span class="st">Off<\/span>/);
  assert.match(initial, /href="#skills"><span class="txt">Shared skills in conversations<\/span><span class="st">Off<\/span>/);
  assert.match(initial, /Your assistants can open discussions and answer one question in rounds\./);
  assert.match(initial, /Assistants can list, load and suggest your skills during a conversation\./);

  // Owner toggles Discussions on, then off.
  const dOn = await f('/settings/discussions', formPost({ discussions: 'on' }));
  assert.equal(dOn.status, 303);
  assert.equal(dOn.headers.get('location'), '/settings#discussions');
  assert.equal(app.deps.store.switchValue(DISCUSSIONS_SWITCH), 'on');
  assert.match(await (await f('/settings')).text(), /href="#discussions"><span class="txt">Discussions<\/span><span class="st">On<\/span>/);

  const dOff = await f('/settings/discussions', formPost({}));
  assert.equal(dOff.status, 303);
  assert.equal(app.deps.store.switchValue(DISCUSSIONS_SWITCH), null);

  // Owner toggles Shared skills on, then off.
  const sOn = await f('/settings/skills', formPost({ sharedSkills: 'on' }));
  assert.equal(sOn.status, 303);
  assert.equal(sOn.headers.get('location'), '/settings#skills');
  assert.equal(app.deps.store.switchValue(SKILLS_SWITCH), 'on');
  assert.match(await (await f('/settings')).text(), /href="#skills"><span class="txt">Shared skills in conversations<\/span><span class="st">On<\/span>/);

  const sOff = await f('/settings/skills', formPost({}));
  assert.equal(sOff.status, 303);
  assert.equal(app.deps.store.switchValue(SKILLS_SWITCH), null);
});

test('Discussions and Skills pages show one notice with link to switch only when off, and keep working', async (t) => {
  const { app, f } = await start(t);
  const d = app.deps.discussions.open({ name: 'Claude Code', model: 'Opus', access: 'full' }, { title: 'Tabs or spaces?', question: 'Which one?', ask: ['ChatGPT'] });
  const s = app.deps.skills.create({ name: 'deploy-check', description: 'Check before deploy', body: 'Run tests.', files: [] }, 'owner');
  app.deps.skills.setEnabled(s.id, true, 'owner');

  // Off: notices show at the top with a link to the switch, and data still shows.
  const discOff = await (await f('/discussions')).text();
  assert.match(discOff, /<p class="notice">[^<]*<a href="\/settings#discussions">[^<]+<\/a>[^<]*<\/p>/);
  assert.match(discOff, /Tabs or spaces\?/);
  const detailOffRes = await f(`/discussions/${d.id}`);
  assert.equal(detailOffRes.status, 200);
  const detailOff = await detailOffRes.text();
  assert.match(detailOff, /<p class="notice">[^<]*<a href="\/settings#discussions">[^<]+<\/a>[^<]*<\/p>/);
  assert.ok(detailOff.indexOf('href="/settings#discussions"') < detailOff.indexOf('data-copy='), 'off notice appears above the ask text');

  const skillsOff = await (await f('/skills')).text();
  assert.match(skillsOff, /<p class="notice">[^<]*<a href="\/settings#skills">[^<]+<\/a>[^<]*<\/p>/);
  assert.match(skillsOff, /deploy-check/);
  assert.equal((await f(`/skills/${s.id}`)).status, 200);

  // On: notices disappear.
  app.deps.store.setSwitch(DISCUSSIONS_SWITCH, 'on');
  app.deps.store.setSwitch(SKILLS_SWITCH, 'on');
  assert.doesNotMatch(await (await f('/discussions')).text(), /href="\/settings#discussions"/);
  assert.doesNotMatch(await (await f(`/discussions/${d.id}`)).text(), /href="\/settings#discussions"/);
  assert.doesNotMatch(await (await f('/skills')).text(), /href="\/settings#skills"/);
});

test('Spanish Settings and page notices render cleanly', async (t) => {
  const { app, f } = await start(t);
  const d = app.deps.discussions.open({ name: 'Claude Code', model: 'Opus', access: 'full' }, { title: 'Tabs or spaces?', question: 'Which one?', ask: ['ChatGPT'] });
  app.deps.store.setSwitch('ui_language', 'es');
  const settings = await (await f('/settings')).text();
  assert.match(settings, /href="#discussions"><span class="txt">Debates<\/span><span class="st">Desactivado<\/span>/);
  assert.match(settings, /href="#skills"><span class="txt">Habilidades compartidas en conversaciones<\/span><span class="st">Desactivado<\/span>/);
  assert.match(await (await f('/discussions')).text(), /<a href="\/settings#discussions">Actívalo en Ajustes<\/a>/);
  assert.match(await (await f(`/discussions/${d.id}`)).text(), /<a href="\/settings#discussions">Actívalo en Ajustes<\/a>/);
  assert.match(await (await f('/skills')).text(), /<a href="\/settings#skills">Actívalo en Ajustes<\/a>/);
});
