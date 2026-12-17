// Several reads at a time (never writes: those stay one after another, in the order of the plan).

/** How many HelloID reads a tool runs at once. */
export const READ_CONCURRENCY = 4;

/**
 * The results of fn over items, at most `limit` running at a time, in the order of items. The first
 * failure rejects (reads that already started finish on their own); fn should catch what it wants
 * to report per item.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}
