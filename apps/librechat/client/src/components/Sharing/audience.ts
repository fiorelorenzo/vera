import type { TPrincipal } from 'librechat-data-provider';

/** Who sees a thing now, as the button beside its name says it. */
export type Audience =
  | { kind: 'unknown' }
  /** Who sees it could not be read. With `retry` there is no panel to open: the button reads it again. */
  | { kind: 'failed'; retry?: () => void }
  | { kind: 'private' }
  | { kind: 'people'; first: TPrincipal; others: number }
  | { kind: 'everyone' }
  | { kind: 'link' };

export const UNKNOWN_AUDIENCE: Audience = { kind: 'unknown' };

/**
 * How what the button says is kept true: read again each time it comes on screen and each time the window is looked at again,
 * since another tab or another person can have changed it.
 */
export const LIVE_AUDIENCE_QUERY = {
  refetchOnMount: 'always',
  refetchOnWindowFocus: 'always',
} as const;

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
