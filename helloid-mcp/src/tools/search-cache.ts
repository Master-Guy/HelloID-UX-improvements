// What helloid_search_configuration read last: kept shortly, so a repeated search does not read every
// export again. Cleared by every tool that changes something; a change made in the portal is seen
// after at most SEARCH_CACHE_MS.

export const SEARCH_CACHE_MS = 60_000;

type Entry = { at: number; docs: unknown };

let cache = new WeakMap<object, Map<string, Entry>>();

export function clearSearchCache(): void {
  cache = new WeakMap();
}

/** What read() gave for this owner (an environment's client) and key, when it is still recent; keep(docs) stores it. */
export async function cached<T>(owner: object, key: string, now: number, read: () => Promise<{ value: T; keep: boolean }>): Promise<T> {
  const entry = cache.get(owner)?.get(key);
  if (entry && now - entry.at < SEARCH_CACHE_MS) return entry.docs as T;
  // (what a change clears meanwhile is stored in the old map, so it is not kept)
  const mine = cache;
  const { value, keep } = await read();
  if (keep) {
    const map = mine.get(owner) ?? new Map<string, Entry>();
    mine.set(owner, map.set(key, { at: now, docs: value }));
  }
  return value;
}
