import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.js';
import { ProjectStore } from '../projects/store.js';
import { createFakeEmbedder } from './fakeEmbedder.js';
import type { Embedder } from './embedder.js';
import type { Reranker } from './reranker.js';
import { MemoryService } from './service.js';
import { MemoryStore } from './store.js';

const owner = { type: 'owner' } as const;

/** The fake embedder, recording every text it is asked to embed. */
function spy(): Embedder & { texts: string[] } {
  const inner = createFakeEmbedder();
  const e = { texts: [] as string[], async embed(text: string, purpose: 'query' | 'passage') { e.texts.push(text); return inner.embed(text, purpose); } };
  return e;
}

async function brain() {
  const embedder = spy();
  const store = new MemoryStore(openDb(':memory:'), () => new Date());
  const service = new MemoryService(store, embedder, { duplicateThreshold: 0.99, minRecallSimilarity: 0.2, recallConfidentSimilarity: 0.2 });
  const save = async (content: string, project: string) => ((await service.remember({ kind: 'decision', content, project }, owner)) as any).memory.id as string;
  const nas = await save('The NAS is mounted at /mnt/storage on the small server', 'home');
  await save('Tomatoes go in the greenhouse in April', 'garden');
  embedder.texts.length = 0;
  return { service, embedder, nas };
}

const ids = (hits: { memory: { id: string } }[]) => hits.map((h) => h.memory.id);

test('a fact only the English phrasing matches is found for a Spanish question', async () => {
  const { service, nas } = await brain();
  const q = '¿dónde está montado el almacenamiento?';
  assert.ok(!ids(await service.recall({ query: q, touch: false })).includes(nas));
  assert.equal(ids(await service.recall({ query: q, alt: ['where is the NAS mounted?'], touch: false }))[0], nas);
});

test('blank phrasings, ones equal to the query and any beyond two are ignored; a long one is cut to 300 characters', async () => {
  const { service, embedder } = await brain();
  await service.recall({ query: 'garden plans', alt: ['', '   ', ' garden plans ', 'first', 'second', 'third'], touch: false });
  assert.deepEqual(embedder.texts, ['garden plans', 'first', 'second']);
  embedder.texts.length = 0;
  await service.recall({ query: 'garden plans', alt: ['x'.repeat(400)], touch: false });
  assert.equal(embedder.texts[1]!.length, 300);
});

test("a read-only grant still applies to what a phrasing finds", async () => {
  const { service, nas } = await brain();
  const hits = await service.recall({ query: '¿dónde?', alt: ['where is the NAS mounted?'], projects: ['garden'], touch: false });
  assert.ok(!ids(hits).includes(nas));
});

test('a fact found only through a phrasing is marked recalled like any sure hit', async () => {
  const { service, nas } = await brain();
  await service.recall({ query: '¿dónde está montado?', alt: ['where is the NAS mounted?'] });
  assert.notEqual(service.get(nas)!.lastRecalledAt, null);
});

async function makeTunableBrain(opts: {
  reranker?: Reranker;
  altPoolWeight?: number;
  altRerankMargin?: number;
  altPoolReserve?: number;
  rerankPrior?: number;
} = {}) {
  const db = openDb(':memory:');
  const store = new MemoryStore(db, () => new Date());
  const service = new MemoryService(store, createFakeEmbedder(), {
    duplicateThreshold: 0.99,
    minRecallSimilarity: 0.2,
    recallConfidentSimilarity: 0.2,
    reranker: opts.reranker,
    rerankPrior: opts.rerankPrior,
    altPoolWeight: opts.altPoolWeight,
    altRerankMargin: opts.altRerankMargin,
    altPoolReserve: opts.altPoolReserve,
  });
  const save = async (content: string, project = 'home') =>
    ((await service.remember({ kind: 'decision', content, project, allowDuplicate: true, newProject: true }, owner)) as any).memory.id as string;
  return { db, store, service, save };
}

