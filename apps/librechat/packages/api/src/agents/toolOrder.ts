/**
 * Product patch (LOR-1139): maps `items` with `fn`, running items that share a non-null key one
 * after another in array order (each waits for the previous one with that key to settle, success
 * or failure) and everything else concurrently. Results keep input order; a rejection propagates
 * like `Promise.all`.
 */
export async function mapOrderedByKey<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
  keyOf: (item: T) => string | null | undefined,
): Promise<R[]> {
  const tails = new Map<string, Promise<unknown>>();
  return Promise.all(
    items.map((item) => {
      const key = keyOf(item);
      if (key == null) {
        return fn(item);
      }
      const previous = tails.get(key);
      const run = previous ? previous.then(() => fn(item)) : fn(item);
      tails.set(
        key,
        run.catch(() => undefined),
      );
      return run;
    }),
  );
}
