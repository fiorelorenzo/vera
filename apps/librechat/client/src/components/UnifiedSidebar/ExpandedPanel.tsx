import { memo, useCallback, useEffect, Suspense } from 'react';
import { SquarePen } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { Sidebar, Button, TooltipAnchor, pxToRem } from '@librechat/client';
import type { NavLink } from '~/common';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import { useActivePanel, resolveActivePanel, DEFAULT_PANEL } from '~/Providers';
import { CLOSE_SIDEBAR_ID } from '~/components/Chat/Menus/OpenSidebar';
import useDirection, { inlineSide } from '~/hooks/Nav/useDirection';
import useNewChat from '~/hooks/Conversations/useNewChat';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { COLLAPSED_WIDTH } from './constants';
import { groupLinks } from './groupLinks';
import { railLabelKey } from './railLabels';
import { isPageRoute } from './pageRoutes';
import store from '~/store';
import { StillPlaceholder } from '~/components/Loading';

const AccountSettings = lazyWithRecovery(() => import('~/components/Nav/AccountSettings'));

const NewChatButton = memo(function NewChatButton({
  setActive,
  switchToHistory,
}: {
  setActive: (id: string) => void;
  switchToHistory: boolean;
}) {
  const localize = useLocalize();
  const tooltipSide = inlineSide(useDirection(), 'end');
  const tooltipDescription = useShortcutHint('newChat', localize('com_ui_new_chat'));
  const ariaKey = useShortcutAriaKey('newChat');

  const handlePanelSwitch = useCallback(() => {
    if (switchToHistory) {
      setActive(DEFAULT_PANEL);
    }
  }, [switchToHistory, setActive]);

  const { handleNewChatClick } = useNewChat({ onNewChat: handlePanelSwitch });

  return (
    <TooltipAnchor
      side={tooltipSide}
      description={tooltipDescription}
      render={
        <a
          href="/c/new"
          data-testid="new-chat-button"
          aria-label={localize('com_ui_new_chat')}
          aria-keyshortcuts={ariaKey}
          className="hover:bg-surface-nav-hover flex h-12 w-full flex-col items-center justify-center rounded-lg transition-colors"
          onClick={handleNewChatClick}
        >
          <SquarePen className="text-text-primary h-5 w-5" />
          <span className="text-text-primary text-2xs mt-0.5 max-w-full truncate leading-tight">
            {localize('com_ui_new_chat')}
          </span>
        </a>
      }
    />
  );
});

const NavIconButton = memo(function NavIconButton({
  link,
  isActive,
  expanded,
  setActive,
  onExpand,
  onCollapse,
  onNavigate,
  onLeaveInsights,
}: {
  link: NavLink;
  isActive: boolean;
  expanded: boolean;
  setActive: (id: string) => void;
  onExpand?: () => void;
  onCollapse?: () => void;
  onNavigate?: () => void;
  onLeaveInsights?: () => void;
}) {
  const localize = useLocalize();
  const tooltipSide = inlineSide(useDirection(), 'end');

  /** The entry's own count, said to a screen reader with its name. */
  const label =
    link.badge != null && link.badge > 0 && link.badgeLabel
      ? link.badgeLabel
      : localize(link.title);

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      if (link.onClick) {
        link.onClick(e);
        onNavigate?.();
        return;
      }
      if (isActive && expanded) {
        onCollapse?.();
        return;
      }
      if (!isActive) {
        setActive(link.id);
      }
      if (!expanded) {
        onExpand?.();
      } else {
        onLeaveInsights?.();
      }
    },
    [link, isActive, setActive, expanded, onExpand, onCollapse, onNavigate, onLeaveInsights],
  );

  /** The name written out beside or under the icon already says what the tooltip would; it stays only where it adds the whole title. */
  const fullTitle = localize(link.title);
  const showTooltip = fullTitle !== localize(railLabelKey(link));

  const button = (
    <Button
      size="icon"
      variant="nav"
      aria-label={label}
      aria-pressed={isActive}
      disabled={link.disabled}
      data-testid={`nav-panel-${link.id}`}
      className="relative h-12 w-full flex-col rounded-lg"
      onClick={handleClick}
    >
      <link.icon className="h-5 w-5" aria-hidden="true" />
      <span className="text-2xs mt-0.5 max-w-full truncate leading-tight">
        {localize(railLabelKey(link))}
      </span>
      {link.badge != null && link.badge > 0 ? (
        <span
          data-testid={`nav-panel-${link.id}-count`}
          aria-hidden="true"
          className={cn(
            'absolute inset-e-2 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full border px-1 text-[10px] leading-none font-semibold',
            link.badgeTone === 'info'
              ? 'border-status-info bg-status-info text-text-on-status'
              : 'border-border-medium bg-surface-primary text-text-primary',
          )}
        >
          {link.badge > 99 ? '99+' : link.badge}
        </span>
      ) : null}
    </Button>
  );

  return showTooltip ? (
    <TooltipAnchor description={fullTitle} side={tooltipSide} render={button} />
  ) : (
    button
  );
});

