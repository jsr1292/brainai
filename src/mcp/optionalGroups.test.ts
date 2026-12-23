import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiscussionService } from '../discussions/service.js';
import { DiscussionStore } from '../discussions/store.js';
import { DISCUSSIONS_SWITCH, SKILLS_SWITCH } from '../features/switches.js';
import { ImageStore } from '../images/store.js';
import { UploadLinks } from '../images/uploadLinks.js';
import { COACHING_SWITCH } from '../learning/coaching.js';
import { LearningService } from '../learning/service.js';
import { DiagramChecks } from '../pages/diagramChecks.js';
import { NoteService } from '../pages/notes.js';
import { ProjectStore } from '../projects/store.js';
import { ReviewService } from '../review/service.js';
import { ReviewStore } from '../review/store.js';
import { SkillService } from '../skills/service.js';
import { makeGrowth, makePages, makeService, makeTidy } from '../testing/helpers.js';
import { Upkeep } from '../memory/upkeep.js';
import { mcpServerFor } from '../web/mcpFor.js';
import {
  DISCUSSIONS_ONLY_INSTRUCTIONS,
  OPERATING_RULES,
  operatingRules,
  operatingRulesBlock,
  SERVER_INSTRUCTIONS,
  serverInstructions,
  type RuleGroups,
} from './instructions.js';
import { buildMcpServer } from './server.js';

const NOW = new Date('2026-12-04T09:00:00Z');
const DISCUSSION_TOOLS = ['open_discussion', 'list_discussions', 'read_discussion', 'reply_to_discussion', 'close_discussion'];
const SKILL_TOOLS = ['list_skills', 'load_skill', 'propose_skill'];
const COACHING_TOOLS = ['note_observation', 'set_project_area', 'record_lesson'];

function makeFullEnv(t: test.TestContext) {
  const now = () => NOW;
  const given = makeService({ now });
  const { service, store, db } = given;
  const registry = new ProjectStore(db, now);
  const growth = makeGrowth(given, now);
  const pages = makePages(given, now);
  const notes = new NoteService(db, pages, now);
  const dir = mkdtempSync(join(tmpdir(), 'brain-optgroups-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const images = new ImageStore(db, dir, now);
  pages.setPictureStore(images);
  const diagramChecks = new DiagramChecks(db, now);
  const uploadLinks = new UploadLinks(db, now);
  const discussions = new DiscussionService(new DiscussionStore(db, now), service, () => [], now);
  const learning = new LearningService(
    db,
    now,
    { match: () => ({ byProject: new Map(), unmatched: [], receivedAt: null, device: null }) },
    { get: (n) => registry.get(n), named: (n) => service.projectNamed(n) },
  );
  const reviews = new ReviewService({
    store: new ReviewStore(db),
    memories: store,
    service,
    registry,
    folders: { match: () => ({ byProject: new Map(), unmatched: [], receivedAt: null, device: null }) } as never,
    pages,
    growth,
    grants: () => [],
  }, now, () => {});
  const skills = new SkillService(db, now);
  const tidy = makeTidy({ db, store, service, pages }, now);
  const upkeep = new Upkeep({ store, service, pages, registry, tidy, now });
  const publicUrl = new URL('https://memory.example.com');

  const connect = async (opts: { access?: 'full' | 'discussions' | 'projects'; projects?: string[]; coaching?: boolean; discussionsEnabled?: boolean; sharedSkills?: boolean } = {}) => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const server = buildMcpServer(service, 'Claude Code', {
      registry,
      growth,
      learning,
      pages,
      notes,
      images,
      diagramChecks,
      uploadLinks,
      grantId: 'g1',
      publicUrl,
      discussions,
      reviews,
      skills,
      tidy,
      upkeep,
      access: opts.access ?? 'full',
      projects: opts.projects,
      coaching: opts.coaching,
      discussionsEnabled: opts.discussionsEnabled,
      sharedSkills: opts.sharedSkills,
    });
    await server.connect(st);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(ct);
    const listTools = async () => (await client.listTools()).tools;
    const names = async () => (await listTools()).map((x) => x.name).sort();
    const call = async (tool: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name: tool, arguments: args }) as { content: { text: string }[] }).content;
    return { client, listTools, names, call };
  };

  return { service, store, skills, registry, growth, learning, pages, notes, images, diagramChecks, uploadLinks, publicUrl, discussions, reviews, tidy, upkeep, connect };
}

