import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import ConnectionsView from '../ConnectionsView';
import type { Machine, MachinesAnswer } from '../machines/model';
import type { BrowserProfile } from '~/components/TenantSettings/useBrowsers';
import type { ConnectionsState } from '~/components/TenantSettings/types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useAuthContext: () => ({ user: { id: 'u1' } }),
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const table = (globalThis as { __lang?: string }).__lang === 'it' ? it : en;
      const plural =
        typeof values?.count === 'number'
          ? table[`${key}_${values.count === 1 ? 'one' : 'other'}`]
          : undefined;
      return (
        (plural ?? table[key])?.replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
          String(values?.[name] ?? ''),
        ) ?? key
      );
    },
  };
});
let mockStartup: Record<string, unknown> = {};
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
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
jest.mock('~/components/TenantSettings/browsers/ProfileWizard', () => ({
  ProfileWizard: () => <div data-testid="profile-wizard" />,
}));

const NO_ACCESS = { rows: [], keys: {}, summary: { secrets: [], people: [] }, truncated: false };
const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPatch = jest.fn();
const mockDelete = jest.fn();
const mockPut = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    patch: (...args: unknown[]) => mockPatch(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
    put: (...args: unknown[]) => mockPut(...args),
  },
}));

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;
const DAY = 86_400_000;
const ALL = { memory: true, skills: true, rules: true, connectors: true };
const ALL_HOOKS_ON = {
  'reflect-gate': true,
  'gmail-format-guard': true,
  'ui-render-reminder': true,
};

const machine = (over: Partial<Machine> = {}): Machine => ({
  id: 'devbox',
  name: 'devbox',
  os: 'Linux',
  hostname: 'dev',
  createdAt: iso(5 * DAY),
  lastSeenAt: iso(MIN),
  lastSyncAt: iso(2 * MIN),
  clientVersion: '0.1.0',
  agents: [{ name: 'omp', version: '19.0.1', configured: ALL }],
  receives: ALL,
  keyPrefix: 'vm_1a2b3c4d',
  memoryOnly: false,
  revokedAt: null,
  skills: { authored: 3, agent: 1, learned: 0, vendored: 2, product: 4, team: 2 },
  revision: 'rev-9',
  hooks: ALL_HOOKS_ON,
  hookStates: [],
  hooksChangedAt: null,
  ...over,
});

const SYNCED = machine();
const STALE = machine({
  id: 'laptop',
  name: 'laptop',
  os: 'macOS',
  lastSyncAt: iso(3 * DAY),
  agents: [{ name: 'omp', configured: ALL }],
});
const BROKEN = machine({
  id: 'build-box',
  name: 'build box',
  agents: [{ name: 'omp', configured: { memory: true, skills: false, rules: true } }],
});
const FRESH = machine({
  id: 'fresh',
  name: 'fresh',
  createdAt: iso(MIN),
  lastSyncAt: null,
  lastSeenAt: null,
  agents: [],
});
const KEY_ONLY = machine({
  id: 'memory-0123abcd',
  name: 'old laptop',
  os: null,
  hostname: null,
  lastSyncAt: null,
  agents: [],
  receives: { memory: true, skills: false, rules: false },
  keyPrefix: 'mk_1a2b3c',
  memoryOnly: true,
});

const REVOKED = machine({
  id: 'old-box',
  name: 'old box',
  revokedAt: iso(MIN),
  lastSyncAt: iso(3 * DAY),
});

const profile = (over: Partial<BrowserProfile> = {}): BrowserProfile => ({
  name: 'work',
  owner: 'ana@example.com',
  mine: true,
  state: 'up',
  mounted: false,
  createdHere: true,
  label: null,
  mountLabel: null,
  removable: true,
  accounts: [],
  accountsCheckedAt: null,
  imported: null,
  canManage: true,
  ...over,
});

const connections = (over: Partial<ConnectionsState> = {}): ConnectionsState => ({
  revision: 'rev-1',
  config: {
    voices: [],
    roles: [],
    servers: [
      {
        name: 'notes',
        title: 'Notes',
        transport: { kind: 'streamable-http', url: 'https://mcp.notes.example/mcp' },
        auth: { kind: 'header', header: 'Authorization', ref: 'CONN_NOTES_KEY', scheme: 'Bearer' },
      },
    ],
    credentials: {},
  },
  credentials: [],
  jobs: [],
  capabilities: [],
  mine: ['notes'],
  signIns: [],
  may: { supported: true, custom: true, browser: true, repositories: false },
  browsers: { enabled: true, canCreate: true, profiles: [profile()] },
  ...over,
});

