export const LEGACY_SCHEMA = 'brainai.bench.recall/1';
export const REPORT_SCHEMA = 'brainai.bench.recall/2';
export const PAIR_SCHEMA = 'brainai.bench.recall.pair/1';
export const workloadNames = ['unique', 'repeat', 'mixed-length', 'concurrent'] as const;
export type Workload = typeof workloadNames[number];
export type IdMap = ReadonlyMap<string, string>; // logical -> application id, including page sections

export type FailureCode = 'incompatible' | 'request-failed' | 'unknown-id' | 'forbidden-leak'
  | 'stale-answer' | 'missing-required' | 'lost-item' | 'score-shape-changed' | 'order-changed' | 'flag-changed'
  | 'page-order-changed' | 'text-changed' | 'side-effect-changed' | 'tracing-changed-reply';
export type WarningCode = 'score-drift';
export interface Check { code: FailureCode; ok: boolean; detail: string }

export interface TimeRange { from: string; to: string; source: 'question' | 'given' }

export interface RowObservation {
  id: string;
  replacedBy?: string;
  current?: string | null;
  replacementDeleted?: boolean;
  level?: string;
  from?: string;
  distance?: number;
  inRange?: boolean;
  newerStatus?: string;
  replaces?: string[];
  disagreesWith?: string[];
}

export interface Observation {
  /** One vector per reranker call, in candidate input order. Absent in v1. */
  rawScores?: number[][];
  factIds: string[];
  /** The facts after those in full, in one line each. Absent when there are none. */
  listed?: string[];
  pageHits: string[];
  flags: {
    weak: boolean;
    timeRange: TimeRange | null;
    fellBack: boolean;
    nearestWins: boolean;
    notSettled: boolean;
    saveNudge: boolean;
  };
  rows: RowObservation[];
  notFound: string[];
  bytes: number;
  textHash: string;
}

/** Estimated sequential batches in input order, derived outside the reranker. */
export interface PaddingEstimate { batches: number; realTokens: number; paddedTokens: number; wastePct: number }
export interface Phases {
  embedMs: number;
  retrieveMs: number;
  rerankMs: number;
  pagesMs: number;
  respondMs: number;
  paddingEstimate: PaddingEstimate;
}

export interface ModelIdentity { id: string; files: Record<string, string> }
export interface Models {
  kind: 'real' | 'fake';
  embedder: ModelIdentity;
  reranker: ModelIdentity;
}

export interface Scores { ids: string[]; scores: number[]; bestScore: number | null; weak: boolean }
export type TimedObservation = { id: string } & (
  (Pick<Observation, 'factIds' | 'pageHits' | 'flags' | 'textHash' | 'rawScores'> & { forbiddenLeak?: true })
  | { error: 'request-failed' | 'unknown-id' }
);

export interface BatchStats { hits: number; misses: number }

export interface Timing {
  /** Snapshot after timed requests, before the next workload. Separate from peak RSS. */
  memoryAfter?: { rss: number; heapUsed: number; heapTotal: number; external: number };
  rerankCache?: BatchStats;
  observations: TimedObservation[];
  samplesMs: number[];
  medianMs: number;
  p95Ms: number;
  cpuMsPerRequest: number;
  throughputPerSec: number;
  failures: number;
}

export interface SourceIdentity { sha: string; dirty: boolean; sourceHash: string }

export interface RecallBenchmarkReport {
  schema: typeof REPORT_SCHEMA | typeof LEGACY_SCHEMA;
  runId?: string;
  createdAt: string;
  quick: boolean;
  harness: SourceIdentity;
  app: SourceIdentity;
  deps: { lockHash: string };
  host: { platform: string; arch: string; cpuModel: string; cores: number; memoryBytes: number; node: string };
  threads: { modelThreads: number | null; sessionOptions: Record<string, unknown> };
  models: Models;
  fixture: { seed: number; hash: string; facts: number; projects: number; pages: number; sections: number };
  workloads: Record<Workload, { requests: number; clients: number; caseIdsHash: string }>;
  cold: { startMs: number; modelLoadMs: number; firstRequestMs: number };
  timings: Record<Workload, Timing>;
  build: { elapsedMs: number; cacheHits: number; cacheMisses: number; cacheVerified: number };
  memory: { peakRssBytes: number; timedPeakRssBytes: number };
  phases: Record<Workload, Phases & { rerankCache?: BatchStats }>;
  correctness: {
    caseIdsHash: string;
    cases: {
      id: string;
      workload: Workload;
      observation: Observation | null;
      score: Scores | null;
      rank: number | null;
      coverage: number;
      missing: string[];
      checks: Check[];
    }[];
    sideEffects: { recalledHash: string };
    tracingChangedReplies: string[];
    tracingFailedRequests: string[];
  };
}

export interface PairReport<Verdict = unknown> {
  schema: typeof PAIR_SCHEMA;
  rounds: { order: ['base', 'candidate'] | ['candidate', 'base']; base: RecallBenchmarkReport; candidate: RecallBenchmarkReport }[];
  verdict: Verdict;
}
