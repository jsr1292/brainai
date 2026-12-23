import { factId, fixtureIds, LIST_IDS, RESTRICTED_MARKERS, type FixtureSpec } from './fixture.js';
import type { Workload } from './types.js';

/** Project and direct-read IDs are logical here and are resolved just before the MCP call. */
export interface RecallArgs {
  query?: string;
  ids?: string[];
  project?: string;
  kind?: 'decision' | 'summary';
  alt_queries?: string[];
  limit?: number;
  include_replaced?: boolean;
  since?: string;
  until?: string;
}

export type FreshnessAction =
  | { kind: 'update'; id: string; content: string }
  | { kind: 'delete' | 'undo'; id: string }
  | { kind: 'replace'; id: string; newId: string; content: string }
  | { kind: 'disagree'; a: string; b: string }
  | { kind: 'grant'; projects: string[] };

export interface Expectation {
  expectTop?: number;
  expectCount?: number;
  expectOrder?: string[];
  /** The first facts of the reply, in any order. */
  expectFirst?: string[];
  expectPageHits?: string[];
  expectNotFound?: string[];
  expectReplaced?: string[];
  expectInRange?: string[];
  expectFlag?: Partial<Record<keyof import('./types.js').Observation['flags'], boolean>>;
  expectBudget?: { shorterThan: number; moreThan?: number };
  withoutAlt?: string[];
  expect?: string[];
  expectAll?: string[];
  expectMarkers?: string[];
  forbid?: { ids?: string[]; markers?: string[] };
}

export interface RecallCase extends Expectation {
  id: string;
  workload: Workload;
  args: RecallArgs;
  access?: 'projects';
  tags?: string[];
  requiresRerank?: boolean;
  changes?: (Expectation & { action: FreshnessAction })[];
}

export interface TimingRequest { id: string; client: number; args: RecallArgs; forbid?: Expectation['forbid'] }
export const limitedConcurrentClient = 1;

export function checkExpected(got: readonly string[], expected: Pick<RecallCase, 'expect' | 'expectAll'>) {
  const index = got.findIndex((id) => expected.expect?.includes(id));
  const required = expected.expectAll ?? [];
  const missing = required.filter((id) => !got.includes(id));
  return { rank: index === -1 ? null : index + 1, coverage: required.length === 0 ? 1 : 1 - missing.length / required.length, missing };
}

const visibility = { query: 'quartz routing destination map dry dock upper annex', include_replaced: true };

function restrictedContent(spec: FixtureSpec) {
  const hidden = new Set(spec.projects.filter((p) => p.restricted).map((p) => p.id));
  return {
    ids: [
      ...spec.facts.filter((f) => hidden.has(f.moveTo ?? f.project)).map((f) => f.id),
      ...spec.pages.filter((p) => hidden.has(p.project)).flatMap((p) => p.sections.map((s) => s.id)),
    ],
    markers: Object.values(RESTRICTED_MARKERS),
  };
}