let machines: MachinesAnswer;
let activity: { entries: unknown[] } | Error;
let hookSettings: { gmail: { typedClosingServers: string[] }; updatedAt: string | null };
let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const setup = (search = '', state: ConnectionsState = connections()) => {
  mockGet.mockImplementation((url: string) => {
    if (url === '/api/machines') return Promise.resolve(machines);
    if (url === '/api/machines/hook-settings') return Promise.resolve(hookSettings);
    if (url === '/api/tenant/settings/connections') return Promise.resolve(state);
    if (url.startsWith('/api/tenant/settings/access')) return Promise.resolve(NO_ACCESS);
    if (/^\/api\/machines\/[^/]+\/activity$/.test(url)) {
      return activity instanceof Error ? Promise.reject(activity) : Promise.resolve(activity);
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
  mockStartup = { settingsEnabled: true };
  (globalThis as { __lang?: string }).__lang = 'en';
  machines = {
    machines: [SYNCED, STALE, BROKEN, FRESH, KEY_ONLY],
    memoryKeysAvailable: true,
    remotePath: '/api/machines/remote',
    rules: { openProposals: 2, currentRevision: 'rev-9' },
  };
  activity = { entries: [] };
  hookSettings = { gmail: { typedClosingServers: [] }, updatedAt: null };
});

/** A row's three-dot menu: opened from the keyboard, then one item chosen. */
const choose = (machine: string, item: string) => {
  fireEvent.keyDown(screen.getByTestId(`machine-menu-${machine}`), { key: 'Enter' });
  fireEvent.click(screen.getByTestId(`machine-menu-${machine}-${item}`));
};

describe('the tabs and the address', () => {
  it('has Connectors, Browsers, Machines and My access, each with its count, Connectors first', async () => {
    setup();
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.slice(0, 3).map((tab) => tab.textContent)).toEqual([
      'Connectors1',
      'Browsers1',
      'Machines5',
    ]);
    expect(tabs[3].textContent).toMatch(/^My access/);
    expect(screen.getByTestId('connections-tab-connectors')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // The first two sections moved into their tabs, unchanged.
    expect(screen.getByTestId('connectors-grid')).toBeInTheDocument();
    expect(screen.queryByTestId('browsers-grid')).toBeNull();
    expect(screen.queryByTestId('machines-grid')).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId('connections-count-machines')).toHaveTextContent('5'),
    );
  });

  it('keeps the tab in the address and opens the one the address names', async () => {
    setup();
    fireEvent.click(await screen.findByTestId('connections-tab-machines'));
    expect(location).toBe('/connections?tab=machines');
    expect(await screen.findByTestId('machines-grid')).toBeInTheDocument();
    expect(screen.queryByTestId('connectors-grid')).toBeNull();

    fireEvent.click(screen.getByTestId('connections-tab-browsers'));
    expect(location).toBe('/connections?tab=browsers');
    expect(await screen.findByTestId('browsers-grid')).toBeInTheDocument();
  });

  it('opens on Machines from ?tab=machines and on Connectors for a tab it does not know', async () => {
    const first = setup('?tab=machines');
    expect(await screen.findByTestId('machines-grid')).toBeInTheDocument();
    expect(screen.getByTestId('connections-tab-machines')).toHaveAttribute('aria-selected', 'true');
    first.unmount();

    setup('?tab=nonsense');
    expect(await screen.findByTestId('connectors-grid')).toBeInTheDocument();
  });

  it('offers no Browsers tab where browsers are off, and ?tab=browsers falls back to Connectors', async () => {
    setup('?tab=browsers', connections({ browsers: { enabled: false, profiles: [] } }));
    expect(await screen.findByTestId('connectors-grid')).toBeInTheDocument();
    expect(screen.queryByTestId('connections-tab-browsers')).toBeNull();
    expect(screen.getAllByRole('tab')).toHaveLength(3);
  });

  it('moves between the tabs with the arrow keys', async () => {
    setup();
    const connectors = await screen.findByTestId('connections-tab-connectors');
    fireEvent.keyDown(connectors, { key: 'ArrowRight' });
    expect(location).toBe('/connections?tab=browsers');
    fireEvent.keyDown(screen.getByTestId('connections-tab-browsers'), { key: 'End' });
    expect(location).toBe('/connections?tab=access');
    fireEvent.keyDown(screen.getByTestId('connections-tab-access'), { key: 'ArrowRight' });
    expect(location).toBe('/connections?tab=connectors');
  });

  it('points aria-controls only at the tabpanel that is rendered', async () => {
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    const panel = screen.getByRole('tabpanel');
    expect(screen.getByTestId('connections-tab-machines')).toHaveAttribute(
      'aria-controls',
      panel.id,
    );
    expect(screen.getByTestId('connections-tab-connectors')).not.toHaveAttribute('aria-controls');
    expect(screen.getByTestId('connections-tab-browsers')).not.toHaveAttribute('aria-controls');
  });

  it('says the tabs in Italian', async () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    setup();
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.slice(0, 3).map((tab) => tab.textContent)).toEqual([
      'Connettori1',
      'Browser1',
      'Macchine5',
    ]);
    expect(tabs[3].textContent).toMatch(/^I miei accessi/);
  });
});

