/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What everything that draws or opens a right panel shares (LOR-678): how the open panel sits (a column beside the chat,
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
import { useRecoilValue } from 'recoil';
import { useMediaQuery } from '@librechat/client';
import store from '~/store';
import { PHONE_QUERY, pickMode, readWidth, writeWidth } from './rightPanelModel';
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

export function RightPanelProvider({ children }: { children: ReactNode }) {
  const phone = useMediaQuery(PHONE_QUERY);
  const sentinel = useRef<HTMLSpanElement>(null);
  const rowWidth = useRowWidth(sentinel);
  const open = useRecoilValue(store.rightPanel);
  const [widths, setWidths] = useState<Record<RightPanelId, number>>(() => ({
    browser: readWidth(localStorage, 'browser'),
    tasks: readWidth(localStorage, 'tasks'),
  }));

  const setWidth = useCallback((panel: RightPanelId, next: number) => {
    setWidths((previous) => (previous[panel] === next ? previous : { ...previous, [panel]: next }));
    writeWidth(localStorage, panel, next);
  }, []);
  const width = useCallback((panel: RightPanelId) => widths[panel], [widths]);

  const mode = pickMode(phone, rowWidth, widths[open ?? 'browser']);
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
