/*
 * Per-caller save-reminder state across stateless per-request MCP servers.
 * Shows SAVE_NUDGE only when the caller has made several reads without saving, or when a project_brief opens an open
 * project whose newest status is stale, and at most once per caller per 30 minutes.
 */

export const MAX_CALLERS = 500;
export const READS_BEFORE_NUDGE = 3;
export const STALE_STATUS_DAYS = 14;
export const NUDGE_COOLDOWN_MS = 30 * 60 * 1000;
/** Reads older than this window expire before the next read is counted, so yesterday's reads never trigger today. */
export const READ_WINDOW_MS = 30 * 60 * 1000;

export interface CallerNudgeState {
  readsSinceSave: number;
  lastReadAt: number | null;
  lastSaveAt: number | null;
  lastNudgeAt: number | null;
}

export interface SaveNudgeTracker {
  noteRead(key: string, now?: number): void;
  noteSave(key: string, now?: number): void;
  shouldNudge(key: string, now?: number, opts?: { staleStatusDays?: number }): boolean;
  get(key: string): CallerNudgeState | undefined;
  readonly size: number;
}

export function createSaveNudgeState(clock: () => number = Date.now, maxCallers = MAX_CALLERS): SaveNudgeTracker {
  const entries = new Map<string, CallerNudgeState>();

  const touch = (key: string): CallerNudgeState => {
    const existing = entries.get(key);
    if (existing) {
      entries.delete(key);
      entries.set(key, existing);
      return existing;
    }
    if (entries.size >= maxCallers) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    const fresh: CallerNudgeState = { readsSinceSave: 0, lastReadAt: null, lastSaveAt: null, lastNudgeAt: null };
    entries.set(key, fresh);
    return fresh;
  };

  return {
    noteRead(key: string, now = clock()): void {
      const s = touch(key);
      if (s.lastReadAt !== null && now - s.lastReadAt > READ_WINDOW_MS) s.readsSinceSave = 0;
      s.readsSinceSave += 1;
      s.lastReadAt = now;
    },
    noteSave(key: string, now = clock()): void {
      const s = touch(key);
      s.readsSinceSave = 0;
      s.lastSaveAt = now;
    },
    shouldNudge(key: string, now = clock(), opts: { staleStatusDays?: number } = {}): boolean {
      const s = entries.get(key);
      if (s && s.lastNudgeAt !== null && now - s.lastNudgeAt < NUDGE_COOLDOWN_MS) return false;
      const enoughReads = (s?.readsSinceSave ?? 0) >= READS_BEFORE_NUDGE;
      const staleStatus = opts.staleStatusDays !== undefined && opts.staleStatusDays > STALE_STATUS_DAYS;
      if (!enoughReads && !staleStatus) return false;
      touch(key).lastNudgeAt = now;
      return true;
    },
    get(key: string): CallerNudgeState | undefined {
      const s = entries.get(key);
      return s ? { ...s } : undefined;
    },
    get size(): number {
      return entries.size;
    },
  };
}

/** Per-service trackers: production has one MemoryService, and each test's new service starts fresh. */
const perService = new WeakMap<object, SaveNudgeTracker>();

export function saveNudgeStateFor(service: object): SaveNudgeTracker {
  let tracker = perService.get(service);
  if (!tracker) {
    tracker = createSaveNudgeState();
    perService.set(service, tracker);
  }
  return tracker;
}
