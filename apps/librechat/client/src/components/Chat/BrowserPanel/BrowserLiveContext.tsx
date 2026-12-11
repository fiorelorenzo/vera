/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * One shared view of the live browser for everything that draws it: the header toggle, the panel (in the right panel
 * slot, `components/RightPanel`) and the line a chat message keeps. Mounted once, in `Presentation`, above all three.
 * Whether the panel is open is the slot's `rightPanel` atom: opening the browser panel is choosing it there.
 * With no live browser service behind the deployment it renders its children as they are and provides nothing, so a
 * consumer that finds no context draws the browser as it always did.
 *
 * The panel's stream is connected only while the panel is on screen (open, or on a phone its strip, and the page visible), with
 * pictures: no picture is taken of the host's browsers for a panel nobody is looking at. A second stream, the activity feed (LOR-983), is connected
 * whenever the page is visible (a hidden page pauses both and keeps what they held, LOR-1157): per profile whether it runs, who holds it and when its tabs last moved, with no picture,
 * title or address. It is how the head knows a browser is in use while the panel is closed, and it feeds the activity state.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useRecoilState, useRecoilValue } from 'recoil';
import {
  useBrowserActivityStream,
  useBrowserLiveStream,
  useBrowserPanelEnabled,
} from '~/hooks/useBrowserLive';
import type { BrowserLiveStatus } from '~/hooks/useBrowserLive';
import { BROWSER_BUSY_MS } from '~/hooks/Activity/activityModel';
import type { ActivityFeed } from '~/hooks/Activity/activityModel';
import { liveSummary } from './liveModel';
import type { LiveSelection, LiveState } from './liveModel';
import store from '~/store';

export interface BrowserLiveValue {
  state: LiveState | null;
  /** When the latest state arrived (the page's clock), for the age of a picture. */
  receivedAt: number;
  status: BrowserLiveStatus;
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  /** What the person (or a chat line) last chose to look at; `null` until one did. */
  selection: LiveSelection | null;
  select: (selection: LiveSelection) => void;
  /** Choose and open: what a chat line's "show" does. */
  reveal: (selection: LiveSelection) => void;
  summary: { running: number; tabs: number };
  /** The light activity feed, open whenever the page is visible; `null` until its first event. */
  activity: ActivityFeed | null;
}

export const BrowserLiveContext = createContext<BrowserLiveValue | null>(null);

/** The live browser, or `null` when this deployment has none. */
export function useBrowserLive(): BrowserLiveValue | null {
  return useContext(BrowserLiveContext);
}

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}

function LiveBrowser({ children }: { children: ReactNode }) {
  const [panel, setPanel] = useRecoilState(store.rightPanel);
  const [selection, setSelection] = useState<LiveSelection | null>(null);
  const visible = usePageVisible();
  const open = panel === 'browser';
  // On a phone the head shows a strip with a small picture instead of raising the sheet: it is the panel in its small form.
  const strip = useRecoilValue(store.browserStrip) != null;
  // Connected only while the panel is on screen and the page visible: a closed panel or a hidden page connects nothing, so the
  // host reads no browser (and takes no picture) for nobody. A closed panel forgets what it held, so the header button has no
  // count while it is closed and says so by showing no status at all (`BrowserPanelButton`), not "nothing running". A hidden page
  // only pauses: both streams keep their last state, so what the person sees, and what the head derives from it (a handoff held,
  // a profile driven), is the same when they come back (LOR-1157).
  const stream = useBrowserLiveStream(open || strip, true, !visible);
  const feed = useBrowserActivityStream(true, !visible);
  // The feed's ages are read at the moment the page was hidden, until its first event after the return: nobody was listening
  // meanwhile, so a profile a worker drove must not read as idle (and the panel close) for the silence alone.
  const [frozenAt, setFrozenAt] = useState<number | null>(null);
  useEffect(() => {
    if (!visible) {
      setFrozenAt((previous) => previous ?? Date.now());
    } else if (frozenAt != null && (feed.receivedAt > frozenAt || feed.status === 'unavailable')) {
      setFrozenAt(null);
    }
  }, [visible, frozenAt, feed.receivedAt, feed.status]);
  // A feed that does not come back stops being frozen after one busy window: its silence is then real, and what it held ages out.
  useEffect(() => {
    if (!visible || frozenAt == null) {
      return undefined;
    }
    const timer = window.setTimeout(() => setFrozenAt(null), BROWSER_BUSY_MS);
    return () => window.clearTimeout(timer);
  }, [visible, frozenAt]);
  const activity = useMemo<ActivityFeed | null>(
    () =>
      feed.state == null
        ? null
        : {
            at: feed.state.at,
            receivedAt: feed.receivedAt,
            frozenAt,
            profiles: feed.state.profiles,
          },
    [feed.state, feed.receivedAt, frozenAt],
  );

  // Closing only closes this panel: another panel the person has since opened stays.
  const setOpen = useCallback(
    (next: boolean) =>
      setPanel((current) => {
        if (next) {
          return 'browser';
        }
        return current === 'browser' ? null : current;
      }),
    [setPanel],
  );
  const toggle = useCallback(() => setOpen(!open), [open, setOpen]);
  const reveal = useCallback(
    (next: LiveSelection) => {
      setSelection(next);
      setOpen(true);
    },
    [setOpen],
  );

  const summary = useMemo(() => liveSummary(stream.state), [stream.state]);
  const value = useMemo<BrowserLiveValue>(
    () => ({
      ...stream,
      open,
      setOpen,
      toggle,
      selection,
      select: setSelection,
      reveal,
      summary,
      activity,
    }),
    [stream, open, setOpen, toggle, selection, reveal, summary, activity],
  );
  return <BrowserLiveContext.Provider value={value}>{children}</BrowserLiveContext.Provider>;
}

export function BrowserLiveProvider({ children }: { children: ReactNode }) {
  const enabled = useBrowserPanelEnabled();
  return enabled ? <LiveBrowser>{children}</LiveBrowser> : <>{children}</>;
}
