import { currentValue } from '../ops';
import type { Staged } from '../ops';
import type { Path } from '../types';
import { heldBy } from '../labels';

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
] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

/** The grant a kind took before connecting one's own was everybody's (`GRANT_OF_ACCOUNT`, same file). */
const GRANT_OF_ACCOUNT = {
  google: 'connectors.add_supported',
  services: 'connectors.add_supported',
  whatsapp: 'connectors.add_supported',
  telegram: 'connectors.add_supported',
  browser: 'browsers.add',
} as const satisfies Partial<Record<AccountKind, string>>;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/**
 * The kinds the people of the role at `base` (a role, or the member role) may not connect, everybody's list aside: its `notAllowed`, else,
 * for a role written with a `grants` list before, the kinds that list never held (`sourceAccount`).
 */
export function refusedTo(config: unknown, staged: Staged, base: Path): string[] {
  const listed = currentValue(config, staged, [...base, 'notAllowed']);
  if (listed !== undefined) {
    return strings(listed);
  }
  const grants = currentValue(config, staged, [...base, 'grants']);
  if (grants === undefined) {
    return [];
  }
  const held = strings(grants);
  return Object.entries(GRANT_OF_ACCOUNT)
    .filter(([, grant]) => !held.includes(grant) && heldBy(grant, held) === undefined)
    .map(([kind]) => kind);
}

/** `list` with `kind` in it or not, in the kinds' own order. */
export const withKind = (list: readonly string[], kind: AccountKind, refused: boolean): string[] =>
  ACCOUNT_KINDS.filter((each) => (each === kind ? refused : list.includes(each)));
