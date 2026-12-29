import { useState, useEffect, useRef, useCallback, startTransition } from 'react';
import { useRecoilValue } from 'recoil';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useMediaQuery } from '@librechat/client';
import {
  useFileMap,
  useAgentsMap,
  useAuthContext,
  useReplyAlerts,
  useUnseenBadge,
  useReplyWatcher,
  useSearchEnabled,
  useCatalogWarmup,
  useMessagesRetention,
  useAssistantsMap,
  useUnseenConversations,
} from '~/hooks';
import {
  PromptGroupsProvider,
  AssistantsMapContext,
  AgentsMapContext,
  SetConvoProvider,
  FileMapContext,
  MCPAppsPolicyProvider,
} from '~/Providers';
import {
  UnifiedSidebar,
  MOBILE_DRAWER_WIDTH_VAR,
  MOBILE_DRAWER_STRIP_WIDTH,
  MOBILE_DRAWER_FULL_WIDTH,
} from '~/components/UnifiedSidebar';
import {
  CodeHighlightThrottleContext,
  normalizeCodeHighlightThrottleMs,
} from '~/components/Chat/Messages/Content/Parts/useLazyHighlight';
import { ComposerHostProvider, appComposerHost } from '~/Providers/ComposerHostContext';
import { StreamHostProvider, appStreamHost } from '~/Providers/StreamHostContext';
import KeyboardShortcutsDialog from '~/components/Nav/KeyboardShortcutsDialog';
import { SteerHostProvider, appSteerHost } from '~/Providers/SteerHostContext';
import { ChatHostProvider, appChatHost } from '~/Providers/ChatHostContext';
import KeyboardDeleteDialog from '~/components/Nav/KeyboardDeleteDialog';
import { useUserTermsQuery, useGetStartupConfig } from '~/data-provider';
import { MobileDrawerScrim } from '~/components/UnifiedSidebar/mobile';
import AnalyticsConsent from '~/components/System/AnalyticsConsent';
import BootGate, { BootWaiting } from '~/components/Boot/BootGate';
import useKeptBoot from '~/components/Boot/useKeptBoot';
import { ownerOf } from '~/components/Boot/bootCopy';
import useKeyboardShortcuts from '~/hooks/useKeyboardShortcuts';
import { canClaimWelcomeFocus, isTouchFirst } from '~/components/Chat/welcome';
import { mainTextareaId } from '~/common';
import useDrawerDismiss from '~/hooks/Nav/useDrawerDismiss';
import useSidebarToggle from '~/hooks/Nav/useSidebarToggle';
import useSidebarState from '~/hooks/Nav/useSidebarState';
import { TermsAndConditionsModal } from '~/components/ui';
import useDrawerSwipe from '~/hooks/Nav/useDrawerSwipe';
import ChatSettingsProvider from './ChatSettings';
import { useHealthCheck } from '~/data-provider';
import { Banner } from '~/components/Banners';
import ChatRecord from './Record';
/** TENANT-ONLY (components/Guide): a page of the guide opened over where the person is. */
import GuideSheetHost from '~/components/Guide/GuideSheetHost';
import store from '~/store';
import useIsPerson, { PERSON_PAGES } from '~/utils/person';
/** TENANT-ONLY (see hooks/useTenantInbox.ts). Must never reach a pr/* branch. */
import useTenantInbox from '~/hooks/useTenantInbox';
/** TENANT-ONLY (see hooks/useKeyboardInset.ts). Must never reach a pr/* branch. */
import useKeyboardInset from '~/hooks/useKeyboardInset';
/** TENANT-ONLY (components/RightPanel): a panel's deep link on a route with no panel slot goes to a new chat. */
import useDeepLinkRedirect from '~/components/RightPanel/useDeepLinkRedirect';
/** TENANT-ONLY (hooks/useNotificationOpen.ts): a tap on a push opens its target in the window that is already open. */
import useNotificationOpen from '~/hooks/useNotificationOpen';
/** TENANT-ONLY (components/FirstMinutes): a new account opens on its first screens in place of the new chat. */
import { useFirstMinutesDue } from '~/components/FirstMinutes/account';

/** Isolates the unseen-reply subscription so its updates re-render only this node, not `Root`. */
function ReplyNotifications() {
  const replyState = useUnseenConversations();
  useReplyWatcher();
  useUnseenBadge(replyState?.unseen.length ?? 0);
  useReplyAlerts(replyState);
  return null;
}

/** Isolates the route subscription that keeps the routed conversation's history cached. */
function MessagesRetention() {
  useMessagesRetention();
  return null;
}

/** Isolates keyboard shortcut listeners so they only mount after auth. */
function KeyboardShortcutsProvider() {
  useKeyboardShortcuts();
  return (
    <>
      <KeyboardShortcutsDialog />
      <KeyboardDeleteDialog />
    </>
  );
}

