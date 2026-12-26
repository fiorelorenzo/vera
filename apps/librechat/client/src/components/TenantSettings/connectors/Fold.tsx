import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '~/utils';
import { ENTER } from '../ui';

/**
 * A titled group that starts closed: the shared `Disclosure` is fixed to the "Advanced" heading, and this area has two folds with
 * words of their own (the installation's connectors and keys).
 */
export function Fold({
  title,
  help,
  value,
  className,
  children,
}: {
  title: string;
  help?: string;
  /** What is set now, in words, at the right of the closed row. */
  value?: string;
  /** Overrides the default top margin, where the fold sits in a stack that spaces itself. */
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className={cn('border-border-light mt-6 rounded-lg border', className)}>
      <button
        type="button"
        className="hover:bg-surface-hover flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-4 py-2 text-left text-sm font-medium transition-colors duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <span className="min-w-0 flex-1">
          {title}
          {help ? (
            <span className="text-text-secondary block text-xs font-normal">{help}</span>
          ) : null}
        </span>
        {value ? (
          <span className="text-text-secondary max-w-[50%] text-right font-normal">{value}</span>
        ) : null}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'text-text-secondary h-4 w-4 shrink-0 motion-safe:transition-transform motion-safe:duration-200',
            open && 'rotate-180',
          )}
        />
      </button>
      {open ? (
        <div id={id} className={cn('border-border-light border-t px-4 pb-2', ENTER)}>
          {children}
        </div>
      ) : null}
    </section>
  );
}
