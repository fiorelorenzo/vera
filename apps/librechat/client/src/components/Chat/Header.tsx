import { memo, useMemo, useState, useEffect } from 'react';
import { useRecoilValue } from 'recoil';
import { useParams } from 'react-router-dom';
import { useIsSubmitting } from '@librechat/chat/react';
import {
  getConfigDefaults,
  Constants,
  PermissionTypes,
  Permissions,
  isForcedTemporaryRetention,
} from 'librechat-data-provider';
import { OpenSidebar, PresetsMenu, NewChat, HeaderMenu } from './Menus';
import { TemporaryChat, TemporaryChatBar } from './TemporaryChat';
import BrowserPanelToggle from './BrowserPanel/BrowserPanelToggle';
import useBookmarksAccess from '~/hooks/Chat/useBookmarksAccess';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import ModelSelector from './Menus/Endpoints/ModelSelector';
import { BackgroundTasksButton } from './BackgroundTasks';
import { isCodeConversation } from './PullRequest/code';
import { TraceButton, useTraceControl } from './Trace';
import { useGetStartupConfig } from '~/data-provider';
import ExportAndShareMenu from './ExportAndShareMenu';
import ChatAudience from './ChatAudience';
import SubagentThreadLink from './SubagentThreadLink';
import { PullRequestChip } from './PullRequest';
import BookmarkMenu from './Menus/BookmarkMenu';
import { useChatContext } from '~/Providers';
import AddMultiConvo from './AddMultiConvo';
import { useHasAccess } from '~/hooks';
import { cn } from '~/utils';
import store from '~/store';

const defaultInterface = getConfigDefaults().interface;