test('default altPoolWeight (1) and altRerankMargin (0) reproduce today\'s exact order', async () => {
  const reranker: Reranker = {
    async score(q, texts) {
      return texts.map((t) => {
        if (q.includes('trip') && t.includes('family picnic')) return 4;
        if (q.includes('Lisbon') && t.includes('Lisbon hotel')) return 3;
        return 0;
      });
    },
  };
  const run = async (explicit: boolean) => {
    const b = await makeTunableBrain({
      reranker,
      ...(explicit ? { altPoolWeight: 1, altRerankMargin: 0 } : {}),
    });
    const exact = await b.save('We booked the Lisbon hotel for the summer week');
    const vague = await b.save('We had a nice family picnic in the park');
    const noise = await b.save('Tomatoes go in the greenhouse in April', 'garden');
    const hits = await b.service.recall({
      query: 'Where did we stay in Lisbon?',
      alt: ['family trip', 'summer trip with family'],
      touch: false,
    });
    return hits.map((h) => (h.memory.id === exact ? 'exact' : h.memory.id === vague ? 'vague' : h.memory.id === noise ? 'noise' : 'other'));
  };
  const omitted = await run(false);
  const defaults = await run(true);
  assert.deepEqual(defaults, omitted);
  // Today's default lets the vague alt (score 4) lift vague above exact (score 3)
  assert.deepEqual(defaults.slice(0, 2), ['vague', 'exact']);
});

test('altPoolWeight < 1 stops two vague phrasings from outvoting the question in the candidate pool', async () => {
  // Without reranker, two vague phrasings agreeing on "family vacation" can outvote the exact question match
  // when weight is 1 (2 * RRF > 1 * RRF), whereas weight 0.25 keeps the question match on top (1 > 0.25 + 0.25).
  const run = async (altPoolWeight: number) => {
    const b = await makeTunableBrain({ altPoolWeight });
    const exact = await b.save('The Lisbon boutique hotel confirmation is under room 402');
    const vague = await b.save('General family vacation holiday trip packing checklist');
    const hits = await b.service.recall({
      query: 'Lisbon boutique hotel confirmation room 402',
      alt: ['family vacation holiday packing', 'family vacation trip checklist'],
      rerank: false,
      touch: false,
    });
    return hits[0]?.memory.id === exact ? 'exact' : hits[0]?.memory.id === vague ? 'vague' : 'other';
  };
  assert.equal(await run(1), 'vague');
  assert.equal(await run(0.25), 'exact');
});

test('altRerankMargin stops a vague phrasing from lifting a loosely related fact over the question\'s best, while keeping raw bestScore', async () => {
  const reranker: Reranker = {
    async score(q, texts) {
      return texts.map((t) => {
        if (q.includes('Lisbon')) return t.includes('Lisbon hotel') ? 3.0 : 0.5;
        // Vague phrasing scores the loosely related fact slightly higher (3.8) than the question scored the right fact (3.0)
        return t.includes('family picnic') ? 3.8 : 0.2;
      });
    },
  };
  const seenBest: (number | null)[] = [];
  const b = await makeTunableBrain({ reranker, altRerankMargin: 1.5 });
  const exact = await b.save('We booked the Lisbon hotel for the summer week');
  const vague = await b.save('We had a nice family picnic in the park');
  const hits = await b.service.recall({
    query: 'Where did we stay in Lisbon?',
    alt: ['family trip'],
    touch: false,
    report: (r) => seenBest.push(r.bestScore),
  });
  // Question scored exact 3.0; alt scored vague 3.8 - 1.5 = 2.3 -> exact wins!
  assert.equal(hits[0]!.memory.id, exact);
  assert.equal(hits[1]!.memory.id, vague);
  // Weak-match best keeps using raw maximum (3.8)
  assert.equal(seenBest[0], 3.8);
});

