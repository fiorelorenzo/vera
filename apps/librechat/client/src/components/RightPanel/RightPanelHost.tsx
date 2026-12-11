/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The right panel slot (LOR-678): the one place at the right of the chat, holding at most one panel. It reads which
 * panel is open from the `rightPanel` atom (so opening one closes the other), keeps the frame mounted while it plays its
 * exit, and fills it with the browser panel or the agent panel, each loaded the first time it opens. It is also the one
 * reader of what asks for a panel from outside: a deep link (`?browser=<profile>`, `&control=1`, `&ask=<gate>`,
 * `?task=<run>`, cleaned from the URL once read), a push, a chip's or a launch card's "open" on an agent, a chat line's "show".
 *
 * Mounted once, in `Presentation`, inside the browser provider so the browser panel reads the live stream. Draws nothing
 * for a panel this deployment does not have (no live browser, no dispatch layer).
 */
import { lazy, Suspense, useCallback, useContext, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useRecoilState, useRecoilValue } from 'recoil';
import { useMediaQuery } from '@librechat/client';
import { mainTextareaId } from '~/common';
import { BROWSER_BUTTON_ID, BROWSER_PANEL_ID } from '~/components/Chat/BrowserPanel/ids';
import { BrowserLiveContext } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import { OPEN_AGENT_EVENT } from '~/components/Chat/Agents/agentBus';
import { TRANSITION_MS } from '~/components/UnifiedSidebar/constants';
import { useDispatchEnabled } from '~/hooks/useTenantRunPanel';
import { useLocalize } from '~/hooks';
import store from '~/store';
import { Loading } from '~/components/Loading';
import { OPEN_RIGHT_PANEL_EVENT } from './rightPanelBus';
import { useRightPanel } from './RightPanelContext';
import RightPanelShell from './RightPanelShell';
import { TASKS_PANEL_ID, agentChipId } from './ids';
import { intentFromSearch, panelFor, withoutDeepLink } from './rightPanelModel';
import type { RightPanelId, RightPanelIntent } from './rightPanelModel';
import usePresence from './usePresence';

const BrowserPanelBody = lazy(() => import('~/components/Chat/BrowserPanel/BrowserPanelBody'));
const AgentPanel = lazy(() => import('~/components/Chat/Agents/AgentPanel'));

export default function RightPanelHost() {
  const live = useContext(BrowserLiveContext);
  const dispatchEnabled = useDispatchEnabled();
  const localize = useLocalize();
  const { mode } = useRightPanel();
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const location = useLocation();
  const navigate = useNavigate();
  const [panel, setPanel] = useRecoilState(store.rightPanel);
  const [intent, setIntent] = useRecoilState(store.rightPanelIntent);
  const openAgent = useRecoilValue(store.agentPanelRun);

  const hasBrowser = live != null;
  const available = panel === 'browser' ? hasBrowser : panel === 'tasks' && dispatchEnabled;

  // The last panel that was open keeps the frame while it leaves, and a switch from one to the other swaps the body in
  // the frame that is already there.
  const last = useRef<RightPanelId>('browser');
  if (panel != null) {
    last.current = panel;
  }
  const displayed = panel ?? last.current;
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
      const target = panelFor(next);
      if ((target === 'browser' && !hasBrowser) || (target === 'tasks' && !dispatchEnabled)) {
        return;
      }
      setIntent(next);
      setPanel(target);
    },
    [hasBrowser, dispatchEnabled, setIntent, setPanel],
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

  // What a component asks for: a chip's or a card's "open" on an agent, a chat line, a worker's screen.
  useEffect(() => {
    const onTask = (event: Event) => {
      const identifier = (event as CustomEvent<unknown>).detail;
      if (typeof identifier === 'string') {
        open({ task: identifier, stamp: Date.now() });
      }
    };
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<RightPanelIntent>).detail;
      if (detail != null && typeof detail === 'object') {
        open(detail);
      }
    };
    window.addEventListener(OPEN_AGENT_EVENT, onTask);
    window.addEventListener(OPEN_RIGHT_PANEL_EVENT, onOpen);
    return () => {
      window.removeEventListener(OPEN_AGENT_EVENT, onTask);
      window.removeEventListener(OPEN_RIGHT_PANEL_EVENT, onOpen);
    };
  }, [open]);

  if (!mounted) {
    return null;
  }

  const browser = displayed === 'browser';
  // Focus goes back to the chip of the agent that was open, when it is still there.
  const agentChip = openAgent != null ? agentChipId(openAgent) : null;
  const tasksFocus =
    agentChip != null && document.getElementById(agentChip) != null ? agentChip : mainTextareaId;
  return (
    <RightPanelShell
      panel={displayed}
      panelId={browser ? BROWSER_PANEL_ID : TASKS_PANEL_ID}
      title={localize(browser ? 'com_ui_browser_live_title' : 'com_ui_agents_panel_title')}
      closeLabel={localize(browser ? 'com_ui_browser_live_close' : 'com_ui_agents_panel_close')}
      resizeLabel={localize('com_ui_right_panel_resize')}
      returnFocusId={browser ? BROWSER_BUTTON_ID : tasksFocus}
      open={shown}
      onClose={() => setPanel(null)}
    >
      <Suspense fallback={<Loading label={localize('com_ui_loading')} />}>
        {browser ? (
          <BrowserPanelBody intent={intent?.browser} onIntentUsed={() => setIntent(null)} />
        ) : (
          <AgentPanel intent={intent} onIntentUsed={() => setIntent(null)} />
        )}
      </Suspense>
    </RightPanelShell>
  );
}
