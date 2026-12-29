/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The right panel slot: the one place at the right of the chat, holding at most one panel: the browser panel (the
 * `rightPanel` atom) or a subagent's thread (the presentation's `subagent`), and opening one closes the other. It keeps the
 * frame mounted while it plays its exit; the browser panel is loaded the first time it opens. The questions that wait, opened from
 * their line above the composer, take the same place. It is also the one
 * reader of what asks for a panel from outside: a deep link (`?browser=<profile>`, `&control=1`, `&ask=<gate>`,
 * cleaned from the URL once read), a push, a chat line's "show".
 *
 * Mounted once, in `Presentation`, inside the browser provider so the browser panel reads the live stream. Draws nothing
 * for a panel this deployment does not have (no live browser).
 */
import { lazy, Suspense, useCallback, useContext, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { useRecoilState, useRecoilValue, useSetRecoilState } from 'recoil';
import { artifactsUndocked } from '~/components/Artifacts/state';
import { useMediaQuery } from '@librechat/client';
import { BROWSER_BUTTON_ID, BROWSER_PANEL_ID } from '~/components/Chat/BrowserPanel/ids';
import { guidePanelPageAtom, guidePanelPressAtom } from '~/components/Guide/state';
import { BrowserLiveContext } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import { TRANSITION_MS } from '~/components/UnifiedSidebar/constants';
import { useLocalize } from '~/hooks';
import store from '~/store';
import { Loading } from '~/components/Loading';
import { OPEN_RIGHT_PANEL_EVENT } from './rightPanelBus';
import { useRightPanel } from './RightPanelContext';
import RightPanelShell from './RightPanelShell';
import { QUESTIONS_BUTTON_ID, QUESTIONS_PANEL_ID } from '~/components/Chat/Asks/ids';
import { fitsBesideArtifacts, intentFromSearch, withoutDeepLink } from './rightPanelModel';
import type { RightPanelId, RightPanelIntent } from './rightPanelModel';
import usePresence from './usePresence';

const BrowserPanelBody = lazy(() => import('~/components/Chat/BrowserPanel/BrowserPanelBody'));
const QuestionsPanel = lazy(() => import('~/components/Chat/Asks/QuestionsPanel'));
const GuidePanel = lazy(() => import('~/components/Guide/GuidePanel'));

export default function RightPanelHost({
  newChat = false,
  subagent = null,
  onCloseSubagent,
}: {
  /** The new chat screen, as the chat view decides it: it shows the questions itself. */
  newChat?: boolean;
  /** The selected subagent's thread, which draws its own header and close. */
  subagent?: ReactNode;
  onCloseSubagent?: () => void;
}) {
  const live = useContext(BrowserLiveContext);
  const localize = useLocalize();
  const { mode, rowWidth } = useRightPanel();
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const location = useLocation();
  const navigate = useNavigate();
  const [panel, setPanel] = useRecoilState(store.rightPanel);
  const [intent, setIntent] = useRecoilState(store.rightPanelIntent);
  const setAskFocus = useSetRecoilState(store.askFocus);

  const hasBrowser = live != null;

  const guidePage = useAtomValue(guidePanelPageAtom);
  const guidePress = useAtomValue(guidePanelPressAtom);

  let current: RightPanelId | null = panel === 'browser' && hasBrowser ? 'browser' : null;
  if (panel === 'guide' && guidePage != null) {
    current = 'guide';
  }
  if (panel === 'questions' && !newChat) {
    current = 'questions';
  }
  if (subagent != null) {
    current = 'subagent';
  }
  const { mounted, shown } = usePresence(current != null, reduced ? 0 : TRANSITION_MS);
  /* What was in the slot stays drawn while the frame leaves. */
  const last = useRef<{ kind: RightPanelId; node: ReactNode }>({
    kind: 'browser',
    node: null,
  });
  if (current != null) {
    const pressed = current === 'guide' ? guidePress : null;
    last.current = { kind: current, node: current === 'subagent' ? subagent : pressed };
  }

  /* Where the chat cannot keep its share beside both, whichever of the artifacts pane and this slot opened last stays. */
  const [artifactsVisible, setArtifactsVisible] = useRecoilState(store.artifactsVisibility);
  const artifactId = useRecoilValue(store.currentArtifactId);
  /* Undocked, the pane is in a window of its own and takes no room here. */
  const undocked = useAtomValue(artifactsUndocked);
  const artifactsOpen = !undocked && artifactsVisible === true && artifactId != null;
  const cramped = mode === 'column' && !fitsBesideArtifacts(rowWidth);
  const isOpen = current != null;
  useEffect(() => {
    if (isOpen && cramped && artifactsOpen) {
      setArtifactsVisible(false);
    }
    // Only the slot's opening closes the artifacts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);
  useEffect(() => {
    if (artifactsOpen && cramped && panel != null) {
      setPanel(null);
    }
    // Only the artifacts' opening closes the panel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifactsOpen, artifactId]);

  /* Opening one closes the other: each effect answers only a change of its own side. */
  const hasSubagent = subagent != null;
  useEffect(() => {
    if (hasSubagent) {
      setPanel(null);
    }
  }, [subagent, hasSubagent, setPanel]);
  useEffect(() => {
    if (panel != null && hasSubagent) {
      onCloseSubagent?.();
    }
    // Only the panel's own change closes the subagent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel]);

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
      /* A password asked while a browser works is typed in the chat, above the composer: no panel opens for it. */
      if (next.browser?.ask != null) {
        setAskFocus(next.browser.ask);
        if (!next.browser.control) {
          return;
        }
      }
      if (next.ask != null) {
        setAskFocus(next.ask);
        if (!newChat) {
          setPanel('questions');
        }
        return;
      }
      if (!hasBrowser) {
        return;
      }
      setIntent(next);
      setPanel('browser');
    },
    [hasBrowser, newChat, setAskFocus, setIntent, setPanel],
  );

  useEffect(() => {
    if (newChat && panel === 'questions') {
      setPanel(null);
    }
  }, [newChat, panel, setPanel]);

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

  const kind = last.current.kind;
  const isSubagent = kind === 'subagent';
  const frame = {
    browser: {
      id: BROWSER_PANEL_ID,
      title: localize('com_ui_browser_live_title'),
      close: localize('com_ui_browser_live_close'),
      returnFocusId: BROWSER_BUTTON_ID,
    },
    subagent: {
      id: 'subagent-panel',
      title: localize('com_ui_subagent_thread_panel'),
      close: localize('com_ui_browser_live_close'),
      returnFocusId: undefined,
    },
    questions: {
      id: QUESTIONS_PANEL_ID,
      title: localize('com_ui_waiting_title'),
      close: localize('com_ui_question_panel_close'),
      returnFocusId: QUESTIONS_BUTTON_ID,
    },
    guide: {
      id: 'guide-panel',
      title: localize('com_guide_title'),
      close: localize('com_ui_close'),
      returnFocusId: undefined,
    },
  }[kind];
  return (
    <RightPanelShell
      panel={kind}
      panelId={frame.id}
      title={frame.title}
      closeLabel={frame.close}
      resizeLabel={localize('com_ui_right_panel_resize')}
      returnFocusId={frame.returnFocusId}
      openedBy={last.current.node}
      bare={isSubagent}
      open={shown}
      onClose={() => (isSubagent ? onCloseSubagent?.() : setPanel(null))}
    >
      {isSubagent ? (
        last.current.node
      ) : (
        <Suspense fallback={<Loading label={localize('com_ui_loading')} />}>
          {kind === 'questions' && <QuestionsPanel />}
          {kind === 'guide' && <GuidePanel />}
          {kind === 'browser' && (
            <BrowserPanelBody intent={intent?.browser} onIntentUsed={() => setIntent(null)} />
          )}
        </Suspense>
      )}
    </RightPanelShell>
  );
}