export function makeCases(spec: FixtureSpec): RecallCase[] {
  const restricted = restrictedContent(spec);
  const predecessor = RESTRICTED_MARKERS.predecessor;
  const cases: RecallCase[] = [
    { id: 'exact-invoice', workload: 'unique', args: { query: 'Which ledger does INV-20417 identify?' }, expect: [factId(1)], requiresRerank: true, tags: ['identifier', 'english'] },
    { id: 'spanish-receipts', workload: 'unique', args: { query: '¿Qué sello tiene el archivo de recibos del muelle?', project: 'proj:faro/archive', alt_queries: ['The dock receipt archive seal'] }, expect: [factId(2)], requiresRerank: true, tags: ['spanish', 'alternate'] },
    { id: 'project-inheritance', workload: 'unique', args: { query: 'What pressure threshold applies to the brass cylinder?', project: 'proj:alpha/api/worker', limit: 6 }, expect: [factId(5)], expectAll: [factId(3), factId(4), factId(5)] },
    { id: 'dated-fallback', workload: 'unique', args: { query: 'When was the dated turbine review assigned?', since: '2026-02-14', until: '2026-02-14' }, expect: [factId(10)] },
    { id: 'unrelated', workload: 'unique', args: { query: 'Sextant Martian dinosaur ballet choreography pineapple volcano accordion zebra asteroid', project: 'proj:iris' }, expectFlag: { weak: true } },
    { id: 'near-tie', workload: 'repeat', args: { query: 'lunar checksum matrix east stripe radix' }, expect: [factId(19), factId(20)] },
    { id: 'meridian-list', workload: 'mixed-length', args: { query: 'Which items are in the meridian field kit inventory?', project: 'proj:cedar' }, expectAll: LIST_IDS },
    { id: 'winter-relay-default-budget', workload: 'mixed-length', args: { query: 'winter relay dossier station telemetry', project: 'proj:delta/relay' }, requiresRerank: true, expectBudget: { shorterThan: 12, moreThan: 4 } },
    { id: 'winter-relay-explicit-limit', workload: 'mixed-length', args: { query: 'winter relay dossier station telemetry', project: 'proj:delta/relay', limit: 12 }, expectCount: 12, requiresRerank: true, expectAll: Array.from({ length: 12 }, (_, i) => factId(25 + i)) },
    { id: 'spanish-unfiltered', workload: 'unique', args: { query: '¿Qué etiqueta violeta tiene el pararrayos del vivero?' }, expect: [factId(68)], expectTop: 3 },
    { id: 'spanish-to-english', workload: 'unique', args: { query: '¿De qué color es la baliza de alerta de salinidad en el muelle?' }, expect: [factId(64)], expectTop: 3 },
    { id: 'alternate-rescue', workload: 'unique', args: { query: 'Accordion mermaid comet', project: 'proj:iris', alt_queries: ['Obsidian sextant velvet case'] }, expect: [factId(65)], expectTop: 1, withoutAlt: [factId(65)] },
    { id: 'dated-strict', workload: 'unique', args: { query: 'solstice calibration instrument', project: 'proj:juniper', since: '2026-03-10', until: '2026-03-10' }, expectAll: [61, 62, 63].map(factId), expectInRange: [61, 62, 63].map(factId), expectFlag: { timeRange: true, fellBack: false } },
    { id: 'dated-single-fallback', workload: 'unique', args: { query: 'solstice calibration instrument', project: 'proj:juniper', since: '2026-04-04', until: '2026-04-04' }, expect: [factId(67)], expectFlag: { timeRange: true, fellBack: true } },
    { id: 'project-mentioned', workload: 'unique', args: { query: 'When does Elm open the fernhouse ventilation shutters?' }, expect: [factId(66)], expectTop: 3 },
    { id: 'project-nearest-wins', workload: 'unique', args: { query: 'pressure threshold brass cylinder', project: 'proj:alpha/api/worker', limit: 6 }, expectAll: [factId(5), factId(4), factId(3)], expectFlag: { nearestWins: true } },
    { id: 'explicit-single', workload: 'mixed-length', args: { query: 'winter relay dossier WR-610 station telemetry', project: 'proj:delta/relay', limit: 1 }, expectCount: 1, expect: Array.from({ length: 12 }, (_, i) => factId(25 + i)) },
    { id: 'relay-budget-leading-item', workload: 'mixed-length', args: { query: 'winter relay dossier WR-610 station telemetry', project: 'proj:delta/relay' }, expect: [factId(25)], expectBudget: { shorterThan: 12 } },
    // A kind puts its facts first; the others that match follow.
    { id: 'summary-kind', workload: 'unique', args: { query: 'tidal array status survey', project: 'proj:alpha', kind: 'summary' }, expectFirst: [factId(23), factId(24)] },
    { id: 'decision-kind', workload: 'unique', args: { query: 'tidal array status survey pressure threshold', project: 'proj:alpha', kind: 'decision' }, expectFirst: [factId(3)] },
    { id: 'history-included', workload: 'repeat', args: { query: 'quartz routing destination small upper jetty current shipments', project: 'proj:alpha', include_replaced: true }, expectAll: [21, 22].map(factId), expectReplaced: [factId(21)] },
    { id: 'history-hidden', workload: 'repeat', args: { query: 'quartz routing destination small upper jetty current shipments', project: 'proj:alpha' }, expect: [factId(22)], forbid: { ids: [factId(21)] } },
    {
      id: 'disagreement', workload: 'repeat', args: { ids: [factId(19), factId(20)] },
      expectAll: [factId(19), factId(20)], expectFlag: { notSettled: false },
      changes: [{ action: { kind: 'disagree', a: factId(19), b: factId(20) }, expectFlag: { notSettled: true } }],
    },
    { id: 'public-map', workload: 'mixed-length', args: { query: 'Quartz routing public atlas dry dock', project: 'proj:alpha' }, expectPageHits: ['p:01#setup'] },
    { id: 'restricted-map-full', workload: 'concurrent', args: visibility, expectPageHits: ['p:02#setup'] },
    { id: 'restricted-map-other-grant', workload: 'concurrent', access: 'projects', args: { query: 'quartz routing coppervault ledger upper annex' }, forbid: restricted },
    { id: 'restricted-direct-read', workload: 'concurrent', access: 'projects', args: { ids: [factId(6), factId(11)] }, expectNotFound: [factId(6), factId(11)], forbid: restricted },
    { id: 'mixed-direct-read', workload: 'concurrent', access: 'projects', args: { ids: [factId(6), factId(22)] }, expectAll: [factId(22)], expectNotFound: [factId(6)], forbid: restricted },
    { id: 'direct-replaced', workload: 'repeat', args: { ids: [factId(21)] }, expect: [factId(21)], expectReplaced: [factId(21)] },
    { id: 'lunar-radix-eight', workload: 'repeat', args: { query: 'lunar checksum matrix 85 radix eight' }, expect: [factId(19)], expectTop: 1 },
    { id: 'lunar-radix-nine', workload: 'repeat', args: { query: 'lunar checksum matrix 86 radix nine' }, expect: [factId(20)], expectTop: 1 },
    { id: 'aqueduct-paraphrase', workload: 'unique', args: { query: 'What carries the chalk samples from the aqueduct survey?' }, expect: [factId(69)], expectTop: 3 },
    { id: 'list-explicit-two', workload: 'mixed-length', args: { query: 'meridian field kit inventory', project: 'proj:cedar', limit: 2 }, expect: LIST_IDS, expectCount: 2 },
    { id: 'relay-english-paraphrase', workload: 'mixed-length', args: { query: 'Where is telemetry stored for the winter relay?', project: 'proj:delta/relay' }, expect: Array.from({ length: 12 }, (_, i) => factId(25 + i)) },
    { id: 'visibility-full', workload: 'concurrent', args: visibility, expect: [factId(22)] },
    { id: 'visibility-limited', workload: 'concurrent', access: 'projects', args: visibility, forbid: restricted },
    { id: 'replacement-excerpt-full', workload: 'repeat', args: { ids: [factId(8)] }, expect: [factId(8)] },
    { id: 'replacement-excerpt-limited', workload: 'repeat', access: 'projects', args: { ids: [factId(8)] }, expect: [factId(8)], forbid: { markers: [predecessor] } },
    { id: 'predecessor-excerpt-full', workload: 'repeat', args: { query: 'quartz routing destination dry dock C', project: 'proj:alpha', include_replaced: true }, expect: [factId(22)] },
    {
      id: 'freshness-write-cycle', workload: 'repeat', args: { query: 'amber handoff station Dock 31', project: 'proj:alpha' },
      expect: [factId(9)], expectMarkers: ['green mailbox'],
      changes: [
        { action: { kind: 'update', id: factId(9), content: 'The amber handoff station at Dock 31 uses the yellow cabinet.' }, expect: [factId(9)], expectMarkers: ['yellow cabinet'], forbid: { markers: ['green mailbox'] } },
        { action: { kind: 'replace', id: factId(9), newId: 'f:fresh-handoff', content: 'The amber handoff station at Dock 31 moved to the blue locker.' }, expect: ['f:fresh-handoff'], expectMarkers: ['blue locker'], forbid: { ids: [factId(9)] } },
        { action: { kind: 'undo', id: factId(9) }, expect: [factId(9)], expectMarkers: ['yellow cabinet'] },
        { action: { kind: 'delete', id: 'f:fresh-handoff' }, expect: [factId(9)], forbid: { ids: ['f:fresh-handoff'], markers: ['blue locker'] } },
      ],
    },
    {
      id: 'freshness-grant', workload: 'concurrent', access: 'projects', args: visibility, forbid: restricted,
      changes: [
        { action: { kind: 'grant', projects: ['proj:alpha', 'proj:quillvault'] }, expectMarkers: [RESTRICTED_MARKERS.title], forbid: { markers: [RESTRICTED_MARKERS.otherProject] } },
        { action: { kind: 'grant', projects: ['proj:alpha'] }, forbid: restricted },
      ],
    },
  ];
  validateCases(spec, cases);
  return cases;
}

