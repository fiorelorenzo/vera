import { useCallback, useEffect, useState } from 'react';

/** The moment a person last marked the changes feed as seen, kept in this browser (the feed itself is the library's history). */
const key = (userId: string) => `skills-changes-seen:${userId}`;

function read(userId: string): string | null {
  try {
    return window.localStorage.getItem(key(userId));
  } catch {
    return null;
  }
}

/** `[seenAt, markSeen]`: everything up to now is seen after `markSeen`. A person who never marked has seen nothing. */
export function useChangesSeen(userId: string): [string | null, () => void] {
  const [seenAt, setSeenAt] = useState<string | null>(() => read(userId));
  useEffect(() => setSeenAt(read(userId)), [userId]);
  const markSeen = useCallback(() => {
    const now = new Date().toISOString();
    try {
      window.localStorage.setItem(key(userId), now);
    } catch {
      /* a browser that keeps nothing counts them again next time */
    }
    setSeenAt(now);
  }, [userId]);
  return [seenAt, markSeen];
}
