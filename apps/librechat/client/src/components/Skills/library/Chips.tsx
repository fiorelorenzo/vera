import { useId } from 'react';
import { cn } from '~/utils';

export type Chip<T extends string> = { value: T; label: string };

/**
 * A filter of a few short words that wraps: one chip is on (solid neutral), the rest are quiet. Native radios under one name, so the
 * group is one tab stop, the arrow keys move the choice, and the chosen one is announced, all by the browser; the sidebar has the room
 * of a list, not of a toolbar, so the chips wrap. `disabled` turns the whole group off (a filter over values nobody has).
 */
export function Chips<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled = false,
  className,
}: {
  /** What the group chooses, for the screen reader. */
  label: string;
  options: Array<Chip<T>>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className={cn('flex flex-wrap gap-1', className)}>
      {options.map((option) => (
        <label
          key={option.value}
          className={cn(
            'relative flex max-w-full',
            disabled ? 'cursor-not-allowed' : 'cursor-pointer',
          )}
        >
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={option.value === value}
            disabled={disabled}
            onChange={() => onChange(option.value)}
            className="peer sr-only"
          />
          <span
            className={cn(
              'border-border-medium text-text-secondary flex min-h-8 max-w-full items-center truncate rounded-md border px-2 text-xs font-medium max-md:min-h-11 max-md:px-3',
              'peer-focus-visible:outline-text-primary peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:-outline-offset-2',
              'motion-safe:transition-colors motion-safe:duration-150',
              'hover:bg-surface-hover peer-checked:border-text-primary peer-checked:bg-text-primary peer-checked:text-surface-primary peer-checked:hover:bg-text-primary',
              'peer-disabled:opacity-60 peer-disabled:hover:bg-transparent',
            )}
          >
            {option.label}
          </span>
        </label>
      ))}
    </div>
  );
}
