/**
 * The hourly clean-up timer. `run(true)` also settles waiting suggestions; the call at start-up is `run(false)`, so the
 * first sweep is at the first hourly tick: a restart never settles anything at once.
 */
export function startCleanupTimer(run: (settle: boolean) => void, everyMs: number): NodeJS.Timeout {
  run(false);
  return setInterval(() => run(true), everyMs).unref();
}
