/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The frame of every right panel: a header with the title and a close, a
 * body, and one way to open, close and resize that matches the left conversations column. From 768px up it is a
 * column beside the chat that opens by width on the sidebar's own easing and duration (`UnifiedSidebar/constants`),
 * never a drawer, with a drag handle on its left edge; arrow keys move it, Home and End go to the ends, a double click
 * resets it, and the width is kept per panel. Under 768px it is a bottom sheet with a grab handle that drags down to
 * close. Escape closes it and focus goes back to what opened it. Every motion is behind `prefers-reduced-motion`.
 *
 * It draws only the frame: the host decides which panel is in it, and the panel's body is its child.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useMediaQuery } from '@librechat/client';
import { EASING, TRANSITION_MS } from '~/components/UnifiedSidebar/constants';
import { cn } from '~/utils';
import { lastInputWasKeyboard } from './lastInput';
import { useRightPanel } from './RightPanelContext';
import {
  PANEL_DEFAULT_WIDTH,
  PANEL_MIN_WIDTH,
  clampWidth,
  keyboardWidth,
  maxWidthFor,
} from './rightPanelModel';
import type { RightPanelId } from './rightPanelModel';

/** The screen view takes the keyboard (Escape goes to the remote page, not to the panel) while focus is inside it. */
const keepsEscape = (target: EventTarget | null) =>
  target instanceof Element && target.closest('[data-screen-focus]') != null;

/** How far a sheet must be pulled down, or how fast, before it lets go. */
const DISMISS_DISTANCE = 96;
const DISMISS_VELOCITY = 0.6;

export const CLOSE_CLASS =
  'grid size-9 shrink-0 place-items-center rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary motion-safe:transition-colors';

export interface RightPanelShellProps {
  panel: RightPanelId;
  /** The panel's id: the toggle's `aria-controls` and the test hook. */
  panelId: string;
  title: string;
  /** Drives the motion: false while it is leaving. The host unmounts it once the exit has played. */
  open: boolean;
  onClose: () => void;
  /** Where focus goes back to when it closes: the element that opened it. */
  returnFocusId?: string;
  /** Changes when what the slot shows is switched, so focus goes back to what switched it. */
  openedBy?: unknown;
  /** The label of the close control. */
  closeLabel: string;
  /** The label of the resize handle. */
  resizeLabel: string;
  /** Something small at the right of the title (a count, a state). */
  headerExtra?: ReactNode;
  /** The body draws its own header and close: the frame draws none. */
  bare?: boolean;
  /** A sheet that is only as tall as its content (a short list), not most of the screen (a picture). */
  fit?: boolean;
  children: ReactNode;
}

function useSheetDrag(onClose: () => void, enabled: boolean) {
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const start = useRef<{ y: number; at: number; pointer: number } | null>(null);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!enabled || event.button !== 0) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = { y: event.clientY, at: event.timeStamp, pointer: event.pointerId };
    setDragging(true);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (start.current == null) {
      return;
    }
    setOffset(Math.max(0, event.clientY - start.current.y));
  };
  const end = (event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const from = start.current;
    if (from == null) {
      return;
    }
    start.current = null;
    setDragging(false);
    const distance = Math.max(0, event.clientY - from.y);
    const velocity = distance / Math.max(1, event.timeStamp - from.at);
    setOffset(0);
    if (!cancelled && (distance > DISMISS_DISTANCE || velocity > DISMISS_VELOCITY)) {
      onClose();
    }
  };
  return {
    offset,
    dragging,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (event: ReactPointerEvent<HTMLElement>) => end(event, false),
      onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => end(event, true),
    },
  };
}

