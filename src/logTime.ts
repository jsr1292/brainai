import { format } from 'node:util';

const two = (n: number) => String(n).padStart(2, '0');

/** Local time as ISO 8601 with the offset, seconds precision: 2026-11-27T07:55:36+01:00. */
export function logStamp(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}${sign}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

type Writer = (...args: unknown[]) => void;
type Target = { log: Writer; info: Writer; warn: Writer; error: Writer };

/** Consoles already wrapped: a second call must not stamp a line twice. */
const installed = new WeakSet<object>();

/**
 * In the desktop app (LOCAL_MODE) the log file is read by the owner, so every console line starts with the time.
 * The mini PC's Docker logs have their own timestamps and stay as they are.
 */
export function installLogTime(env: Record<string, string | undefined> = process.env, target: Target = console): void {
  if (env.LOCAL_MODE !== 'true' || installed.has(target)) return;
  installed.add(target);
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    const original = target[method].bind(target);
    target[method] = (...args: unknown[]) => {
      const stamp = logStamp(new Date());
      original(format(...args).split('\n').map((line) => `${stamp} ${line}`).join('\n'));
    };
  }
}
