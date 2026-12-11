/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The logo of the coding agent (LOR-718), wherever a card, a chip or the panel's header names it: omp, drawn as a pi
 * (its name is "oh my pi"). Hidden from assistive technology: the agent's name is always written beside it.
 */
import { Pi } from 'lucide-react';
import { cn } from '~/utils';

export default function AgentMark({
  className,
}: {
  /** The size (`size-4`; always given, the class merge does not know `size-*`) and, if it needs one, a colour. */
  className: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-testid="agent-mark"
      className={cn(
        'inline-flex shrink-0 items-center justify-center [&>svg]:size-full',
        className,
      )}
    >
      <Pi strokeWidth={2.25} />
    </span>
  );
}