function RootLayout() {
  const [showTerms, setShowTerms] = useState(false);
  const [bannerHeight, setBannerHeight] = useState(0);
  /** TENANT-ONLY (components/Boot): the skeleton covers the app until it can draw itself; once. */
  const [booted, setBooted] = useState(false);
  const finishBoot = useCallback(() => setBooted(true), []);
  /** What asked for the caret while the app was invisible got nothing: hand the composer the focus it was due. */
  useEffect(() => {
    if (booted && !isTouchFirst() && canClaimWelcomeFocus()) {
      document.getElementById(mainTextareaId)?.focus();
    }
  }, [booted]);
  /** Shared with the drawer so the two agree on the breakpoint-transition frame. */
  const {
    isSmallScreen,
    expanded: sidebarExpanded,
    setExpanded: setSidebarExpanded,
  } = useSidebarState();
  /** The one path drawer mutations take: it kicks the slide imperatively and
   *  defers the Recoil flip, so a large conversation cannot stall first motion. */
  const { setSidebarOpen } = useSidebarToggle();
  /** The drawer snaps under reduced motion (see kickDrawerAnimation),
   *  so the scrim must not keep fading on its own. */
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  /** Off by default, matching the drawer that covers the screen and closes by
   *  swipe. Opting in narrows it and gives the strip a dismiss target. */
  const drawerStrip = useRecoilValue(store.mobileDrawerStrip);
  const newChatSwitchToHistory = useRecoilValue(store.newChatSwitchToHistory);
  const paneRef = useRef<HTMLDivElement>(null);
  /** Keyed off the committed state rather than the scrim's own click, because
   *  the header button, Escape, conversation selection and the bottom bar all
   *  close the drawer too. */
  const { isSliding, onScrimClick } = useDrawerDismiss({
    expanded: sidebarExpanded,
    isSmallScreen,
    prefersReducedMotion,
    paneRef,
    setOpen: setSidebarOpen,
  });
  /** Focus handoff lives in the drawer header's own expanded-effect — the
   * commit drives it, so every opener (button, swipe) is covered without a
   * timer racing the deferred state flip. */
  const handleDrawerOpenChange = useCallback(
    (next: boolean) => {
      startTransition(() => {
        setSidebarExpanded(next);
      });
    },
    [setSidebarExpanded],
  );
  const { isAuthenticated, logout, user } = useAuthContext();
  const person = useIsPerson();
  const { pathname } = useLocation();
  /** Releases feature-catalog queries after first paint on browser idle. */
  useCatalogWarmup(isAuthenticated);

  useDrawerSwipe({
    paneRef,
    /** Auth gates the whole tree below (`return null`), so the swipe surfaces
     * only exist once authenticated — enabling earlier would attach to
     * nothing and never re-run when they mount. */
    enabled: isSmallScreen && isAuthenticated,
    open: sidebarExpanded,
    onOpenChange: handleDrawerOpenChange,
  });

  useHealthCheck(isAuthenticated);
  /** Out-of-band messages from the dispatch layer, rendered as they arrive. */
  useTenantInbox(isAuthenticated && !person);
  /** The keyboard of a phone must never cover the composer. */
  useKeyboardInset();
  useDeepLinkRedirect(isAuthenticated);
  /** A tap on a push opens its target here when the app is already open. */
  useNotificationOpen();

  const assistantsMap = useAssistantsMap({ isAuthenticated });
  const agentsMap = useAgentsMap({ isAuthenticated });
  const fileMap = useFileMap({ isAuthenticated });
  useKeptBoot(isAuthenticated ? ownerOf(user) : undefined);

  const { data: config, isSuccess: isConfigReady, error: configError } = useGetStartupConfig();
  const { data: termsData } = useUserTermsQuery({
    enabled: isAuthenticated && config?.interface?.termsOfService?.modalAcceptance === true,
  });
  const firstMinutesDue = useFirstMinutesDue(config, termsData?.termsAccepted);
  const highlightThrottleMs = normalizeCodeHighlightThrottleMs(
    config?.interface?.codeHighlightThrottleMs,
  );

  useSearchEnabled(isAuthenticated);

  useEffect(() => {
    if (termsData) {
      setShowTerms(!termsData.termsAccepted);
    }
  }, [termsData]);

  /** The overscroll guard in style.css keys off this attribute: drawer mode is decided
   *  against the scaled root font size, which a media query cannot read. */
  useEffect(() => {
    const root = document.documentElement;
    root.toggleAttribute('data-drawer-nav', isSmallScreen);
    return () => root.removeAttribute('data-drawer-nav');
  }, [isSmallScreen]);

  const handleAcceptTerms = () => {
    setShowTerms(false);
  };

  const handleDeclineTerms = () => {
    setShowTerms(false);
    logout('/login?redirect=false');
  };

  /** A terms dialog waiting for an answer is the app's first screen: the reads behind it are refused until then. */
  const holdBoot = !booted && !showTerms;

  if (!isAuthenticated) {
    return <BootWaiting />;
  }

  if (firstMinutesDue) {
    return <Navigate to="/welcome" replace={true} />;
  }

  /* TENANT-ONLY: somebody only in a team has their own pages; the installation's are not drawn, so nothing of them is asked. */
  if (person && !PERSON_PAGES.test(pathname)) {
    return <Navigate to="/c/new" replace={true} />;
  }

  return (
    <CodeHighlightThrottleContext.Provider value={highlightThrottleMs}>
      <SetConvoProvider>
        <FileMapContext.Provider value={fileMap}>
          <AssistantsMapContext.Provider value={assistantsMap}>
            <AgentsMapContext.Provider value={agentsMap}>
              <PromptGroupsProvider>
                {holdBoot && <BootGate onReady={finishBoot} />}
                <Banner onHeightChange={setBannerHeight} />
                {/* The visible height while the phone's keyboard is up (`useKeyboardInset`), else `100dvh`. */}
                <div
                  /* Unseen rather than unmounted while booting: it reads and lays out. Invisible, so that nothing in it can be
                   * clicked, focused or announced under the skeleton. */
                  className={holdBoot ? 'invisible relative flex' : 'relative flex'}
                  style={{
                    height: `calc(var(--app-height, 100dvh) - ${bannerHeight}px)`,
                    top: 'var(--app-top, 0px)',
                  }}
                >
                  <div
                    className="relative z-0 flex h-full w-full overflow-hidden"
                    /** Drawer width also defines the uncovered dismiss strip. */
                    style={
                      {
                        [MOBILE_DRAWER_WIDTH_VAR]: drawerStrip
                          ? MOBILE_DRAWER_STRIP_WIDTH
                          : MOBILE_DRAWER_FULL_WIDTH,
                      } as React.CSSProperties
                    }
                  >
                    {/* The drawer stops being painted once it is closed and
                        settled, so it needs the same travel window the scrim and
                        the pane's `inert` read. */}
                    <UnifiedSidebar
                      isSliding={isSliding}
                      switchToHistory={newChatSwitchToHistory}
                    />
                    <div
                      ref={paneRef}
                      data-testid="app-pane"
                      /** Focus target of last resort when the drawer closes on a
                       *  route that renders no opener. Not in the tab order. */
                      tabIndex={-1}
                      className="relative isolate flex h-full max-w-full flex-1 flex-col overflow-hidden focus:outline-hidden"
                      /** Keep the live conversation out of the drawer's compositor animation. */
                      /** Recoil's flip is deferred past the opening frames and
                       *  the closing transition outlives it at the other end, so
                       *  `isSliding` covers the travel `sidebarExpanded` brackets
                       *  too late and drops too early. */
                      inert={isSmallScreen && (sidebarExpanded || isSliding) ? '' : undefined}
                    >
                      <MCPAppsPolicyProvider
                        startupConfig={config}
                        ready={isConfigReady && configError == null}
                        userId={user?.id}
                      >
                        <Outlet />
                      </MCPAppsPolicyProvider>
                    </div>
                    {/* Without the strip the scrim exists only for the travel:
                      through a close that began while the strip was still on
                      (disabling it unmounts the scrim at once, but the drawer
                      needs the whole transition to widen), and through an open
                      the deferred flip has not committed yet. Once expanded
                      lands, a full-width drawer covers it, so keeping it
                      mounted would only expose a duplicate dismiss control. */}
                    {isSmallScreen && (drawerStrip || (isSliding && !sidebarExpanded)) && (
                      <MobileDrawerScrim
                        expanded={sidebarExpanded}
                        isSliding={isSliding}
                        prefersReducedMotion={prefersReducedMotion}
                        onClick={onScrimClick}
                      />
                    )}
                  </div>
                </div>
              </PromptGroupsProvider>
              <KeyboardShortcutsProvider />
              <GuideSheetHost />
              <ReplyNotifications />
              <MessagesRetention />
              <AnalyticsConsent
                gtmId={config?.analyticsGtmId}
                consentRequired={config?.interface?.analyticsConsent !== false}
              />
            </AgentsMapContext.Provider>
            {config?.interface?.termsOfService?.modalAcceptance === true && (
              <TermsAndConditionsModal
                open={showTerms}
                onOpenChange={setShowTerms}
                onAccept={handleAcceptTerms}
                onDecline={handleDeclineTerms}
                title={config.interface.termsOfService.modalTitle}
                modalContent={config.interface.termsOfService.modalContent}
              />
            )}
          </AssistantsMapContext.Provider>
        </FileMapContext.Provider>
      </SetConvoProvider>
    </CodeHighlightThrottleContext.Provider>
  );
}

export default function Root() {
  return (
    <>
      <ChatRecord />
      <ChatSettingsProvider>
        <SteerHostProvider host={appSteerHost}>
          <ChatHostProvider host={appChatHost}>
            <StreamHostProvider host={appStreamHost}>
              <ComposerHostProvider host={appComposerHost}>
                <RootLayout />
              </ComposerHostProvider>
            </StreamHostProvider>
          </ChatHostProvider>
        </SteerHostProvider>
      </ChatSettingsProvider>
    </>
  );
}
