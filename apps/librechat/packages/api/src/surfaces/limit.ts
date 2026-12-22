/**
 * How many pictures one person has the head fetch: a few at a time, the rest waiting their turn, and so many a minute. A page of
 * slides asks for all of them at once, so a burst waits instead of failing.
 */
export interface PersonLimitOptions {
  concurrent?: number;
  waiting?: number;
  perMinute?: number;
  now?: () => number;
}

interface Person {
  running: number;
  queue: Array<() => void>;
  starts: number[];
}

/** Resolves to the function that gives the place back, or null when this person asked for too much. */
export function createPersonLimit({
  concurrent = 4,
  waiting = 32,
  perMinute = 120,
  now = Date.now,
}: PersonLimitOptions = {}): (userId: string) => Promise<(() => void) | null> {
  const people = new Map<string, Person>();
  return async (userId) => {
    const person = people.get(userId) ?? { running: 0, queue: [], starts: [] };
    people.set(userId, person);
    const since = now() - 60_000;
    person.starts = person.starts.filter((at) => at > since);
    if (person.starts.length >= perMinute || person.queue.length >= waiting) {
      return null;
    }
    person.starts.push(now());
    if (person.running >= concurrent) {
      await new Promise<void>((resolve) => person.queue.push(resolve));
    } else {
      person.running += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      /** The place passes to the next one waiting, so the count stays. */
      const next = person.queue.shift();
      if (next != null) {
        next();
        return;
      }
      person.running -= 1;
    };
  };
}
