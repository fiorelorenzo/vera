import type { ReactNode } from 'react';
import { cn } from '~/utils';

interface SectionProps {
  heading: string;
  icon?: ReactNode;
  danger?: boolean;
  children: ReactNode;
}

/** A titled block of settings on the product's page: a normal-case title and 8 px corners, the same as every other page's blocks. */
export default function Section({ heading, icon, danger, children }: SectionProps) {
  return (
    /* A row whose component has nothing to show draws no box, so a section whose rows are all
       like that, such as accounts that are not available, draws no heading over an empty gap. */
    <section
      aria-label={heading}
      className="mb-8 hidden has-[[data-settings-row]:not(:empty)]:block"
    >
      <h3 className="text-text-primary mb-2 flex items-center gap-1.5 text-base font-semibold">
        {icon}
        {heading}
      </h3>
      {/* A section is a group, not a card: spacing and the label above carry the
          grouping. The destructive section keeps its edge, where the box is the
          warning rather than decoration. */}
      <div
        className={cn(
          'divide-border-light text-text-primary divide-y overflow-hidden rounded-lg border text-sm',
          danger ? 'border-status-error-border' : 'border-border-light',
        )}
      >
        {children}
      </div>
    </section>
  );
}
