import { CAPABILITIES } from '../labels';
import type { Capability } from '../labels';
import { valueAt } from '../ops';
import type { ChangeRequest, Path } from '../types';

/**
 * The pure half of the Users and roles area: what a valid email and role name are, how a role's voices and connectors read
 * ("everything" or "only these"), and the requests the two dialogs send. The service checks all of it again; this is only so
 * the person hears the problem as they type, in words, before they press anything.
 */

/** In a role's `voices` or `connectors`: every one (`src/tenant/capabilities.mjs`, `ALL`). */
export const ALL = '*';

/** The longest role name the form takes. The schema asks only for a non-empty text; a name worth showing in a card is short. */
export const ROLE_NAME_MAX = 40;

// ---- email -------------------------------------------------------------------------------------------------------

const EMAIL =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** An email as the tenant file keeps it: trimmed and lowercase (`src/tenant/capabilities.mjs`, `normalizeEmail`). */
export const normalizeEmail = (raw: string): string => raw.trim().toLowerCase();

export const isEmail = (raw: string): boolean => EMAIL.test(normalizeEmail(raw));

type Role = Record<string, any>;
const rolesOf = (config: Record<string, any> | undefined): Role[] =>
  Array.isArray(config?.roles) ? (config?.roles as Role[]) : [];

/** The owner's email, lowercase, or null when the installation names none. */
export const ownerOf = (config: Record<string, any> | undefined): string | null => {
  const owner = config?.access?.owner;
  return typeof owner === 'string' && owner.trim() ? normalizeEmail(owner) : null;
};

/**
 * The people of the installation, lowercase and sorted: its owner, the members of its roles and the owners of its servers. The same set the
 * Settings service gives a browser profile to (`peopleOf` in `src/services/settings/browsers.mjs`), so an owner offered here is never refused there.
 */
export function peopleOf(config: Record<string, any> | undefined): string[] {
  const servers: Array<Record<string, any>> = Array.isArray(config?.servers) ? config.servers : [];
  const everyone = new Set<string>([
    ownerOf(config) ?? '',
    ...[...rosterOf(config).keys()],
    ...servers.map((server) =>
      typeof server.owner === 'string' ? normalizeEmail(server.owner) : '',
    ),
  ]);
  everyone.delete('');
  return [...everyone].sort();
}

/** Who is in which role, by lowercase email: a person holds exactly one role. */
export function rosterOf(config: Record<string, any> | undefined): Map<string, string> {
  const roster = new Map<string, string>();
  for (const role of rolesOf(config)) {
    for (const member of Array.isArray(role.members) ? role.members : []) {
      if (typeof member === 'string') roster.set(normalizeEmail(member), String(role.name));
    }
  }
  return roster;
}

export type EmailProblem =
  | { kind: 'empty' }
  | { kind: 'invalid' }
  | { kind: 'owner' }
  | { kind: 'taken'; role: string };

/** Why `raw` cannot be added as a person, or null. `empty` is not shown as a problem: nothing has been typed yet. */
export function emailProblem(
  raw: string,
  config: Record<string, any> | undefined,
): EmailProblem | null {
  if (raw.trim() === '') return { kind: 'empty' };
  if (!isEmail(raw)) return { kind: 'invalid' };
  const email = normalizeEmail(raw);
  if (email === ownerOf(config)) return { kind: 'owner' };
  const role = rosterOf(config).get(email);
  return role === undefined ? null : { kind: 'taken', role };
}

// ---- role name ---------------------------------------------------------------------------------------------------

export type RoleNameProblem =
  | { kind: 'empty' }
  | { kind: 'long' }
  | { kind: 'reserved' }
  | { kind: 'taken' };

/**
 * Why `raw` cannot name a new role, or null: the schema's own refusals (`checkRoles` in `src/tenant/tenant.mjs`: `user` and
 * `admin` in any case, `members` and `permissions`, a name already used in any case) plus the length limit above.
 */
