/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A person's other head roles (data-schemas `tenant/rolesHeld.ts`), for the admin API: the role sync reads who holds any and
 * sets them. With the role members' routes they are the only writers of who holds what. `ADMIN` is never an extra role (the
 * checks that ask for the administrators read `role` alone, which the sync makes `ADMIN` for them), nor is `GUEST`.
 */
import { SystemRoles } from 'librechat-data-provider';
import { logger, isValidObjectIdString } from '@librechat/data-schemas';
import type { IRole, IUser } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import { getActivePartition } from '~/admin/partition';

export interface ExtraRolesDeps {
  findUser: (filter: { _id: string }) => Promise<IUser | null>;
  getRoleByName: (roleName: string) => Promise<IRole | null>;
  findExtraRoleHolders: () => Promise<IUser[]>;
  setExtraRoles: (userId: string, roleNames: string[]) => Promise<void>;
}

const NEVER_EXTRA = new Set<string>([SystemRoles.ADMIN, SystemRoles.GUEST]);

export interface ExtraRolesHandlers {
  list: (req: ServerRequest, res: Response) => Promise<Response>;
  set: (req: ServerRequest, res: Response) => Promise<Response>;
}

export function createExtraRolesHandlers({
  findUser,
  getRoleByName,
  findExtraRoleHolders,
  setExtraRoles,
}: ExtraRolesDeps): ExtraRolesHandlers {
  async function list(_req: ServerRequest, res: Response) {
    try {
      const holders = await findExtraRoleHolders();
      return res.status(200).json({
        users: holders.map((user) => ({
          userId: String(user._id),
          email: user.email,
          role: user.role,
          extraRoles: user.extraRoles ?? [],
        })),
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
        return res.status(403).json({ error: 'ADMIN and GUEST are never an extra role' });
      }
      const user = await findUser({ _id: userId });
      if (!user || (user.tenantId || undefined) !== getActivePartition()) {
        return res.status(404).json({ error: 'User not found' });
      }
      if (user.role === SystemRoles.GUEST) {
        return res.status(403).json({ error: 'A guest holds no other role' });
      }
      const found = await Promise.all(names.map((name) => getRoleByName(name)));
      const missing = names.find((_name, index) => !found[index]);
      if (missing !== undefined) {
        return res.status(404).json({ error: `Role not found: ${missing}` });
      }
      await setExtraRoles(
        userId,
        names.filter((name) => name !== user.role),
      );
      logger.info(`[admin/extra-roles] ${userId}: ${names.join(', ') || 'none'}`);
      return res.status(200).json({ success: true });
    } catch (error) {
      logger.error('[admin/extra-roles] set failed', error);
      return res.status(500).json({ error: 'Failed to set extra roles' });
    }
  }

  return { list, set };
}