function ExpandedPanel({
  links,
  expanded = true,
  onCollapse,
  onExpand,
  onNavigate,
  onLeaveInsights,
  switchToHistory,
}: {
  links: NavLink[];
  expanded?: boolean;
  onCollapse?: () => void;
  onExpand?: () => void;
  onNavigate?: () => void;
  onLeaveInsights?: () => void;
  switchToHistory: boolean;
}) {
  const localize = useLocalize();
  const tooltipSide = inlineSide(useDirection(), 'end');
  const location = useLocation();
  const { active, setActive } = useActivePanel();
  const effectiveActive = resolveActivePanel(active, links);
  const isInsightsRoute = location.pathname.startsWith('/insights');
  const onPageRoute = isPageRoute(location.pathname);

  /* The Skills pages keep their panel beside them, so arriving on one selects it: the rail then
     marks Skills, not the panel that happened to be open. */
  const onSkills = /^\/skills(\/|$)/.test(location.pathname);
  const hasSkills = links.some((link) => link.id === 'skills');
  useEffect(() => {
    if (onSkills && hasSkills) {
      setActive('skills');
    }
  }, [onSkills, hasSkills, setActive]);

  /** The routed entries are active on their own route; the panels, when no routed entry is the page. */
  const isLinkActive = (id: string) => {
    if (id === 'insights') {
      return isInsightsRoute;
    }
    if (id === 'workspace-files') {
      return location.pathname.startsWith('/files');
    }
    if (id === 'artifacts') {
      return location.pathname.startsWith('/artifacts');
    }
    if (id === 'memory-browser') {
      return location.pathname.startsWith('/memory');
    }
    if (id === 'schedules') {
      return location.pathname.startsWith('/schedules');
    }
    if (id === 'approvals') {
      return location.pathname.startsWith('/approvals');
    }
    if (id === 'tenant-settings') {
      return location.pathname.startsWith('/settings');
    }
    return !onPageRoute && id === effectiveActive;
  };

  const { common, admin } = groupLinks(links);
  const renderLink = (link: NavLink) => (
    <NavIconButton
      key={link.id}
      link={link}
      isActive={isLinkActive(link.id)}
      expanded={expanded ?? true}
      setActive={setActive}
      onExpand={onExpand}
      onCollapse={onCollapse}
      onNavigate={onNavigate}
      onLeaveInsights={onPageRoute ? onLeaveInsights : undefined}
    />
  );

  const toggleLabel = expanded ? 'com_nav_close_sidebar' : 'com_nav_open_sidebar';
  const toggleClick = expanded ? onCollapse : onExpand;
  const toggleSidebarHint = useShortcutHint('toggleSidebar', localize(toggleLabel));
  const toggleSidebarAriaKey = useShortcutAriaKey('toggleSidebar');

  return (
    <div
      className="border-border-light bg-surface-sidebar flex h-full shrink-0 flex-col gap-2 border-e px-1 py-2"
      style={{ width: pxToRem(COLLAPSED_WIDTH) }}
    >
      <TooltipAnchor
        side={tooltipSide}
        description={toggleSidebarHint}
        render={
          <Button
            id={expanded ? CLOSE_SIDEBAR_ID : undefined}
            data-testid={expanded ? 'close-sidebar-button' : 'open-sidebar-button'}
            size="icon"
            variant="nav"
            aria-label={localize(toggleLabel)}
            aria-expanded={expanded}
            aria-keyshortcuts={toggleSidebarAriaKey}
            className="h-9 w-9 self-center"
            onClick={() => toggleClick?.()}
          >
            <Sidebar aria-hidden="true" className="text-text-primary h-5 w-5 rtl:-scale-x-100" />
          </Button>
        }
      />
      <NewChatButton setActive={setActive} switchToHistory={switchToHistory} />
      <div className="border-border-inset mx-2 border-b" />
      <div className="flex flex-col gap-1 overflow-y-auto">
        {common.map(renderLink)}
        {admin.length > 0 ? (
          <div
            role="group"
            aria-label={localize('com_nav_admin_group')}
            data-testid="nav-group-admin"
            className="border-border-light motion-safe:animate-in motion-safe:fade-in-0 mt-1 flex flex-col gap-1 border-t pt-2"
          >
            <span aria-hidden="true" className="text-text-tertiary text-center text-xs font-medium">
              {localize('com_nav_admin_group_short')}
            </span>
            {admin.map(renderLink)}
          </div>
        ) : null}
      </div>

      <div className="mt-auto flex justify-center">
        <Suspense
          fallback={
            <StillPlaceholder testId="account-placeholder" className="size-9 rounded-full" />
          }
        >
          <AccountSettings collapsed />
        </Suspense>
      </div>
    </div>
  );
}

export default memo(ExpandedPanel);
