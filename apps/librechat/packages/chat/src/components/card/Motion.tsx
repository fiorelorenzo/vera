/**
 * TENANT-ONLY. The movement every card shares (docs/develop/decisions.md, cards): it grows in where nothing else brings it in, and when
 * its state changes (answered, declined, expired, folded to its line) the height glides from what it was to what it is, so what
 * is below slides instead of jumping. After a change, and only then, the state's icon and the folded line draw in
 * (`group-data-[changed]/card`). Nothing moves under `prefers-reduced-motion`, and no state is told by movement alone.
 */
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { HTMLAttributes, ReactNode, RefObject } from 'react';
import { cn } from '@librechat/client';
import type { CardState } from './state';

/** The product's enter token and its easing (`motion.enterMs`, `packages/client/src/theme/utils/motion.js`). */
const ENTER_MS = 200;
const ENTER_EASING = 'cubic-bezier(0, 0, 0.2, 1)';

const still = (): boolean =>
  typeof window.matchMedia !== 'function' ||
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Classes of what draws in once a card has changed: the state's icon, the line it folded to. */
export const CARD_DRAWS_IN: string =
  'duration-motion-enter group-data-[changed]/card:motion-safe:animate-in group-data-[changed]/card:motion-safe:fade-in';

/**
 * Glides the element's height when `shape` changes (a state, or a sheet opening), from what was last painted to what it is now,
 * and marks it `data-changed`. What mounts is drawn at once: arriving is the thread's `Reveal`.
 */
export function useCardMotion(ref: RefObject<HTMLElement | null>, shape: string): void {
  /** The height last painted: what a change starts from. */
  const height = useRef<number | null>(null);
  const running = useRef<Animation | null>(null);
  const previous = useRef(shape);

  useEffect(() => {
    const element = ref.current;
    if (element == null || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => {
      height.current = element.offsetHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (element == null) {
      return;
    }
    if (previous.current === shape) {
      height.current = element.offsetHeight;
      return;
    }
    previous.current = shape;
    element.dataset.changed = '';
    const from = height.current;
    running.current?.cancel();
    const to = element.offsetHeight;
    height.current = to;
    if (from == null || from === to || still() || typeof element.animate !== 'function') {
      return;
    }
    running.current = element.animate(
      [
        { height: `${from}px`, overflow: 'hidden' },
        { height: `${to}px`, overflow: 'hidden' },
      ],
      { duration: ENTER_MS, easing: ENTER_EASING },
    );
  }, [ref, shape]);
}

export interface CardMotionProps extends HTMLAttributes<HTMLDivElement> {
  state: CardState;
  /** Something besides the state that changes the card's shape. */
  motionKey?: string | number | boolean;
  children: ReactNode;
}

export default function CardMotion({
  state,
  motionKey = '',
  className,
  children,
  ...rest
}: CardMotionProps): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  useCardMotion(ref, `${state}:${motionKey}`);
  return (
    <div {...rest} ref={ref} className={cn('group/card', className)}>
      {children}
    </div>
  );
}
