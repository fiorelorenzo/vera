/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * The one question a screen asks, and the line under it. The heading takes the focus when the screen changes.
 */
import { cn } from '~/utils';

export default function Title({
  id,
  title,
  text,
  className,
}: {
  id: string;
  title: string;
  text?: string;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <h1
        id={id}
        data-step-heading=""
        tabIndex={-1}
        className="text-2xl font-semibold tracking-tight text-balance focus-visible:outline-hidden"
      >
        {title}
      </h1>
      {text ? <p className="text-text-secondary text-sm">{text}</p> : null}
    </div>
  );
}
