import { workloadNames, type RecallBenchmarkReport } from './types.js';

const ms = (n: number) => n.toFixed(2);
const mib = (bytes: number) => (bytes / 1024 ** 2).toFixed(1);

export function formatRun(report: RecallBenchmarkReport): string {
  const { build, cold, correctness, memory } = report;
  const misses = correctness.cases.flatMap((c) => c.checks.filter((check) => !check.ok)
    .map((check) => `  ${c.id} ${check.code} ${check.detail}`));
  const passed = correctness.cases.filter((c) => c.checks.every((check) => check.ok)).length;
  return [
    `Recall benchmark (${report.models.kind}${report.quick ? ', quick' : ''}, ${report.fixture.facts} facts)`,
    `App source ${report.app.sourceHash}, harness source ${report.harness.sourceHash}, dependency lock ${report.deps.lockHash}`,
    `Startup ${ms(cold.startMs)} ms, models ${ms(cold.modelLoadMs)} ms, first request ${ms(cold.firstRequestMs)} ms`,
    `Fixture build ${ms(build.elapsedMs)} ms, cache hits ${build.cacheHits}, misses ${build.cacheMisses}, verified ${build.cacheVerified}/24 cached vectors`,
    `Timed peak RSS ${mib(memory.timedPeakRssBytes)} MiB, process lifetime ${mib(memory.peakRssBytes)} MiB`,
    ...workloadNames.flatMap((name) => {
      const t = report.timings[name];
      const p = report.phases[name];
      return [
        `${name}  median ${ms(t.medianMs)} ms, p95 ${ms(t.p95Ms)} ms, CPU ${ms(t.cpuMsPerRequest)} ms/request, ${ms(t.throughputPerSec)} requests/s, ${t.failures} request failures, ${t.observations.filter((o) => 'forbiddenLeak' in o).length} forbidden leaks`,
        ...[t, p].flatMap((pass, index) => pass.rerankCache
          ? [`  ${index ? 'traced' : 'timed'} reranker batches: ${pass.rerankCache.hits} hits, ${pass.rerankCache.misses} misses`]
          : []),
        `  phases (ms) embed ${ms(p.embedMs)}, retrieve ${ms(p.retrieveMs)}, rerank ${ms(p.rerankMs)}, pages ${ms(p.pagesMs)}, respond ${ms(p.respondMs)}. Estimated padding waste ${p.paddingEstimate.wastePct.toFixed(1)}% (${p.paddingEstimate.realTokens}/${p.paddingEstimate.paddedTokens} tokens, ${p.paddingEstimate.batches} batches)`,
      ];
    }),
    `Correctness ${passed}/${correctness.cases.length} passed (${correctness.tracingChangedReplies.length} changed and ${correctness.tracingFailedRequests.length} failed traced replies)`,
    ...misses,
  ].join('\n');
}

export function formatComparison(comparison: import('./compare.js').Comparison): string {
  const { decision, target, speed, measurements, regressions, baselineMisses, failures, warnings } = comparison;
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  return [
    `Recall comparison ${decision} (target ${target})`,
    ...(measurements ? [
      '  Base → candidate (medians across rounds unless noted)',
      ...workloadNames.flatMap((name) => {
        const { medianMs, p95Ms, cpuMsPerRequest, basePhases, candidatePhases } = measurements.workloads[name];
        const verdict = speed?.[name];
        const change = verdict
          ? `improvement ${pct(verdict.latency.improvement)}, noise ${pct(verdict.latency.noise)}`
          : `observed improvement ${pct(1 - medianMs[1] / medianMs[0])}`;
        return [
          `  ${name} ${verdict?.latency.verdict ?? 'speed not measured'}, median ${medianMs.map(ms).join(' → ')} ms, ${change}, p95 ${p95Ms.map(ms).join(' → ')} ms, CPU ${cpuMsPerRequest.map(ms).join(' → ')} ms/request`,
          ...([['base', basePhases], ['candidate', candidatePhases]] as const).map(([side, p]) =>
            `  ${name} ${side} phase medians (ms) embed ${ms(p.embedMs)}, retrieve ${ms(p.retrieveMs)}, rerank ${ms(p.rerankMs)}, pages ${ms(p.pagesMs)}, respond ${ms(p.respondMs)}. Estimated padding waste ${p.paddingWasteEstimatePct.toFixed(1)}%`),
        ];
      }),
      `  Timed peak RSS ${measurements.timedPeakRssBytes.map(mib).join(' → ')} MiB (highest across rounds)`,
    ] : []),
    ...regressions.map((metric) => `  regression ${metric}`),
    ...baselineMisses.map((m) => `  baseline miss round ${m.round} ${m.code} ${m.id} ${m.detail}`),
    ...failures.map((f) => `  round ${f.round} ${f.code} ${f.id} ${f.detail}`),
    ...warnings.map((w) => `  warning ${w.code}${w.id ? ` ${w.id}` : ''} ${w.detail}${w.difference !== undefined ? ` (${w.difference})` : ''}`),
  ].join('\n');
}
