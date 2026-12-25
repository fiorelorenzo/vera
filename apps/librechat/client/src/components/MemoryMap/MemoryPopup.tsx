import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from 'react';
import type { ReactNode } from 'react';
import { escapeBelongsToPopup } from '~/components/PageShell/DetailPanel';
import { cn } from '~/utils';
import { placePopup } from './placePopup';
import type { PopupSide } from './placePopup';
import type { Size } from './camera';
import type { Clear } from './links';

/**
 * Escape closes the open memory, unless it belongs to something else: an open menu or list, or a field elsewhere on the page, where it closes
 * the field's own results or clears it.
 */
export function useEscapeToClose(onClose: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || escapeBelongsToPopup()) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select'))
        return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
}

export type PopupHandle = {
  /** The open point is here on the map (`null`: the map holds no point for it): the popup moves beside it, clear of its links. */
  follow: (
    point: { x: number; y: number } | null,
    map: Size,
    flying: boolean,
    clear: Clear | null,
  ) => void;
  focus: () => void;
};

/** Half the pointer's diagonal: it straddles the popup's edge. */
const POINTER = 6;

/**
 * The open memory on a wide window: a card inside the map, beside its point, with a small pointer to it. It is moved by the canvas's own
 * frame callback with a transform, never by rendering, so that it follows a flight or a drag at no cost to the page. While its point is out
 * of sight it is hidden (a card pinned to an edge would cover the very part of the map being looked for, pointing at nothing) and comes back
 * with it: hidden at rest, it is out of the tab order and the accessibility tree too, and a focus it held goes back to the map. During a
 * flight towards its point it is only unseen, so that the focus just given to it stays.
 */
const MemoryPopup = forwardRef<
  PopupHandle,
  {
    label: string;
    /** The memory on show: a new one starts at its top. */
    memory: string | null;
    /** The map holds no point for this memory: the popup places itself, since no frame will. */
    detached: boolean;
    onClose: () => void;
    /** It is about to be hidden with the focus inside it: the focus goes back to the map. */
    onFocusLost: () => void;
    children: ReactNode;
  }
>(function MemoryPopup({ label, memory, detached, onClose, onFocusLost, children }, ref) {
  const root = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const arrow = useRef<HTMLSpanElement>(null);
  const last = useRef<{
    point: { x: number; y: number } | null;
    map: Size;
    flying: boolean;
    clear: Clear | null;
  } | null>(null);
  const side = useRef<PopupSide | null>(null);
  const alone = useRef(detached);
  alone.current = detached;
  const lost = useRef(onFocusLost);
  lost.current = onFocusLost;

  const place = useCallback(() => {
    const box = root.current;
    const frame = card.current;
    const scroller = panel.current;
    const pointer = arrow.current;
    if (!box || !frame || !scroller || !pointer || !last.current) return;
    const { point, map, flying, clear } = last.current;
    /** With no point to stand by yet (the map is still finding it) there is nowhere to put it. */
    const waiting = point == null && !alone.current;
    /** The height the card would have if nothing capped it: what it holds, plus its border. */
    const natural = scroller.scrollHeight + frame.offsetHeight - scroller.clientHeight;
    const at = waiting
      ? null
      : placePopup(point, { width: box.offsetWidth, height: natural }, map, side.current, clear);
    if (at == null) {
      box.style.opacity = '0';
      box.style.pointerEvents = 'none';
      if (!waiting && !flying) {
        if (box.contains(document.activeElement)) lost.current();
        box.style.visibility = 'hidden';
      }
      return;
    }
    side.current = at.side;
    box.style.visibility = '';
    box.style.opacity = '1';
    box.style.pointerEvents = 'auto';
    box.style.transform = `translate3d(${Math.round(at.x)}px, ${Math.round(at.y)}px, 0)`;
    const max = `${Math.floor(at.maxHeight)}px`;
    if (frame.style.maxHeight !== max) frame.style.maxHeight = max;
    pointer.dataset.side = at.side ?? 'none';
    const along = `${Math.round(at.pointer) - POINTER}px`;
    const beside = at.side === 'right' || at.side === 'left';
    pointer.style.top = beside ? along : '';
    pointer.style.left = beside ? '' : along;
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      follow: (point, map, flying, clear) => {
        last.current = { point, map, flying, clear };
        place();
      },
      focus: () => {
        /** A memory opened while the last one's point was out of sight: hidden, it could not take the focus. */
        if (root.current) root.current.style.visibility = '';
        panel.current?.focus({ preventScroll: true });
      },
    }),
    [place],
  );

  useLayoutEffect(() => {
    const map = root.current?.parentElement;
    if (!detached || !map) return;
    const size = { width: map.clientWidth, height: map.clientHeight };
    last.current = { point: null, map: size, flying: false, clear: null };
    place();
  }, [detached, place]);

  /** What it holds arrives after it opens, and changes as the neighbours are walked: it is placed again at its new height. */
  useEffect(() => {
    const node = content.current;
    if (!node || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(place);
    observer.observe(node);
    return () => observer.disconnect();
  }, [place]);

  useEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [memory]);

  useEscapeToClose(onClose);

  return (
    <div
      ref={root}
      data-testid="memory-map-popup"
      className="pointer-events-none absolute top-0 left-0 z-20 w-96 max-w-[calc(100%-1.5rem)] opacity-0 will-change-transform"
    >
      {/*
        The card paints the ground and the scrolling part inside it paints none: a scroller with a ground of its own is composited as an
        opaque layer, and Chrome then left the map unpainted where the popup had been before it moved.
      */}
      <div
        ref={card}
        className="border-border-medium bg-surface-primary has-[>:focus-visible]:border-text-primary flex flex-col overflow-hidden rounded-lg border"
      >
        <div
          ref={panel}
          role="dialog"
          aria-label={label}
          tabIndex={-1}
          className="text-text-primary min-h-0 overflow-y-auto overscroll-contain focus-visible:outline-none"
        >
          <div ref={content}>{children}</div>
        </div>
      </div>
      <span
        ref={arrow}
        aria-hidden="true"
        data-testid="memory-map-pointer"
        className={cn(
          'border-border-medium bg-surface-primary absolute size-3 rotate-45',
          'data-[side=none]:hidden',
          'data-[side=right]:-left-1.5 data-[side=right]:border-b data-[side=right]:border-l',
          'data-[side=left]:-right-1.5 data-[side=left]:border-t data-[side=left]:border-r',
          'data-[side=below]:-top-1.5 data-[side=below]:border-t data-[side=below]:border-l',
          'data-[side=above]:-bottom-1.5 data-[side=above]:border-r data-[side=above]:border-b',
        )}
      />
    </div>
  );
});

export default MemoryPopup;
