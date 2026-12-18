/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The right panel slot: the one place at the right of the chat, holding at most one panel. It reads which
 * panel is open from the `rightPanel` atom (so opening one closes the other), keeps the frame mounted while it plays its
 * exit, and fills it with the browser panel, loaded the first time it opens. It is also the one
 * reader of what asks for a panel from outside: a deep link (`?browser=<profile>`, `&control=1`, `&ask=<gate>`,
 * cleaned from the URL once read), a push, a chat line's "show".
 *
 * Mounted once, in `Presentation`, inside the browser provider so the browser panel reads the live stream. Draws nothing
 * for a panel this deployment does not have (no live browser).
 */
import { lazy, Suspense, useCallback, useContext, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useRecoilState } from 'recoil';
import { useMediaQuery } from '@librechat/client';
import { BROWSER_BUTTON_ID, BROWSER_PANEL_ID } from '~/components/Chat/BrowserPanel/ids';
import { BrowserLiveContext } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import { TRANSITION_MS } from '~/components/UnifiedSidebar/constants';
import { useLocalize } from '~/hooks';
import store from '~/store';
import { Loading } from '~/components/Loading';
import { OPEN_RIGHT_PANEL_EVENT } from './rightPanelBus';
import { useRightPanel } from './RightPanelContext';
import RightPanelShell from './RightPanelShell';
import { intentFromSearch, withoutDeepLink } from './rightPanelModel';
import type { RightPanelIntent } from './rightPanelModel';
import usePresence from './usePresence';

const BrowserPanelBody = lazy(() => import('~/components/Chat/BrowserPanel/BrowserPanelBody'));

export default function RightPanelHost() {
  const live = useContext(BrowserLiveContext);
  const localize = useLocalize();
  const { mode } = useRightPanel();
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const location = useLocation();
  const navigate = useNavigate();
  const [panel, setPanel] = useRecoilState(store.rightPanel);
  const [intent, setIntent] = useRecoilState(store.rightPanelIntent);

  const hasBrowser = live != null;
  const available = hasBrowser;

  const { mounted, shown } = usePresence(panel != null && available, reduced ? 0 : TRANSITION_MS);

  // A panel remembered open (the browser column) is not remembered into a window too narrow for a column: it would greet
  // the person with a drawer over the chat. Declared before the deep-link effect, so a link that asks for it still wins.
  const first = useRef(true);
  useEffect(() => {
    if (first.current && mode !== 'column') {
      setPanel(null);
    }
    first.current = false;
    // Only the first render: the mode may change later, and that is the person's own resize.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = useCallback(
    (next: RightPanelIntent) => {
      if (!hasBrowser) {
        return;
      }
      setIntent(next);
      setPanel('browser');
    },
    [hasBrowser, setIntent, setPanel],
  );

  // A deep link: read once, then dropped from the URL so a reload or a share does not reopen it.
  useEffect(() => {
    const wanted = intentFromSearch(location.search, Date.now());
    const cleaned = withoutDeepLink(location.search);
    if (cleaned == null) {
      return;
    }
    if (wanted != null) {
      open(wanted);
    }
    navigate(
      {
        pathname: location.pathname,
        search: cleaned === '' ? '' : `?${cleaned}`,
        hash: location.hash,
      },
      { replace: true },
    );
  }, [location.search, location.pathname, location.hash, open, navigate]);

  // What a component asks for: a chat line's "show".
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<RightPanelIntent>).detail;
      if (detail != null && typeof detail === 'object') {
        open(detail);
      }
    };
    window.addEventListener(OPEN_RIGHT_PANEL_EVENT, onOpen);
    return () => {
      window.removeEventListener(OPEN_RIGHT_PANEL_EVENT, onOpen);
    };
  }, [open]);

  if (!mounted) {
    return null;
  }

  return (
    <RightPanelShell
      panel="browser"
      panelId={BROWSER_PANEL_ID}
      title={localize('com_ui_browser_live_title')}
      closeLabel={localize('com_ui_browser_live_close')}
      resizeLabel={localize('com_ui_right_panel_resize')}
      returnFocusId={BROWSER_BUTTON_ID}
      open={shown}
      onClose={() => setPanel(null)}
    >
      <Suspense fallback={<Loading label={localize('com_ui_loading')} />}>
        <BrowserPanelBody intent={intent?.browser} onIntentUsed={() => setIntent(null)} />
      </Suspense>
    </RightPanelShell>
  );
}