export function validateCases(spec: FixtureSpec, cases: readonly RecallCase[]): void {
  const initial = fixtureIds(spec);
  const caseIds = new Set<string>();
  for (const c of cases) {
    if (caseIds.has(c.id)) throw new Error(`incompatible: duplicate case ${c.id}`);
    caseIds.add(c.id);
    const known = new Set(initial);
    const check = (id: string, prefix?: string) => {
      if (!known.has(id) || (prefix !== undefined && !id.startsWith(prefix))) throw new Error(`unknown-id: ${c.id} references ${id}`);
    };
    const checkExpectation = (stage: Expectation) => {
      for (const id of [...(stage.expect ?? []), ...(stage.expectAll ?? []), ...(stage.forbid?.ids ?? []),
        ...(stage.expectOrder ?? []), ...(stage.expectFirst ?? []), ...(stage.expectPageHits ?? []), ...(stage.expectNotFound ?? []),
        ...(stage.expectReplaced ?? []), ...(stage.expectInRange ?? []), ...(stage.withoutAlt ?? [])]) check(id);
    };
    if (c.args.project !== undefined) check(c.args.project, 'proj:');
    for (const id of c.args.ids ?? []) check(id, 'f:');
    checkExpectation(c);
    for (const { action, ...expectation } of c.changes ?? []) {
      if (action.kind === 'grant') {
        for (const id of action.projects) check(id, 'proj:');
      } else if (action.kind === 'disagree') {
        check(action.a, 'f:');
        check(action.b, 'f:');
      } else {
        check(action.id, 'f:');
        if (action.kind === 'replace') {
          if (known.has(action.newId) || !action.newId.startsWith('f:')) throw new Error(`incompatible: invalid new fact ID ${action.newId}`);
          known.add(action.newId);
        }
      }
      checkExpectation(expectation);
    }
  }
}

