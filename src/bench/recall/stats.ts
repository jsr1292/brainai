function ordered(values: readonly number[]): number[] {
  if (values.length === 0 || !values.every(Number.isFinite)) {
    throw new Error('Statistics require non-empty, finite samples');
  }
  return values.toSorted((a, b) => a - b);
}

export function median(values: readonly number[]): number {
  const sorted = ordered(values);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function p95(values: readonly number[]): number {
  const sorted = ordered(values);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

export function spread(values: readonly number[]): number {
  const sorted = ordered(values);
  const range = sorted[sorted.length - 1] - sorted[0];
  return range === 0 ? 0 : range / median(sorted);
}

export function pairedVerdict(base: readonly number[], candidate: readonly number[]) {
  if (base.length === 0 || base.length !== candidate.length
    || base.some((x) => !Number.isFinite(x) || x <= 0)
    || candidate.some((x) => !Number.isFinite(x) || x < 0)) {
    throw new Error('Paired rounds require matching non-empty samples with positive baselines and nonnegative candidates');
  }
  const ratios = candidate.map((value, i) => value / base[i]);
  const ratio = median(ratios);
  const improvement = 1 - ratio;
  const noise = Math.max(spread(base), spread(candidate));
  let verdict: 'faster' | 'slower' | 'same' | 'inconclusive' = 'inconclusive';
  if (ratios.length >= 3 && ratio <= 0.9 && improvement > 2 * noise && ratios.every((x) => x < 1)) verdict = 'faster';
  else if (ratios.length >= 3 && ratio >= 1.05 && -improvement > 2 * noise && ratios.every((x) => x > 1)) verdict = 'slower';
  else if (ratios.length >= 3 && ratio > 0.95 && ratio < 1.05 && noise < 0.05) verdict = 'same';
  return { verdict, improvement, noise, ratios };
}