export default function RightPanelShell({
  panel,
  panelId,
  title,
  open,
  onClose,
  returnFocusId,
  openedBy,
  closeLabel,
  resizeLabel,
  headerExtra,
  bare = false,
  fit = false,
  children,
}: RightPanelShellProps) {
  const { mode, rowWidth, width: widthOf, setWidth } = useRightPanel();
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const titleId = useId();
  const frameRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const dragRef = useRef<{ right: number } | null>(null);

  const max = maxWidthFor(mode, rowWidth);
  const stored = clampWidth(widthOf(panel), max);
  const width = dragWidth ?? stored;
  const motion = reduced ? 'none' : `${TRANSITION_MS}ms ${EASING}`;
  const sheet = useSheetDrag(onClose, mode === 'sheet');

  /* What had focus when the panel opened, read before the body takes it for itself. */
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (
      open &&
      active instanceof HTMLElement &&
      active !== document.body &&
      !frameRef.current?.contains(active)
    ) {
      opener.current = active;
    }
  }, [open, panel, openedBy]);

  const focusBack = useCallback(() => {
    const fallback = returnFocusId != null ? document.getElementById(returnFocusId) : null;
    const target = opener.current?.isConnected ? opener.current : fallback;
    // A toggle button that a pointer closed the panel from is not refocused: it would show a ring and its tooltip for a focus
    // the person never moved there. A field is, and so is everything after a key.
    if (target != null && (!(target instanceof HTMLButtonElement) || lastInputWasKeyboard())) {
      target.focus();
    }
  }, [returnFocusId]);

  const close = useCallback(() => {
    onClose();
    focusBack();
  }, [onClose, focusBack]);

  const onHandleDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || frameRef.current == null) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { right: frameRef.current.getBoundingClientRect().right };
    setDragWidth(stored);
  };
  const onHandleMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (dragRef.current == null) {
      return;
    }
    setDragWidth(clampWidth(dragRef.current.right - event.clientX, max));
  };
  const onHandleUp = () => {
    if (dragRef.current == null) {
      return;
    }
    dragRef.current = null;
    setDragWidth((current) => {
      if (current != null) {
        setWidth(panel, current);
      }
      return null;
    });
  };
  const onHandleKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    const next = keyboardWidth(event.key, event.shiftKey, stored, max);
    if (next == null) {
      return;
    }
    event.preventDefault();
    setWidth(panel, next);
  };

  // A drag that ends where the window cannot tell (a blur) must not leave the panel stuck mid-drag.
  useEffect(() => {
    const cancel = () => {
      dragRef.current = null;
      setDragWidth(null);
    };
    window.addEventListener('blur', cancel);
    return () => window.removeEventListener('blur', cancel);
  }, []);

  const handle = mode === 'column' && (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={resizeLabel}
      aria-valuenow={width}
      aria-valuemin={PANEL_MIN_WIDTH}
      aria-valuemax={max}
      tabIndex={open ? 0 : -1}
      data-testid="right-panel-handle"
      data-dragging={dragWidth != null ? 'true' : 'false'}
      className={cn(
        /* The line is 4px; what a finger can hit is 24px. */
        'group absolute top-0 left-0 z-20 flex h-full w-2 cursor-col-resize touch-none pointer-coarse:w-6',
        'focus-visible:outline-none',
      )}
      onPointerDown={onHandleDown}
      onPointerMove={onHandleMove}
      onPointerUp={onHandleUp}
      onPointerCancel={onHandleUp}
      onKeyDown={onHandleKey}
      onDoubleClick={() => setWidth(panel, clampWidth(PANEL_DEFAULT_WIDTH[panel], max))}
    >
      <span
        aria-hidden="true"
        className={cn(
          'group-hover:bg-border-medium group-active:bg-border-heavy h-full w-1 transition-colors',
          'group-focus-visible:bg-border-heavy',
          dragWidth != null && 'bg-border-heavy',
        )}
      />
    </div>
  );

  const header = (heading: ReactNode) => (
    <div className="border-border-light flex h-[52px] shrink-0 items-center gap-2 border-b pr-2 pl-4">
      {heading}
      {headerExtra}
      {mode === 'column' ? (
        <button type="button" aria-label={closeLabel} onClick={close} className={CLOSE_CLASS}>
          <X className="size-5" aria-hidden="true" />
        </button>
      ) : (
        <DialogPrimitive.Close aria-label={closeLabel} className={CLOSE_CLASS}>
          <X className="size-5" aria-hidden="true" />
        </DialogPrimitive.Close>
      )}
    </div>
  );

  // The body (title included) shows once the frame has nearly its width, and goes first on the way back: a title drawn in a
  // frame that is still a sliver is the ghost word the person saw mid-transition.
  const bodyStyle = reduced
    ? undefined
    : {
        opacity: open ? 1 : 0,
        transition: open
          ? `opacity 160ms ease ${Math.round(TRANSITION_MS * 0.6)}ms`
          : 'opacity 90ms ease',
      };

  if (mode === 'column') {
    return (
      <aside
        ref={(node) => {
          frameRef.current = node;
        }}
        id={panelId}
        aria-label={title}
        data-testid="right-panel-column"
        data-panel={panel}
        data-state={open ? 'open' : 'closed'}
        inert={open ? undefined : ''}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.defaultPrevented && !keepsEscape(event.target)) {
            event.stopPropagation();
            close();
          }
        }}
        className="bg-surface-primary text-text-primary relative h-full shrink-0 overflow-hidden"
        style={{
          width: open ? width : 0,
          transition: dragWidth != null || reduced ? 'none' : `width ${motion}`,
        }}
      >
        <div
          className="border-border-light flex h-full flex-col border-l"
          style={{ width, ...bodyStyle }}
        >
          {!bare &&
            header(<h2 className="min-w-0 flex-1 truncate text-base font-semibold">{title}</h2>)}
          <div
            key={panel}
            className="motion-safe:animate-in motion-safe:fade-in flex min-h-0 flex-1 flex-col motion-safe:duration-200"
          >
            {children}
          </div>
        </div>
        {handle}
      </aside>
    );
  }

  let transform = 'translateY(100%)';
  if (open) {
    transform = sheet.offset > 0 ? `translateY(${sheet.offset}px)` : 'none';
  }
  return (
    <DialogPrimitive.Root open onOpenChange={(next) => !next && close()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          className="bg-surface-overlay/50 fixed inset-0 z-[130]"
          style={{ opacity: open ? 1 : 0, transition: reduced ? 'none' : `opacity ${motion}` }}
        />
        <DialogPrimitive.Content
          ref={(node) => {
            contentRef.current = node;
            frameRef.current = node;
          }}
          id={panelId}
          aria-describedby={undefined}
          aria-labelledby={titleId}
          tabIndex={-1}
          onEscapeKeyDown={(event) => {
            if (keepsEscape(event.target)) {
              event.preventDefault();
            }
          }}
          // Focus lands on the frame, not on its first control: the close button would start out ringed.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            focusBack();
          }}
          data-testid="right-panel-sheet"
          data-panel={panel}
          data-state={open ? 'open' : 'closed'}
          className={cn(
            'border-border-light bg-surface-dialog text-text-primary fixed z-[140] flex flex-col overflow-hidden shadow-lg focus-visible:!outline-none',
            'high-contrast:border high-contrast:border-solid high-contrast:border-border-medium',
            'rounded-t-theme-surface inset-x-0 bottom-0 border-t',
            fit ? 'max-h-[86dvh]' : 'h-[86dvh]',
            // Taking control of a browser: the screen is the whole point, so the sheet takes the full height.
            'has-[[data-screen-view]]:h-[var(--app-height,100dvh)] has-[[data-screen-view]]:rounded-t-none',
          )}
          style={{
            transform,
            transition: reduced || sheet.dragging ? 'none' : `transform ${motion}`,
          }}
        >
          <div
            {...sheet.handlers}
            data-testid="right-panel-grab"
            className="grid h-6 shrink-0 cursor-grab touch-none place-items-center active:cursor-grabbing"
          >
            <span aria-hidden="true" className="bg-border-heavy h-1 w-9 rounded-full" />
          </div>
          {bare ? (
            <DialogPrimitive.Title id={titleId} className="sr-only">
              {title}
            </DialogPrimitive.Title>
          ) : (
            header(
              <DialogPrimitive.Title
                id={titleId}
                className="text-text-primary min-w-0 flex-1 truncate text-base font-semibold"
              >
                {title}
              </DialogPrimitive.Title>,
            )
          )}
          <div
            key={panel}
            className="motion-safe:animate-in motion-safe:fade-in flex min-h-0 flex-1 flex-col motion-safe:duration-200"
            style={bodyStyle}
          >
            {children}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