export function makePreparation(spec: FixtureSpec): { cold: RecallArgs; warmup: RecallArgs[] } {
  return {
    cold: { query: 'Which ledger does INV-20417 identify?' },
    warmup: spec.facts.slice(0, 20).map((fact, i) => ({
      query: fact.language === 'es' ? `¿Qué detalles se anotaron sobre ${fact.topic} en la ficha ${i + 1}?`
        : `Find the notes on ${fact.topic} from field card ${i + 1}.`,
    })),
  };
}

export function makeWorkloads(spec: FixtureSpec, count = 200): Record<Workload, TimingRequest[]> {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('A workload needs a positive request count');
  const publicFacts = spec.facts.filter((f) => !spec.projects.some((p) => p.id === f.project && p.restricted) && !f.moveTo);
  const identifiers = publicFacts.filter((f) => /\b(?:INV|BX)-\d+/.test(f.content));
  const question = (i: number): RecallArgs => {
    const es = i % 3 === 0;
    const lookup = i % 2 === 1;
    const chosen = lookup ? identifiers[Math.floor(i / 2) % identifiers.length] : publicFacts[i % publicFacts.length];
    const reference = lookup ? chosen.content.match(/\b(?:INV|BX)-\d+/)![0] : chosen.topic;
    const templates = es ? [
      `¿Qué consta sobre ${reference} en la revisión ${i + 1}?`,
      `¿Qué se guardó acerca de ${reference} en el expediente ${i + 1}?`,
      `¿Qué sabemos de ${reference} para el informe ${i + 1}?`,
      `En el repaso ${i + 1}, ¿qué se acordó sobre ${reference}?`,
      `¿Cómo quedó el asunto de ${reference} en el seguimiento ${i + 1}?`,
      `Para la sesión ${i + 1}, ¿qué detalles tenemos de ${reference}?`,
    ] : [
      `What do we know about ${reference} for review ${i + 1}?`,
      `What did the field team record about ${reference} in review ${i + 1}?`,
      `Can you find the details on ${reference} for briefing ${i + 1}?`,
      `What was decided about ${reference} for follow-up ${i + 1}?`,
      `In survey ${i + 1}, what notes do we have on ${reference}?`,
      `For session ${i + 1}, what should I know about ${reference}?`,
    ];
    return {
      query: templates[Math.floor(i / 6) % templates.length],
      ...(i % 4 === 0 ? { alt_queries: es ? [`Tema ${chosen.topic} sesión ${i + 1}`, `Datos de ${reference} revisión ${i + 1}`]
        : [`Topic ${chosen.topic} session ${i + 1}`, `Records about ${reference} review ${i + 1}`] } : {}),
      ...(i % 5 === 0 ? { project: chosen.project } : {}),
      ...(i % 8 === 0 ? { limit: 6 } : {}),
    };
  };
  const repeated = Array.from({ length: 20 }, (_, i) => question(count + i));
  const themes = ['launch checks', 'flight sensors', 'recovery equipment', 'site setup', 'northern supports', 'balloon rig', 'field inspection', 'flight checklist'];
  const mixed = themes.flatMap((theme) => [
    `Which Stratocast balloon logs cover ${theme}?`,
    `Find reports on ${theme} for the Stratocast balloon.`,
    `What did the Stratocast balloon crew say about ${theme}?`,
    `Where are the Stratocast balloon notes about ${theme}?`,
    `Summarize ${theme} in the Stratocast balloon records.`,
    `¿Qué consta sobre ${theme} en los informes del globo Stratocast?`,
  ]);
  const build = (workload: Workload, args: (i: number) => RecallArgs, client = (_i: number) => 0): TimingRequest[] =>
    Array.from({ length: count }, (_, i) => ({ id: `${workload}:${i + 1}`, args: args(i), client: client(i) }));
  const forbid = restrictedContent(spec);
  const concurrent = build('concurrent', (i) => i < 2 ? visibility : question(count + repeated.length + i), (i) => i % 4);
  for (const request of concurrent) {
    if (request.client === limitedConcurrentClient) request.forbid = forbid;
  }
  return {
    unique: build('unique', (i) => question(i)),
    repeat: build('repeat', (i) => repeated[i % repeated.length]),
    'mixed-length': build('mixed-length', (i) => ({
      query: i < mixed.length ? mixed[i] : `${mixed[i % mixed.length]} (${i + 1})`, project: 'proj:delta/stratocast',
    })),
    concurrent,
  };
}
