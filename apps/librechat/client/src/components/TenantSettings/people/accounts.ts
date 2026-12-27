import { currentValue, valueAt } from '../ops';
import type { Staged } from '../ops';
import type { Path } from '../types';
import { heldBy } from '../labels';
import type { Capability } from '../labels';
import { orderGrants } from './ops';

/** The kinds of account a person connects for themselves (`ACCOUNT_KINDS` in `src/tenant/capabilities.mjs`). */
export const ACCOUNT_KINDS = [
  'google',
  'services',
  'whatsapp',
  'telegram',
  'browser',
  'machine',
  'plan',
  'github',
  'key',
] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

/** The grants of each kind's permission, the one that is asked last (`ACCOUNT_GRANTS`, same file). */
export const ACCOUNT_GRANTS: Record<AccountKind, readonly Capability[]> = {
  google: ['accounts.google'],
  services: ['accounts.services'],
  whatsapp: ['accounts.whatsapp'],
  telegram: ['accounts.telegram'],
  browser: ['browser.use', 'browsers.add'],
  machine: ['accounts.machine'],
  plan: ['accounts.plan'],
  github: ['accounts.github'],
  key: ['accounts.key'],
};
/** The kinds the permission to add supported connectors connects too. */
const CONNECTORS: readonly AccountKind[] = ['google', 'services', 'whatsapp', 'telegram'];
/** Everybody's in a file without `access.ownAccounts` (`UNGATED_BEFORE`, same file). */
const UNGATED_BEFORE: readonly AccountKind[] = ['machine', 'plan', 'github'];

/** The WhatsApp numbers one installation links (`WHATSAPP_ACCOUNTS`, `src/tenant/hosted-servers.mjs`). */
export const WHATSAPP_NUMBERS = 4;

/** How many of those numbers are linked. */
export const whatsappUsed = (config: Record<string, any>): number =>
  (Array.isArray(config.servers) ? config.servers : []).filter(
    (server) => server?.hosted?.kind === 'openwa',
  ).length;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** The blocks of the file whose people can be given a permission: those in no role, then each role that is not the administrators'. */
export const audienceBases = (config: Record<string, any>): Path[] => [
  ['access', 'member'],
  ...(Array.isArray(config.roles) ? config.roles : []).flatMap((role: any, i: number) =>
    role?.admin === true ? [] : [['roles', i] as Path],
  ),
];

/**
 * How a list of grants holds `kind`: `own`, by the kind's permission; `other`, by a grant that opens more than it (settings, the
 * supported connectors), which this block does not take away; null, not at all.
 */
function given(grants: readonly string[], kind: AccountKind): 'own' | 'other' | null {
  const own: readonly string[] = ACCOUNT_GRANTS[kind];
  const asked = ACCOUNT_GRANTS[kind][ACCOUNT_GRANTS[kind].length - 1];
  const rest = grants.filter((grant) => !own.includes(grant));
  const wider =
    heldBy(asked, rest) !== undefined ||
    (CONNECTORS.includes(kind) &&
      (grants.includes('connectors.add_supported') ||
        heldBy('connectors.add_supported', grants) !== undefined));
  if (wider) {
    return 'other';
  }
  return grants.includes(asked) || heldBy(asked, grants) !== undefined ? 'own' : null;
}

const byPermission = (config: unknown, staged: Staged) =>
  currentValue(config, staged, ['access', 'ownAccounts']) === 'by-permission';

/** How the people of the block at `base` hold `kind`, as the staged file has it. */
export function holding(config: unknown, staged: Staged, base: Path, kind: AccountKind) {
  if (!byPermission(config, staged) && UNGATED_BEFORE.includes(kind)) {
    return 'own' as const;
  }
  return given(strings(currentValue(config, staged, [...base, 'grants'])), kind);
}

/** The grants of the permissions every block already holds, which a new role is made with. */
export const everybodyHolds = (config: Record<string, any>): Capability[] =>
  ACCOUNT_KINDS.filter((kind) =>
    audienceBases(config).every(
      (base) => given(strings(valueAt(config, [...base, 'grants'])), kind) === 'own',
    ),
  ).flatMap((kind) => ACCOUNT_GRANTS[kind]);

/** For each kind to set, whether the block at this place of `audienceBases` is to hold it. */
export type Wanted = Partial<Record<AccountKind, (audience: number) => boolean>>;

/**
 * The edits that give or take the permissions of `wanted`. A file from before keeps three kinds everybody's without a word: taking
 * one of them from somebody writes `access.ownAccounts`, and the other blocks are given what they already had.
 */
export function permissionEdits(
  config: Record<string, any>,
  staged: Staged,
  wanted: Wanted,
): Array<[Path, unknown]> {
  const bases = audienceBases(config);
  const before = !byPermission(config, staged);
  const taken = (kind: AccountKind) => bases.some((_, i) => wanted[kind]?.(i) === false);
  const starting = before && UNGATED_BEFORE.some(taken);
  const edits: Array<[Path, unknown]> = [];
  bases.forEach((base, i) => {
    const path = [...base, 'grants'];
    const had = strings(currentValue(config, staged, path));
    let grants = had;
    for (const kind of ACCOUNT_KINDS) {
      const ungated = before && UNGATED_BEFORE.includes(kind);
      const want = wanted[kind]?.(i) ?? (starting && ungated ? true : undefined);
      if (want === undefined || (ungated && !starting)) {
        continue;
      }
      const own: readonly string[] = ACCOUNT_GRANTS[kind];
      if (!want) {
        grants = grants.filter((grant) => !own.includes(grant));
      } else if (given(grants, kind) === null) {
        grants = [...grants, ...own.filter((grant) => !grants.includes(grant))];
      }
    }
    if (grants.length !== had.length || grants.some((grant) => !had.includes(grant))) {
      const next = orderGrants(grants);
      edits.push([
        path,
        next.length === 0 && valueAt(config, path) === undefined ? undefined : next,
      ]);
    }
  });
  if (starting) {
    edits.push([['access', 'ownAccounts'], 'by-permission']);
  }
  return edits;
}