test('operatingRules: every combination has continuous numbering and drops the right rules and phrases', () => {
  const allOn: RuleGroups = { coaching: true, discussions: true, sharedSkills: true };
  assert.equal(OPERATING_RULES, operatingRules(allOn));
  assert.equal(operatingRulesBlock(), operatingRulesBlock(allOn));

  const combos: RuleGroups[] = [];
  for (const coaching of [true, false]) {
    for (const discussions of [true, false]) {
      for (const sharedSkills of [true, false]) {
        combos.push({ coaching, discussions, sharedSkills });
      }
    }
  }

  for (const g of combos) {
    const text = operatingRules(g);
    const lines = text.split('\n');
    const expectedCount = 12 + (g.coaching ? 2 : 0) + (g.discussions ? 1 : 0) + (g.sharedSkills ? 1 : 0) + 1; // 10 before + roadmaps + pages + weekly_review = 13 always + optionals
    assert.equal(lines.length, expectedCount, JSON.stringify(g));
    lines.forEach((l, i) => assert.ok(l.startsWith(`${i + 1}. `), `${JSON.stringify(g)} line ${i + 1}: ${l.slice(0, 25)}`));

    if (g.discussions) {
      assert.match(text, /\n11\. Discussions:/, JSON.stringify(g));
    } else {
      assert.doesNotMatch(text, /Discussions:/, JSON.stringify(g));
      assert.doesNotMatch(text, /include_discussions_only/, JSON.stringify(g));
    }

    if (g.sharedSkills) {
      assert.match(text, /Skills: load_profile lists the owner's skills\./, JSON.stringify(g));
      assert.match(text, /with suggest_memories or the harvest-session skill\./, JSON.stringify(g));
    } else {
      assert.doesNotMatch(text, /Skills:/, JSON.stringify(g));
      assert.doesNotMatch(text, /load_skill|propose_skill/, JSON.stringify(g));
      assert.doesNotMatch(text, /harvest-session skill/, JSON.stringify(g));
      assert.match(text, /At the end of a long session, send what is worth keeping with suggest_memories\./, JSON.stringify(g));
    }

    if (g.coaching) {
      assert.match(text, /note_observation/, JSON.stringify(g));
      assert.match(text, /record_lesson/, JSON.stringify(g));
    } else {
      assert.doesNotMatch(text, /note_observation|set_project_area|record_lesson/, JSON.stringify(g));
    }
  }
});

test('serverInstructions: stays under 4,096 chars in every combination and removes discussions/skills clauses when off', () => {
  assert.equal(SERVER_INSTRUCTIONS, serverInstructions({ coaching: true, discussions: true, sharedSkills: true }));
  for (const coaching of [true, false]) {
    for (const discussions of [true, false]) {
      for (const sharedSkills of [true, false]) {
        const text = serverInstructions({ coaching, discussions, sharedSkills });
        assert.ok(text.length < 4096, `length ${text.length}`);
        if (discussions) {
          assert.match(text, /discussion posts/);
          assert.match(text, /Never put profile or personal facts .* in a discussion/);
          assert.match(text, /6\. Use the discussion tools and weekly_review only when the owner asks\./);
        } else {
          assert.doesNotMatch(text, /discussion posts/);
          assert.doesNotMatch(text, /in a discussion/);
          assert.match(text, /Privacy: never save secrets \(passwords, API keys, tokens\)\. Never put financial figures,/);
          assert.match(text, /6\. Use weekly_review only when the owner asks\./);
        }
        if (sharedSkills) {
          assert.match(text, /skills loaded with load_skill/);
          assert.match(text, /returns the profile, skills and full operating rules/);
        } else {
          assert.doesNotMatch(text, /load_skill/);
          assert.match(text, /returns the profile and full operating rules/);
        }
      }
    }
  }
});

test('buildMcpServer: Full tool counts match each combination of switches', async (t) => {
  const env = makeFullEnv(t);

  const defaults = await env.connect();
  assert.equal((await defaults.names()).length, 38);

  const allOn = await env.connect({ coaching: true, discussionsEnabled: true, sharedSkills: true });
  const allOnNames = await allOn.names();
  assert.equal(allOnNames.length, 38);
  for (const n of [...DISCUSSION_TOOLS, ...SKILL_TOOLS, ...COACHING_TOOLS]) assert.ok(allOnNames.includes(n), n);

  const noDisc = await env.connect({ coaching: true, discussionsEnabled: false, sharedSkills: true });
  const noDiscNames = await noDisc.names();
  assert.equal(noDiscNames.length, 33);
  for (const n of DISCUSSION_TOOLS) assert.ok(!noDiscNames.includes(n), n);
  for (const n of SKILL_TOOLS) assert.ok(noDiscNames.includes(n), n);
  assert.equal(noDisc.client.getInstructions(), serverInstructions({ coaching: true, discussions: false, sharedSkills: true }));

  const noSkills = await env.connect({ coaching: true, discussionsEnabled: true, sharedSkills: false });
  const noSkillsNames = await noSkills.names();
  assert.equal(noSkillsNames.length, 35);
  for (const n of SKILL_TOOLS) assert.ok(!noSkillsNames.includes(n), n);
  for (const n of DISCUSSION_TOOLS) assert.ok(noSkillsNames.includes(n), n);

  const bothOff = await env.connect({ coaching: true, discussionsEnabled: false, sharedSkills: false });
  const bothOffNames = await bothOff.names();
  assert.equal(bothOffNames.length, 30);
  for (const n of [...DISCUSSION_TOOLS, ...SKILL_TOOLS]) assert.ok(!bothOffNames.includes(n), n);

  const allThreeOff = await env.connect({ coaching: false, discussionsEnabled: false, sharedSkills: false });
  const allThreeOffNames = await allThreeOff.names();
  assert.equal(allThreeOffNames.length, 27);
  for (const n of [...DISCUSSION_TOOLS, ...SKILL_TOOLS, ...COACHING_TOOLS]) assert.ok(!allThreeOffNames.includes(n), n);
});

test('buildMcpServer: a discussions-only connection keeps its tools even when discussions is off', async (t) => {
  const env = makeFullEnv(t);
  const discOnly = await env.connect({ access: 'discussions', discussionsEnabled: false, sharedSkills: false, coaching: false });
  assert.deepEqual(await discOnly.names(), ['list_discussions', 'open_discussion', 'read_discussion', 'reply_to_discussion']);
  assert.equal(discOnly.client.getInstructions(), DISCUSSIONS_ONLY_INSTRUCTIONS);
});

test('buildMcpServer: a read-only (projects) connection keeps identical tools regardless of optional switches', async (t) => {
  const env = makeFullEnv(t);
  const on = await env.connect({ access: 'projects', projects: ['larder'], discussionsEnabled: true, sharedSkills: true });
  const off = await env.connect({ access: 'projects', projects: ['larder'], discussionsEnabled: false, sharedSkills: false });
  assert.deepEqual(await off.names(), await on.names());
  assert.equal((await off.names()).length, 10);
});

test('buildMcpServer: load_profile description mentions load_skill only when sharedSkills is on', async (t) => {
  const env = makeFullEnv(t);
  const on = await env.connect({ sharedSkills: true });
  const off = await env.connect({ sharedSkills: false });
  const descOn = (await on.listTools()).find((x) => x.name === 'load_profile')?.description ?? '';
  const descOff = (await off.listTools()).find((x) => x.name === 'load_profile')?.description ?? '';
  assert.match(descOn, /load_skill/);
  assert.doesNotMatch(descOff, /load_skill/);
});

test('load_profile omits the skills block and Skills rule when sharedSkills is off', async (t) => {
  const env = makeFullEnv(t);
  const s = env.skills.create({ name: 'deploy-check', description: 'Check before deploy', body: 'Run checks.', files: [] }, 'owner');
  env.skills.setEnabled(s.id, true, 'owner');

  const on = await env.connect({ sharedSkills: true, discussionsEnabled: true });
  const onBlocks = await on.call('load_profile');
  assert.match(onBlocks[0]!.text, /Skills: load_profile lists/);
  assert.match(onBlocks[1]!.text, /deploy-check/);

  const off = await env.connect({ sharedSkills: false, discussionsEnabled: false });
  const offBlocks = await off.call('load_profile');
  assert.doesNotMatch(offBlocks[0]!.text, /Skills:/);
  assert.doesNotMatch(offBlocks[0]!.text, /Discussions:/);
  assert.doesNotMatch(offBlocks[0]!.text, /harvest-session skill/);
  assert.doesNotMatch(offBlocks[1]!.text, /deploy-check/);
});

test('mcpServerFor reads the discussions and shared_skills switches per connection', async (t) => {
  const env = makeFullEnv(t);
  const deps = {
    service: env.service,
    store: env.store,
    registry: env.registry,
    growth: env.growth,
    learning: env.learning,
    pages: env.pages,
    notes: env.notes,
    discussions: env.discussions,
    reviews: env.reviews,
    images: env.images,
    diagramChecks: env.diagramChecks,
    uploadLinks: env.uploadLinks,
    publicUrl: env.publicUrl,
    skills: env.skills,
    tidy: env.tidy,
    upkeep: env.upkeep,
    provider: { grantSavesWait: () => false },
    projects: { healthFor: () => null, healthAll: () => new Map() },
    now: () => NOW,
  } as never;

  const list = async (access: 'full' | 'discussions' = 'full') => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await mcpServerFor(deps, { actorName: 'Claude Code', access, grantId: 'g1' }).connect(st);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(ct);
    return (await client.listTools()).tools.map((x) => x.name).sort();
  };

  // Fresh brain: coaching, discussions, shared_skills all off -> 27 tools
  assert.equal((await list()).length, 27);
  // Discussions-only keeps its 4 tools even when discussions switch is off
  assert.deepEqual(await list('discussions'), ['list_discussions', 'open_discussion', 'read_discussion', 'reply_to_discussion']);

  env.store.setSwitch(COACHING_SWITCH, 'on');
  assert.equal((await list()).length, 30);

  env.store.setSwitch(DISCUSSIONS_SWITCH, 'on');
  assert.equal((await list()).length, 35);

  env.store.setSwitch(SKILLS_SWITCH, 'on');
  assert.equal((await list()).length, 38);
});
