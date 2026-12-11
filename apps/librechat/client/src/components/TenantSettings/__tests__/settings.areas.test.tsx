import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import SettingsView from '../SettingsView';
import type { SettingsState } from '../types';

// The people's names, avatars and memory counts are decoration the areas read from the head: none is asked here.
jest.mock('../usePeople', () => ({
  usePeopleProfiles: () => ({}),
  useMemoryCounts: () => undefined,
}));
jest.mock('../areas/Connections', () => ({
  __esModule: true,
  default: ({ tab }: { tab?: string }) => <p data-testid="connections-area">{tab ?? 'none'}</p>,
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const plural =
        typeof values?.count === 'number'
          ? strings[`${key}_${values.count === 1 ? 'one' : 'other'}`]
          : undefined;
      return (plural ?? strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      );
    },
  };
});
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useMediaQuery: () => false,
}));
jest.mock('recoil', () => ({ ...jest.requireActual('recoil'), useRecoilValue: () => 'en' }));
jest.mock('~/store', () => ({ __esModule: true, default: { lang: 'lang' } }));
jest.mock('~/components/PageShell', () => ({
  PAGE_FRAME: '',
  PAGE_LEADING: '',
  PAGE_PHONE_QUERY: '',
  PageShell: ({ children, footer }: { children: React.ReactNode; footer?: React.ReactNode }) => (
    <main>
      {children}
      {footer}
    </main>
  ),
}));
let mockStartup: Record<string, unknown>;
let mockStartupError = false;
const mockStartupRefetch = jest.fn();
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: mockStartup,
    isError: mockStartupError,
    refetch: mockStartupRefetch,
  }),
}));
// The person's own sections have their own specs; here only which ones the rail offers, and for whom, is under test.
jest.mock('~/components/Connections', () => ({
  __esModule: true,
  default: () => <p data-testid="my-connections-section" />,
}));
jest.mock('~/components/MemoryBrowser/CleanupPanel', () => ({ CleanupPanel: () => null }));
jest.mock('../person/RegistrySection', () => ({
  __esModule: true,
  default: ({ section }: { section: string }) => <p data-testid="registry-section">{section}</p>,
}));

let mockState: { data?: SettingsState; isError: boolean; isSuccess: boolean; error?: unknown };
jest.mock('../useTenantSettings', () => ({
  useSettingsState: () => ({ ...mockState, refetch: jest.fn() }),
  useSettingsSchema: () => ({ data: {}, isError: false, refetch: jest.fn() }),
  useSettingsTools: () => ({ data: { servers: {}, own: {} } }),
  useSaveChange: () => ({ mutate: jest.fn(), isLoading: false, error: null, reset: jest.fn() }),
  useTestModel: () => ({ mutate: jest.fn(), isLoading: false, reset: jest.fn() }),
  useRefreshModels: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  useCatalogAction: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  useJob: () => ({ data: undefined }),
  useRetryJob: () => ({ mutate: jest.fn() }),
  errorStatus: (error: { response?: { status?: number } } | null) => error?.response?.status,
  problemText: () => '',
}));
jest.mock('../people/invites', () => ({
  ...jest.requireActual('../people/invites'),
  useInvites: () => ({ data: undefined }),
  useMakeLink: () => ({ mutate: jest.fn(), isLoading: false, error: null, data: undefined }),
}));
jest.mock('../accounts/useAccounts', () => ({
  ...jest.requireActual('../accounts/useAccounts'),
  useAccounts: () => ({
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
    data: { proxy: { state: 'up' }, services: [], accounts: [], people: [] },
  }),
}));
jest.mock('../usage/useUsage', () => ({
  useUsageWindows: () => ({ isLoading: false, isError: false, data: undefined }),
  useUsageReport: () => ({ isLoading: false, isError: false, data: undefined, refetch: jest.fn() }),
}));
jest.mock('../models/AddDialog', () => ({ AddDialog: () => null }));
let mockBackups: { isSuccess: boolean; isError?: boolean } = { isSuccess: false };
jest.mock('../useBackups', () => ({ useBackups: () => mockBackups }));
let mockUpdates: { isSuccess: boolean; isError?: boolean; data?: unknown } = { isSuccess: false };
jest.mock('../useUpdates', () => ({ useUpdates: () => mockUpdates }));
// The areas that wait on their own query have their own specs; here only which one is on show is under test.
jest.mock('../areas/Updates', () => ({
  __esModule: true,
  default: () => <p data-testid="updates-area" />,
}));
jest.mock('../areas/Backup', () => ({
  __esModule: true,
  default: () => <p data-testid="backup-area" />,
}));
jest.mock('../useHealth', () => ({ useHealth: () => ({ data: undefined }) }));

