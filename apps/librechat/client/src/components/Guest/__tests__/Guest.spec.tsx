import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { GuestGuard, GuestHome } from '..';

const APP = 'the app';
let mockUser: { role?: string; email?: string } | undefined;
const mockItems = jest.fn();

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: mockUser, logout: jest.fn() }),
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string) => strings[key] ?? key,
  };
});
let mockPasskeys = false;
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { passkeyLoginEnabled: mockPasskeys } }),
}));
jest.mock('~/components/Nav/SettingsTabs/Account/Passkeys', () => ({
  __esModule: true,
  default: () => <p data-testid="passkeys-manage">{APP}</p>,
}));
jest.mock('~/components/PublishedArtifacts/usePublishedArtifacts', () => ({
  usePublishedArtifacts: () => mockItems(),
  usePublishedArtifactTicket: () => ({ data: undefined, isLoading: true }),
}));

function Where() {
  const { pathname } = useLocation();
  return <p data-testid="where">{pathname}</p>;
}

const mountGuard = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="*"
          element={
            <GuestGuard>
              <p data-testid="app">{APP}</p>
            </GuestGuard>
          }
        />
        <Route path="/guest" element={<Where />} />
        <Route path="/guest/artifacts/:slug" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );

describe('keeping a guest out of the app', () => {
  it('shows everyone else the app as it is', () => {
    mockUser = { role: 'USER' };
    mountGuard('/c/new');
    expect(screen.getByTestId('app')).toBeInTheDocument();
    mockUser = undefined;
    mountGuard('/c/new');
    expect(screen.getAllByTestId('app')).toHaveLength(2);
  });

  it('sends a guest to its own page, and an artifact address to the same artifact there', async () => {
    mockUser = { role: 'GUEST' };
    const { unmount } = mountGuard('/c/new');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/guest'));
    expect(screen.queryByTestId('app')).toBeNull();
    unmount();
    mountGuard('/artifacts/a-sketch');
    await waitFor(() =>
      expect(screen.getByTestId('where')).toHaveTextContent('/guest/artifacts/a-sketch'),
    );
  });
});

describe('what a guest sees when it signs in', () => {
  const mountHome = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <GuestHome />
        </MemoryRouter>
      </QueryClientProvider>,
    );

  it('lists the artifacts shared with it, each opening on its own page, and says a chat is opened by its link', () => {
    mockItems.mockReturnValue({
      data: {
        items: [
          {
            slug: 'a-sketch',
            title: 'The sketch',
            project: 'vera',
            createdAt: '2026-12-01T10:00:00Z',
          },
        ],
      },
      isLoading: false,
      isError: false,
    });
    mountHome();
    expect(screen.getByText('The sketch')).toBeInTheDocument();
    expect(screen.getByTestId('guest-artifact-a-sketch')).toHaveAttribute(
      'href',
      '/guest/artifacts/a-sketch',
    );
    expect(screen.getByText(/open the link you were sent/)).toBeInTheDocument();
  });

  it('says so when nothing was shared yet', () => {
    mockItems.mockReturnValue({ data: { items: [] }, isLoading: false, isError: false });
    mountHome();
    expect(screen.getByTestId('guest-home-empty')).toBeInTheDocument();
  });

  it('offers a passkey where the installation has them on, and nowhere else', () => {
    mockItems.mockReturnValue({ data: { items: [] }, isLoading: false, isError: false });
    mockPasskeys = false;
    const { unmount } = mountHome();
    expect(screen.queryByTestId('passkeys-manage')).toBeNull();
    unmount();
    mockPasskeys = true;
    mountHome();
    expect(screen.getByTestId('passkeys-manage')).toBeInTheDocument();
    mockPasskeys = false;
  });
});
