import type { TPrincipal } from 'librechat-data-provider';

/** Who sees a thing now, as the button beside its name says it. */
export type Audience =
  | { kind: 'unknown' }
  | { kind: 'failed'; retry: () => void }
  | { kind: 'private' }
  | { kind: 'people'; first: TPrincipal; others: number }
  | { kind: 'everyone' }
  | { kind: 'link' };

export const UNKNOWN_AUDIENCE: Audience = { kind: 'unknown' };

export function audienceOf({
  people = [],
  everyone = false,
  link = false,
}: {
  people?: TPrincipal[];
  everyone?: boolean;
  /** A public link that opens without signing in. */
  link?: boolean;
}): Audience {
  if (link) {
    return { kind: 'link' };
  }
  if (everyone) {
    return { kind: 'everyone' };
  }
  const [first, ...rest] = people;
  return first == null ? { kind: 'private' } : { kind: 'people', first, others: rest.length };
}

export const isShared = ({ kind }: Audience): boolean =>
  kind === 'people' || kind === 'everyone' || kind === 'link';

/** A link whose end is past opens for nobody. */
export const isExpired = (until: string | null | undefined): boolean =>
  until != null && Date.parse(until) <= Date.now();