describe('the machines table', () => {
  const row = (id: string) => screen.getByTestId(`machine-${id}`);

  it('shows each machine with its state in icon and words, its agents as chips and what it receives', async () => {
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');

    const synced = row('devbox');
    expect(synced).toHaveAttribute('data-state', 'synced');
    expect(within(synced).getByText('devbox')).toBeInTheDocument();
    expect(synced).toHaveTextContent('Linux');
    expect(synced).toHaveTextContent('In sync');
    expect(synced).toHaveTextContent('Synced 2 minutes ago');
    expect(synced).toHaveTextContent('omp');
    expect(synced).toHaveTextContent('Memory · Skills · Rules · Connectors');
    expect(synced.querySelector('svg')).not.toBeNull();

    expect(row('laptop')).toHaveAttribute('data-state', 'stale');
    expect(row('laptop')).toHaveTextContent('Stopped');
    expect(row('laptop')).toHaveTextContent('Last synced 3 days ago');

    expect(row('build-box')).toHaveAttribute('data-state', 'attention');
    expect(row('build-box')).toHaveTextContent('Needs attention');

    expect(row('fresh')).toHaveAttribute('data-state', 'new');
    expect(row('fresh')).toHaveTextContent('Not synced yet');
    expect(row('fresh')).toHaveTextContent('None found yet');
  });

  it('shows a memory key as a memory-only machine that offers to complete its connection', async () => {
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    const key = row('memory-0123abcd');
    expect(key).toHaveAttribute('data-state', 'memory-only');
    expect(key).toHaveTextContent('Memory only');
    expect(key).toHaveTextContent('Key used 1 minute ago');
    expect(key).toHaveTextContent('Not known');
    expect(key).toHaveTextContent('Memory');
    expect(key).not.toHaveTextContent('Skills');
    expect(
      within(key).getByRole('button', { name: 'Complete the connection' }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('machine-complete-devbox')).toBeNull();
    expect(screen.getByText(/The Memory page no longer makes keys/)).toBeInTheDocument();
  });

  it('says the states in Italian', async () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    expect(row('devbox')).toHaveTextContent('Allineata');
    expect(row('laptop')).toHaveTextContent('Ferma');
    expect(row('memory-0123abcd')).toHaveTextContent('Solo memoria');
    expect(row('memory-0123abcd')).toHaveTextContent('Completa il collegamento');
    expect(screen.getByRole('button', { name: 'Collega una macchina' })).toBeInTheDocument();
  });

  it('shows a disconnected machine as such', async () => {
    machines = { ...machines, machines: [SYNCED, REVOKED] };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    expect(row('old-box')).toHaveAttribute('data-state', 'revoked');
    expect(row('old-box')).toHaveTextContent('Disconnected, files not cleaned up');
    expect(row('old-box')).toHaveTextContent('Its key no longer works. It removes its files');
    expect(row('old-box')).toHaveTextContent('omp');
    expect(row('old-box')).toHaveTextContent('Memory · Skills · Rules · Connectors');
    expect(row('old-box').querySelector('svg')).not.toBeNull();
  });

  it('reads a machine without a connectors field as not receiving them, and flags the agent lacking them', async () => {
    const before = { memory: true, skills: true, rules: true };
    machines = {
      ...machines,
      machines: [
        machine({
          id: 'older',
          name: 'older',
          receives: before,
          agents: [{ name: 'omp', configured: before }],
        }),
        machine({ id: 'newer', name: 'newer', agents: [{ name: 'omp', configured: before }] }),
      ],
    };
    setup('?tab=machines');
    expect(await screen.findByTestId('machine-older')).toHaveTextContent('Memory · Skills · Rules');
    expect(screen.getByTestId('machine-older')).not.toHaveTextContent('Connectors');
    expect(screen.getByTestId('machine-older')).toHaveAttribute('data-state', 'synced');
    expect(screen.getByTestId('machine-newer')).toHaveAttribute('data-state', 'attention');
  });

  it('says a disconnected machine in Italian', async () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    machines = { ...machines, machines: [REVOKED] };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    expect(row('old-box')).toHaveTextContent('Scollegata, file non ripuliti');
  });

  it('gives a disconnected machine only Remove, which asks first and then deletes the row', async () => {
    mockDelete.mockResolvedValue(undefined);
    machines = { ...machines, machines: [REVOKED] };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-old-box'));
    const details = screen.getByTestId('machine-details-old-box');
    expect(details).toHaveTextContent('Last seen');
    expect(within(details).queryByRole('button', { name: /Configure by hand/ })).toBeNull();
    expect(within(details).queryByText('What it wrote')).toBeNull();
    expect(mockGet).not.toHaveBeenCalledWith('/api/machines/old-box/activity');

    choose('old-box', 'remove');
    expect(mockDelete).not.toHaveBeenCalled();
    const asking = screen.getByRole('dialog');
    expect(asking).toHaveTextContent('Remove old box?');
    expect(asking).toHaveTextContent('The row disappears');
    fireEvent.click(screen.getByTestId('machine-remove-confirm-old-box'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/api/machines/old-box'));
  });

  it('lets a person cancel a removal', async () => {
    machines = { ...machines, machines: [REVOKED] };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    choose('old-box', 'remove');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('machine-menu-old-box')).toBeInTheDocument();
  });

  it('shows the skills it receives by origin, and a total', async () => {
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));
    const details = screen.getByTestId('machine-details-devbox');
    expect(details).toHaveTextContent('Skills it receives');
    expect(details).toHaveTextContent('Yours: 3');
    expect(details).toHaveTextContent('Written by its agents: 1');
    expect(details).toHaveTextContent('External: 2');
    expect(details).toHaveTextContent("The product's: 4");
    expect(details).toHaveTextContent("The team's: 2");
    expect(details).not.toHaveTextContent('Learned from chats');
    expect(details).toHaveTextContent('12 in all');
  });

  it('says the skills are not reported yet while the machine has not reported them', async () => {
    machines = { ...machines, machines: [machine({ skills: null })] };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));
    expect(screen.getByTestId('machine-details-devbox')).toHaveTextContent('Not reported yet');
  });

  it('reads what the machine wrote only once its row is open, and shows the count and the newest', async () => {
    activity = {
      entries: [
        {
          commit: 'b2',
          at: iso(5 * MIN),
          subject: 'git-flow',
          actor: 'omp',
          machine: 'devbox',
          why: 'learned it',
          op: 'add',
        },
        {
          commit: 'a1',
          at: iso(DAY),
          subject: 'old-skill',
          actor: 'claude',
          machine: 'devbox',
          why: 'x',
          op: 'edit',
        },
      ],
    };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    expect(mockGet).not.toHaveBeenCalledWith('/api/machines/devbox/activity');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));
    const details = screen.getByTestId('machine-details-devbox');
    expect(details).toHaveTextContent('Reading what it wrote');
    await waitFor(() => expect(details).toHaveTextContent('2 in all'));
    expect(details).toHaveTextContent('Newest: add git-flow, by omp, 5 minutes ago');
    expect(mockGet).toHaveBeenCalledWith('/api/machines/devbox/activity');
  });

  it('says nothing yet when it wrote nothing', async () => {
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));
    await waitFor(() =>
      expect(screen.getByTestId('machine-details-devbox')).toHaveTextContent('Nothing yet'),
    );
  });

  it('says what it wrote could not be read when the service is down', async () => {
    activity = new Error('502');
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-laptop'));
    await waitFor(() =>
      expect(screen.getByTestId('machine-details-laptop')).toHaveTextContent(
        'It could not be read.',
      ),
    );
  });

  it('says how many proposals wait and whether the machine has the library revision', async () => {
    machines = {
      ...machines,
      machines: [SYNCED, machine({ id: 'late', name: 'late', revision: 'rev-1' })],
    };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));
    const details = screen.getByTestId('machine-details-devbox');
    expect(details).toHaveTextContent('2 proposals wait for you');
    expect(details).toHaveTextContent('Up to date');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));

    fireEvent.click(screen.getByTestId('machine-toggle-late'));
    expect(screen.getByTestId('machine-details-late')).toHaveTextContent(
      'Behind the library, it updates at its next sync',
    );
  });

  it('says no proposal waits', async () => {
    machines = { ...machines, rules: { openProposals: 0, currentRevision: 'rev-9' } };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));
    expect(screen.getByTestId('machine-details-devbox')).toHaveTextContent('No proposal waits');
  });

  it('says the rules are not known when the skills service did not answer', async () => {
    machines = { ...machines, rules: { openProposals: null, currentRevision: null } };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));
    const details = screen.getByTestId('machine-details-devbox');
    expect(details).toHaveTextContent('Proposals: not known');
    expect(details).toHaveTextContent('Revision: not known');
  });

  it('opens the same manual blocks as the wizard from Configure by hand, limited to what it receives', async () => {
    machines = {
      ...machines,
      machines: [machine({ receives: { memory: true, skills: false, rules: false } })],
    };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));
    expect(screen.queryByTestId('manual-omp')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Configure by hand/ }));
    expect(screen.getByTestId('manual-omp')).toHaveTextContent(
      `${window.location.origin}/api/machines/remote/memory`,
    );
    expect(screen.getByTestId('manual-omp')).toHaveTextContent('apiToken: <key>');
    expect(screen.getByTestId('manual-omp')).not.toHaveTextContent('rules.md');
  });

  it('says the new details in Italian', async () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));
    expect(screen.getByTestId('machine-details-devbox')).toHaveTextContent('Skill che riceve');
    expect(screen.getByRole('button', { name: /Configura a mano/ })).toBeInTheDocument();
  });

  it('opens a details row with what is configured per agent, what it receives, the last sync and the last seen', async () => {
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    const toggle = screen.getByTestId('machine-toggle-build-box');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    const details = screen.getByTestId('machine-details-build-box');
    const table = within(details).getByRole('table');
    const omp = within(table).getByRole('row', { name: /omp/ });
    expect(omp).toHaveTextContent('yes');
    expect(omp).toHaveTextContent('not yet');
    expect(details).toHaveTextContent('Last sync');
    expect(details).toHaveTextContent('2 minutes ago');
    expect(details).toHaveTextContent('Last seen');
    expect(details).toHaveTextContent('1 minute ago');
    expect(details).toHaveTextContent('Client version');
    expect(details).toHaveTextContent('Not fully set up on: omp');
    expect(details).toHaveTextContent(
      'An agent installed after the connection is set up at the next sync.',
    );

    fireEvent.click(toggle);
    expect(screen.queryByTestId('machine-details-build-box')).toBeNull();
  });

  it('renames a machine from its menu', async () => {
    mockPatch.mockResolvedValue({});
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    choose('devbox', 'rename');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' workstation ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith('/api/machines/devbox', { name: 'workstation' }),
    );
  });

  it('says so when the name is refused', async () => {
    mockPatch.mockRejectedValue({
      response: { status: 400, data: { code: 'INVALID_MACHINE_NAME' } },
    });
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    choose('devbox', 'rename');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('60 characters or fewer');
  });

  it('disconnects only after a confirm, and the call removes the machine', async () => {
    mockDelete.mockResolvedValue(undefined);
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    choose('laptop', 'disconnect');
    expect(mockDelete).not.toHaveBeenCalled();
    const asking = screen.getByRole('dialog');
    expect(asking).toHaveTextContent('Disconnect laptop?');
    expect(asking).toHaveTextContent('Its key stops working at once');
    expect(asking).toHaveTextContent('Disconnected, files not cleaned up');

    fireEvent.click(screen.getByTestId('machine-disconnect-confirm-laptop'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/api/machines/laptop'));
  });

  it('can cancel a disconnect, and a memory key is disconnected by its own id with no rename', async () => {
    mockDelete.mockResolvedValue(undefined);
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-memory-0123abcd'));
    expect(screen.getByTestId('machine-details-memory-0123abcd')).toHaveTextContent(
      'This is a memory key',
    );
    fireEvent.keyDown(screen.getByTestId('machine-menu-memory-0123abcd'), { key: 'Enter' });
    expect(screen.queryByTestId('machine-menu-memory-0123abcd-rename')).toBeNull();
    fireEvent.click(screen.getByTestId('machine-menu-memory-0123abcd-disconnect'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockDelete).not.toHaveBeenCalled();

    choose('memory-0123abcd', 'disconnect');
    fireEvent.click(screen.getByTestId('machine-disconnect-confirm-memory-0123abcd'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/api/machines/memory-0123abcd'));
  });
});

describe('with no machine, and when the list cannot be read', () => {
  it('guides with one sentence and the button', async () => {
    machines = {
      machines: [],
      memoryKeysAvailable: true,
      rules: { openProposals: 0, currentRevision: null },
      remotePath: '/api/machines/remote',
    };
    setup('?tab=machines');
    expect(await screen.findByText(/No machine is connected yet/)).toBeInTheDocument();
    expect(screen.queryByTestId('machines-grid')).toBeNull();
    // One button, not two: the header's is only drawn once there is a list.
    expect(screen.getAllByRole('button', { name: 'Connect a machine' })).toHaveLength(1);
  });

  it('puts the button at the head of the list once there are machines', async () => {
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByRole('button', { name: 'Connect a machine' }));
    expect(location).toBe('/connections?tab=machines&connect=new');
  });

  it('completes a memory key through the same wizard, naming the key it replaces', async () => {
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-complete-memory-0123abcd'));
    expect(location).toBe('/connections?tab=machines&connect=memory-0123abcd');
    expect(await screen.findByLabelText('Name')).toHaveValue('old laptop');
  });

  it('says so when the machines cannot be read, and when the memory keys could not be', async () => {
    mockGet.mockImplementation((url: string) => {
      if (url === '/api/machines' || url === '/api/tenant/settings/repos') {
        return Promise.reject(new Error('down'));
      }
      if (url.startsWith('/api/tenant/settings/access')) return Promise.resolve(NO_ACCESS);
      return Promise.resolve(connections());
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/connections?tab=machines']}>
          <ConnectionsView />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(
      await screen.findByText('Your machines are not available right now.'),
    ).toBeInTheDocument();
  });

  it('warns that the list may miss memory keys when the memory service did not answer', async () => {
    machines = { ...machines, memoryKeysAvailable: false };
    setup('?tab=machines');
    expect(
      await screen.findByText(/may be missing machines that only have a memory key/),
    ).toBeInTheDocument();
  });

  it('offers a role that sees neither memory nor skills the button, for connectors alone', async () => {
    mockStartup = { settingsEnabled: true, sections: ['connections'] };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    expect(screen.getByRole('button', { name: 'Connect a machine' })).toBeInTheDocument();
  });
});

describe('the hooks of a machine', () => {
  const open = async (over: Partial<Machine> = {}) => {
    machines = { ...machines, machines: [machine(over)] };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-devbox'));
    return screen.getByTestId('machine-details-devbox');
  };
  const hookRow = (hook: string) => screen.getByTestId(`machine-hook-devbox-${hook}`);

  it("the details row shows each hook's switch and its state per agent", async () => {
    const details = await open({
      hooks: { 'reflect-gate': true, 'gmail-format-guard': false, 'ui-render-reminder': true },
      hookStates: [
        { agent: 'omp', hook: 'reflect-gate', state: 'installed' },
        { agent: 'omp', hook: 'gmail-format-guard', state: 'off' },
        { agent: 'aider', hook: 'gmail-format-guard', state: 'off' },
        { agent: 'omp', hook: 'ui-render-reminder', state: 'edited' },
        { agent: 'aider', hook: 'ui-render-reminder', state: 'absent' },
      ],
    });
    expect(within(details).getByRole('heading', { name: 'Hooks' })).toBeInTheDocument();
    expect(
      within(hookRow('reflect-gate')).getByRole('switch', { name: 'Learning nudge' }),
    ).toBeChecked();
    expect(
      within(hookRow('gmail-format-guard')).getByRole('switch', { name: 'Gmail format check' }),
    ).not.toBeChecked();
    expect(
      within(hookRow('ui-render-reminder')).getByRole('switch', {
        name: 'Interface render reminder',
      }),
    ).toBeChecked();
    // Each state is an icon and words together, per agent.
    const ompReflect = screen.getByTestId('machine-hook-state-devbox-reflect-gate-omp');
    expect(ompReflect).toHaveTextContent('omp');
    expect(ompReflect).toHaveTextContent('Installed');
    expect(ompReflect.querySelector('svg')).not.toBeNull();
    expect(
      screen.getByTestId('machine-hook-state-devbox-gmail-format-guard-aider'),
    ).toHaveTextContent('Off');
    expect(
      screen.getByTestId('machine-hook-state-devbox-ui-render-reminder-omp'),
    ).toHaveTextContent('Edited by hand');
    expect(
      screen.getByTestId('machine-hook-state-devbox-ui-render-reminder-aider'),
    ).toHaveTextContent('Not installed');
  });

  it('saves a switch at once and says the machine is waiting until it has synced', async () => {
    mockPatch.mockResolvedValue({});
    await open({ hookStates: [{ agent: 'omp', hook: 'reflect-gate', state: 'installed' }] });
    expect(hookRow('reflect-gate')).not.toHaveTextContent('Waiting for the machine');
    fireEvent.click(within(hookRow('reflect-gate')).getByRole('switch'));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith('/api/machines/devbox/hooks', {
        hooks: { 'reflect-gate': false },
      }),
    );
  });

  it('shows Waiting for the machine for a change the machine has not synced since, and Not reported yet before a report', async () => {
    const details = await open({
      lastSyncAt: iso(2 * MIN),
      hooksChangedAt: iso(MIN),
      hooks: { 'reflect-gate': false, 'gmail-format-guard': true, 'ui-render-reminder': true },
      hookStates: [{ agent: 'omp', hook: 'reflect-gate', state: 'installed' }],
    });
    expect(within(details).getAllByText('Waiting for the machine')).toHaveLength(3);
    expect(screen.queryByTestId('machine-hook-state-devbox-reflect-gate-omp')).toBeNull();
  });

  it('says Not reported yet for a machine whose client has not reported its hooks', async () => {
    await open();
    expect(within(hookRow('reflect-gate')).getByText('Not reported yet')).toBeInTheDocument();
  });

  it('is not offered for a disconnected machine, and says its words in Italian', async () => {
    machines = { ...machines, machines: [REVOKED] };
    setup('?tab=machines');
    await screen.findByTestId('machines-grid');
    fireEvent.click(screen.getByTestId('machine-toggle-old-box'));
    expect(screen.queryByRole('heading', { name: 'Hooks' })).toBeNull();
  });

  it('says the hooks in Italian', async () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    await open({ hookStates: [{ agent: 'omp', hook: 'gmail-format-guard', state: 'edited' }] });
    expect(screen.getByRole('heading', { name: 'Hook' })).toBeInTheDocument();
    expect(
      within(hookRow('gmail-format-guard')).getByRole('switch', {
        name: 'Controllo del formato Gmail',
      }),
    ).toBeChecked();
    expect(
      screen.getByTestId('machine-hook-state-devbox-gmail-format-guard-omp'),
    ).toHaveTextContent('Modificato a mano');
  });
});

describe("the hooks' settings", () => {
  const google = (name: string, title?: string) => ({
    name,
    ...(title ? { title } : {}),
    transport: { kind: 'streamable-http', url: 'http://127.0.0.1:8101/mcp' },
    hosted: { kind: 'google-workspace' },
  });
  const withAccounts = (...names: string[]) => {
    const base = connections();
    return connections({
      config: {
        ...base.config,
        servers: [...(base.config.servers ?? []), ...names.map((n) => google(n))],
      },
      mine: ['notes', ...names],
    });
  };
  const open = async (state: ConnectionsState = withAccounts('google-ada', 'google-work')) => {
    machines = { ...machines, machines: [machine()] };
    setup('?tab=machines', state);
    return screen.findByTestId('hook-settings');
  };

  it('shows the mailboxes as chips of the Google accounts the person has, and saves a change at once', async () => {
    mockPut.mockImplementation((_url: string, body: unknown) =>
      Promise.resolve({ ...(body as object), updatedAt: new Date().toISOString() }),
    );
    hookSettings = { gmail: { typedClosingServers: ['google-ada'] }, updatedAt: iso(MIN) };
    const block = await open();
    expect(within(block).getByRole('heading', { name: 'Hook settings' })).toBeInTheDocument();
    const ada = await within(block).findByTestId('hook-mailbox-google-ada');
    await waitFor(() => expect(ada).toHaveAttribute('aria-pressed', 'true'));
    const work = within(block).getByTestId('hook-mailbox-google-work');
    expect(work).toHaveAttribute('aria-pressed', 'false');
    // Only the person's Google accounts are offered: not their other connectors.
    expect(within(block).queryByText('notes')).toBeNull();

    fireEvent.click(work);
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/machines/hook-settings', {
        gmail: { typedClosingServers: ['google-ada', 'google-work'] },
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('hook-mailbox-google-work')).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    fireEvent.click(screen.getByTestId('hook-mailbox-google-ada'));
    await waitFor(() =>
      expect(mockPut).toHaveBeenLastCalledWith('/api/machines/hook-settings', {
        gmail: { typedClosingServers: ['google-work'] },
      }),
    );
  });

  it('names each chip by the account (its title and address), never by the id it is filed under', async () => {
    hookSettings = { gmail: { typedClosingServers: [] }, updatedAt: iso(MIN) };
    const base = connections();
    const block = await open(
      connections({
        config: {
          ...base.config,
          servers: [
            ...(base.config.servers ?? []),
            {
              ...google('google-personal', 'Personal Gmail'),
              hosted: { kind: 'google-workspace', email: 'ada@example.com' },
            },
          ],
        },
        mine: ['notes', 'google-personal'],
      }),
    );
    const chip = await within(block).findByTestId('hook-mailbox-google-personal');
    expect(chip).toHaveTextContent('Personal Gmail (ada@example.com)');
    expect(chip).not.toHaveTextContent('google-personal');
  });

  it('shows a stored name that is no longer one of the accounts as no longer there, with Remove', async () => {
    mockPut.mockImplementation((_url: string, body: unknown) =>
      Promise.resolve({ ...(body as object), updatedAt: null }),
    );
    hookSettings = {
      gmail: { typedClosingServers: ['google-ada', 'google-old'] },
      updatedAt: iso(MIN),
    };
    const block = await open(withAccounts('google-ada'));
    const gone = await within(block).findByTestId('hook-mailbox-gone-google-old');
    expect(gone).toHaveTextContent('Google Old');
    expect(gone).toHaveTextContent('no longer there');
    expect(gone.querySelector('svg')).not.toBeNull();
    fireEvent.click(
      within(gone).getByRole('button', { name: 'Remove Google Old from the settings' }),
    );
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/machines/hook-settings', {
        gmail: { typedClosingServers: ['google-ada'] },
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('hook-mailbox-gone-google-old')).toBeNull());
  });

  it('says so when the person has no Google account, says a failed save, and is in Italian', async () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    const block = await open(connections());
    expect(
      within(block).getByRole('heading', { name: 'Impostazioni degli hook' }),
    ).toBeInTheDocument();
    expect(
      await within(block).findByText(/Non hai nessun account Google collegato/),
    ).toBeInTheDocument();
  });

  it('is not shown while there is no connected machine', async () => {
    machines = { ...machines, machines: [KEY_ONLY] };
    setup('?tab=machines', withAccounts('google-ada'));
    await screen.findByTestId('machines-grid');
    expect(screen.queryByTestId('hook-settings')).toBeNull();
  });

  it('says a save that failed', async () => {
    mockPut.mockRejectedValue(new Error('boom'));
    const block = await open();
    fireEvent.click(await within(block).findByTestId('hook-mailbox-google-ada'));
    expect(await within(block).findByRole('alert')).toHaveTextContent('could not be saved');
  });
});
