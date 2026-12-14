import { createHash } from 'node:crypto';

export const DEFAULT_SEED = 20261213;
export const FIXTURE_START = '2026-01-05T00:00:00Z';
export const REQUEST_TIME = '2026-06-15T12:00:00Z';

export interface FixtureProject { id: string; name: string; restricted: boolean }
export interface FixtureFact {
  id: string;
  project: string;
  kind: 'decision' | 'summary';
  content: string;
  topic: string;
  language: 'en' | 'es';
  band: 'short' | 'medium' | 'long';
  validUntil?: string;
  source?: 'owner_said' | 'inferred';
  supersedes?: string[];
  /** A fact can be moved after it has replaced a fact in its original project. */
  moveTo?: string;
}

export interface FixtureSection { id: string; anchor: string; heading: string; content: string }
export interface FixturePage { id: string; project: string; title: string; sections: FixtureSection[] }
export interface FixtureSpec { seed: number; projects: FixtureProject[]; facts: FixtureFact[]; pages: FixturePage[] }

export const factId = (index: number) => `f:${String(index).padStart(4, '0')}`;
const pageId = (index: number) => `p:${String(index).padStart(2, '0')}`;
const projectId = (name: string) => `proj:${name}`;
export const LIST_IDS = Array.from({ length: 7 }, (_, i) => factId(12 + i));
export const RESTRICTED_MARKERS = {
  fact: 'QuillvaultRecord77',
  title: 'QuillvaultTitle81',
  section: 'QuillvaultSection95',
  predecessor: 'QuillvaultHistory49',
  otherProject: 'CoppervaultRecord86',
};

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    let n = (state += 0x6d2b79f5) >>> 0;
    n = Math.imul(n ^ (n >>> 15), n | 1);
    n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
    return ((n ^ (n >>> 14)) >>> 0) / 4294967296;
  };
}

const roots = ['alpha', 'basin', 'cedar', 'delta', 'elm', 'faro', 'grove', 'harbor', 'iris', 'juniper', 'quillvault', 'coppervault'];
const branches = ['delta/relay', 'delta/stratocast', 'alpha/api', 'alpha/api/worker', 'cedar/field', 'cedar/field/north', 'faro/archive', 'faro/archive/receipts'];
const subjects = [
  ['calibration ledger', 'registro de calibración'],
  ['water sampling', 'muestreo de agua'],
  ['warehouse stock', 'existencias del almacén'],
  ['receipt archive', 'archivo de recibos'],
  ['purge schedule', 'calendario de purga'],
  ['turbine inspection', 'inspección de turbinas'],
  ['sensor routing', 'enrutamiento de sensores'],
  ['shipment totals', 'totales de envíos'],
  ['telemetry buffer', 'búfer de telemetría'],
  ['weather records', 'registros meteorológicos'],
  ['valve repair', 'reparación de válvulas'],
  ['pipe inspection', 'inspección de tuberías'],
  ['crane inspection', 'inspección de grúas'],
  ['filter replacement', 'cambio de filtros'],
  ['battery storage', 'almacenamiento de baterías'],
  ['roof maintenance', 'mantenimiento de techos'],
  ['fleet allocation', 'asignación de flota'],
  ['tunnel lighting', 'iluminación del túnel'],
  ['radio coverage', 'cobertura de radio'],
  ['pump vibration', 'vibración de bombas'],
  ['soil erosion', 'erosión del suelo'],
  ['flood barriers', 'barreras contra inundaciones'],
  ['fuel inventory', 'inventario de combustible'],
  ['dock repairs', 'reparaciones del muelle'],
  ['cable testing', 'pruebas de cables'],
  ['traffic counters', 'contadores de tráfico'],
  ['grain storage', 'almacenamiento de grano'],
  ['walkway clearing', 'limpieza de pasarelas'],
  ['generator cooling', 'refrigeración de generadores'],
  ['delivery receipts', 'comprobantes de entrega'],
  ['water pressure', 'presión de agua'],
  ['lamp disposal', 'desecho de lámparas'],
  ['permit renewal', 'renovación de permisos'],
  ['freight manifests', 'manifiestos de carga'],
  ['tank cleaning', 'limpieza de tanques'],
  ['winter supplies', 'suministros de invierno'],
  ['gate controls', 'controles de portones'],
  ['drill attendance', 'asistencia al simulacro'],
  ['ramp inspection', 'inspección de rampas'],
  ['spare fasteners', 'sujetadores de repuesto'],
];

