import { useCallback, useEffect, useState } from 'react';
import type { CSSProperties, HTMLAttributes, ReactElement } from 'react';
import { cn } from '~/utils';

type Axis = 'x' | 'y';
/** `both` fades each side that has more to scroll to; `end` fades only the far side, for a list whose start is pinned
 *  (a sticky search field must not be faded). */
type Edges = 'both' | 'end';

type Overflow = { start: boolean; end: boolean };

const NONE: Overflow = { start: false, end: false };
/** A pixel of slack, so a fractional scroll position at either end does not leave a fade on. */
const SLACK = 1;

/** Opaque stops use `currentColor` (a mask reads alpha only), so no colour value is written here. */
function maskFor(axis: Axis, rtl: boolean, { start, end }: Overflow): CSSProperties | undefined {
  if (!start && !end) {
    return undefined;
  }
  const horizontal = rtl ? 'to left' : 'to right';
  const physical = axis === 'y' ? 'to bottom' : horizontal;
  const gradient = `linear-gradient(${physical}, ${start ? 'transparent 0, currentColor var(--scroll-fade-width, 1.5rem)' : 'currentColor 0'}, ${end ? 'currentColor calc(100% - var(--scroll-fade-width, 1.5rem)), transparent 100%' : 'currentColor 100%'})`;
  return { maskImage: gradient, WebkitMaskImage: gradient };
}

/**
 * The cue that a row or list scrolls (LOR-1038): a fade on each edge that has more beyond it, gone once the end is
 * reached. Returns a callback ref (so it works on an element that mounts late, like a popover) and the mask style to put
 * on the same element. The element must be the one that scrolls.
 */
export function useScrollFade<T extends HTMLElement = HTMLDivElement>(
  axis: Axis = 'x',
  edges: Edges = 'both',
): { ref: (node: T | null) => void; style: CSSProperties | undefined } {
  const [node, setNode] = useState<T | null>(null);
  const [overflow, setOverflow] = useState<Overflow>(NONE);
  const [rtl, setRtl] = useState(false);
  const ref = useCallback((next: T | null) => setNode(next), []);

  useEffect(() => {
    if (node == null) {
      setOverflow(NONE);
      return;
    }
    const measure = () => {
      const isRtl = axis === 'x' && getComputedStyle(node).direction === 'rtl';
      const position = Math.abs(axis === 'x' ? node.scrollLeft : node.scrollTop);
      const size = axis === 'x' ? node.clientWidth : node.clientHeight;
      const total = axis === 'x' ? node.scrollWidth : node.scrollHeight;
      const next = {
        start: edges === 'both' && position > SLACK,
        end: position + size < total - SLACK,
      };
      setRtl(isRtl);
      setOverflow((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
    };
    const resize = new ResizeObserver(measure);
    const watchChildren = () => {
      resize.disconnect();
      resize.observe(node);
      Array.from(node.children).forEach((child) => resize.observe(child));
    };
    const mutations = new MutationObserver(() => {
      watchChildren();
      measure();
    });
    mutations.observe(node, { childList: true });
    node.addEventListener('scroll', measure, { passive: true });
    watchChildren();
    measure();
    return () => {
      resize.disconnect();
      mutations.disconnect();
      node.removeEventListener('scroll', measure);
    };
  }, [node, axis, edges]);

  return { ref, style: maskFor(axis, rtl, overflow) };
}

/** A scrolling region that shows it scrolls: `useScrollFade` on a `div` that scrolls along `axis`. */
export function ScrollFade({
  axis = 'x',
  edges = 'both',
  className,
  style,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { axis?: Axis; edges?: Edges }): ReactElement {
  const fade = useScrollFade<HTMLDivElement>(axis, edges);
  return (
    <div
      {...rest}
      ref={fade.ref}
      className={cn(axis === 'x' ? 'overflow-x-auto' : 'overflow-y-auto', className)}
      style={{ ...fade.style, ...style }}
    >
      {children}
    </div>
  );
}