test('altPoolWeight 0 and altRerankMargin Infinity turn extra phrasings off completely in pool and reranker', async () => {
  const seenQueries: string[] = [];
  const reranker: Reranker = {
    async score(q, texts) {
      seenQueries.push(q);
      return texts.map((t) => (t.includes('Lisbon') ? 2 : 0));
    },
  };
  const b = await makeTunableBrain({ reranker, altPoolWeight: 0, altRerankMargin: Infinity });
  const exact = await b.save('The Lisbon boutique hotel confirmation is under room 402');
  const altOnly = await b.save('The NAS is mounted at /mnt/storage on the small server');
  const hits = await b.service.recall({
    query: 'Lisbon boutique hotel confirmation',
    alt: ['where is the NAS mounted?'],
    touch: false,
  });
  assert.deepEqual(seenQueries, ['Lisbon boutique hotel confirmation']);
  assert.ok(hits.some((h) => h.memory.id === exact));
  assert.ok(!hits.some((h) => h.memory.id === altOnly));
});

test('nickname real-name phrasings added by recall keep weight 1 and margin 0 even when alt phrasings are damped or off', async () => {
  const seenQueries: string[] = [];
  const reranker: Reranker = {
    async score(q, texts) {
      seenQueries.push(q);
      return texts.map((t) => (q.includes('vino-db') && t.includes('vino-db') ? 5 : 1));
    },
  };
  const b = await makeTunableBrain({ reranker, altPoolWeight: 0, altRerankMargin: Infinity });
  const registry = new ProjectStore(b.db, () => new Date());
  for (let i = 0; i < 6; i++) await b.save(`the shop prints price labels and receipts for counter ${i}`, 'shop');
  const target = await b.save('vino-db: bottle labels come out in two sizes now', 'vino-db');
  registry.setInfo('vino-db', { nicknames: ['cellar app'] }, 'owner');

  const hits = await b.service.recall({
    query: 'is the cellar app finished printing labels?',
    alt: ['generic printing status'],
    limit: 8,
    touch: false,
  });
  // Internal real-name phrasing was still sent to reranker (margin 0), while assistant extra phrasing was skipped (Infinity)
  assert.deepEqual(seenQueries, [
    'is the cellar app finished printing labels?',
    'is the cellar app finished printing labels? (vino-db)',
  ]);
  assert.equal(hits[0]!.memory.id, target);
});

test('a Spanish question with an English phrasing still finds the English fact under damped alt settings', async () => {
  const reranker: Reranker = {
    async score(q, texts) {
      return texts.map((t) => {
        if (q.includes('NAS') && t.includes('NAS')) return 5.0;
        return -1.0;
      });
    },
  };
  const b = await makeTunableBrain({ reranker, altPoolWeight: 0.25, altRerankMargin: 2 });
  const nas = await b.save('The NAS is mounted at /mnt/storage on the small server', 'home');
  await b.save('Tomatoes go in the greenhouse in April', 'garden');
  const hits = await b.service.recall({
    query: '¿dónde está montado el almacenamiento?',
    alt: ['where is the NAS mounted?'],
    touch: false,
  });
  // Pool weight 0.25 still lets NAS into the pool; rerank score 5.0 - 2.0 = 3.0 still beats -1.0
  assert.equal(hits[0]!.memory.id, nas);
});

