import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { render, fireEvent, screen } from '@testing-library/react';

/**
 * LOR-654: with the side bar expanded, /memory and /approvals kept the last panel's list (the
 * skills) open beside a page that has nothing to do with it. A page with no panel of its own gets
 * the icon rail only, and opening a panel from the rail leaves the page.
 */

const mockSetSidebarOpen = jest.fn();
let mockExpanded = true;

jest.mock('@librechat/client', () => ({
  useMediaQuery: () => false,
  useRemScale: () => 1,
  pxToRem: (px: number) => `${px / 16}rem`,
}));
jest.mock('~/hooks', () => ({
  useChatHelpers: () => ({}),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/hooks/Nav/useUnifiedSidebarLinks', () => ({ __esModule: true, default: () => [] }));
jest.mock('~/hooks/Nav/useSidebarToggle', () => ({
  __esModule: true,
  default: () => ({ setSidebarOpen: mockSetSidebarOpen }),
}));
jest.mock('~/hooks/Nav/useSidebarState', () => ({
  __esModule: true,
  default: () => ({ isSmallScreen: false, expanded: mockExpanded }),
}));
jest.mock('~/Providers', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createContext } = require('react');
  const Pass = ({ children }: { children: React.ReactNode }) => <>{children}</>;
  return {
    ChatContext: createContext(null),
    ChatFormProvider: Pass,
    ActivePanelProvider: Pass,
  };
});
/** The shell mounts the chat provider and the files dialog for its panels; neither is what is under test. */
jest.mock('@librechat/chat/react', () => ({
  ChatProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('~/components/Chat/Input/Files/MyFilesModal', () => ({ MyFilesModal: () => null }));
jest.mock('~/components/SidePanel/Nav', () => ({ __esModule: true, default: () => null }));
jest.mock('../mobile', () => ({
  MobileHeader: () => null,
  MobileBottomBar: () => null,
  MobileShortcutTargets: () => null,
}));
jest.mock('~/utils', () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(' ') }));
/** Stands in for the shell: what it is told is what the page is drawn with. */
jest.mock('../Sidebar', () => ({
  __esModule: true,
  default: ({ expanded, onExpand }: { expanded: boolean; onExpand: () => void }) => (
    <button data-testid="sidebar" data-expanded={String(expanded)} onClick={onExpand} />
  ),
}));

import UnifiedSidebar from '../UnifiedSidebar';

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <UnifiedSidebar switchToHistory={false} />
      <Where />
    </MemoryRouter>,
  );

describe('UnifiedSidebar on a page with no panel of its own (LOR-654)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    mockExpanded = true;
  });

  it.each(['/c/new', '/c/some-conversation', '/skills', '/agents'])(
    'keeps the panel open on %s',
    (path) => {
      renderAt(path);
      expect(screen.getByTestId('sidebar')).toHaveAttribute('data-expanded', 'true');
    },
  );

  it.each([
    '/insights',
    '/memory',
    '/approvals',
    '/artifacts',
    '/artifacts/a-slug',
    '/settings',
    '/settings/people',
  ])('collapses to the rail on %s, even though the side bar is expanded', (path) => {
    renderAt(path);
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-expanded', 'false');
  });

  it('is not fooled by a route that only starts like a page', () => {
    renderAt('/memory-tools');
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-expanded', 'true');
  });

  it('stays collapsed on a page when the person had the side bar closed', () => {
    mockExpanded = false;
    renderAt('/approvals');
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-expanded', 'false');
  });

  it('opening a panel from the page leaves the page for a new chat and expands the side bar', () => {
    renderAt('/memory');
    fireEvent.click(screen.getByTestId('sidebar'));
    expect(screen.getByTestId('where').textContent).toBe('/c/new');
    expect(mockSetSidebarOpen).toHaveBeenCalledWith(true);
  });

  it('opening the side bar on a chat does not navigate', () => {
    renderAt('/c/abc');
    fireEvent.click(screen.getByTestId('sidebar'));
    expect(screen.getByTestId('where').textContent).toBe('/c/abc');
  });
});
