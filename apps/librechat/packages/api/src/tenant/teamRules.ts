/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What a team's roles let somebody do in it. The six permissions are a closed list; a team starts with three built-in roles and
 * may add its own, and change what the administrator and member roles may (never the owner's). Roles add: a person holding
 * several holds the union.
 */
import type { TeamRole } from '@librechat/data-schemas';

export const TEAM_PERMISSIONS = [
  'content.add',
  'content.take',
  'members',
  'roles',
  'settings',
  'close',
] as const;
export type TeamPermission = (typeof TEAM_PERMISSIONS)[number];

const BUILT_IN: Record<'owner' | 'administrator' | 'member', readonly TeamPermission[]> = {
  owner: TEAM_PERMISSIONS,
  administrator: TEAM_PERMISSIONS.filter((permission) => permission !== 'close'),
  member: ['content.add', 'content.take'],
};
export const BUILT_IN_ROLES: string[] = Object.keys(BUILT_IN);

export interface TeamRoleView {
  key: string;
  /** Null for a built-in role: the client names it from the key. */
  name: string | null;
  builtIn: boolean;
  can: TeamPermission[];
}

const inOrder = (can: readonly string[]): TeamPermission[] =>
  TEAM_PERMISSIONS.filter((permission) => can.includes(permission));

/** Every role of a team: the built-in ones, as the team changed them, then its own. */
export function teamRolesOf(stored: TeamRole[] | undefined): TeamRoleView[] {
  const own = stored ?? [];
  const builtIn = Object.entries(BUILT_IN).map(([key, can]) => {
    const changed = key === 'owner' ? undefined : own.find((role) => role.key === key);
    return { key, name: null, builtIn: true, can: inOrder(changed ? changed.can : can) };
  });
  const custom = own
    .filter((role) => !BUILT_IN_ROLES.includes(role.key))
    .map((role) => ({ key: role.key, name: role.name, builtIn: false, can: inOrder(role.can) }));
  return [...builtIn, ...custom];
}

/** What somebody holding `keys` may do; a key the team has no role of gives nothing. */
export function teamPermissions(
  stored: TeamRole[] | undefined,
  keys: readonly string[],
): TeamPermission[] {
  return inOrder(
    teamRolesOf(stored)
      .filter((role) => keys.includes(role.key))
      .flatMap((role) => role.can),
  );
}

/** Whether `held` covers every one of `asked`: nobody gives, changes or takes away a permission they lack. */
export const covers = (held: readonly string[], asked: readonly string[]): boolean =>
  asked.every((permission) => held.includes(permission));
