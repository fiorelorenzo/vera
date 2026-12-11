import { ClaudeIcon, OpenAIMinimalIcon } from '@librechat/client';
import { cn } from '~/utils';
import type { Service } from '../models/kinds';

/**
 * A plan's mark: the fork's own Claude and ChatGPT glyphs on a quiet token-coloured tile, so a plan reads by its shape and never by a
 * colour. Decorative: the name is always written beside it.
 */
export function ServiceMark({ service, className }: { service: Service; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'border-border-light bg-surface-secondary text-text-primary flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border [&_svg]:h-5 [&_svg]:w-5',
        className,
      )}
    >
      {service === 'claude' ? <ClaudeIcon /> : <OpenAIMinimalIcon />}
    </span>
  );
}
