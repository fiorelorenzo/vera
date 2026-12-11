import type { ReactElement } from 'react';
import { cn } from '~/utils';

/**
 * The `check` glyph of the mark family (`packages/core/brand/avatar.mjs`, `drawCheck`): one open stroke, right arm taller.
 * The path is the mark's own, in its 64-unit grid; the view box is cut to the stroke so the glyph fills its box. Its
 * length is declared as 1, which is what lets one keyframe (`mark-draw`, in the Tailwind preset) draw any size of it.
 * Under `prefers-reduced-motion: reduce` it stands still, fully drawn.
 *
 * The one source of the path: the page loader (`Loading`), every pending button (`Button`'s `loading`), the package's
 * `Spinner` and the question cards draw it from here.
 */
/** `still` draws the mark at rest, for a page that is not waiting on anything (the not-found and crash pages): the drawing
 *  stroke means "working", so it would say the wrong thing there. */
export function MarkGlyph({
  className,
  still = false,
  size,
  color,
}: {
  className?: string;
  still?: boolean;
  /** Width and height as attributes, for a caller that sizes by a number; a class on the element still wins. */
  size?: string | number;
  /** A stroke colour other than the surrounding text colour. */
  color?: string;
}): ReactElement {
  return (
    <svg
      viewBox="12 10 40 40"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
      className={cn('shrink-0', className)}
      style={color ? { color } : undefined}
    >
      <path
        d="M19 22 L31 44 L46 16"
        pathLength={1}
        fill="none"
        stroke="currentColor"
        strokeWidth={6}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray="1 1"
        strokeDashoffset={0}
        className={still ? undefined : 'motion-safe:animate-mark-draw'}
      />
    </svg>
  );
}

/** The mark alone, for an action that is pending inside a control. It says nothing: the control's label does. */
export function InlineMark({ className }: { className?: string }): ReactElement {
  return <MarkGlyph className={cn('size-4', className)} />;
}
