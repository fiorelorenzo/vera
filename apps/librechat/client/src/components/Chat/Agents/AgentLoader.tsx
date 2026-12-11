/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The loader of the coding-agent surfaces (LOR-718): three dots in the app's accent that swell and fade in a slow wave, one
 * after the other. It says "an agent is at work" wherever a state icon, a row mark or a pill needs one, and replaces the
 * stock turning circle. It takes the box an icon would (`className` sizes it, `size-3.5` beside text and so on, always
 * given: a default would fight the caller's size, since the class merge does not know `size-*`), so it sits in an icon
 * slot with the same gap to its text as any icon.
 *
 * It moves only under `prefers-reduced-motion: no-preference` (`motion-safe`). Under reduced motion the three dots stand
 * still at full strength, which reads as an ellipsis: the word beside it carries the state either way. It says nothing to
 * assistive technology (`aria-hidden`): its neighbour is always the state's word. The page waiting for DATA is not this:
 * that is the mark's own check (`components/Loading`, LOR-693).
 */
import { cn } from '~/utils';

const DOT = 'size-[22%] shrink-0 rounded-full bg-current motion-safe:animate-agent-loader';

export default function AgentLoader({
  className,
}: {
  /** The size (`size-3.5`) and the colour (`text-accent-primary`, or the text's own). */
  className: string;
  /** Accepted so the loader can stand where an icon component stands; it is always hidden from assistive technology. */
  'aria-hidden'?: 'true';
}) {
  return (
    <span
      aria-hidden="true"
      data-testid="agent-loader"
      className={cn('inline-flex shrink-0 items-center justify-center gap-[10%]', className)}
    >
      <span className={DOT} />
      <span className={cn(DOT, 'motion-safe:[animation-delay:160ms]')} />
      <span className={cn(DOT, 'motion-safe:[animation-delay:320ms]')} />
    </span>
  );
}
