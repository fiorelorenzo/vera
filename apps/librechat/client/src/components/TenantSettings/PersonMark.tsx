import { useEffect, useState } from 'react';
import { cn } from '~/utils';
import type { PeopleProfiles } from './usePeople';

/**
 * A person as they are shown wherever one owns something (`docs/develop/decisions.md`, 2026-11-21): the avatar they set, else the mark of their
 * initials. Decoration with the name beside it (`alt=""`, hidden from assistive technology), and the same size and shape either way, so a picture
 * that arrives late or fails to load moves nothing.
 */
const SIZES = { sm: 'h-6 w-6 text-xs', md: 'h-9 w-9 text-sm' } as const;

/** One or two letters: the first of each of the first two words of the name, else the start of the address and the letter after its first separator. */
export function initialsOf(email: string, name?: string | null): string {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  const source =
    words.length > 0
      ? words
      : email
          .split('@')[0]
          .split(/[._+-]+/)
          .filter(Boolean);
  const letters = source.slice(0, 2).map((word) => Array.from(word)[0]?.toUpperCase() ?? '');
  const joined = letters.join('');
  return joined === '' ? '?' : joined;
}

export function PersonMark({
  email,
  name,
  avatar,
  size = 'sm',
  className,
}: {
  email: string;
  name?: string | null;
  avatar?: string | null;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [avatar]);
  const drawn = Boolean(avatar) && !broken;
  return (
    <span
      aria-hidden="true"
      data-testid="person-mark"
      data-person={drawn ? 'avatar' : 'initials'}
      data-initials={drawn ? undefined : initialsOf(email, name)}
      className={cn(
        'border-border-heavy inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border font-semibold',
        SIZES[size],
        drawn
          ? 'bg-surface-primary'
          : 'bg-surface-secondary text-text-primary before:content-[attr(data-initials)]',
        className,
      )}
    >
      {drawn ? (
        <img
          src={avatar ?? undefined}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
          className="h-full w-full object-cover"
          onError={() => setBroken(true)}
        />
      ) : null}
    </span>
  );
}

/** A person in a cell or a list: their mark, their name (their address where they have none) and their address under it. */
export function PersonCell({
  email,
  profiles,
  suffix,
  className,
}: {
  email: string;
  profiles: PeopleProfiles;
  /** What follows the name on its line: "(you)". */
  suffix?: string;
  className?: string;
}) {
  const profile = profiles[email.toLowerCase()];
  const name = profile?.name ?? null;
  return (
    <span className={cn('flex min-w-0 items-center gap-2', className)}>
      <PersonMark email={email} name={name} avatar={profile?.avatar} />
      <span className="min-w-0">
        <span className="block text-sm font-medium break-words">
          {name ?? email}
          {suffix ? ` ${suffix}` : ''}
        </span>
        {name ? (
          <span className="text-text-secondary block truncate text-xs" title={email}>
            {email}
          </span>
        ) : null}
      </span>
    </span>
  );
}
