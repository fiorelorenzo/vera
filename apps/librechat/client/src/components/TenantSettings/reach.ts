import { listItemName, nodeAt } from './labels';
import type { Staged } from './ops';
import type { SchemaNode } from './types';

/** The restart classes of `src/tenant/tenant-fields.mjs`, lightest first; the broadest class of a change decides what saving does. */
export const RESTART_ORDER = ['live', 'sync', 'service', 'render', 'rebuild'] as const;
export type RestartClass = (typeof RESTART_ORDER)[number];

/** What the service does with a path no schema node describes: the safe middle, as `classify` in `src/services/settings/fields.mjs`. */
const UNKNOWN: RestartClass = 'render';

/** The class of a text file: a prompt is read by the agent sync, a legal page is baked into the image. */
const fileClass = (path: string): RestartClass => (path.startsWith('legal/') ? 'rebuild' : 'sync');

const classOf = (value: unknown): RestartClass =>
  (RESTART_ORDER as readonly unknown[]).includes(value) ? (value as RestartClass) : UNKNOWN;

const broader = (a: RestartClass, b: RestartClass): RestartClass =>
  RESTART_ORDER.indexOf(a) >= RESTART_ORDER.indexOf(b) ? a : b;

export type Reach = {
  /** The broadest class over everything staged; `live` when nothing needs a restart. */
  restart: RestartClass;
  /** Everyone who uses the installation is affected: false only when every staged change is about some roles or some voices. */
  everyone: boolean;
  /** The roles, by name, when all the changes are about roles. */
  roles: string[];
  /** The voices, by name, when all the changes are about voices (and roles). */
  voices: string[];
};

/**
 * What saving what is staged will do, from the schema's own `restart` class of each field (the service applies the same ones, so the bar says
 * what will happen and decides nothing): how far the restart goes and who is affected. A change to a role reaches the people who hold it, a
 * change to a voice the people who talk to it; anything else, and the owner's Backup settings, reaches the whole installation.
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
  for (const { path } of Object.values(staged.edits)) {
    restart = broader(restart, classOf(nodeAt(schema, path)?.['x-vera']?.restart));
    const [list, index] = path;
    if ((list === 'roles' || list === 'voices') && typeof index === 'number') {
      (list === 'roles' ? roles : voices).add(listItemName(config ?? {}, list, index, lang));
    } else {
      everyone = true;
    }
  }
  for (const path of Object.keys(staged.files)) {
    restart = broader(restart, fileClass(path));
    // A prompt belongs to a voice whose own edit says who it reaches; a legal page is the installation's.
    if (path.startsWith('legal/')) everyone = true;
  }
  if (Object.keys(staged.images).length > 0) {
    restart = broader(restart, 'rebuild');
    everyone = true;
  }
  return {
    restart,
    everyone: everyone || (roles.size === 0 && voices.size === 0),
    roles: [...roles],
    voices: [...voices],
  };
}
