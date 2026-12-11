import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import ConnectionsView from '../ConnectionsView';
import type { ConnectionsState } from '~/components/TenantSettings/types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useAuthContext: () => ({ user: { id: 'u1', email: 'ana@example.com' } }),
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      en[key]?.replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ) ?? key,
  };
});
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { settingsEnabled: true } }),
}));
jest.mock('recoil', () => ({ useRecoilValue: () => 'en' }));
jest.mock('~/store', () => ({ __esModule: true, default: { lang: {} } }));
jest.mock('~/components/PageShell', () => ({
  PageShell: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <main>
      <h1>{title}</h1>
      {children}
    </main>
  ),
}));
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));
jest.mock('~/components/TenantSettings/github/links', () => ({
  ...jest.requireActual('~/components/TenantSettings/github/links'),
  leaveTo: jest.fn(),
}));

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockDelete = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

const connections = (repositories: boolean): ConnectionsState =>
  ({
    revision: 'rev-1',
    config: { voices: [], roles: [], servers: [], credentials: {} },
    credentials: [],
    jobs: [],
    capabilities: [],
    mine: [],
    signIns: [],
    may: { supported: true, custom: true, browser: false, repositories },
    browsers: { enabled: false, profiles: [] },
  }) as unknown as ConnectionsState;

const repo = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  url: `https://github.com/acme/${name}`,
  state: 'ready',
  fetchedAt: '2026-11-22T09:00:00.000Z',
  installed: true,
  use: { allowed: true, code: 'ok', message: '' },
  setup: { command: null, source: 'none' },
  roles: null,
  ...over,
});

const answer = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  revision: 'rev-3',
  canAdd: true,
  host: 'github.com',
  statusKnown: true,
  githubApp: true,
  roles: [],
  repos: [
    repo('widgets', { owners: ['ana@example.com'], mine: true }),
    repo('gadgets', { roles: ['member'] }),
    { name: 'secret', owners: ['bob@example.com'], personal: true },
  ],
  ...over,
});

const github = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  host: 'github.com',
  canManageApp: false,
  canConnect: true,
  app: {
    state: 'ok',
    name: 'Acme',
    slug: 'acme',
    installUrl: 'https://github.com/apps/acme/installations/new',
    installations: [],
  },
  me: { state: 'ok', login: 'ana', connectedAt: '2026-11-01T09:00:00.000Z' },
  ...over,
});

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const setup = (
  search = '?tab=repositories',
  {
    repos = Promise.resolve(answer()),
    gh = github(),
    mayRepos = true,
  }: { repos?: Promise<unknown>; gh?: unknown; mayRepos?: boolean } = {},
) => {
  mockGet.mockImplementation((url: string) => {
    if (url === '/api/tenant/settings/connections') return Promise.resolve(connections(mayRepos));
    if (url === '/api/tenant/settings/repos') return repos;
    if (url.startsWith('/api/tenant/settings/access')) {
      return Promise.resolve({
        rows: [],
        keys: {},
        summary: { secrets: [], people: [] },
        truncated: false,
      });
    }
    if (url === '/api/tenant/settings/github') return Promise.resolve(gh);
    if (url === '/api/machines') {
      return Promise.resolve({
        machines: [],
        memoryKeysAvailable: true,
        remotePath: '/r',
        rules: {},
      });
    }
    if (url === '/api/tenant/settings/github/repositories') {
      return Promise.resolve({ checkedAt: '2026-11-22T10:00:00.000Z', repositories: [] });
    }
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/connections${search}`]}>
        <Where />
        <ConnectionsView />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  location = '';
});

/** A row's three-dot menu: opened from the keyboard, then an item chosen by its name. */
const openRowMenu = (name: string) =>
  fireEvent.keyDown(screen.getByTestId(`repo-menu-${name}`), { key: 'Enter' });
const chooseRemove = (name: string) => {
  openRowMenu(name);
  fireEvent.click(screen.getByRole('menuitem', { name: `Remove ${name}` }));
};

describe('the Repositories tab of Connections', () => {
  it("shows Your GitHub, my repositories with Remove and the shared ones without, and never another person's", async () => {
    setup();
    const mine = within(await screen.findByTestId('your-github'));
    expect(mine.getByText('Connected as @ana')).toBeTruthy();
    const own = within(await screen.findByTestId('repos-grid'));
    expect(own.getByText('widgets')).toBeTruthy();
    openRowMenu('widgets');
    expect(screen.getByRole('menuitem', { name: 'Remove widgets' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    const shared = within(await screen.findByTestId('repos-shared-grid'));
    expect(shared.getByText('gadgets')).toBeTruthy();
    expect(screen.queryByTestId('repo-menu-gadgets')).toBeNull();
    expect(screen.queryByText('secret')).toBeNull();
    // Counted as shown: mine and the shared ones.
    expect(screen.getByTestId('connections-count-repositories')).toHaveTextContent('2');
  });

  it('is offered after Machines from the moment the page opens, before the list answers, where the person may add repositories, and not otherwise', async () => {
    const first = setup('', { repos: new Promise(() => undefined) });
    await waitFor(() =>
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
        'Connectors0',
        'Machines0',
        'Repositories',
        'My access0',
      ]),
    );
    first.unmount();
    mockGet.mockClear();

    setup('?tab=repositories', { mayRepos: false });
    await screen.findByTestId('connections-tab-machines');
    expect(screen.queryByTestId('connections-tab-repositories')).toBeNull();
    expect(mockGet).not.toHaveBeenCalledWith('/api/tenant/settings/repos');
  });

  it('Add repositories opens the picker', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Add repositories' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith('/api/tenant/settings/github/repositories'),
    );
  });

  it('removes one of mine after one confirmation, with one DELETE', async () => {
    mockDelete.mockResolvedValue({ removed: 'widgets' });
    setup();
    await screen.findByTestId('repo-widgets');
    chooseRemove('widgets');
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Remove/ }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete.mock.calls[0][0]).toBe('/api/tenant/settings/repos/widgets');
  });

  it('connects GitHub from the tab and asks to come back to this page', async () => {
    mockPost.mockResolvedValue({ url: 'https://github.com/login/oauth/authorize?client_id=x' });
    setup('?tab=repositories', {
      gh: github({ me: { state: 'not_connected', login: null, connectedAt: null } }),
    });
    const mine = within(await screen.findByTestId('your-github'));
    fireEvent.click(mine.getByRole('button', { name: 'Connect GitHub' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0]).toEqual([
      '/api/tenant/github/user/start',
      { returnTo: 'connections' },
    ]);
  });

  it('says there is no app to connect to instead of a Connect button', async () => {
    setup('?tab=repositories', { gh: github({ app: null }) });
    await screen.findByTestId('repos-grid');
    expect(screen.queryByTestId('your-github')).toBeNull();
    expect(screen.getByText(/There is no GitHub app yet/)).toBeTruthy();
  });

  it('a return from GitHub lands on the tab and its notice shows once, then leaves the address', async () => {
    setup('?tab=repositories&github=connected');
    const notice = await screen.findByTestId('github-notice');
    expect(within(notice).getByText('Your GitHub is connected.')).toBeTruthy();
    expect(screen.getByTestId('connections-tab-repositories')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() => expect(location).toBe('/connections?tab=repositories'));
    expect(screen.getByTestId('github-notice')).toBeTruthy();
  });
});