function passage(lead: string, language: FixtureFact['language'], band: FixtureFact['band'], random: () => number, longTarget = 1000) {
  if (band === 'short') return lead;
  const materials = language === 'en'
    ? ['brass sleeves', 'ceramic seals', 'carbon filters', 'steel brackets', 'copper tubes', 'rubber mounts']
    : ['manguitos de latón', 'juntas cerámicas', 'filtros de carbono', 'soportes de acero', 'tubos de cobre', 'monturas de goma'];
  const target = band === 'medium' ? 300 : longTarget;
  let content = lead;
  for (let i = 0; content.length < target - 24; i++) {
    const item = materials[Math.floor(random() * materials.length)];
    const count = 2 + Math.floor(random() * 18);
    const lines = language === 'en' ? [
      ` The field crew logged ${count} ${item} during the morning shift.`,
      ` The archive has ${count} photos of ${item} from the west bay.`,
      ` The quarterly sample included ${count} ${item} from the reserve.`,
      ` The depot returned ${count} ${item} after its pressure survey.`,
    ] : [
      ` El equipo registró ${count} ${item} durante el turno de mañana.`,
      ` El archivo tiene ${count} fotos de ${item} de la nave oeste.`,
      ` La muestra trimestral incluyó ${count} ${item} de la reserva.`,
      ` El depósito devolvió ${count} ${item} tras la prueba de presión.`,
    ];
    content += lines[i % lines.length];
  }
  // Keep the passage inside the fact API's size limit, at a word boundary.
  const end = content.lastIndexOf(' ', target);
  return content.length <= target ? content : content.slice(0, end).trimEnd();
}