export function roleNameProblem(
  raw: string,
  config: Record<string, any> | undefined,
): RoleNameProblem | null {
  const name = raw.trim();
  if (name === '') return { kind: 'empty' };
  if (name.length > ROLE_NAME_MAX) return { kind: 'long' };
  const lower = name.toLowerCase();
  if (lower === 'user' || lower === 'admin' || name === 'members' || name === 'permissions') {
    return { kind: 'reserved' };
  }
  if (rolesOf(config).some((role) => String(role.name).toLowerCase() === lower)) {
    return { kind: 'taken' };
  }
  return null;
}

// ---- capabilities ------------------------------------------------------------------------------------------------

/** The ticked capabilities in the order a person reads them, whatever order they were ticked in; unknown names dropped. */
export const orderGrants = (list: readonly string[]): Capability[] =>
  CAPABILITIES.filter((capability) => list.includes(capability));

/** The grants of a role as the list holds them (a role with none declared holds none). */
export const grantsOf = (value: unknown): Capability[] =>
  orderGrants(Array.isArray(value) ? (value as string[]) : []);

// ---- what they see in Vera -----------------------------------------------------------------------------

/** The sections of the rail a role can be given, in the order a person reads them (`SECTIONS` in `src/tenant/capabilities.mjs`). */
export const SECTIONS = [
  'agents',
  'skills',
  'schedules',
  'files',
  'connections',
  'artifacts',
  'memory',
  'approvals',
] as const;
export type Section = (typeof SECTIONS)[number];

/** The ticked sections in the rail's order, whatever order they were ticked in; unknown names dropped. */
export const orderSections = (list: readonly string[]): Section[] =>
  SECTIONS.filter((section) => list.includes(section));

/**
 * The sections a role holds as the file says it: its list, or every section when it lists none (an unset list is what everyone
 * had before the list existed, `src/tenant/capabilities.mjs`).
 */
export const sectionsHeld = (value: unknown): Section[] =>
  Array.isArray(value) ? orderSections(value as string[]) : [...SECTIONS];

/**
 * The list to store when a person ticks `shown` (the rows on screen). A row that is not on screen, the own-agents row when agents
 * are central, keeps whatever the role already held: hiding a row must not change what it says.
 */
export function sectionsToStore(
  shown: readonly string[],
  stored: unknown,
  visible: readonly Section[],
): Section[] {
  const hidden = sectionsHeld(stored).filter((section) => !visible.includes(section));
  return orderSections([...shown, ...hidden]);
}

// ---- voices and connectors: everything, or only these ------------------------------------------------------------

export type ScopeMode = 'all' | 'only';
export type Scope = { mode: ScopeMode; ids: string[] };

/**
 * A role's list as a choice. The service reads an empty list (and any list holding `*`) as everything; the schema itself refuses
 * an empty list, so "everything" is always written `["*"]`.
 */
export function scopeOf(list: unknown): Scope {
  const ids = Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [];
  return ids.length === 0 || ids.includes(ALL) ? { mode: 'all', ids: [] } : { mode: 'only', ids };
}

/** Whether the choice can be saved: "only these" with nothing ticked is neither everything nor a list. */
export const scopeComplete = (scope: Scope): boolean =>
  scope.mode === 'all' || scope.ids.length > 0;

/** The list to store for a complete choice: `["*"]` for everything, else the ticked ids. */
export const scopeList = (scope: Scope): string[] =>
  scope.mode === 'all' ? [ALL] : [...scope.ids];

// ---- the requests the dialogs send -------------------------------------------------------------------------------

/**
 * Adds `item` to the list at `path`. The service's `append` needs a list that is written in the file; a role with no members yet
 * (or no roles at all) may not have the key, so an empty or missing list is `set` to a list of one.
 */
export function addToList(
  config: unknown,
  path: Path,
  item: unknown,
): ChangeRequest['ops'][number] {
  const current = valueAt(config, path);
  return Array.isArray(current) && current.length > 0
    ? { op: 'append', path, value: item }
    : { op: 'set', path, value: [item] };
}

