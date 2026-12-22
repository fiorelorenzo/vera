/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * What everything that draws or opens a right panel shares: how the open panel sits (a column beside the chat,
 * a drawer over its right edge, a bottom sheet on a phone) and how wide each panel is, kept per panel. Mounted once, in
 * `Presentation`, above the header's toggle, the composer's chip and the slot. Which panel is open is the Recoil atom
 * `rightPanel`; this holds only what depends on the screen.
 */
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode, RefObject } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilState, useRecoilValue } from 'recoil';
import { activeSubagentPanel } from '@librechat/chat/react';
import { useMediaQuery } from '@librechat/client';
import store from '~/store';
import { PHONE_QUERY, fitsBeside, pickMode, readWidth, writeWidth } from './rightPanelModel';
import type { RightPanelId, RightPanelMode } from './rightPanelModel';

export interface RightPanelValue {
  mode: RightPanelMode;
  /** The width of the row the chat and the panel share, for the resize handle's bounds. */
  rowWidth: number;
  width: (panel: RightPanelId) => number;
  setWidth: (panel: RightPanelId, width: number) => void;
}

const RightPanelContext = createContext<RightPanelValue | null>(null);

export function useRightPanel(): RightPanelValue {
  const value = useContext(RightPanelContext);
  if (value == null) {
    throw new Error('useRightPanel needs a RightPanelProvider above it');
  }
  return value;
}

/** The context if there is one: the header's toggle and the chip draw nothing where there is no slot. */
export function useOptionalRightPanel(): RightPanelValue | null {
  return useContext(RightPanelContext);
}

/**
 * The width of the row the sentinel sits in (the presentation): the conversations sidebar takes its share of the window
 * too, so the window's width is not the room. Without a measurable row (no layout) it falls back to the window.
 */
function useRowWidth(sentinel: RefObject<HTMLElement>): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useLayoutEffect(() => {
    const row = sentinel.current?.parentElement;
    const measure = () => {
      const measured = row?.clientWidth ?? 0;
      setWidth(measured > 0 ? measured : window.innerWidth);
    };
    measure();
    if (row == null || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [sentinel]);
  return width;
}

/**
 * The panel is always beside the chat from 768px up, so where the narrowest one does not fit beside the open conversation list,
 * the list folds to its rail and comes back when the panel closes. A person who opens the list again keeps it.
 */
function useFoldedList(open: boolean, mode: RightPanelMode, rowWidth: number): void {
  const [expanded, setExpanded] = useRecoilState(store.sidebarExpanded);
  const folded = useRef(false);
  const declined = useRef(false);
  useLayoutEffect(() => {
    if (!open || mode !== 'column') {
      declined.current = false;
      if (folded.current) {
        folded.current = false;
        setExpanded(true);
      }
      return;
    }
    if (folded.current && expanded) {
      folded.current = false;
      declined.current = true;
      return;
    }
    if (expanded && !declined.current && !fitsBeside(rowWidth)) {
      folded.current = true;
      setExpanded(false);
    }
  }, [open, mode, rowWidth, expanded, setExpanded]);
}

export function RightPanelProvider({ children }: { children: ReactNode }) {
  const phone = useMediaQuery(PHONE_QUERY);
  const sentinel = useRef<HTMLSpanElement>(null);
  const rowWidth = useRowWidth(sentinel);
  const open = useRecoilValue(store.rightPanel);
  const [widths, setWidths] = useState<Record<RightPanelId, number>>(() => ({
    browser: readWidth(localStorage, 'browser'),
    subagent: readWidth(localStorage, 'subagent'),
  }));

  const setWidth = useCallback((panel: RightPanelId, next: number) => {
    setWidths((previous) => (previous[panel] === next ? previous : { ...previous, [panel]: next }));
    writeWidth(localStorage, panel, next);
  }, []);
  const width = useCallback((panel: RightPanelId) => widths[panel], [widths]);

  const subagent = useAtomValue(activeSubagentPanel)?.host === 'conversation';
  const mode = pickMode(phone);
  useFoldedList(open != null || subagent, mode, rowWidth);
  const value = useMemo<RightPanelValue>(
    () => ({ mode, rowWidth, width, setWidth }),
    [mode, rowWidth, width, setWidth],
  );
  return (
    <RightPanelContext.Provider value={value}>
      {children}
      {/* Measures the row it sits in (see `useRowWidth`); takes no space and says nothing. */}
      <span ref={sentinel} hidden aria-hidden="true" />
    </RightPanelContext.Provider>
  );
}
