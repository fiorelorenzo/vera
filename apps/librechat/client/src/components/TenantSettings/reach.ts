import { listItemName, nodeAt } from './labels';
import { currentValue, valueAt } from './ops';
import type { Staged } from './ops';
import type { Path, SchemaNode } from './types';
import type { TranslationKeys } from '~/hooks';

/** The restart classes of `src/tenant/tenant-fields.mjs`, lightest first; the broadest class of a change decides what saving does. */
export const RESTART_ORDER = ['live', 'sync', 'service', 'render', 'rebuild'] as const;
export type RestartClass = (typeof RESTART_ORDER)[number];

/** The sentence for what saving does at each class: the bar says it, and so does every dialog that applies a change at once. */
export const RESTART_TEXT: Record<RestartClass, TranslationKeys> = {
  live: 'com_tenant_settings_bar_restart_live',
  sync: 'com_tenant_settings_bar_restart_sync',
  service: 'com_tenant_settings_bar_restart_service',
  render: 'com_tenant_settings_bar_restart_render',
  rebuild: 'com_tenant_settings_bar_restart_rebuild',
};

/** What the service does with a path no schema node describes: the safe middle, as `classify` in `src/services/settings/fields.mjs`. */
const UNKNOWN: RestartClass = 'render';

/** The class of a text file: a prompt is read by the agent sync, a legal page is baked into the app. */
const fileClass = (path: string): RestartClass => (path.startsWith('legal/') ? 'rebuild' : 'sync');

const classOf = (value: unknown): RestartClass =>
  (RESTART_ORDER as readonly unknown[]).includes(value) ? (value as RestartClass) : UNKNOWN;

const broader = (a: RestartClass, b: RestartClass): RestartClass =>
  RESTART_ORDER.indexOf(a) >= RESTART_ORDER.indexOf(b) ? a : b;

/**
 * The class of one staged path: its schema node's own, else (a map entry or an item the schema describes by its parts) the nearest ancestor's, as the
 * service inherits it; a path the schema does not describe at all is the service's safe middle.
 */
function pathClass(schema: SchemaNode | undefined, path: Path): RestartClass {
  if (nodeAt(schema, path) === undefined) return UNKNOWN;
  for (let k = path.length; k > 0; k -= 1) {
    const own = nodeAt(schema, path.slice(0, k))?.['x-vera']?.restart;
    if (own !== undefined) return classOf(own);
  }
  return UNKNOWN;
}

/**
 * The paths that differ between two values, as the service finds them (`changedPaths` in `src/services/settings/fields.mjs`): a
 * staged block counts as the fields that changed in it, so a voice given a face restarts what the character's field says and not
 * what the whole `avatar` block would.
 */
function changedLeaves(before: unknown, after: unknown, path: Path): Path[] {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  if (JSON.stringify(before) === JSON.stringify(after)) {
    return [];
  }
  if (isObject(before) && isObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].flatMap((key) => changedLeaves(before[key], after[key], [...path, key]));
  }
  return [path];
}

/**
 * Whether the voice at `index` wears a face, or wore one before what is staged: the head reads the faces while it runs, so nothing
 * restarts for its avatar, its picture included (`changes.mjs` in `src/services/settings`).
 */
function faced(config: unknown, staged: Staged, index: number): boolean {
  const path = ['voices', index, 'avatar'];
  return [valueAt(config, path), currentValue(config, staged, path)].some(
    (avatar) => (avatar as { kind?: string } | undefined)?.kind === 'character',
  );
}

const addressOf = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

/**
 * Whether what is staged does nothing but put people into roles who were in none, which the service applies with nothing
 * restarted (`onlyAddsMembers` in `src/services/settings/settings.mjs`): the head reads who holds a role as it is now.
 */
function onlyAddsMembers(config: Record<string, any> | undefined, staged: Staged): boolean {
  const edits = Object.values(staged.edits);
  const others = [staged.files, staged.images, staged.backup ?? {}].some(
    (each) => Object.keys(each).length > 0,
  );
  if (others || staged.secrets || staged.signIn !== undefined || edits.length === 0) {
    return false;
  }
  const listed = new Set<string>([
    addressOf(config?.access?.owner),
    ...((config?.roles ?? []) as Array<{ members?: unknown[] }>).flatMap((role) =>
      (role.members ?? []).map(addressOf),
    ),
  ]);
  return edits.every(({ path, value }) => {
    if (
      path[0] !== 'roles' ||
      path[2] !== 'members' ||
      path.length !== 3 ||
      !Array.isArray(value)
    ) {
      return false;
    }
    const held = new Set(((valueAt(config, path) ?? []) as unknown[]).map(addressOf));
    const members = new Set(value.map(addressOf));
    return (
      [...held].every((email) => members.has(email)) &&
      [...members].every((email) => held.has(email) || !listed.has(email))
    );
  });
}

/** The broadest restart class over `paths`: what a change that touches exactly these fields will do (`live` for none), as the bar reads it for what is staged. */
export function restartOfPaths(schema: SchemaNode | undefined, paths: Path[]): RestartClass {
  return paths.reduce<RestartClass>((all, path) => broader(all, pathClass(schema, path)), 'live');
}

