import { randomUUID } from 'node:crypto';
import { hash } from './run.js';
import { REPORT_SCHEMA, workloadNames, type Observation, type RecallBenchmarkReport, type Workload } from './types.js';

export function sampleReport(ms = 100, rerankMs = 1): RecallBenchmarkReport {
  const sha = 'a'.repeat(40);
  const digest = '0'.repeat(64);
  const flags = { weak: false, timeRange: null, fellBack: false, nearestWins: false, notSettled: false, saveNudge: false };
  const facts = ['f:0001', 'f:0002'];
  const pageHits = ['p:01#setup', 'p:02#setup'];
  const observation: Observation = {
    factIds: facts, pageHits, flags, rawScores: [[1, 0.9]], textHash: digest, bytes: 42, notFound: [], rows: facts.map((id) => ({ id })),
  };
  const map = <T>(fn: (name: Workload) => T) => Object.fromEntries(workloadNames.map((name) => [name, fn(name)])) as Record<Workload, T>;
  return {
    schema: REPORT_SCHEMA, runId: randomUUID(), createdAt: '2026-01-01T00:00:00Z', quick: false,
    harness: { sha, dirty: false, sourceHash: digest }, app: { sha, dirty: false, sourceHash: digest },
    deps: { lockHash: digest },
    host: { platform: 'darwin', arch: 'arm64', cpuModel: 'test', cores: 4, memoryBytes: 16 * 1024 ** 3, node: 'v22.0.0' },
    threads: { modelThreads: 2, sessionOptions: {} },
    models: { kind: 'real', embedder: { id: 'embed', files: { model: digest } }, reranker: { id: 'rank', files: { model: digest } } },
    fixture: { seed: 1, hash: digest, facts: 80, projects: 20, pages: 25, sections: 130 },
    workloads: map((name) => ({ requests: 1, clients: name === 'concurrent' ? 4 : 1, caseIdsHash: hash([`${name}:1`]) })),
    cold: { startMs: 200, modelLoadMs: 500, firstRequestMs: ms },
    build: { elapsedMs: 1000, cacheHits: 0, cacheMisses: 80, cacheVerified: 0 },
    memory: { peakRssBytes: 512 * 1024 ** 2, timedPeakRssBytes: 448 * 1024 ** 2 },
    timings: map((name) => ({
      medianMs: ms, p95Ms: ms, cpuMsPerRequest: ms, throughputPerSec: 1000 / ms, failures: 0, samplesMs: [ms],
      observations: [{ id: `${name}:1`, rawScores: [[1, 0.9]], factIds: [...facts], pageHits: [...pageHits], flags: { ...flags }, textHash: digest }],
    })),
    phases: map(() => ({ embedMs: 1, retrieveMs: 1, rerankMs, pagesMs: 1, respondMs: 1, paddingEstimate: { batches: 1, realTokens: 25, paddedTokens: 25, wastePct: 0 } })),
    correctness: {
      caseIdsHash: hash(['check-1']),
      cases: [{
        id: 'check-1', workload: 'unique', observation, score: { ids: [...facts], scores: [1, 0.9], bestScore: 1, weak: false },
        rank: 1, coverage: 1, missing: [], checks: [{ code: 'missing-required', ok: true, detail: 'required=f:0001' }],
      }],
      sideEffects: { recalledHash: digest }, tracingChangedReplies: [], tracingFailedRequests: [],
    },
  };
}
