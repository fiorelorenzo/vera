/**
 * TENANT-ONLY. Whether a query or a record names its owner, as pure rules over plain objects. Which collections have a person
 * for an owner, and by which field, is `config/record-owners.js`.
 */
import { PERSON, SHARED, TEAM } from '../../../../config/record-owners';
import type { OwnedCollection } from '../../../../config/record-owners';

/** `unnamed`: no person is named. `another`: a person other than the one of the request is. */
export type OwnerGap = 'unnamed' | 'another';

/** The owner's value of these is an account id, so it can be compared with the person of the request. */
const ACCOUNT_ID = new Set(['objectId', 'string']);

const owned = new Map<string, OwnedCollection>([
  ...Object.entries({ ...PERSON, ...SHARED }).filter(([, entry]) => entry.holds !== 'encrypted'),
  /* A group or a role has no owner field. */
  ...Object.entries(TEAM).filter(
    (one): one is [string, OwnedCollection] => typeof one[1] !== 'string',
  ),
]);

/** A lookup that never names its owner, on purpose: said here, so that it is no report. */
export interface OwnerException {
  /** The collection. */
  readonly of: string;
  readonly reason: string;
  /** Only the calls made from this file, or through it. */
  readonly from?: string;
}

export const OWNER_EXCEPTIONS: readonly OwnerException[] = [
  { of: 'verasessions', reason: 'the account is inside the encrypted session' },
  { of: 'agent_checkpoint_stores', reason: 'never looked up by its owner' },
  { of: 'agent_checkpoint_deletions', reason: 'never looked up by its owner' },
  { of: 'agent_paused_jobs', reason: 'never looked up by its owner' },
  {
    of: 'aclentries',
    reason: 'the grant check itself: by resource and by who it opens to',
  },
];

/**
 * The owner of a person's, a shared or a team's collection; undefined for every other one, and where no field can name an
 * owner.
 */
export function ownerOf(collection: string): OwnedCollection | undefined {
  return owned.get(collection);
}

type Plain = Record<string, unknown>;

function isValue(value: unknown): boolean {
  if (value == null || value === '') {
    return false;
  }
  if (typeof value !== 'object') {
    return true;
  }
  /* An ObjectId, or a document handed in as its id. */
  return 'toHexString' in value || '_id' in value;
}

/** The owners a condition on the field restricts to; undefined when it restricts to none (`$ne`, `$exists`, `null`). */
function valuesOf(condition: unknown): unknown[] | undefined {
  if (isValue(condition)) {
    return [condition];
  }
  if (condition == null || typeof condition !== 'object') {
    return undefined;
  }
  const { $eq, $in } = condition as { $eq?: unknown; $in?: unknown };
  if (isValue($eq)) {
    return [$eq];
  }
  return Array.isArray($in) && $in.every(isValue) ? $in : undefined;
}

/** The owners a filter restricts to: a condition of its own or of any `$and` branch, or one in every `$or` branch. */
export function filterOwners(filter: unknown, field: string): unknown[] | undefined {
  if (filter == null || typeof filter !== 'object') {
    return undefined;
  }
  const { [field]: condition, $and, $or } = filter as Plain;
  const own = valuesOf(condition);
  if (own) {
    return own;
  }
  if (Array.isArray($and)) {
    for (const branch of $and) {
      const found = filterOwners(branch, field);
      if (found) {
        return found;
      }
    }
  }
  if (!Array.isArray($or) || $or.length === 0) {
    return undefined;
  }
  const all: unknown[] = [];
  for (const branch of $or) {
    const found = filterOwners(branch, field);
    if (!found) {
      return undefined;
    }
    all.push(...found);
  }
  return all;
}

function idOf(value: unknown): string {
  const id = (value as { _id?: unknown })._id;
  return String(id ?? value);
}

/** What is missing from the owners named, for the person of the request, if there is one. */
export function ownerGap(
  owner: OwnedCollection,
  named: readonly unknown[] | undefined,
  person: string | undefined,
): OwnerGap | undefined {
  if (!named) {
    return 'unnamed';
  }
  if (!person || !ACCOUNT_ID.has(owner.holds)) {
    return undefined;
  }
  return named.every((value) => idOf(value) === person) ? undefined : 'another';
}

/**
 * What is missing from a query or a record, `named` answering what it names by a field. A team's row is also the person's it
 * is about. Which teams the person is in is not known here, so another team's id is not told apart.
 */
export function gapOf(
  owner: OwnedCollection,
  named: (field: string) => readonly unknown[] | undefined,
  person: string | undefined,
): OwnerGap | undefined {
  const gap = ownerGap(owner, named(owner.field), person);
  return gap && owner.member
    ? ownerGap({ ...owner, holds: 'objectId' }, named(owner.member), person)
    : gap;
}

/** The owner a record holds, as `ownerGap` takes it. */
export function documentOwners(value: unknown): unknown[] | undefined {
  return isValue(value) ? [value] : undefined;
}
