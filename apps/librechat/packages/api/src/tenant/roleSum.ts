/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The role document of a person who holds several head roles (data-schemas `tenant/rolesHeld.ts`): each permission is on where
 * any of their roles has it on. The account's extra roles are read here, never taken from the user object a caller passes, so a
 * caller that builds one (a scheduled run, a channel turn) sums the same. A person with one role gets exactly its document.
 * The read is here, not an injected method, so the callers that build their own role reader need nothing wired.
 */
import mongoose from 'mongoose';
import { rolesHeld, EXTRA_ROLE_FIELDS } from '@librechat/data-schemas';
import type { IRole, IUser } from '@librechat/data-schemas';

/** Whoever a permission is asked for: the account's id and the one head role it is taken to hold. */
export interface RoleHolder {
  id?: string;
  _id?: unknown;
  role?: string | null;
}

/** One read of an account for the length of a request. */
const requestReads = new WeakMap<object, Map<string, Promise<string[]>>>();

/** Whether an account could hold a second role to read: the tenant layer is on and there is a database to read it from. */
function readable(id: string): boolean {
  const User = mongoose.models.User as mongoose.Model<IUser> | undefined;
  return (
    Boolean(process.env.TENANT_ACCESS) && User?.db.readyState === 1 && /^[a-f\d]{24}$/i.test(id)
  );
}

async function readRoles(role: string, id: string): Promise<string[]> {
  if (!readable(id)) {
    return [role];
  }
  const User = mongoose.models.User as mongoose.Model<IUser>;
  const account = await User.findById(id).select(EXTRA_ROLE_FIELDS).lean<IUser>();
  return rolesHeld(role, account);
}

/** Every head role `user` holds, their one role first. */
export async function rolesOfUser(
  user: RoleHolder | null | undefined,
  request?: object,
): Promise<string[]> {
  const role = user?.role;
  if (!role) {
    return [];
  }
  const id = String(user.id ?? user._id ?? '');
  if (!request) {
    return readRoles(role, id);
  }
  let reads = requestReads.get(request);
  if (!reads) {
    reads = new Map();
    requestReads.set(request, reads);
  }
  const key = `${id}:${role}`;
  let read = reads.get(key);
  if (!read) {
    read = readRoles(role, id);
    reads.set(key, read);
    read.catch(() => reads.delete(key));
  }
  return read;
}

type Permissions = Record<string, Record<string, boolean | undefined> | undefined>;

/**
 * The role document `user` is answered by: `getRole` read once for each role they hold, the permissions added up under the
 * first role's name.
 */
export function roleDocumentOf<R extends { permissions?: IRole['permissions'] }>(
  user: RoleHolder | null | undefined,
  getRole: (roleName: string) => Promise<R | null | undefined>,
  request?: object,
): Promise<R | null> {
  const role = user?.role;
  if (!role) {
    return Promise.resolve(null);
  }
  /* With nothing to read besides, the role is asked for at once, as the caller would ask for it itself. */
  if (!readable(String(user.id ?? user._id ?? ''))) {
    return Promise.resolve(getRole(role)).then((document) => document ?? null);
  }
  return sumOf(rolesOfUser(user, request), getRole);
}

async function sumOf<R extends { permissions?: IRole['permissions'] }>(
  held: Promise<string[]>,
  getRole: (roleName: string) => Promise<R | null | undefined>,
): Promise<R | null> {
  const names = await held;
  if (names.length === 1) {
    return (await getRole(names[0])) ?? null;
  }
  const documents = (await Promise.all(names.map((name) => getRole(name)))).filter(
    (document): document is Awaited<R> => document != null,
  );
  if (documents.length === 0) {
    return null;
  }
  const sum: Permissions = {};
  for (const { permissions } of documents) {
    for (const [type, bits] of Object.entries((permissions ?? {}) as Permissions)) {
      const added = (sum[type] ??= {});
      for (const [bit, on] of Object.entries(bits ?? {})) {
        added[bit] = added[bit] === true || on === true;
      }
    }
  }
  return { ...documents[0], name: names[0], permissions: sum as IRole['permissions'] };
}
