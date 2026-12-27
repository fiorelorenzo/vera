/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The role document of a person who holds several head roles (data-schemas `tenant/rolesHeld.ts`): each permission is on where
 * any of their roles has it on. The account's extra roles are read here, never taken from the user object a caller passes, so a
 * caller that builds one (a scheduled run, a channel turn) sums the same. A person with one role gets exactly its document.
 * The read is here, not an injected method, so the callers that build their own role reader need nothing wired.
 */
import mongoose from 'mongoose';
import { rolesHeld } from '@librechat/data-schemas';
import type { IRole, IUser } from '@librechat/data-schemas';

/** Whoever a permission is asked for: the account's id and the one head role it is taken to hold. */
export interface RoleHolder {
  id?: string;
  _id?: unknown;
  role?: string | null;
}

/** One read of an account for the length of a request. */
const requestReads = new WeakMap<object, Map<string, Promise<string[]>>>();

async function readRoles(role: string, id: string): Promise<string[]> {
  const User = mongoose.models.User as mongoose.Model<IUser> | undefined;
  /* Without the tenant layer, or without a database (a caller that stands in for one), there is only the role it names. */
  if (
    !process.env.TENANT_ACCESS ||
    !User ||
    User.db.readyState !== 1 ||
    !/^[a-f\d]{24}$/i.test(id)
  ) {
    return [role];
  }
  const account = await User.findById(id).select('role extraRoles').lean<IUser>();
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
export async function roleDocumentOf<R extends { permissions?: IRole['permissions'] }>(
  user: RoleHolder | null | undefined,
  getRole: (roleName: string) => Promise<R | null | undefined>,
  request?: object,
): Promise<R | null> {
  const names = await rolesOfUser(user, request);
  if (names.length === 0) {
    return null;
  }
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
      const held = (sum[type] ??= {});
      for (const [bit, on] of Object.entries(bits ?? {})) {
        held[bit] = held[bit] === true || on === true;
      }
    }
  }
  return { ...documents[0], name: names[0], permissions: sum as IRole['permissions'] };
}
