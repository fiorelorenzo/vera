/**
 * TENANT-ONLY (LOR-1704): a memo of a pure derivation, keyed by everything the derivation reads. An entry can therefore never be
 * stale: an input that changes is another key. Bounded by the characters it holds, the least recently used entry goes first.
 */
export function createBoundedMemo<V>(maxChars: number): {
  get: (key: string, derive: () => V, sizeOf?: (value: V) => number) => V;
} {
  const entries = new Map<string, { value: V; size: number }>();
  let held = 0;
  return {
    get(key, derive, sizeOf) {
      const hit = entries.get(key);
      if (hit != null) {
        entries.delete(key);
        entries.set(key, hit);
        return hit.value;
      }
      const value = derive();
      const size = key.length + (sizeOf?.(value) ?? 0);
      if (size > maxChars) {
        return value;
      }
      entries.set(key, { value, size });
      held += size;
      for (const [oldest, entry] of entries) {
        if (held <= maxChars) {
          break;
        }
        entries.delete(oldest);
        held -= entry.size;
      }
      return value;
    },
  };
}