export type Reach = {
  /** The broadest class over everything staged; `live` when nothing needs a restart. */
  restart: RestartClass;
  /** Everyone who uses the installation is affected: false only when every staged change is about some roles or some voices. */
  everyone: boolean;
  /** The roles, by name, when all the changes are about roles. */
  roles: string[];
  /** The voices, by name, when all the changes are about voices (and roles). */
  voices: string[];
  /**
   * The class restarts, but all that is staged is voices and connectors, which the running assistant takes where it can
   * (`services/tenantConfigReload.js` in the head): the bar says it restarts only where it cannot.
   */
  onlyIfNeeded: boolean;
};

/** Whether all that is staged is about voices and connectors, their prompts and pictures. */
/** Whether the voices are still the same ones: adding or removing one is read at start, so it restarts. */
function sameVoices(config: Record<string, any> | undefined, staged: Staged): boolean {
  const ids = (voices: unknown) =>
    ((voices ?? []) as Array<{ id?: string } | undefined>).map((voice) => voice?.id).join();
  return ids(config?.voices) === ids(currentValue(config, staged, ['voices']));
}

function voicesAndConnectors(staged: Staged): boolean {
  const others = staged.secrets || staged.signIn !== undefined;
  return (
    !others &&
    Object.keys(staged.backup ?? {}).length === 0 &&
    Object.values(staged.edits).every(
      ({ path }) => path[0] === 'voices' || path[0] === 'servers',
    ) &&
    Object.keys(staged.files).every((path) => !path.startsWith('legal/'))
  );
}

/**
 * What saving what is staged will do. How far the restart goes is the schema's own `restart` class of each field (the service applies the same
 * ones, so the bar says what will happen and decides nothing). Who is affected is read from where the change is made: a change to a role
 * reaches the people who hold it, a change to a voice (or its prompt file) the people who talk to it; anything else, and the owner's Backup
 * settings, reaches the whole installation.
 */
export function reachOf(
  staged: Staged,
  config: Record<string, any> | undefined,
  schema: SchemaNode | undefined,
  lang: string,
): Reach {
  let restart: RestartClass = 'live';
  let everyone = (staged.backup !== undefined && Object.keys(staged.backup).length > 0) as boolean;
  const roles = new Set<string>();
  const voices = new Set<string>();
  if (staged.secrets) {
    restart = broader(restart, 'render');
    everyone = true;
  }
  const additions = onlyAddsMembers(config, staged);
  for (const { path, value } of Object.values(staged.edits)) {
    const [list, index, field] = path;
    if (
      !additions &&
      !(list === 'voices' && field === 'avatar' && faced(config, staged, index as number))
    ) {
      restart = broader(
        restart,
        restartOfPaths(schema, changedLeaves(valueAt(config, path), value, path)),
      );
    }
    if ((list === 'roles' || list === 'voices') && typeof index === 'number') {
      (list === 'roles' ? roles : voices).add(listItemName(config ?? {}, list, index, lang));
    } else {
      everyone = true;
    }
  }
  for (const path of Object.keys(staged.files)) {
    restart = broader(restart, fileClass(path));
    // A prompt is one voice's, found by the voice that names it; a legal page, or a file no voice names, is the installation's.
    const owners = ((config?.voices ?? []) as Array<Record<string, any>>)
      .map((voice, index) => (voice.prompt === path ? index : -1))
      .filter((index) => index >= 0);
    if (path.startsWith('legal/') || owners.length === 0) everyone = true;
    for (const index of owners) voices.add(listItemName(config ?? {}, 'voices', index, lang));
  }
  // A new sign-in client is read at start: a render, for everyone.
  if (staged.signIn !== undefined) {
    restart = broader(restart, 'render');
    everyone = true;
  }
  // A staged image is a voice's picture: it is the agent sync of the voice whose avatar points at it, whether or not that edit changed (a picture
  // replaced under the same name leaves `avatar` as it was). A picture no voice names is the installation's.
  for (const path of Object.keys(staged.images)) {
    const owners = ((config?.voices ?? []) as unknown[])
      .map((_, index) =>
        (currentValue(config, staged, ['voices', index, 'avatar']) as { logo?: string } | undefined)
          ?.logo === path
          ? index
          : -1,
      )
      .filter((index) => index >= 0);
    if (owners.length === 0) everyone = true;
    if (owners.length === 0 || owners.some((index) => !faced(config, staged, index))) {
      restart = broader(restart, 'sync');
    }
    for (const index of owners) voices.add(listItemName(config ?? {}, 'voices', index, lang));
  }
  return {
    restart,
    everyone: everyone || (roles.size === 0 && voices.size === 0),
    roles: [...roles],
    voices: [...voices],
    onlyIfNeeded:
      (restart === 'sync' || restart === 'render') &&
      voicesAndConnectors(staged) &&
      sameVoices(config, staged),
  };
}
