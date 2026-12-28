/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A person the tenant file lists in several roles holds them all. Their account keeps one head role in `role`, the only one an
 * older head reads (so it gives them less, never more), and the others in `extraRoles`, with the role they were written beside in
 * `extraRolesFor`. The head's answer is the sum over them. They are read from the account, never from what a caller passes, and
 * count only while the account holds that very role: a role changed by any path, an older head's included, leaves them aside. A
 * guest or a person account holds no other role whatever is stored. Their only writers are the admin routes the role sync calls; every other write
 * through the model drops what it would add to them.
 */
import { isOutsiderRole } from 'librechat-data-provider';
import type { Query, Schema } from 'mongoose';

export interface RoleAccount {
  role?: string | null;
  extraRoles?: readonly string[] | null;
  extraRolesFor?: string | null;
}

/** The fields of an account that say which roles it holds beside `role`: what a read of them selects. */
export const EXTRA_ROLE_FIELDS = 'role extraRoles extraRolesFor';

/** Every head role held by whoever is taken to hold `role`, that one first: the account's extra ones count only beside it. */
export function rolesHeld(role: string | null | undefined, account?: RoleAccount | null): string[] {
  if (!role) {
    return [];
  }
  if (
    isOutsiderRole(role) ||
    account?.role !== role ||
    account.extraRolesFor !== role ||
    !account.extraRoles?.length
  ) {
    return [role];
  }
  return [...new Set([role, ...account.extraRoles.filter(Boolean)])];
}

/** The query option of the one write that sets `extraRoles`. */
export const EXTRA_ROLES_WRITER = 'extraRolesWriter';

/** `extraRoles`, `extraRolesFor` and any path inside them. */
const isExtra = (path: string) => /^extraRoles(For)?(\.|$)/.test(path);
/** The operators that only take away. */
const REMOVES: Record<string, true> = { $unset: true, $pull: true, $pullAll: true, $pop: true };

type Fields = Record<string, unknown>;

/** Takes out of a document or an update whatever would add to the extra roles. */
function strip(update: Fields): void {
  for (const [key, value] of Object.entries(update)) {
    if (!key.startsWith('$')) {
      if (isExtra(key)) {
        delete update[key];
      }
    } else if (!REMOVES[key] && value != null && typeof value === 'object') {
      const fields = value as Fields;
      for (const [path, target] of Object.entries(fields)) {
        if (isExtra(path) || (key === '$rename' && isExtra(String(target)))) {
          delete fields[path];
        }
      }
    }
  }
}

/** A pipeline cannot be taken apart, so one that names the extra roles at all is refused. */
function refusePipeline(update: unknown): void {
  if (JSON.stringify(update)?.includes('extraRoles')) {
    throw new Error('extraRoles is written by the role sync alone');
  }
}

function guardUpdate(update: unknown): void {
  if (Array.isArray(update)) {
    refusePipeline(update);
  } else if (update != null) {
    strip(update as Fields);
  }
}

type BulkOperation = {
  insertOne?: { document?: Fields };
  replaceOne?: { replacement?: Fields };
  updateOne?: { update?: unknown };
  updateMany?: { update?: unknown };
};

/** Mongoose runs a `bulkWrite` middleware with the operations, which its types do not name. */
interface BulkWriteHooks {
  pre: (
    name: 'bulkWrite',
    hook: (next: (error?: Error) => void, operations: BulkOperation[]) => void,
  ) => void;
}

/**
 * Keeps the extra roles to their writer, on every write of an account through the model: a new one has none, an update, a
 * replacement or a bulk write never adds to them, and one that changes the role takes them away.
 */
export function guardExtraRoles(schema: Schema): void {
  schema.pre('save', function () {
    if (
      this.isNew ||
      this.isModified('role') ||
      this.isModified('extraRoles') ||
      this.isModified('extraRolesFor')
    ) {
      this.set('extraRoles', undefined);
      this.set('extraRolesFor', undefined);
    }
  });

  schema.pre('insertMany', function (next, documents) {
    for (const document of Array.isArray(documents) ? documents : [documents]) {
      delete document?.extraRoles;
      delete document?.extraRolesFor;
    }
    next();
  });

  schema.pre(['replaceOne', 'findOneAndReplace'], function (this: Query<unknown, unknown>) {
    strip((this.getUpdate() ?? {}) as Fields);
  });

  (schema as unknown as BulkWriteHooks).pre('bulkWrite', function (next, operations) {
    try {
      for (const { insertOne, replaceOne, updateOne, updateMany } of operations) {
        guardUpdate(insertOne?.document);
        guardUpdate(replaceOne?.replacement);
        guardUpdate(updateOne?.update);
        guardUpdate(updateMany?.update);
      }
      next();
    } catch (error) {
      next(error as Error);
    }
  });

  schema.pre(
    ['updateOne', 'updateMany', 'findOneAndUpdate'],
    async function (this: Query<unknown, unknown>) {
      if (this.getOptions()[EXTRA_ROLES_WRITER]) {
        return;
      }
      const update = this.getUpdate();
      guardUpdate(update);
      if (update == null || Array.isArray(update)) {
        return;
      }
      const fields = update as Fields & { $set?: Fields; $unset?: Fields };
      const role = fields.$set?.role ?? fields.role;
      if (role === undefined) {
        return;
      }
      const moved = await this.model
        .exists({ $and: [this.getFilter(), { role: { $ne: role } }] })
        .session(this.getOptions().session ?? null);
      if (moved) {
        this.setUpdate({
          ...fields,
          $unset: { ...fields.$unset, extraRoles: '', extraRolesFor: '' },
        });
      }
    },
  );
}
