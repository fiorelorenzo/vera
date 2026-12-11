import { Button } from '@librechat/client';
import { cn } from '~/utils';

type SkillStateVariant = 'empty' | 'error';

interface SkillStateProps {
  /** The one sentence: what is, or what went wrong. */
  title: string;
  /** Only for a state that needs a second sentence (an error says what to try); an empty list has none. */
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
  variant?: SkillStateVariant;
  className?: string;
}

/**
 * What the Skill page says when there is nothing to show (2026-12-01, LOR-1070): one sentence and, where there is something to do, one named
 * action. No icon tile and no heading, since the page's own title is the level-one heading. An error is read out as an alert.
 */
export default function SkillState({
  title,
  description,
  actionLabel,
  onAction,
  variant = 'empty',
  className = '',
}: SkillStateProps) {
  return (
    <div
      role={variant === 'error' ? 'alert' : 'status'}
      className={cn('flex w-full items-center justify-center px-6 py-12', className)}
    >
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <p
          className={cn(
            'text-sm text-pretty',
            variant === 'error' ? 'text-status-error' : 'text-text-primary',
          )}
        >
          {title}
        </p>
        {description ? <p className="text-text-secondary text-sm">{description}</p> : null}
        {actionLabel && onAction ? (
          <Button type="button" variant="outline" className="min-h-11" onClick={onAction}>
            {actionLabel}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
