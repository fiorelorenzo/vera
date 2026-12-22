/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The frame of every right panel: a header with the title and a close, a
 * body, and one way to open, close and resize that matches the left conversations column. From 768px up it is a
 * column beside the chat that opens by width on the sidebar's own easing and duration (`UnifiedSidebar/constants`),
 * never a drawer, with a drag handle on its left edge; arrow keys move it, Home and End go to the ends, a double click
 * resets it, and the width is kept per panel. Under 768px it is a bottom sheet whose grab handle moves it between half,
 * tall and full height (`useSheetHeight`) and drags it closed. Escape closes it and focus goes back to what opened it. Every motion is behind `prefers-reduced-motion`.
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
import { useFocusTrap, useMediaQuery } from '@librechat/client';
import { EASING, TRANSITION_MS } from '~/components/UnifiedSidebar/constants';
import { cn } from '~/utils';
import { lastInputWasKeyboard } from './lastInput';
import { SHEET_CSS, SHEET_HEIGHTS, useSheetHeight } from './useSheetHeight';
import { useRightPanel } from './RightPanelContext';
import { useLocalize } from '~/hooks';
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
  children: ReactNode;
}

/** Whether a browser's screen is under the person's control inside `node`: the sheet then takes the full height. */
function useScreenView(node: HTMLElement | null): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (node == null) {
      setShown(false);
      return undefined;
    }
    const read = () => setShown(node.querySelector('[data-screen-view]') != null);
    const observer = new MutationObserver(read);
    observer.observe(node, { childList: true, subtree: true });
    read();
    return () => observer.disconnect();
  }, [node]);
  return shown;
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
  children,
}: RightPanelShellProps) {
  const { mode, rowWidth, width: widthOf, setWidth } = useRightPanel();
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const titleId = useId();
  const localize = useLocalize();
  const frameRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const dragRef = useRef<{ right: number } | null>(null);

  const max = maxWidthFor(mode, rowWidth);
  const stored = clampWidth(widthOf(panel), max);
  const width = dragWidth ?? stored;
  const motion = reduced ? 'none' : `${TRANSITION_MS}ms ${EASING}`;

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

  /* The portal attaches the sheet after the first render, so what waits for the node waits for this. */
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const attachSheet = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    frameRef.current = node;
    setContent(node);
  }, []);
  const covering = useScreenView(content);
  const sheet = useSheetHeight({
    enabled: mode === 'sheet',
    open,
    sheet: contentRef,
    covering,
    onClose: close,
  });
  /* Over the whole chat or most of it, the sheet holds the focus; at half the chat above it stays live. */
  const live = sheet.height === 'half' && !covering;
  const modal = mode === 'sheet' && open && !live && content != null;
  /* A change of height must not move the focus off the handle that made it: note where it is before the trap takes it. */
  const held = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const active = document.activeElement;
    held.current =
      active instanceof HTMLElement && contentRef.current?.contains(active) ? active : null;
  }, [modal]);
  useFocusTrap(contentRef, modal);
  /* Otherwise focus lands on the frame: the handle or the close button would start out ringed. */
  useEffect(() => {
    if (modal) {
      (held.current ?? contentRef.current)?.focus();
    }
  }, [modal]);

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

  const hidden = !open || sheet.typing;
  return (
    <DialogPrimitive.Root open modal={false} onOpenChange={(next) => !next && close()}>
      <DialogPrimitive.Portal>
        {live ? null : (
          <div
            data-testid="right-panel-overlay"
            aria-hidden="true"
            className="bg-surface-overlay/50 fixed inset-0 z-[130]"
            style={{ opacity: open ? 1 : 0, transition: reduced ? 'none' : `opacity ${motion}` }}
            onClick={close}
          />
        )}
        <DialogPrimitive.Content
          ref={attachSheet}
          id={panelId}
          aria-modal={modal || undefined}
          aria-describedby={undefined}
          aria-labelledby={titleId}
          tabIndex={-1}
          onEscapeKeyDown={(event) => {
            if (keepsEscape(event.target)) {
              event.preventDefault();
            }
          }}
          /* A tap or focus outside is the chat's own (at half it is live); the overlay closes on its click. */
          onInteractOutside={(event) => event.preventDefault()}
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
          data-height={sheet.height}
          className={cn(
            'border-border-light bg-surface-dialog text-text-primary fixed z-[140] flex flex-col overflow-hidden shadow-lg focus-visible:!outline-none',
            'high-contrast:border high-contrast:border-solid high-contrast:border-border-medium',
            'rounded-t-theme-surface inset-x-0 bottom-0 border-t',
            // Taking control of a browser: the screen is the whole point, so the sheet takes the full height.
            'has-[[data-screen-view]]:!h-[var(--app-height,100dvh)] has-[[data-screen-view]]:rounded-t-none',
          )}
          style={{
            height: sheet.dragged ?? SHEET_CSS[sheet.height],
            transform: hidden ? 'translateY(100%)' : 'none',
            visibility: sheet.typing ? 'hidden' : undefined,
            transition:
              reduced || sheet.dragged != null ? 'none' : `transform ${motion}, height ${motion}`,
          }}
        >
          <div
            {...sheet.handlers}
            role="slider"
            aria-orientation="vertical"
            aria-label={resizeLabel}
            aria-valuemin={1}
            aria-valuemax={SHEET_HEIGHTS.length}
            aria-valuenow={SHEET_HEIGHTS.indexOf(sheet.height) + 1}
            aria-valuetext={localize(`com_ui_sheet_height_${sheet.height}` as const)}
            tabIndex={0}
            data-testid="right-panel-grab"
            className="focus-visible:ring-ring-primary grid h-6 shrink-0 cursor-grab touch-none place-items-center focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset active:cursor-grabbing"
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
