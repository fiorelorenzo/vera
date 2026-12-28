import { cn } from '~/utils';

/** A team's mark: the first letter of its name, or a person's in a list of people. */
export default function TeamMark({
  name,
  round = false,
  className,
}: {
  name: string;
  /** A person rather than a team. */
  round?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'border-border-light bg-surface-tertiary text-text-primary flex size-7 shrink-0 items-center justify-center border text-xs font-semibold uppercase',
        round ? 'rounded-full' : 'rounded-md',
        className,
      )}
    >
      {Array.from(name.trim())[0] ?? ''}
    </span>
  );
}
