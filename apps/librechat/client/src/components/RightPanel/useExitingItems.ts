/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * Lets a list play an exit: an item that left `items` stays in the returned list, flagged `leaving`, for `ms`, in the
 * place it had, so its row can collapse and fade instead of vanishing. With `ms` 0 (a reduced-motion preference) an item
 * is simply gone. Items present on the first render are never "entering": the caller animates what mounts after that.
 */
import { useEffect, useRef, useState } from 'react';

export interface ListedItem<T> {
  item: T;
  key: string;
  leaving: boolean;
}

export default function useExitingItems<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  ms: number,
): Array<ListedItem<T>> {
  const previous = useRef<readonly T[]>(items);
  const ghosts = useRef(new Map<string, { item: T; index: number }>());
  const [, rerender] = useState(0);

  const current = new Set(items.map(keyOf));
  if (ms > 0) {
    previous.current.forEach((item, index) => {
      const key = keyOf(item);
      if (!current.has(key) && !ghosts.current.has(key)) {
        ghosts.current.set(key, { item, index });
      }
    });
  }
  for (const key of [...ghosts.current.keys()]) {
    if (current.has(key)) {
      ghosts.current.delete(key);
    }
  }
  previous.current = items;

  const ghostKeys = [...ghosts.current.keys()].join('|');
  useEffect(() => {
    if (ghostKeys === '') {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      ghosts.current.clear();
      rerender((n) => n + 1);
    }, ms);
    return () => window.clearTimeout(timer);
  }, [ghostKeys, ms]);

  const listed: Array<ListedItem<T>> = items.map((item) => ({
    item,
    key: keyOf(item),
    leaving: false,
  }));
  [...ghosts.current.entries()]
    .sort((a, b) => a[1].index - b[1].index)
    .forEach(([key, { item, index }]) => {
      listed.splice(Math.min(index, listed.length), 0, { item, key, leaving: true });
    });
  return listed;
}