/** Keep one DOM order while sharing the sidebar's scaled drawer breakpoint. */
function Header({
  parentConversationId,
  readOnly = false,
  routePending = false,
}: {
  parentConversationId?: string;
  readOnly?: boolean;
  /** The chat is not set up yet: the picker has nothing to pick for until it is. */
  routePending?: boolean;
}) {
  const { data: startupConfig } = useGetStartupConfig();
  const navVisible = useRecoilValue(store.sidebarShown);
  const isSubmitting = useIsSubmitting(0);
  const isSmallScreen = useDrawerViewport();
  const [hasShownMobileMenu, setHasShownMobileMenu] = useState(false);
  useEffect(() => {
    if (isSmallScreen) setHasShownMobileMenu(true);
  }, [isSmallScreen]);

  /** The mobile row only offers a new chat when there is one to leave. Read
   *  from the route rather than the context conversation, which still holds the
   *  previous chat for a render after a history or link navigation. An unsaved
   *  conversation has no id in the route yet, so absence counts as new too. */
  const { conversationId: routeConversationId } = useParams();
  const isNewChat = routeConversationId == null || routeConversationId === Constants.NEW_CONVO;
  /** The context conversation can still be the previous chat for a render, so it counts only
   *  once it is the routed one. Only a code conversation can have a pull request. */
  const { conversation } = useChatContext();
  const showPullRequest =
    !isNewChat &&
    parentConversationId == null &&
    conversation?.conversationId === routeConversationId &&
    isCodeConversation(conversation);

  const interfaceConfig = useMemo(
    () => startupConfig?.interface ?? defaultInterface,
    [startupConfig],
  );

  const hasAccessToBookmarks = useBookmarksAccess();

  const hasAccessToMultiConvo = useHasAccess({
    permissionType: PermissionTypes.MULTI_CONVO,
    permission: Permissions.USE,
  });

  const hasAccessToTemporaryChat = useHasAccess({
    permissionType: PermissionTypes.TEMPORARY_CHAT,
    permission: Permissions.USE,
  });
  /** An administrator-enforced mode is not a role grant, so it is overlaid here rather than
   *  written into the role's stored permissions; the control is read-only either way. */
  const showTemporaryChat =
    hasAccessToTemporaryChat === true || isForcedTemporaryRetention(interfaceConfig.retentionMode);

  /** Child threads are view-only records of their parent's run and have no trace of their own. */
  const trace = useTraceControl({
    conversationId: isNewChat ? null : routeConversationId,
    traceViewer: interfaceConfig.traceViewer,
    isSubmitting,
    enabled: parentConversationId == null,
  });

  /** The drawer covers the header on mobile; keep its controls out of the tab order. */
  const hiddenBehindNav = navVisible === true && isSmallScreen && 'hidden';

  return (
    /* The composer review is in a z-10 stacking context. Keep header controls
       above it when a tall review reaches the top of a short viewport. */
    <div className="absolute top-0 z-20 w-full">
      <div className="from-surface-canvas via-surface-canvas/70 text-text-primary md:from-surface-canvas/80 md:via-surface-canvas/50 2xl:from-surface-canvas/0 theme-chrome-quiet:bg-surface-canvas theme-chrome-quiet:bg-none flex h-[3.25rem] w-full items-center gap-2 bg-gradient-to-b to-transparent p-2 font-semibold 2xl:via-transparent">
        <div className={cn('flex-shrink-0 items-center', isSmallScreen ? 'flex' : 'hidden')}>
          <OpenSidebar testId="header-open-sidebar-button" />
        </div>

        <div
          className={cn(
            'flex min-w-0 flex-1 items-center gap-2',
            !isSmallScreen && 'ps-3 transition-all duration-200 ease-in-out',
            hiddenBehindNav,
          )}
        >
          {parentConversationId != null && (
            <SubagentThreadLink threadId={parentConversationId} labelClassName="hidden lg:inline" />
          )}
          {/* TENANT-ONLY: until the config is in, the defaults would draw upstream's selector and Preset. */}
          {!readOnly && startupConfig != null && (
            <ModelSelector startupConfig={startupConfig} disabled={routePending} />
          )}
          {!readOnly &&
            startupConfig != null &&
            interfaceConfig.presets === true &&
            interfaceConfig.modelSelect === true && <PresetsMenu />}
          {hasAccessToBookmarks === true && (
            <div className={cn('items-center empty:hidden', isSmallScreen ? 'hidden' : 'flex')}>
              <BookmarkMenu />
            </div>
          )}
          {hasAccessToMultiConvo === true && (
            <div className={cn('items-center empty:hidden', isSmallScreen ? 'hidden' : 'flex')}>
              <AddMultiConvo />
            </div>
          )}
          {/* Desktop only: its details open to the right, into the room this cluster leaves free.
            Small screens reach the same card from the overflow menu. */}
          {!isSmallScreen && showPullRequest && (
            <PullRequestChip
              key={`pr-${routeConversationId}`}
              conversationId={routeConversationId}
            />
          )}
        </div>

        <div className={cn('flex shrink-0 items-center gap-2', hiddenBehindNav)}>
          <ChatAudience isSharedButtonEnabled={startupConfig?.sharedLinksEnabled ?? false} />
          {!isNewChat && <NewChat className={isSmallScreen ? undefined : 'hidden'} />}
          {!isNewChat && parentConversationId == null && (
            <BackgroundTasksButton
              key={routeConversationId}
              conversationId={routeConversationId}
              isSubmitting={isSubmitting}
            />
          )}
          {/* Avoid mounting a second action tree on desktop startup. Once visited, retain it
            so resizing does not discard dialogs opened from the mobile menu. */}
          {(isSmallScreen || hasShownMobileMenu) && (
            <HeaderMenu
              startupConfig={startupConfig}
              trace={trace}
              readOnly={readOnly}
              pullRequestConversationId={showPullRequest ? routeConversationId : undefined}
              className={isSmallScreen ? undefined : 'hidden'}
            />
          )}
          {showTemporaryChat && <TemporaryChat />}
          <div className={cn('items-center gap-2', isSmallScreen ? 'hidden' : 'flex')}>
            {trace.show && <TraceButton onClick={trace.open} />}
            <ExportAndShareMenu
              isSharedButtonEnabled={startupConfig?.sharedLinksEnabled ?? false}
              readOnly={readOnly}
            />
            {/* Every way into a right panel lives at the right end of the header. */}
            <BrowserPanelToggle />
          </div>
        </div>
      </div>
      {showTemporaryChat && <TemporaryChatBar />}
    </div>
  );
}

const MemoizedHeader = memo(Header);
MemoizedHeader.displayName = 'Header';

export default MemoizedHeader;