/** Putting `email` into the role at `roleIndex`. */
export function addPersonRequest(
  config: unknown,
  roleIndex: number,
  email: string,
  revision: string,
): ChangeRequest {
  return {
    ops: [addToList(config, ['roles', roleIndex, 'members'], normalizeEmail(email))],
    expectedRevision: revision,
  };
}

/** The keys a role may carry (`RoleSchema`, strict) and the ones it must (`capabilities` has no default). */
export const ROLE_KEYS = [
  'name',
  'capabilities',
  'system',
  'members',
  'admin',
  'grants',
  'notAllowed',
  'voices',
  'connectors',
  'sections',
  'voicePicker',
] as const;
export const ROLE_REQUIRED = ['name', 'capabilities'] as const;

export type NewRole = {
  name: string;
  capabilities: Record<string, string[]>;
  members: string[];
  grants: Capability[];
  /** Nothing refused: a role made now is judged by this list, not by its grants. */
  notAllowed: string[];
  voices: string[];
  connectors: string[];
};

/** A role as the dialog builds it: no one in it yet, no feature permissions of the head's own, never the administrator. */
export function newRole(input: {
  name: string;
  grants: readonly string[];
  voices: Scope;
  connectors: Scope;
}): NewRole {
  return {
    name: input.name.trim(),
    capabilities: {},
    members: [],
    grants: orderGrants(input.grants),
    notAllowed: [],
    voices: scopeList(input.voices),
    connectors: scopeList(input.connectors),
  };
}

/** What is wrong with a role object against the schema's field list, in the schema's own terms; empty when it would load. */
export function roleShapeProblems(role: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(role)) {
    if (!(ROLE_KEYS as readonly string[]).includes(key)) problems.push(`unknown key ${key}`);
  }
  for (const key of ROLE_REQUIRED) if (!(key in role)) problems.push(`missing ${key}`);
  if (typeof role.name !== 'string' || role.name === '') problems.push('name must be a text');
  const grants = role.grants;
  if (grants !== undefined) {
    if (
      !Array.isArray(grants) ||
      grants.some((g) => !(CAPABILITIES as readonly string[]).includes(g))
    ) {
      problems.push('grants must be known capabilities');
    }
  }
  for (const key of ['voices', 'connectors'] as const) {
    const list = role[key];
    if (
      list !== undefined &&
      (!Array.isArray(list) ||
        list.length === 0 ||
        list.some((id) => typeof id !== 'string' || id === ''))
    ) {
      problems.push(`${key} must be a non-empty list of texts`);
    }
  }
  const sections = role.sections;
  if (
    sections !== undefined &&
    (!Array.isArray(sections) ||
      sections.some((section) => !(SECTIONS as readonly string[]).includes(String(section))))
  ) {
    problems.push('sections must be known sections');
  }
  if (role.voicePicker !== undefined && typeof role.voicePicker !== 'boolean') {
    problems.push('voicePicker must be true or false');
  }
  if (
    role.members !== undefined &&
    (!Array.isArray(role.members) || role.members.some((m) => !isEmail(String(m))))
  ) {
    problems.push('members must be email addresses');
  }
  if (role.admin === true && (Array.isArray(role.grants) ? role.grants.length > 0 : false)) {
    problems.push('an administrator role carries no grants');
  }
  return problems;
}

/** Adding the role at the end of the list. */
export function addRoleRequest(config: unknown, role: NewRole, revision: string): ChangeRequest {
  return { ops: [addToList(config, ['roles'], role)], expectedRevision: revision };
}

// ---- several users -----------------------------------------------------------------------------------------------

/** A server named `browser` or `browser-<profile>` is a browser mount (`isBrowserMount`, `gated-tools.mjs`). */
export const isBrowserMount = (name: unknown): boolean =>
  typeof name === 'string' && /^browser(-.+)?$/.test(name);

/** The browser connectors with no owner: with several users every one of them has to belong to one person. */
export function browsersWithoutOwner(config: Record<string, any> | undefined): Role[] {
  const servers: Role[] = Array.isArray(config?.servers) ? config.servers : [];
  return servers.filter((s) => isBrowserMount(s.name) && !s.owner);
}
