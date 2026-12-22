/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The phone sheet's three heights, moved by its grab handle: by touch (the sheet follows the finger and settles on the nearest, a
 * flick goes one step) or with the arrow keys. A drag below half closes it. At half the chat and the composer stay live above the
 * sheet: the row under them gives up that much room (`--panel-sheet-inset`), and while the person types into the chat on a touch
 * screen the sheet steps aside, so the keyboard never leaves the composer covered.
 */
import { useEffect, useState } from 'react';
import type { KeyboardEvent, PointerEvent, RefObject } from 'react';
import { isTextEntry, keyboardIsUp } from '~/hooks/useKeyboardInset';

export const SHEET_HEIGHTS = ['half', 'tall', 'full'] as const;
export type SheetHeight = (typeof SHEET_HEIGHTS)[number];

/** Each height as a share of the screen; `full` is the app's own visible height, which the keyboard shrinks. */
const SHARE: Record<SheetHeight, number> = { half: 0.5, tall: 0.86, full: 1 };
export const SHEET_CSS: Record<SheetHeight, string> = {
  half: '50dvh',
  tall: '86dvh',
  full: 'var(--app-height, 100dvh)',
};

/** How far under half a drag must end to close, and how fast (px/ms) a flick must be to move one step. */
const DISMISS_DISTANCE = 96;
const FLICK_VELOCITY = 0.6;
export const INSET_PROPERTY = '--panel-sheet-inset';

/** The height a drag from `from` settles on, or `close`. `dy` is positive downwards. */
export function settle(
  from: SheetHeight,
  dy: number,
  velocity: number,
  screen: number,
): SheetHeight | 'close' {
  const at = SHEET_HEIGHTS.indexOf(from);
  if (velocity > FLICK_VELOCITY) {
    const next = at + (dy > 0 ? -1 : 1);
    return next < 0 ? 'close' : SHEET_HEIGHTS[Math.min(next, SHEET_HEIGHTS.length - 1)];
  }
  const height = SHARE[from] * screen - dy;
  if (height < SHARE.half * screen - DISMISS_DISTANCE) {
    return 'close';
  }
  const distance = (name: SheetHeight) => Math.abs(SHARE[name] * screen - height);
  return SHEET_HEIGHTS.reduce((best, name) => (distance(name) < distance(best) ? name : best));
}

/**
 * Whether the person is typing into the chat, outside the sheet, on a touch screen. It starts when a text field there takes the
 * focus and lasts while the keyboard is up, wherever the focus goes (send, attach, a menu). It ends when the keyboard goes, which
 * the back gesture does without moving the focus, or, with no on-screen keyboard, when the focus leaves the field's form.
 */
function useTyping(watching: boolean, sheet: RefObject<HTMLElement | null>): boolean {
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    if (!watching || !window.matchMedia('(pointer: coarse)').matches) {
      setTyping(false);
      return undefined;
    }
    const viewport = window.visualViewport;
    /* The page's height with no keyboard up (`useKeyboardInset`). */
    let page = Math.max(window.innerHeight, viewport?.height ?? 0);
    let keyboard = false;
    let composer: Element | null = null;
    const chatField = () => {
      const active = document.activeElement;
      return isTextEntry(active) && !sheet.current?.contains(active) ? active : null;
    };
    const onFocusIn = () => {
      const field = chatField();
      if (field != null) {
        composer = field.closest('form') ?? field;
        setTyping(true);
      } else if (!keyboard && composer?.contains(document.activeElement) !== true) {
        setTyping(false);
      }
    };
    /* Only a blur to nowhere: a move to another element is that element's `focusin`. */
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget == null && !keyboard) {
        setTyping(false);
      }
    };
    const onViewport = () => {
      page = Math.max(page, window.innerHeight);
      const up = viewport != null && keyboardIsUp(page, viewport.height);
      if (up === keyboard) {
        return;
      }
      keyboard = up;
      if (!up) {
        setTyping(false);
        return;
      }
      onFocusIn();
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    viewport?.addEventListener('resize', onViewport);
    onFocusIn();
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      viewport?.removeEventListener('resize', onViewport);
    };
  }, [watching, sheet]);
  return typing;
}

export function useSheetHeight({
  enabled,
  open,
  sheet,
  covering,
  onClose,
}: {
  /** The panel is a sheet (a phone). */
  enabled: boolean;
  open: boolean;
  sheet: RefObject<HTMLElement | null>;
  /** What the sheet shows takes the whole screen whatever its height (a browser under the person's control). */
  covering: boolean;
  onClose: () => void;
}) {
  const [height, setHeight] = useState<SheetHeight>('tall');
  const [dragged, setDragged] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ y: number; at: number; from: number } | null>(null);
  const half = enabled && open && height === 'half' && !covering;
  const typing = useTyping(half, sheet);

  useEffect(() => {
    if (!half || typing) {
      return undefined;
    }
    const root = document.documentElement;
    root.style.setProperty(INSET_PROPERTY, SHEET_CSS.half);
    return () => {
      root.style.removeProperty(INSET_PROPERTY);
    };
  }, [half, typing]);

  const end = (event: PointerEvent<HTMLElement>, cancelled: boolean) => {
    if (drag == null) {
      return;
    }
    setDrag(null);
    setDragged(null);
    const dy = event.clientY - drag.y;
    if (cancelled || dy === 0) {
      return;
    }
    const velocity = Math.abs(dy) / Math.max(1, event.timeStamp - drag.at);
    const next = settle(height, dy, velocity, window.innerHeight);
    if (next === 'close') {
      onClose();
      return;
    }
    setHeight(next);
  };

  return {
    height,
    /** While dragged, the height under the finger, in px. */
    dragged,
    typing,
    handlers: {
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        if (!enabled || event.button !== 0) {
          return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag({
          y: event.clientY,
          at: event.timeStamp,
          from: SHARE[height] * window.innerHeight,
        });
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        if (drag != null) {
          setDragged(
            Math.min(window.innerHeight, Math.max(0, drag.from - (event.clientY - drag.y))),
          );
        }
      },
      onPointerUp: (event: PointerEvent<HTMLElement>) => end(event, false),
      onPointerCancel: (event: PointerEvent<HTMLElement>) => end(event, true),
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        const at = SHEET_HEIGHTS.indexOf(height);
        const to: Partial<Record<string, number>> = {
          ArrowUp: at + 1,
          ArrowDown: at - 1,
          Home: 0,
          End: SHEET_HEIGHTS.length - 1,
        };
        const next = to[event.key];
        if (next == null) {
          return;
        }
        event.preventDefault();
        setHeight(SHEET_HEIGHTS[Math.min(SHEET_HEIGHTS.length - 1, Math.max(0, next))]);
      },
    },
  };
}
