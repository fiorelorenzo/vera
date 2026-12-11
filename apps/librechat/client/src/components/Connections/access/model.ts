import { LOOK } from '~/components/Status/vocabulary';
import type { Look } from '~/components/Status/vocabulary';
import { isRefused } from './api';
import type { AccessAnswer, AccessRow, Holder } from './api';

/** How a row ended, as a word: a lease's own state, or a refusal. */
export type EndKind = 'active' | 'released' | 'revoked' | 'expired' | 'refused';

export const endKind = (row: AccessRow): EndKind => (isRefused(row) ? 'refused' : row.state);

export const END_LOOK: Record<EndKind, Look> = {
  active: LOOK.done,
  released: LOOK.stopped,
  revoked: LOOK.rejected,
  expired: LOOK.waiting,
  refused: LOOK.rejected,
};

/** Who or what ended a revoked lease, as the service labels it, narrowed to what the page has words for. */
export type RevokedBy = 'settings' | 'run_ended' | 'approval' | 'grant' | 'operator';

export function revokedBy(label: string | null): RevokedBy {
  switch (label) {
    case 'settings':
      return 'settings';
    case 'run ended':
      return 'run_ended';
    case 'approval withdrawn':
      return 'approval';
    case 'grant withdrawn':
      return 'grant';
    default:
      return 'operator';
  }
}

/** Where a lease was held: a run, a paired machine or a sandbox job, by the name it has. */
export function holderName(holder: Holder): { kind: Holder['kind']; name: string } {
  if (holder.kind === 'run') return { kind: 'run', name: holder.run ?? '' };
  if (holder.kind === 'machine') return { kind: 'machine', name: holder.machine ?? '' };
  return { kind: 'job', name: holder.job ?? '' };
}

export type KeyGroup = {
  secret: string;
  leases: number;
  uses: number;
  refused: number;
  last: string;
  people: string[];
  rows: AccessRow[];
};

/** The keys that were used, most recently used first, each with the rows that make it up. */
export function keyGroups(answer: AccessAnswer): KeyGroup[] {
  const rowsOf = new Map<string, AccessRow[]>();
  for (const row of answer.rows) rowsOf.set(row.secret, [...(rowsOf.get(row.secret) ?? []), row]);
  return answer.summary.secrets.map((item) => ({ ...item, rows: rowsOf.get(item.secret) ?? [] }));
}

export type PersonGroup = AccessAnswer['summary']['people'][number];

export const personGroups = (answer: AccessAnswer): PersonGroup[] => answer.summary.people;

/** The scope of an approval, split: a host, or a repository. */
export function scopeOf(scope: string | null): { kind: 'host' | 'repo'; name: string } | null {
  if (scope === null) return null;
  const at = scope.indexOf(':');
  const kind = scope.slice(0, at);
  return kind === 'host' || kind === 'repo' ? { kind, name: scope.slice(at + 1) } : null;
}
