/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A person the tenant file lists in several roles holds them all. Their account keeps one head role in `role`, the only one an
 * older head reads (so it gives them less, never more), and the others in `extraRoles`. The head's answer is the sum over them.
 * `extraRoles` is read from the account, never from what a caller passes, and only beside the role the account holds now. Its only
 * writers are the admin routes the role sync calls; any other write that changes the role drops it, and none sets it.
 */
import type { Query, Schema } from 'mongoose';

export interface RoleAccount {
  role?: string | null;
  extraRoles?: readonly string[] | null;
}

/** Every head role held by whoever is taken to hold `role`, that one first: the account's extra ones count only beside it. */
export function rolesHeld(role: string | null | undefined, account?: RoleAccount | null): string[] {
  if (!role) {
    return [];
  }
  if (account?.role !== role || !account.extraRoles?.length) {
    return [role];
  }
  return [...new Set([role, ...account.extraRoles.filter(Boolean)])];
}

/** The query option of the one write that sets `extraRoles`. */
export const EXTRA_ROLES_WRITER = 'extraRolesWriter';

type Update = Record<string, unknown> & {
  $set?: Record<string, unknown>;
  $setOnInsert?: Record<string, unknown>;
  $push?: Record<string, unknown>;
  $addToSet?: Record<string, unknown>;
  $unset?: Record<string, unknown>;
};

/**
 * Keeps `extraRoles` to its writers, on every write of an account: a new one has none, an update never adds to it, and one that
 * changes the role takes it away, so a role taken from someone is never left to them through a second one.
 */
export function guardExtraRoles(schema: Schema): void {
  schema.pre('save', function () {
    if (this.isNew) {
      this.set('extraRoles', undefined);
    } else if (this.isModified('role') || this.isModified('extraRoles')) {
      this.set('extraRoles', undefined);
    }
  });

  schema.pre(
    ['updateOne', 'updateMany', 'findOneAndUpdate'],
    async function (this: Query<unknown, unknown>) {
      if (this.getOptions()[EXTRA_ROLES_WRITER]) {
        return;
      }
      const update = this.getUpdate() as Update | null;
      if (update == null || Array.isArray(update)) {
        return;
      }
      for (const fields of [
        update,
        update.$set,
        update.$setOnInsert,
        update.$push,
        update.$addToSet,
      ]) {
        delete fields?.extraRoles;
      }
      const role = update.$set?.role ?? update.role;
      if (role === undefined) {
        return;
      }
      const moved = await this.model
        .exists({ $and: [this.getFilter(), { role: { $ne: role } }] })
        .session(this.getOptions().session ?? null);
      if (moved) {
        this.setUpdate({ ...update, $unset: { ...update.$unset, extraRoles: '' } });
      }
    },
  );
}
