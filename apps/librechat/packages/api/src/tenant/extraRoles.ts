/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A person's other head roles (data-schemas `tenant/rolesHeld.ts`), for the admin API: the role sync reads who holds any and
 * sets them, and the role members' routes take one away. They are the only writers. `ADMIN` is never an extra role (the checks
 * that ask for the administrators read `role` alone, which the sync makes `ADMIN` for them), nor are `GUEST` and `PERSON`. Nobody changes
 * their own, and every change is written in the audit log with who made it.
 */
import { SystemRoles, isOutsiderRole } from 'librechat-data-provider';
import { logger, isValidObjectIdString, rolesHeld } from '@librechat/data-schemas';
import type { IRole, IUser } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { RecordAuditEntry } from '~/admin/audit';
import type { ServerRequest } from '~/types/http';
import { createAdminAuditEmitter, getAuditActor } from '~/admin/audit';
import { getActivePartition } from '~/admin/partition';

export interface ExtraRolesDeps {
  findUser: (filter: { _id: string }) => Promise<IUser | null>;
  getRoleByName: (roleName: string) => Promise<IRole | null>;
  findExtraRoleHolders: () => Promise<IUser[]>;
  setExtraRoles: (userId: string, roleNames: string[], beside: string) => Promise<void>;
  recordAuditEntry?: RecordAuditEntry;
  auditFailClosed?: boolean;
}

const NEVER_EXTRA = new Set<string>([SystemRoles.ADMIN, SystemRoles.GUEST, SystemRoles.PERSON]);

/** Writes the extra roles of `user` and one audit entry for each role given or taken. */
async function changeExtraRoles(
  req: ServerRequest,
  user: IUser,
  names: string[],
  {
    setExtraRoles,
    recordAuditEntry,
    auditFailClosed,
  }: Pick<ExtraRolesDeps, 'setExtraRoles' | 'recordAuditEntry' | 'auditFailClosed'>,
): Promise<void> {
  const userId = String(user._id);
  const before = rolesHeld(user.role, user).slice(1);
  await setExtraRoles(userId, names, user.role ?? '');
  const emit = createAdminAuditEmitter({
    recordAuditEntry,
    failClosed: auditFailClosed,
    logPrefix: '[admin/extra-roles]',
  });
  const changes = [
    ...names
      .filter((name) => !before.includes(name))
      .map((name) => ['role.member_added', name] as const),
    ...before
      .filter((name) => !names.includes(name))
      .map((name) => ['role.member_removed', name] as const),
  ];
  for (const [action, name] of changes) {
    await emit(req, {
      action,
      severity: 'warning',
      target: { type: 'role', id: name, name },
      metadata: { userId, beside: true },
    });
  }
}

/**
 * The members' route of `name` asked to remove someone who holds it beside their own role: takes it from there. False when
 * they do not hold it so, which leaves the route's own answer.
 */
export async function takeExtraRole(
  req: ServerRequest,
  res: Response,
  user: IUser,
  name: string,
  deps: Pick<ExtraRolesDeps, 'setExtraRoles' | 'recordAuditEntry' | 'auditFailClosed'>,
): Promise<boolean> {
  const held = rolesHeld(user.role, user).slice(1);
  if (!held.includes(name)) {
    return false;
  }
  if (getAuditActor(req)?.id === String(user._id)) {
    res.status(403).json({ error: 'Nobody changes their own extra roles' });
    return true;
  }
  await changeExtraRoles(
    req,
    user,
    held.filter((each) => each !== name),
    deps,
  );
  res.status(200).json({ success: true });
  return true;
}

export interface ExtraRolesHandlers {
  list: (req: ServerRequest, res: Response) => Promise<Response>;
  set: (req: ServerRequest, res: Response) => Promise<Response>;
}

export function createExtraRolesHandlers(deps: ExtraRolesDeps): ExtraRolesHandlers {
  const { findUser, getRoleByName, findExtraRoleHolders } = deps;
  async function list(_req: ServerRequest, res: Response) {
    try {
      const holders = await findExtraRoleHolders();
      return res.status(200).json({
        users: holders.map((user) => {
          const extraRoles = rolesHeld(user.role, user).slice(1);
          return {
            userId: String(user._id),
            email: user.email,
            role: user.role,
            extraRoles,
            /* What is stored counts for nothing: it was written beside another role. */
            stale: extraRoles.length === 0,
          };
        }),
      });
    } catch (error) {
      logger.error('[admin/extra-roles] list failed', error);
      return res.status(500).json({ error: 'Failed to list extra roles' });
    }
  }

  async function set(req: ServerRequest, res: Response) {
    try {
      const { userId } = req.params as { userId: string };
      const { roles } = req.body as { roles?: unknown };
      if (!isValidObjectIdString(userId)) {
        return res.status(400).json({ error: 'Invalid user ID format' });
      }
      if (
        !Array.isArray(roles) ||
        roles.length > 100 ||
        !roles.every((name): name is string => typeof name === 'string' && name !== '')
      ) {
        return res.status(400).json({ error: 'roles is a list of role names' });
      }
      const names = [...new Set<string>(roles)];
      if (names.some((name) => NEVER_EXTRA.has(name))) {
        return res.status(403).json({ error: 'ADMIN, GUEST and PERSON are never an extra role' });
      }
      const user = await findUser({ _id: userId });
      if (!user || (user.tenantId || undefined) !== getActivePartition()) {
        return res.status(404).json({ error: 'User not found' });
      }
      /* The account's own id: the one of the address may be written in another case. */
      if (getAuditActor(req)?.id === String(user._id)) {
        return res.status(403).json({ error: 'Nobody changes their own extra roles' });
      }
      if (isOutsiderRole(user.role)) {
        return res.status(403).json({ error: 'A guest or a person account holds no other role' });
      }
      const found = await Promise.all(names.map((name) => getRoleByName(name)));
      const missing = names.find((_name, index) => !found[index]);
      if (missing !== undefined) {
        return res.status(404).json({ error: `Role not found: ${missing}` });
      }
      await changeExtraRoles(
        req,
        user,
        names.filter((name) => name !== user.role),
        deps,
      );
      return res.status(200).json({ success: true });
    } catch (error) {
      logger.error('[admin/extra-roles] set failed', error);
      return res.status(500).json({ error: 'Failed to set extra roles' });
    }
  }

  return { list, set };
}
