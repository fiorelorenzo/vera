import React from 'react';
import { RecoilRoot } from 'recoil';
import { getDefaultStore } from 'jotai';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter } from 'react-router-dom';
import { MessagesSquare, NotebookPen } from 'lucide-react';
import { render, fireEvent, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NavLink } from '~/common';
import { ActivePanelProvider, DEFAULT_PANEL, activePanelAtom } from '~/Providers';

const mockNewConversation = jest.fn();
const mockClearMessagesCache = jest.fn();

jest.mock('~/store', () => {
  const { atom } = jest.requireActual('recoil');
  let counter = 0;
  const customShortcutsAtom = atom({
    key: 'mock-customShortcuts',
    default: {},
  });
  const shortcutsEnabledAtom = atom({
    key: 'mock-shortcutsEnabled',
    default: true,
  });
  return {
    __esModule: true,
    default: {
      conversationByIndex: () =>
        atom({ key: `mock-conversationByIndex-${counter++}`, default: null }),
      conversationIdByIndex: () =>
        atom({ key: `mock-conversationIdByIndex-${counter++}`, default: null }),
      customShortcuts: customShortcutsAtom,
      shortcutsEnabled: shortcutsEnabledAtom,
    },
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useNewConvo: () => ({ newConversation: mockNewConversation }),
}));

/**
 * Stands in for the real hook, which reaches `useNewConvo` by deep path and so
 * escapes the `~/hooks` mock above. Mirrors its contract closely enough that
 * the panel-switch assertions still exercise the `onNewChat` wiring.
 */
jest.mock('~/hooks/Conversations/useNewChat', () => ({
  __esModule: true,
  default: ({ onNewChat }: { onNewChat?: () => void } = {}) => ({
    newConversation: mockNewConversation,
    startNewChat: () => {
      mockNewConversation();
      onNewChat?.();
    },
    handleNewChatClick: (event: React.MouseEvent<HTMLElement>) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      event.preventDefault();
      mockClearMessagesCache();
      mockNewConversation();
      onNewChat?.();
    },
  }),
}));