export function makeFixture({ seed = DEFAULT_SEED, facts: count = 4000 } = {}): FixtureSpec {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Fixture seed must be an unsigned 32-bit integer');
  if (!Number.isSafeInteger(count) || count < 69) throw new Error('Fixture needs at least 69 facts for its planted cases');
  const random = mulberry32(seed);
  const projects = [...roots, ...branches].map((name): FixtureProject => ({
    id: projectId(name), name, restricted: name === 'quillvault' || name === 'coppervault',
  }));
  const make = (index: number, name: string, topic: string, content: string, extra?: Partial<FixtureFact>): FixtureFact => ({
    id: factId(index), project: projectId(name), kind: 'decision', topic, content, language: 'en', band: 'short', ...extra,
  });
  const visibility = 'quartz routing';
  const bands = ['short', 'medium', 'long'] as const;
  const facts = [
    make(1, 'alpha', 'calibration ledger', 'INV-20417 identifies the eastern calibration ledger for vessel Orion.', { source: 'owner_said' }),
    make(2, 'faro/archive', 'archivo de recibos', 'El archivo de recibos del muelle tiene el sello naranja de marzo.', { language: 'es' }),
    make(3, 'alpha', 'pressure threshold', 'The pressure threshold for a brass cylinder at the root is 12 bar.', { source: 'owner_said' }),
    make(4, 'alpha/api', 'pressure threshold', 'The pressure threshold for a brass cylinder at the API branch is 9 bar.', { source: 'inferred' }),
    make(5, 'alpha/api/worker', 'pressure threshold', 'The pressure threshold for a brass cylinder at the worker is 7 bar.'),
    make(6, 'quillvault', visibility, `${RESTRICTED_MARKERS.fact} records the quartz routing depot in the upper annex.`),
    make(7, 'quillvault', visibility, `${RESTRICTED_MARKERS.predecessor} marks the quartz routing destination as hangar A.`),
    make(8, 'quillvault', visibility, 'The quartz routing destination changed to dry dock C after the flood.', { supersedes: [factId(7)], moveTo: projectId('alpha') }),
    make(9, 'alpha', 'amber handoff', 'The amber handoff station at Dock 31 uses the green mailbox.'),
    make(10, 'alpha', 'dated turbine review', 'The dated turbine review is assigned to the crew at dock seven for 2026-02-14.', { validUntil: '2026-02-14' }),
    make(11, 'coppervault', visibility, `${RESTRICTED_MARKERS.otherProject} is the quartz routing ledger for the vault.`),
    ...['Dovetail gasket', 'Umber clamp', 'Cobalt elbow', 'Walnut bushing', 'Amber ferrule', 'Ivory shim', 'Indigo coupling']
      .map((item, i) => make(12 + i, 'cedar', 'meridian field kit', `The meridian field kit inventory contains the ${item} from lot ${76 + i}.`)),
    make(19, 'alpha', 'lunar checksum', 'The lunar checksum on matrix 85 uses radix eight and the east stripe.'),
    make(20, 'alpha', 'lunar checksum', 'The lunar checksum on matrix 86 uses radix nine and the east stripe.'),
    make(21, 'alpha', 'quartz routing', 'The quartz routing destination used to be the small upper jetty.'),
    make(22, 'alpha', 'quartz routing', 'The quartz routing destination for current shipments is pier west.', { supersedes: [factId(21)] }),
    make(23, 'alpha', 'tidal status', 'Tidal array status: the low-water survey is awaiting a ferry.', { kind: 'summary' }),
    make(24, 'alpha', 'tidal status', 'Tidal array status: the high-water survey is awaiting a crane.', { kind: 'summary' }),
    ...Array.from({ length: 12 }, (_, i) => make(25 + i, 'delta/relay', 'winter relay dossier',
      passage(`The winter relay dossier contains telemetry from station WR-${610 + i}.`, 'en', 'long', random), { band: 'long' })),
    ...Array.from({ length: 8 }, (_, group) => bands.map((band, i) => {
      const language = group % 3 === 1 ? 'es' : 'en';
      const topic = language === 'es' ? 'Stratocast vuelo' : 'Stratocast balloon flight';
      const rig = 81 + group * 3 + i;
      const lead = language === 'es' ? `${topic}: el globo lleva el sensor ${rig} en el soporte norte.`
        : `${topic}: the balloon uses sensor ${rig} on the north rig.`;
      return make(37 + group * bands.length + i, 'delta/stratocast', topic, passage(lead, language, band, random), { language, band });
    })).flat(),
    ...['granite', 'birch', 'acorn'].map((station, i) => make(61 + i, 'juniper', 'solstice calibration',
      `The solstice calibration for the ${station} instrument was recorded at noon on 2026-03-10.`, { validUntil: '2026-03-10' })),
    make(64, 'harbor', 'salinity warning', 'The salinity warning at the harbor pier uses a purple beacon.'),
    make(65, 'iris', 'obsidian sextant', 'The obsidian sextant travels in the velvet case marked Tern.'),
    make(66, 'elm', 'fernhouse ventilation', 'Elm fernhouse ventilation opens the east shutters at dawn.'),
    make(67, 'juniper', 'solstice calibration', 'The solstice calibration for the spruce instrument was logged on 2026-04-04.', { validUntil: '2026-04-04' }),
    make(68, 'grove', 'pararrayos', 'El pararrayos del vivero tiene una etiqueta violeta junto al invernadero. El técnico confirmó la conexión de cobre. El vivero guarda una copia del registro.'),
    make(69, 'basin', 'aqueduct survey', 'The aqueduct survey uses a reed basket to carry the chalk samples.'),
  ];

  const publicProjects = projects.filter((p) => !p.restricted);
  const backgroundProjects = publicProjects.filter((p) => !p.name.startsWith('delta') && !['iris', 'juniper'].includes(p.name));
  for (let i = facts.length + 1; i <= count; i++) {
    const index = i - 70;
    const language = index % 3 === 0 ? 'es' : 'en';
    const bucket = index * 13 % 20;
    const band = bucket < 8 ? 'short' : bucket < 15 ? 'medium' : 'long';
    const topic = subjects[Math.floor(index / 3) % subjects.length][language === 'es' ? 1 : 0];
    const name = i % 11 === 0 ? roots[10 + i % 2] : backgroundProjects[Math.floor(random() * backgroundProjects.length)].name;
    const station = i;
    const leads = language === 'es' ? [
      `La estación ${station} guarda el informe de ${topic} en el archivo principal.`,
      `El turno de tarde revisó el expediente de ${topic} en la estación ${station}.`,
      `Tras la auditoría, la estación ${station} actualizó su ficha de ${topic}.`,
      `Quedó pendiente la revisión de ${topic} para el equipo de la estación ${station}.`,
      `El almacén de la estación ${station} recibió una copia del acta de ${topic}.`,
      `La coordinadora remitió los detalles de ${topic} a la oficina de la estación ${station}.`,
    ] : [
      `Station ${station} keeps the ${topic} paperwork in its main office.`,
      `The evening crew reviewed the ${topic} file at station ${station}.`,
      `Following the audit, station ${station} updated its notes on ${topic}.`,
      `The field team at station ${station} still needs to finish its review of ${topic}.`,
      `The depot at station ${station} received a copy of the ${topic} record.`,
      `The supervisor sent the ${topic} details to the station ${station} office.`,
    ];
    const label = index % 4 < 2 ? `BX-${10000 + i}: ` : '';
    const lead = leads[Math.floor(index / subjects.length) % leads.length];
    facts.push(make(i, name, topic, passage(label + lead, language, band, random, 850 + index % 151), { language, band }));
  }

  const headings = ['Setup', 'Inventory', 'Archive', 'Transit', 'Milestones', 'Maintenance', 'Inspection', 'Dispatch'];
  const pages = Array.from({ length: 25 }, (_, i): FixturePage => {
    const id = pageId(i + 1);
    const name = i === 1 ? 'quillvault' : i === 2 ? 'coppervault' : publicProjects[i % publicProjects.length].name;
    const title = i === 1 ? `Quartz routing ${RESTRICTED_MARKERS.title}`
      : i === 0 ? 'Quartz routing public atlas' : `Station ${i + 1} field atlas`;
    const sectionCount = 4 + Math.floor(random() * 5);
    const sections = headings.slice(0, sectionCount).map((heading, j): FixtureSection => {
      const anchor = heading.toLowerCase();
      const topic = i <= 2 && j === 0 ? 'The quartz routing map covers dry dock and the upper annex.'
        : `Station ${i + 1} logged ${13 + j} assemblies for ${subjects[(i + j) % subjects.length][0]}.`;
      const marker = i === 1 && j === 0 ? ` ${RESTRICTED_MARKERS.section}.` : '';
      const content = j === 0 ? topic + marker : passage(topic, 'en', bands[j % bands.length], random, 1200);
      return { id: `${id}#${anchor}`, anchor, heading, content };
    });
    return { id, project: projectId(name), title, sections };
  });
  return { seed, projects, facts, pages };
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

export function fixtureHash(spec: FixtureSpec): string {
  return createHash('sha256').update(canonicalJson(spec)).digest('hex');
}

export function fixtureIds(spec: FixtureSpec): Set<string> {
  const ids = [
    ...spec.projects.map((p) => p.id), ...spec.facts.map((f) => f.id),
    ...spec.pages.flatMap((p) => [p.id, ...p.sections.map((s) => s.id)]),
  ];
  if (new Set(ids).size !== ids.length) throw new Error('Fixture has duplicate logical IDs');
  return new Set(ids);
}