const config = {
  voices: [{ id: 'main', label: 'Vera', model: 'claude/claude-opus-5', servers: [] }],
  servers: [],
  roles: [{ name: 'Admins', admin: true, members: [] }],
  access: { member: {} },
  models: {
    providers: [
      {
        id: 'claude',
        kind: 'anthropic',
        label: 'Claude',
        models: [{ id: 'claude-opus-5', label: 'Opus' }],
      },
    ],
    routing: { chat: 'claude/claude-opus-5', memoryAgent: 'claude/claude-opus-5' },
    titles: { language: 'conversation' },
    services: { titles: { model: 'claude/claude-opus-5' } },
  },
};

const admin: SettingsState = {
  revision: 'rev-1',
  config,
  credentials: [],
  jobs: [],
  capabilities: ['settings.read', 'settings.write', 'credentials.write', 'users.manage'],
};

const open = (address: string) =>
  render(
    <MemoryRouter initialEntries={[address]}>
      <SettingsView />
    </MemoryRouter>,
  );

beforeEach(() => {
  mockStartupError = false;
  mockBackups = { isSuccess: false };
  mockUpdates = { isSuccess: false };
  mockStartup = {
    settingsEnabled: true,
    teamSkillsEnabled: true,
    subscriptionProxyEnabled: true,
    memoryBrowserEnabled: true,
  };
  mockState = { data: admin, isError: false, isSuccess: true };
  (window.HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView = jest.fn();
});

const areaNames = () =>
  within(screen.getByRole('navigation', { name: 'Settings' }))
    .getAllByRole('button')
    .map((b) => b.textContent ?? '');

const groups = () =>
  within(screen.getByRole('navigation', { name: 'Settings' }))
    .getAllByRole('group')
    .map((group) => ({
      heading: within(group).getByRole('heading').textContent,
      names: within(group)
        .getAllByRole('button')
        .map((b) => b.querySelector('span > span')?.textContent ?? ''),
    }));

describe('the owner’s Backup area', () => {
  it('is not listed for a person the service refuses (403) or has not answered yet', () => {
    mockBackups = { isSuccess: false };
    open('/settings?area=models');
    expect(areaNames().some((name) => name.startsWith('Backup'))).toBe(false);
  });

  it('is listed once the service answers', () => {
    mockBackups = { isSuccess: true };
    open('/settings?area=models');
    expect(areaNames().some((name) => name.startsWith('Backup'))).toBe(true);
  });
});

describe('an administrator area before anything has arrived (LOR-1124)', () => {
  it('keeps loading while the startup config is on its way, and never says there is no access', () => {
    mockStartup = undefined as unknown as Record<string, unknown>;
    mockState = { data: undefined, isError: false, isSuccess: false };
    open('/settings?area=models');
    expect(screen.queryByText('You do not have access to the settings.')).toBeNull();
    expect(screen.getByTestId('loading')).toBeInTheDocument();
  });

  it('says there is no access once the startup config says the area is off', () => {
    mockStartup = { settingsEnabled: false };
    mockState = { data: undefined, isError: false, isSuccess: false };
    open('/settings?area=models');
    expect(screen.getByText('You do not have access to the settings.')).toBeInTheDocument();
    expect(screen.queryByTestId('loading')).toBeNull();
  });
});

describe('an address that names an area offered only after its own query (LOR-1133)', () => {
  it.each([
    ['updates', 'updates-area', () => (mockUpdates = { isSuccess: true })],
    ['backup', 'backup-area', () => (mockBackups = { isSuccess: true })],
  ])(
    'keeps only the loader for ?area=%s until the service answers, then shows it',
    (asked, testId, answer) => {
      const view = open(`/settings?area=${asked}`);
      expect(screen.getByTestId('loading')).toBeInTheDocument();
      expect(screen.queryByTestId('registry-section')).toBeNull();
      expect(screen.queryByTestId(testId)).toBeNull();
      answer();
      view.rerender(
        <MemoryRouter initialEntries={[`/settings?area=${asked}`]}>
          <SettingsView />
        </MemoryRouter>,
      );
      expect(screen.getByTestId(testId)).toBeInTheDocument();
      expect(screen.queryByTestId('loading')).toBeNull();
      expect(screen.queryByTestId('registry-section')).toBeNull();
    },
  );

  it('keeps the loader while the Settings service itself has not answered', () => {
    mockState = { data: undefined, isError: false, isSuccess: false };
    open('/settings?area=updates');
    expect(screen.getByTestId('loading')).toBeInTheDocument();
    expect(screen.queryByTestId('registry-section')).toBeNull();
  });

  it('falls back to the first section once the service refuses the area', () => {
    mockUpdates = { isSuccess: false, isError: true };
    open('/settings?area=updates');
    expect(screen.getByTestId('registry-section')).toHaveTextContent('account');
    expect(screen.queryByTestId('loading')).toBeNull();
  });
});

describe('a startup config that never arrives (LOR-1133)', () => {
  beforeEach(() => {
    mockStartup = undefined as unknown as Record<string, unknown>;
    mockStartupError = true;
    mockState = { data: undefined, isError: false, isSuccess: false };
  });

  it.each(['models', 'updates'])(
    'ends the wait of ?area=%s with the unavailable state and a way to try again',
    (asked) => {
      open(`/settings?area=${asked}`);
      expect(screen.queryByTestId('loading')).toBeNull();
      expect(screen.getByText('The settings are not available right now.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(mockStartupRefetch).toHaveBeenCalled();
    },
  );
});

describe('the coding agent area (LOR-1125)', () => {
  it('is listed only where the installation delegates work', () => {
    const before = open('/settings?area=models');
    expect(areaNames().some((name) => name.startsWith('Coding agent'))).toBe(false);
    before.unmount();
    mockState = {
      data: { ...admin, config: { ...config, features: { dispatch: true } } },
      isError: false,
      isSuccess: true,
    };
    open('/settings?area=models');
    expect(areaNames().some((name) => name.startsWith('Coding agent'))).toBe(true);
  });

  it('keeps only the loader for ?area=agent until the service has answered, then draws the models', () => {
    mockState = { data: undefined, isError: false, isSuccess: false };
    const view = open('/settings?area=agent');
    expect(screen.getByTestId('loading')).toBeInTheDocument();
    expect(screen.queryByTestId('registry-section')).toBeNull();
    mockState = {
      data: { ...admin, config: { ...config, features: { dispatch: true } } },
      isError: false,
      isSuccess: true,
    };
    view.rerender(
      <MemoryRouter initialEntries={['/settings?area=agent']}>
        <SettingsView />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { level: 2, name: 'Coding agent' })).toBeTruthy();
  });
});

describe('the Updates area', () => {
  it('is not listed for a person the service refuses (403)', () => {
    mockUpdates = { isSuccess: false };
    open('/settings?area=models');
    expect(areaNames().some((name) => name.startsWith('Updates'))).toBe(false);
  });

  it('is listed once the service answers', () => {
    mockUpdates = { isSuccess: true };
    open('/settings?area=models');
    expect(areaNames().some((name) => name.startsWith('Updates'))).toBe(true);
  });

  it('stays listed while an update restarts the service and a poll fails', () => {
    mockUpdates = { isSuccess: false, data: { supported: true } };
    open('/settings?area=models');
    expect(areaNames().some((name) => name.startsWith('Updates'))).toBe(true);
  });
});

const scrolledTo = () =>
  (window.HTMLElement.prototype.scrollIntoView as jest.Mock).mock.instances.map(
    (el: HTMLElement) => el.id,
  );

describe('the addresses of the areas that became one', () => {
  it('lists the merged area once, and no Accounts, Usage or Coding agents area beside it', () => {
    open('/settings?area=models');
    const list = screen.getByRole('navigation', { name: 'Settings' });
    const names = within(list)
      .getAllByRole('button')
      .map((b) => b.textContent ?? '');
    expect(names.some((name) => name.startsWith('Models and accounts'))).toBe(true);
    for (const gone of ['Accounts', 'Usage', 'Coding agents']) {
      expect(names.some((name) => name.startsWith(gone))).toBe(false);
    }
    expect(scrolledTo()).toEqual([]);
  });

  it.each([
    ['usage', 'pool-spend'],
    ['accounts', 'pool-accounts'],
  ])('opens the merged area and scrolls to its part for ?area=%s', (asked, anchor) => {
    open(`/settings?area=${asked}`);
    expect(screen.getByRole('heading', { level: 2, name: 'Models and accounts' })).toBeTruthy();
    expect(screen.getByTestId('accounts-table')).toBeTruthy();
    expect(scrolledTo()).toEqual([anchor]);
  });
});

describe('the Connections area that four areas became', () => {
  it('is listed once, and no Connectors, Browsers, Machines or Repositories area beside it', () => {
    open('/settings?area=models');
    const names = areaNames();
    expect(names.some((name) => name.startsWith('Installation connections'))).toBe(true);
    for (const gone of ['Connectors', 'Browsers', 'Machines', 'Repositories']) {
      expect(names.some((name) => name.startsWith(gone))).toBe(false);
    }
  });

  it.each(['connectors', 'browsers', 'machines', 'repositories'])(
    'opens the area on the matching tab for the old ?area=%s',
    (old) => {
      open(`/settings?area=${old}&add=supported`);
      expect(screen.getByTestId('connections-area').textContent).toBe(old);
    },
  );

  it('opens the area from its first tab for its own address', () => {
    open('/settings?area=connections&tab=browsers');
    expect(screen.getByTestId('connections-area').textContent).toBe('none');
  });
});

describe('a person who is not an administrator', () => {
  it('sees none of it: not the area, not the accounts', () => {
    mockState = {
      data: undefined,
      isError: true,
      isSuccess: false,
      error: { response: { status: 403 } },
    };
    open('/settings?area=usage');
    expect(screen.getByText('You do not have access to the settings.')).toBeTruthy();
    expect(screen.queryByTestId('accounts-table')).toBeNull();
    expect(screen.queryByTestId('accounts-grid')).toBeNull();
    expect(screen.queryByTestId('pool-strip')).toBeNull();
  });
});

describe('the landmarks of the People area', () => {
  it('names each region once: the "Everyone else" block is one landmark, not two with the same name', () => {
    open('/settings?area=people');
    const names = screen.getAllByRole('region').map((region) => region.getAttribute('aria-label'));
    expect(names.filter((name) => name === 'Everyone else')).toHaveLength(1);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('the one Impostazioni page (LOR-1048, LOR-1078)', () => {
  it("gives an administrator the person's sections first and the Amministrazione group below, no name twice", () => {
    open('/settings');
    const [person, admin] = groups();
    expect(person.heading).toBe('Your settings');
    expect(person.names).toEqual([
      'Account',
      'This device',
      'Connections',
      'Memory',
      'Data and privacy',
    ]);
    expect(admin.heading).toBe('Administration');
    expect(admin.names[0]).toBe('General');
    expect(admin.names).toContain('Installation connections');
    const all = [...person.names, ...admin.names];
    expect(new Set(all).size).toBe(all.length);
  });

  it('gives a person who is not an administrator the person group alone', () => {
    mockState = {
      data: undefined,
      isError: true,
      isSuccess: false,
      error: { response: { status: 403 } },
    };
    open('/settings');
    expect(groups().map((group) => group.heading)).toEqual(['Your settings']);
    expect(screen.getByTestId('registry-section').textContent).toBe('account');
  });

  it('opens the person section the address names, and the administrator area for an old address', () => {
    open('/settings?area=device');
    expect(screen.getByTestId('registry-section').textContent).toBe('device');
  });

  it('keeps Connessioni and the memory tools to the people whose role has them', () => {
    mockStartup = { settingsEnabled: true, memoryBrowserEnabled: true, sections: ['skills'] };
    open('/settings');
    const names = groups()[0].names.join('|');
    expect(names).not.toMatch(/Connections/);
    expect(names).not.toMatch(/Memory/);
    expect(names).toMatch(/Account/);
  });

  it('asks the person section for the address of the old Connections page', () => {
    open('/settings?area=my-connections&tab=machines');
    expect(screen.getByTestId('my-connections-section')).toBeTruthy();
  });
});
