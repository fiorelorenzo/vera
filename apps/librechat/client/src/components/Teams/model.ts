/** TENANT-ONLY. The words and rules of a team the screens share. */
import { teamErrorCode } from '~/data-provider/Teams';
import type { InvitedRole, TeamPerson, TeamRole } from '~/data-provider/Teams';
import type { TranslationKeys } from '~/hooks';

/** The six permissions of a team, in the order a person reads them. */
export const TEAM_PERMISSIONS = [
  'content.add',
  'content.take',
  'members',
  'roles',
  'settings',
  'close',
] as const;
export type TeamPermission = (typeof TEAM_PERMISSIONS)[number];

export const PERMISSION_LABELS: Record<TeamPermission, TranslationKeys> = {
  'content.add': 'com_teams_permission_add',
  'content.take': 'com_teams_permission_take',
  members: 'com_teams_permission_members',
  roles: 'com_teams_permission_roles',
  settings: 'com_teams_permission_settings',
  close: 'com_teams_permission_close',
};

const PERMISSION_SHORT: Record<TeamPermission, TranslationKeys> = {
  'content.add': 'com_teams_permission_add_short',
  'content.take': 'com_teams_permission_take_short',
  members: 'com_teams_permission_members_short',
  roles: 'com_teams_permission_roles_short',
  settings: 'com_teams_permission_settings_short',
  close: 'com_teams_permission_close_short',
};

const BUILT_IN_NAMES: Record<string, TranslationKeys> = {
  owner: 'com_teams_role_owner',
  administrator: 'com_teams_role_administrator',
  member: 'com_teams_role_member',
};

export type Localize = (key: TranslationKeys, options?: Record<string, string | number>) => string;

/** A role's name: a built-in one is named from its key, a team's own carries its own. */
export function roleName(
  role: Pick<TeamRole, 'key' | 'name'> | undefined,
  key: string,
  localize: Localize,
): string {
  if (role?.name != null) {
    return role.name;
  }
  return Object.hasOwn(BUILT_IN_NAMES, key) ? localize(BUILT_IN_NAMES[key]) : key;
}

/** The roles somebody is invited with, by name. */
export const invitedRoleNames = (roles: InvitedRole[], localize: Localize): string =>
  roles.map((role) => roleName(role, role.key, localize)).join(', ');

/** The built-in roles' names among `keys`; empty where one is a team's own, whose name a list of teams does not carry. */
export function builtInRoleNames(keys: string[], localize: Localize): string {
  return keys.every((key) => Object.hasOwn(BUILT_IN_NAMES, key))
    ? keys.map((key) => localize(BUILT_IN_NAMES[key])).join(', ')
    : '';
}

/** Whether `mine` holds every permission of `theirs`: nobody gives, edits or takes away what they lack. */
export const covers = (mine: readonly string[], theirs: readonly string[]): boolean =>
  theirs.every((permission) => mine.includes(permission));

/** Everything a person may do in the team: the sum of their roles. */
export function permissionsOf(person: Pick<TeamPerson, 'roles'>, roles: TeamRole[]): string[] {
  return roles.filter((role) => person.roles.includes(role.key)).flatMap((role) => role.can);
}

export const isOwner = (person: Pick<TeamPerson, 'roles'>): boolean =>
  person.roles.includes('owner');

/** One line of what a role may do, for a list with no room for the table. */
export function roleSummary(can: string[], localize: Localize): string {
  const held = TEAM_PERMISSIONS.filter((permission) => can.includes(permission));
  if (held.length === TEAM_PERMISSIONS.length) {
    return localize('com_teams_summary_all');
  }
  if (held.length === TEAM_PERMISSIONS.length - 1 && !can.includes('close')) {
    return localize('com_teams_summary_all_but_close');
  }
  if (held.length === 0) {
    return localize('com_teams_summary_none');
  }
  const words = held.map((permission) => localize(PERMISSION_SHORT[permission])).join(', ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const ERRORS: Record<string, TranslationKeys> = {
  not_found: 'com_teams_error_not_found',
  invalid: 'com_teams_error_invalid',
  failed: 'com_teams_error_failed',
  not_allowed: 'com_teams_error_not_allowed',
  one_team_only: 'com_teams_error_one_team_only',
  not_permitted: 'com_teams_error_not_permitted',
  beyond_own: 'com_teams_error_beyond_own',
  home_team: 'com_teams_error_home_team',
  name_mismatch: 'com_teams_error_name_mismatch',
  close_failed: 'com_teams_error_close_failed',
  name_taken: 'com_teams_error_name_taken',
  too_many: 'com_teams_error_role_limit',
  built_in: 'com_teams_error_built_in',
  role_held: 'com_teams_error_role_held',
  last_owner: 'com_teams_error_last_owner',
  unknown_role: 'com_teams_error_unknown_role',
  invite_not_allowed: 'com_teams_error_invite_not_allowed',
  already_member: 'com_teams_error_already_member',
  mail_off: 'com_teams_error_mail_off',
  rate: 'com_teams_error_rate',
  ended: 'com_teams_error_ended',
};

/** The sentence for a refused call; the head's own `message` is not for people. */
export function teamErrorKey(error: unknown): TranslationKeys {
  const code = teamErrorCode(error);
  return Object.hasOwn(ERRORS, code) ? ERRORS[code] : 'com_teams_error_failed';
}