jest.mock('~/utils', () => ({
  clearMessagesCache: (...args: unknown[]) => mockClearMessagesCache(...args),
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({
  CLOSE_SIDEBAR_ID: 'close-sidebar',
}));

jest.mock('~/components/Nav/AccountSettings', () => ({
  __esModule: true,
  default: () => <div data-testid="account-settings" />,
}));

import ExpandedPanel from '../ExpandedPanel';

const createLinks = (): NavLink[] => [
  {
    title: 'com_ui_chat_history' as const,
    icon: MessagesSquare,
    id: DEFAULT_PANEL,
  },
  {
    title: 'com_ui_prompts' as const,
    icon: NotebookPen,
    id: 'prompts',
  },
];

const createQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function renderPanel({
  expanded = true,
  links = createLinks(),
  onCollapse = jest.fn(),
  onExpand = jest.fn(),
  onNavigate,
  onLeaveInsights,
  initialPanel = DEFAULT_PANEL,
  initialPath = '/',
  switchToHistory = true,
}: {
  expanded?: boolean;
  links?: NavLink[];
  onCollapse?: jest.Mock;
  onExpand?: jest.Mock;
  onNavigate?: jest.Mock;
  onLeaveInsights?: jest.Mock;
  initialPanel?: string;
  initialPath?: string;
  switchToHistory?: boolean;
} = {}) {
  getDefaultStore().set(activePanelAtom, initialPanel);

  const result = render(
    <MemoryRouter initialEntries={[initialPath]}>
      <QueryClientProvider client={createQueryClient()}>
        <RecoilRoot>
          <ActivePanelProvider>
            <ExpandedPanel
              links={links}
              expanded={expanded}
              onCollapse={onCollapse}
              onExpand={onExpand}
              onNavigate={onNavigate}
              onLeaveInsights={onLeaveInsights}
              switchToHistory={switchToHistory}
            />
          </ActivePanelProvider>
        </RecoilRoot>
      </QueryClientProvider>
    </MemoryRouter>,
  );

  return { ...result, onCollapse, onExpand };
}

describe('ExpandedPanel', () => {
  it('holds a still placeholder, no mark, while the account button loads', () => {
    renderPanel({ expanded: false });
    const placeholder = screen.getByTestId('account-placeholder');
    expect(placeholder.querySelector('svg')).toBeNull();
    expect(placeholder.className).not.toMatch(/animate-/);
    expect(document.querySelector('[role="status"][aria-busy="true"]')).toBeNull();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
  });

  describe('the caption under each icon', () => {
    it('names every entry and the new chat button under its icon, with the short name', () => {
      const schedules = {
        title: 'com_ui_schedules' as const,
        icon: NotebookPen,
        id: 'schedules',
        onClick: jest.fn(),
      } as NavLink;
      renderPanel({ links: [...createLinks(), schedules] });
      expect(screen.getByTestId('nav-panel-schedules').textContent).toBe('com_nav_rail_schedules');
      expect(screen.getByTestId(`nav-panel-${DEFAULT_PANEL}`).textContent).toBe('com_ui_chats');
      expect(screen.getByTestId('new-chat-button').textContent).toBe('com_ui_new_chat');
    });

    it("keeps the entry's whole title as its accessible name, not the short caption", () => {
      const schedules = {
        title: 'com_ui_schedules' as const,
        icon: NotebookPen,
        id: 'schedules',
        onClick: jest.fn(),
      } as NavLink;
      renderPanel({ links: [...createLinks(), schedules] });
      expect(screen.getByTestId('nav-panel-schedules').getAttribute('aria-label')).toBe(
        'com_ui_schedules',
      );
    });
  });

  describe('an entry with a count (the open artifacts)', () => {
    const entry = (badge: number | undefined) =>
      ({
        title: 'com_artifacts_navigation' as const,
        icon: NotebookPen,
        id: 'artifacts',
        onClick: jest.fn(),
        badge,
        badgeLabel: 'Artefatti, 2 aperti',
      }) as NavLink;

    it('draws the count and says it with the name to a screen reader', () => {
      renderPanel({ links: [...createLinks(), entry(2)] });
      expect(screen.getByTestId('nav-panel-artifacts-count').textContent).toBe('2');
      expect(screen.getByTestId('nav-panel-artifacts').getAttribute('aria-label')).toBe(
        'Artefatti, 2 aperti',
      );
    });

    it('draws nothing at zero or without a count, and keeps the plain name', () => {
      renderPanel({ links: [...createLinks(), entry(0)] });
      expect(screen.queryByTestId('nav-panel-artifacts-count')).toBeNull();
      expect(screen.getByTestId('nav-panel-artifacts').getAttribute('aria-label')).toBe(
        'com_artifacts_navigation',
      );
    });

    it('draws news to open in the info colour, and the quiet count of what is open in none', () => {
      const news = { ...entry(3), id: 'schedules', badgeTone: 'info' as const } as NavLink;
      renderPanel({ links: [...createLinks(), news, entry(2)] });
      expect(screen.getByTestId('nav-panel-schedules-count').className).toContain('bg-status-info');
      expect(screen.getByTestId('nav-panel-artifacts-count').className).not.toContain(
        'bg-status-info',
      );
    });

    it('caps a long count', () => {
      renderPanel({ links: [...createLinks(), entry(120)] });
      expect(screen.getByTestId('nav-panel-artifacts-count').textContent).toBe('99+');
    });
  });

  describe('the administration group', () => {
    const adminEntry = {
      title: 'com_tenant_settings_title' as const,
      icon: NotebookPen,
      id: 'tenant-settings',
      onClick: jest.fn(),
      group: 'admin',
    } as NavLink;

    it("draws the entries only an administrator is given in a labelled group below everyone's", () => {
      renderPanel({ links: [...createLinks(), adminEntry] });
      const group = screen.getByRole('group', { name: 'com_nav_admin_group' });
      expect(group).toContainElement(screen.getByTestId('nav-panel-tenant-settings'));
      expect(group).not.toContainElement(screen.getByTestId('nav-panel-prompts'));
      const everyone = screen.getByTestId('nav-panel-prompts');
      expect(
        everyone.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it('draws no group at all for a member', () => {
      renderPanel();
      expect(screen.queryByTestId('nav-group-admin')).toBeNull();
      expect(screen.queryByRole('group', { name: 'com_nav_admin_group' })).toBeNull();
    });
  });

  describe('sidebar toggle button', () => {
    it('collapses without forwarding the click event as an afterSlide callback', () => {
      const { onCollapse } = renderPanel({ expanded: true });
      fireEvent.click(screen.getByTestId('close-sidebar-button'));
      expect(onCollapse).toHaveBeenCalledTimes(1);
      expect(onCollapse).toHaveBeenCalledWith();
    });

    it('expands without forwarding the click event', () => {
      const { onExpand } = renderPanel({ expanded: false });
      fireEvent.click(screen.getByTestId('open-sidebar-button'));
      expect(onExpand).toHaveBeenCalledTimes(1);
      expect(onExpand).toHaveBeenCalledWith();
    });
  });

  describe('NavIconButton collapse toggle', () => {
    it('collapses sidebar when clicking the active icon while expanded', () => {
      const { onCollapse } = renderPanel({ expanded: true });
      const activeButton = screen.getByRole('button', { name: 'com_ui_chat_history' });
      fireEvent.click(activeButton);
      expect(onCollapse).toHaveBeenCalledTimes(1);
    });

    it('switches panel when clicking an inactive icon while expanded', () => {
      const { onCollapse } = renderPanel({ expanded: true });
      const inactiveButton = screen.getByRole('button', { name: 'com_ui_prompts' });
      fireEvent.click(inactiveButton);
      expect(onCollapse).not.toHaveBeenCalled();
      expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
    });

    it('expands sidebar when clicking any icon while collapsed', () => {
      const { onExpand } = renderPanel({ expanded: false });
      const activeButton = screen.getByRole('button', { name: 'com_ui_chat_history' });
      fireEvent.click(activeButton);
      expect(onExpand).toHaveBeenCalledTimes(1);
    });

    it('sets active panel and expands when clicking an inactive icon while collapsed', () => {
      const { onExpand } = renderPanel({ expanded: false });
      const inactiveButton = screen.getByRole('button', { name: 'com_ui_prompts' });
      fireEvent.click(inactiveButton);
      expect(onExpand).toHaveBeenCalledTimes(1);
      expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
    });

    it('notifies mobile navigation after a route link is selected', () => {
      const onClick = jest.fn();
      const onNavigate = jest.fn();
      const links = [
        ...createLinks(),
        {
          title: 'com_insights_navigation' as const,
          icon: NotebookPen,
          id: 'insights',
          onClick,
        },
      ];

      renderPanel({ links, onNavigate });
      fireEvent.click(screen.getByRole('button', { name: 'com_insights_navigation' }));

      expect(onClick).toHaveBeenCalledTimes(1);
      expect(onNavigate).toHaveBeenCalledTimes(1);
    });

    it('marks only the current panel pressed and paints it with the navigation roles', () => {
      renderPanel({ expanded: true });
      const active = screen.getByRole('button', { name: 'com_ui_chat_history' });
      const idle = screen.getByRole('button', { name: 'com_ui_prompts' });

      expect(active).toHaveAttribute('aria-pressed', 'true');
      expect(idle).toHaveAttribute('aria-pressed', 'false');
      for (const button of [active, idle]) {
        expect(button).toHaveClass(
          'hover:bg-surface-nav-hover',
          'aria-pressed:bg-surface-nav-selected',
        );
        expect(button).not.toHaveClass('bg-surface-active-alt');
      }

      fireEvent.click(idle);
      expect(idle).toHaveAttribute('aria-pressed', 'true');
      expect(active).toHaveAttribute('aria-pressed', 'false');
    });

    it('hovers the sidebar toggle and new chat link in the navigation role', () => {
      renderPanel({ expanded: true });

      expect(screen.getByTestId('close-sidebar-button')).toHaveClass('hover:bg-surface-nav-hover');
      expect(screen.getByTestId('new-chat-button')).toHaveClass('hover:bg-surface-nav-hover');
      expect(screen.getByTestId('new-chat-button')).not.toHaveClass('hover:bg-surface-hover');
    });
  });

  describe('NewChatButton panel switch', () => {
    it('switches to chat history panel on new chat click when setting is enabled', () => {
      renderPanel({ expanded: true, initialPanel: 'prompts' });

      const newChatLink = screen.getByTestId('new-chat-button');
      fireEvent.click(newChatLink);

      expect(mockNewConversation).toHaveBeenCalledTimes(1);
      expect(getDefaultStore().get(activePanelAtom)).toBe(DEFAULT_PANEL);
    });

    it('does not switch panel on new chat click when setting is disabled', () => {
      renderPanel({
        expanded: true,
        initialPanel: 'prompts',
        switchToHistory: false,
      });

      const newChatLink = screen.getByTestId('new-chat-button');
      fireEvent.click(newChatLink);

      expect(mockNewConversation).toHaveBeenCalledTimes(1);
      expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
    });
  });

  describe('the Skills pages', () => {
    it.each(['/skills', '/skills/abc', '/skills/rules'])(
      '%s marks Skills and not the chat panel that was open',
      (path) => {
        renderPanel({
          links: [
            ...createLinks(),
            { title: 'com_ui_skills' as const, icon: NotebookPen, id: 'skills' },
          ],
          initialPanel: DEFAULT_PANEL,
          initialPath: path,
        });

        const pressed = screen.getAllByRole('button', { pressed: true });
        expect(pressed.map((button) => button.getAttribute('data-testid'))).toEqual([
          'nav-panel-skills',
        ]);
      },
    );
  });

  describe('a page with no panel of its own', () => {
    const pageLinks = (): NavLink[] => [
      ...createLinks(),
      {
        title: 'com_memory_navigation' as const,
        icon: NotebookPen,
        id: 'memory-browser',
        onClick: jest.fn(),
      },
      {
        title: 'com_ledger_navigation' as const,
        icon: NotebookPen,
        id: 'approvals',
        onClick: jest.fn(),
      },
    ];
    const pressed = () =>
      screen
        .getAllByRole('button', { pressed: true })
        .map((button) => button.getAttribute('data-testid'));

    it.each([
      ['/memory', 'nav-panel-memory-browser'],
      ['/memory/', 'nav-panel-memory-browser'],
      ['/approvals', 'nav-panel-approvals'],
    ])('%s presses its own icon and no panel icon, whatever panel was last open', (path, id) => {
      renderPanel({
        links: pageLinks(),
        initialPanel: 'prompts',
        initialPath: path,
        expanded: false,
      });
      expect(pressed()).toEqual([id]);
    });

    it('keeps the last panel pressed on a chat route', () => {
      renderPanel({ links: pageLinks(), initialPanel: 'prompts', initialPath: '/c/abc' });
      expect(pressed()).toEqual(['nav-panel-prompts']);
    });

    it('opens a panel from the rail by leaving the page, as insights does', () => {
      const { onExpand } = renderPanel({
        links: pageLinks(),
        initialPath: '/approvals',
        expanded: false,
      });
      fireEvent.click(screen.getByTestId('nav-panel-prompts'));
      expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
      expect(onExpand).toHaveBeenCalledTimes(1);
    });
  });
});
