import * as React from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '~/utils';
import { InlineMark } from './MarkGlyph';

/**
 * A state as colour, icon and words together (`docs/develop/decisions.md`, 2026-12-01): colour alone is never the signal. The tone only
 * picks the colours; the icon is chosen by the caller, so two states that share a tone but are not the same thing (Rifiutato, Non riuscito)
 * keep different icons. `neutral` is the quiet grey of a state that needs no attention (Fermato).
 */
export type StatusTone = 'success' | 'error' | 'warning' | 'info' | 'neutral';

const TONES: Record<StatusTone, string> = {
  success: 'bg-status-success-subtle text-status-success',
  error: 'bg-status-error-subtle text-status-error',
  warning: 'bg-status-warning-subtle text-status-warning',
  info: 'bg-status-info-subtle text-status-info',
  neutral: 'bg-status-neutral-subtle text-status-neutral',
};

export interface StatusBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone: StatusTone;
  icon: LucideIcon;
  label: string;
  /** The state is still happening (cloning, removing): the small V mark, which draws, stands where the icon is. */
  busy?: boolean;
}

const StatusBadge: React.ForwardRefExoticComponent<
  StatusBadgeProps & React.RefAttributes<HTMLSpanElement>
> = React.forwardRef<HTMLSpanElement, StatusBadgeProps>(
  ({ tone, icon: Icon, label, busy = false, className, ...props }, ref) => (
    <span
      ref={ref}
      data-tone={tone}
      className={cn(
        'inline-flex min-h-[22px] max-w-full min-w-0 items-start gap-1.5 rounded px-2 py-[3px] text-xs leading-4 font-semibold',
        TONES[tone],
        className,
      )}
      {...props}
    >
      {busy ? (
        <InlineMark className="h-3.5 w-3.5 shrink-0" />
      ) : (
        <Icon aria-hidden="true" focusable="false" className="h-3.5 w-3.5 shrink-0" />
      )}
      <span className="min-w-0 break-words">{label}</span>
    </span>
  ),
);
StatusBadge.displayName = 'StatusBadge';

export { StatusBadge };
