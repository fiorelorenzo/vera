/**
 * What was changed in a panel and not saved yet, kept as changes and never as a copy of the list. What is shown and what is
 * sent both come from these applied to what the server holds now: a list read again keeps every edit, and a save neither gives
 * back what was taken away elsewhere nor takes away what was given there.
 */
export type PeopleChanges<T> = {
  added: T[];
  /** Keys taken off here. */
  removed: string[];
  /** A level, or another field, changed here, by key. */
  changed: Record<string, Partial<T>>;
};

export const NO_PEOPLE_CHANGES: PeopleChanges<never> = { added: [], removed: [], changed: {} };

export function applyPeopleChanges<T>(
  held: T[],
  { added, removed, changed }: PeopleChanges<T>,
  keyOf: (person: T) => string,
): T[] {
  const gone = new Set(removed);
  const heldKeys = new Set(held.map(keyOf));
  return [
    ...held.filter((person) => !gone.has(keyOf(person))),
    ...added.filter((person) => !heldKeys.has(keyOf(person))),
  ].map((person) => {
    const change = changed[keyOf(person)];
    return change ? { ...person, ...change } : person;
  });
}

/** Adds the picked who are not in the list; one taken off here and picked again is simply no longer taken off. */
export function addPeople<T>(
  changes: PeopleChanges<T>,
  held: T[],
  picked: T[],
  keyOf: (person: T) => string,
): PeopleChanges<T> {
  const listed = new Set(applyPeopleChanges(held, changes, keyOf).map(keyOf));
  const fresh = [...new Map(picked.map((person) => [keyOf(person), person])).values()].filter(
    (person) => !listed.has(keyOf(person)),
  );
  if (fresh.length === 0) {
    return changes;
  }
  const keys = new Set(fresh.map(keyOf));
  const heldKeys = new Set(held.map(keyOf));
  return {
    ...changes,
    removed: changes.removed.filter((key) => !keys.has(key)),
    added: [...changes.added, ...fresh.filter((person) => !heldKeys.has(keyOf(person)))],
  };
}

export function removePerson<T>(
  { added, removed, changed }: PeopleChanges<T>,
  held: T[],
  key: string,
  keyOf: (person: T) => string,
): PeopleChanges<T> {
  const { [key]: _dropped, ...others } = changed;
  const isHeld = held.some((person) => keyOf(person) === key);
  return {
    added: added.filter((person) => keyOf(person) !== key),
    removed: isHeld && !removed.includes(key) ? [...removed, key] : removed,
    changed: others,
  };
}

export function changePerson<T>(
  changes: PeopleChanges<T>,
  key: string,
  values: Partial<T>,
): PeopleChanges<T> {
  return {
    ...changes,
    changed: { ...changes.changed, [key]: { ...changes.changed[key], ...values } },
  };
}

/** What is left to save once `sent` was: the edits made while it was being written, and none of what it held. */
export function changesSince<T, D extends { people: PeopleChanges<T> }>(now: D, sent: D): D {
  const choices = Object.entries(now).filter(
    ([name, value]) => name !== 'people' && value !== sent[name as keyof D],
  );
  const { added, removed, changed } = now.people;
  return {
    ...Object.fromEntries(choices),
    people: {
      added: added.filter((person) => !sent.people.added.includes(person)),
      removed: removed.filter((key) => !sent.people.removed.includes(key)),
      changed: Object.fromEntries(
        Object.entries(changed).filter(([key, values]) => values !== sent.people.changed[key]),
      ),
    },
  } as D;
}
