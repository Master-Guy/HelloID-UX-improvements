// Big lists (the entitlements: tens of thousands of rows) kept in memory per environment, so a search
// does not read them all again. A list may be used until it is cache.maxAgeMinutes old (30 by default);
// a tool's `live` input reads it again and replaces it. The settings are those of the environment
// (environments.<name>.cache). A timer can read lists in the background:
// - cache.background: the oldest kept list is read again once it is older than half the maximum age;
// - cache.idleWarmup: after cache.idleSeconds without a tool call, the environment's list is read when
//   none is kept yet (see warmEntitlements).
// Without cache.autoLogin the timer never logs in: it only works while the environment has a session.
// A list stays as it is when a read fails.

import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';

export interface CacheSettings {
  enabled: boolean;
  maxAgeMinutes: number;
  background: boolean;
  idleWarmup: boolean;
  idleSeconds: number;
  autoLogin: boolean;
}

export interface Listed<T> {
  rows: T[];
  /** When the rows were read (ms). */
  at: number;
  source: 'cache' | 'live';
}

interface Entry {
  owner: object;
  at: number;
  rows: unknown[];
  /** The environment's settings (read when needed, so a reload of config.json applies). */
  settings: () => CacheSettings;
  /** Reads the list again for the background refresh; null: not now (no HelloID session). */
  refresh: () => Promise<unknown[] | null>;
  /** A read in progress, shared by calls that come meanwhile. */
  loading?: Promise<unknown[] | null>;
  /** The background refresh leaves the list alone until then (after a failure or without a session). */
  skipUntil?: number;
}

/** After a failed background read (or login) nothing is tried again for this long. */
export const RETRY_AFTER_FAILURE_MS = 5 * 60_000;
const RETRY_WITHOUT_SESSION_MS = 60_000;

let entries = new Map<string, Entry>();

// Tool calls running, and when the last one started or ended: the idle warm-up starts when none has for idleSeconds
let running = 0;
let lastActivity = 0;
export const callStarted = (now: number): void => {
  running++;
  lastActivity = now;
};
export const callEnded = (now: number): void => {
  running = Math.max(0, running - 1);
  lastActivity = now;
};
/** How long no tool call has run (0 while one runs). */
export const idleMs = (now: number): number => (running > 0 ? 0 : Math.max(0, now - lastActivity));

/** Whether a list is kept for key by owner (any age). */
export const hasList = (key: string, owner: object): boolean => {
  const entry = entries.get(key);
  return entry !== undefined && entry.owner === owner && (entry.at > 0 || entry.loading !== undefined);
};

export function clearListCache(): void {
  entries = new Map();
}

/** Drops the kept lists whose key ends with suffix ("|rules": the rules of every environment; after a change made through this server). */
export function dropLists(suffix: string): void {
  for (const key of [...entries.keys()]) if (key.endsWith(suffix)) entries.delete(key);
}

/** "3 minutes" / "45 seconds" for how old a list is. */
export function ageText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s} second${s === 1 ? '' : 's'}` : `${Math.round(s / 60)} minutes`;
}

/**
 * The list for key (an environment and a list name). owner is the environment's client: a list read
 * with another client (after a reload of config.json) is not used. live: read it again now.
 * prepare: for the background refresh only; false (or an error) leaves the list alone, e.g. without a session.
 */
export async function listOf<T>(
  settings: () => CacheSettings,
  key: string,
  owner: object,
  now: () => number,
  live: boolean,
  read: (signal?: AbortSignal) => Promise<T[]>,
  signal?: AbortSignal,
  prepare: () => Promise<boolean> = async () => true,
): Promise<Listed<T>> {
  const current = settings();
  if (!current.enabled) return { rows: await read(signal), at: now(), source: 'live' };
  const found = entries.get(key);
  const entry = found?.owner === owner ? found : undefined;
  if (entry && !live && now() - entry.at < current.maxAgeMinutes * 60_000) {
    return { rows: entry.rows as T[], at: entry.at, source: 'cache' };
  }
  // A read that is already running (even for a live call that comes right after it) is shared
  if (entry?.loading) {
    const rows = (await entry.loading) as T[] | null;
    if (rows) return { rows, at: entry.at, source: 'live' };
  }
  const mine = entries;
  const target: Entry = entry ?? { owner, at: 0, rows: [], settings, refresh: async () => null };
  target.settings = settings;
  target.refresh = async () => ((await prepare()) ? await read() : null);
  const loading = read(signal);
  target.loading = loading;
  mine.set(key, target);
  try {
    const rows = await loading;
    target.rows = rows;
    target.at = now();
    return { rows, at: target.at, source: 'live' };
  } catch (error) {
    // (an entry that never held a list is dropped)
    if (target.at === 0 && mine.get(key) === target) mine.delete(key);
    throw error;
  } finally {
    target.loading = undefined;
  }
}

/**
 * Reads the oldest kept list again, among the lists whose environment has cache.background and that are older
 * than half the maximum age (one list at a time). Returns the key refreshed, or null.
 */
export async function refreshOldest(now: () => number, logger?: Logger): Promise<string | null> {
  let oldestKey: string | null = null;
  let oldest: Entry | undefined;
  for (const [key, entry] of entries) {
    const settings = entry.settings();
    if (!settings.enabled || !settings.background) continue;
    if (entry.at === 0 || entry.loading || (entry.skipUntil ?? 0) > now()) continue;
    if (now() - entry.at < (settings.maxAgeMinutes * 60_000) / 2) continue;
    if (!oldest || entry.at < oldest.at) {
      oldest = entry;
      oldestKey = key;
    }
  }
  if (!oldest || oldestKey === null) return null;
  const target = oldest;
  const key = oldestKey;
  const loading = target.refresh();
  target.loading = loading;
  try {
    const rows = await loading;
    if (rows === null) {
      target.skipUntil = now() + RETRY_WITHOUT_SESSION_MS;
      return null;
    }
    // (only when a call has not replaced the list meanwhile)
    if (entries.get(key) === target) {
      target.rows = rows;
      target.at = now();
    }
    return key;
  } catch (error) {
    logger?.warn(`Background refresh of ${key} failed (the cached list is kept): ${errorMessage(error)}`);
    target.skipUntil = now() + RETRY_AFTER_FAILURE_MS;
    return null;
  } finally {
    target.loading = undefined;
  }
}

/**
 * Starts the timer. One piece of work per tick: refreshOldest, else warm() (the idle warm-up, which checks
 * the idle time and the settings of each environment itself and returns what it read, or null). Returns stop().
 */
export function startBackgroundRefresh(now: () => number, logger: Logger, warm?: () => Promise<string | null>, everyMs = 10_000): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    (async () => {
      const key = await refreshOldest(now, logger);
      if (key) return logger.info(`Background refresh: ${key} read again.`);
      const warmed = await warm?.();
      if (warmed) logger.info(`Idle warm-up: ${warmed} read.`);
    })()
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