test('altPoolReserve keeps an English fact found only by an English phrasing inside the rerank pool behind 30 Spanish facts', async () => {
  const reranker: Reranker = {
    async score(q, texts) {
      return texts.map((t) => {
        if (q.includes('NAS') && t.includes('NAS')) return 8.0;
        return 0.5;
      });
    },
  };
  const seed = async (altPoolReserve: number) => {
    const b = await makeTunableBrain({
      reranker,
      rerankPrior: 1,
      altPoolWeight: 0.25,
      altRerankMargin: 1,
      altPoolReserve,
    });
    for (let i = 0; i < 30; i++) {
      await b.save(`nota sobre el almacenamiento montado en el servidor numero ${i}`, 'home');
    }
    const nas = await b.save('The NAS is mounted at /mnt/storage on the small server', 'home');
    return { ...b, nas };
  };

  const q = '¿dónde está montado el almacenamiento en el servidor?';
  const alt = ['where is the NAS mounted?'];

  // At w=0.25, m=1, reserve=0: the 30 Spanish facts fill the 20-slot rerank pool, so the English fact is missing
  const withoutReserve = await seed(0);
  const hits0 = await withoutReserve.service.recall({ query: q, alt, limit: 8, touch: false });
  assert.ok(!ids(hits0).includes(withoutReserve.nas), 'without reserve, the alt-only English fact is crowded out of the 20-fact pool');

  // With reserve=3: the English phrasing reserves its top 3 facts after top-20 so the reranker sees and promotes it
  const withReserve = await seed(3);
  const hits3 = await withReserve.service.recall({ query: q, alt, limit: 8, touch: false });
  assert.equal(hits3[0]!.memory.id, withReserve.nas);
  assert.equal(hits3.length, 8);
});

test('altPoolReserve never adds results when rerank is off, and has no effect without alt_queries', async () => {
  const reranker: Reranker = {
    async score(_q, texts) {
      return texts.map(() => 0);
    },
  };
  const b0 = await makeTunableBrain({ reranker, altPoolWeight: 0.25, altRerankMargin: 1, altPoolReserve: 0 });
  const b3 = await makeTunableBrain({ reranker, altPoolWeight: 0.25, altRerankMargin: 1, altPoolReserve: 3 });
  for (let i = 0; i < 25; i++) {
    await b0.save(`nota sobre el almacenamiento montado en el servidor numero ${i}`, 'home');
    await b3.save(`nota sobre el almacenamiento montado en el servidor numero ${i}`, 'home');
  }
  await b0.save('The NAS is mounted at /mnt/storage on the small server', 'home');
  const nas3 = await b3.save('The NAS is mounted at /mnt/storage on the small server', 'home');

  const q = '¿dónde está montado el almacenamiento en el servidor?';

  // Rerank off: limit is strictly respected and nothing is reserved
  const noRerank = await b3.service.recall({ query: q, alt: ['where is the NAS mounted?'], limit: 8, rerank: false, touch: false });
  assert.equal(noRerank.length, 8);
  assert.ok(!ids(noRerank).includes(nas3));

  // No alt_queries: identical results between reserve 0 and reserve 3
  const plain0 = (await b0.service.recall({ query: q, limit: 8, touch: false })).map((h) => h.memory.content);
  const plain3 = (await b3.service.recall({ query: q, limit: 8, touch: false })).map((h) => h.memory.content);
  assert.deepEqual(plain3, plain0);
});

test('a reserved fact that loses its place does not hide the weak-match score of the facts returned', async () => {
  const q = '¿dónde está montado el almacenamiento en el servidor?';
  // The question matches every fact weakly (-5, below WEAK_SCORE -4); the English
  // phrasing scores the NAS fact -3.5 (not weak), but with the margin and its rank prior it ends below the 8 returned.
  const reranker: Reranker = {
    async score(query, texts) {
      return texts.map((t) => (query === q ? -5 : t.includes('NAS') ? -3.5 : -9));
    },
  };
  const b = await makeTunableBrain({ reranker, rerankPrior: 1, altPoolWeight: 0.25, altRerankMargin: 1, altPoolReserve: 3 });
  for (let i = 0; i < 30; i++) await b.save(`nota sobre el almacenamiento montado en el servidor numero ${i}`, 'home');
  const nas = await b.save('The NAS is mounted at /mnt/storage on the small server', 'home');
  const seen: (number | null)[] = [];
  const hits = await b.service.recall({ query: q, alt: ['where is the NAS mounted?'], limit: 8, touch: false, report: (r) => seen.push(r.bestScore) });
  assert.equal(hits.length, 8);
  assert.ok(!ids(hits).includes(nas), 'the reserved fact lost its place');
  assert.equal(seen[0], -5, 'best is read from the returned facts only');
});
