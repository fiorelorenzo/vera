/* eslint-disable i18next/no-literal-string -- the stub areas and pages of this spec are not product text */
import React from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
let mockPhone = false;
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useMediaQuery: () => mockPhone,
}));
// What the stock settings registry holds for this person is the search's input, not under test: two labels stand for it.
jest.mock('~/components/Nav/Settings/context', () => ({ useSettingsContext: () => ({}) }));
jest.mock('~/components/Nav/Settings/registry', () => ({
  registry: [
    {
      id: 'replyNotifications',
      tab: 'general',
      section: 'notifications',
      labelKey: 'com_nav_reply_notifications',
    },
    { id: 'tts', tab: 'speech', section: 'tts', labelKey: 'com_nav_text_to_speech' },
  ],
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
let mockSchema: Record<string, unknown> = {};
const mockSaveMutate = jest.fn();
let mockSaving = false;
jest.mock('../useTenantSettings', () => ({
  useSettingsState: () => ({ ...mockState, refetch: jest.fn() }),
  useSettingsSchema: () => ({ data: mockSchema, isError: false, refetch: jest.fn() }),
  useSettingsTools: () => ({ data: { servers: {}, own: {} } }),
  useSaveChange: () => ({
    mutate: mockSaveMutate,
    isLoading: mockSaving,
    error: null,
    reset: jest.fn(),
  }),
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
jest.mock('../people/guests', () => ({
  ...jest.requireActual('../people/guests'),
  useAdminGuests: () => ({
    data: { guests: [], limits: { days: 30, maxDays: 90, perPerson: 10 } },
  }),
}));
jest.mock('../people/endAccess', () => ({
  ...jest.requireActual('../people/endAccess'),
  useEndAccess: () => ({ mutate: jest.fn(), isLoading: false, error: null, data: undefined }),
}));
jest.mock('../people/address', () => ({
  ...jest.requireActual('../people/address'),
  useChangeAddress: () => ({
    mutate: jest.fn(),
    reset: jest.fn(),
    isLoading: false,
    error: null,
    data: undefined,
  }),
  useJudgeChangeAddress: () => ({
    mutate: jest.fn(),
    reset: jest.fn(),
    isLoading: false,
    error: null,
    data: undefined,
  }),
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
const mockBackupMutate = jest.fn();
jest.mock('../useBackups', () => ({
  useBackups: () => mockBackups,
  useSaveBackupSettings: () => ({
    mutate: mockBackupMutate,
    isLoading: false,
    error: null,
    reset: jest.fn(),
  }),
}));
let mockUpdates: { isSuccess: boolean; isError?: boolean; data?: unknown } = { isSuccess: false };
jest.mock('../useUpdates', () => ({ useUpdates: () => mockUpdates }));
// The areas that wait on their own query have their own specs; here only which one is on show is under test.
jest.mock('../areas/Updates', () => ({
  __esModule: true,
  default: () => <p data-testid="updates-area" />,
}));
// Each of these two areas stages one change through the shell's own props: what the bar does with it is under test, not how an area draws.
jest.mock('../areas/Backup', () => ({
  __esModule: true,
  default: ({ onFile }: { onFile: (u: (s: unknown) => unknown) => void }) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { stageBackup } = require('../ops');
    const held = { dir: '/srv/backups', defaultDir: '/srv/backups', schedule: {} };
    return (
      <button
        data-testid="backup-area"
        onClick={() => onFile((s) => stageBackup(s, held, { dir: '/mnt/copies' }))}
      >
        stage backup
      </button>
    );
  },
}));
jest.mock('../areas/Features', () => ({
  ...jest.requireActual('../areas/Features'),
  __esModule: true,
  default: ({ onChange }: { onChange: (path: Array<string | number>, value: unknown) => void }) => (
    <>
      <button onClick={() => onChange(['features', 'watch'], true)}>stage feature</button>
      <button onClick={() => onChange(['roles', 0, 'members'], ['a@b.c'])}>stage role</button>
    </>
  ),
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

/** A data router: leaving Impostazioni with something in the bar is guarded by the router's own blocker. */
const at = (address: string) => (
  <QueryClientProvider client={new QueryClient()}>
    <RouterProvider
      router={createMemoryRouter([{ path: '*', element: <SettingsView /> }], {
        initialEntries: [address],
      })}
    />
  </QueryClientProvider>
);

const open = (address: string) => render(at(address));

beforeEach(() => {
  mockSaveMutate.mockReset();
  mockSaving = false;
  mockBackupMutate.mockReset();
  mockSchema = {};
  mockPhone = false;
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

describe('the rail before the Settings service has answered', () => {
  beforeEach(() => {
    mockState = { data: undefined, isError: false, isSuccess: false };
  });

  it('is complete from what the startup config says, so no entry arrives later', () => {
    mockStartup = { ...mockStartup, settingsAccess: { read: true, write: true, owner: true } };
    open('/settings?area=models');
    const names = areaNames();
    expect(names.some((name) => name.startsWith('Models'))).toBe(true);
    expect(names.some((name) => name.startsWith('Backup'))).toBe(true);
    expect(names.some((name) => name.startsWith('Updates'))).toBe(true);
  });

  it('never draws what the config says this person will not get', () => {
    mockStartup = { ...mockStartup, settingsAccess: { read: true, owner: false } };
    mockBackups = { isSuccess: true };
    open('/settings?area=models');
    expect(areaNames().some((name) => name.startsWith('Backup'))).toBe(false);
  });

  it('lists Updates, not Backup, for an administrator who is not the owner', () => {
    mockStartup = { ...mockStartup, settingsAccess: { read: true, write: true, owner: false } };
    open('/settings?area=updates');
    const names = areaNames();
    expect(names.some((name) => name.startsWith('Updates'))).toBe(true);
    expect(names.some((name) => name.startsWith('Backup'))).toBe(false);
  });

  it('draws no administration group for a member', () => {
    mockStartup = { ...mockStartup, settingsAccess: { read: false, owner: false } };
    open('/settings');
    expect(groups()).toHaveLength(1);
  });
});

describe('an administrator area before anything has arrived', () => {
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

describe('an address that names an area offered only after its own query', () => {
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
      view.rerender(at(`/settings?area=${asked}`));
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

describe('a startup config that never arrives', () => {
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

describe('the coding agent area', () => {
  it('is never listed', () => {
    mockState = {
      data: { ...admin, config },
      isError: false,
      isSuccess: true,
    };
    open('/settings?area=models');
    expect(areaNames().some((name) => name.startsWith('Coding agent'))).toBe(false);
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

  it.each(['connectors', 'browsers', 'machines'])(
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

describe('the one Impostazioni page', () => {
  it("gives an administrator the person's sections first and the Amministrazione group below, no name twice", () => {
    open('/settings');
    const [person, admin] = groups();
    expect(person.heading).toBe('Your settings');
    expect(person.names).toEqual([
      'Account',
      'Your models',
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

describe('the search of Impostazioni', () => {
  const type = async (text: string) => {
    const user = userEvent.setup();
    await user.type(screen.getByRole('searchbox', { name: 'Search settings' }), text);
    return user;
  };
  const railNames = () =>
    within(screen.getByRole('navigation', { name: 'Settings' }))
      .queryAllByRole('button')
      .map((b) => b.querySelector('span > span')?.textContent ?? '');

  it('finds a section by a label inside it, whatever the case, and says which label matched', async () => {
    open('/settings?area=models');
    await type('NOTIF');
    expect(railNames()).toEqual(['Account', 'This device', 'Features']);
    const device = within(screen.getByRole('navigation', { name: 'Settings' })).getByRole(
      'button',
      { name: /This device/ },
    );
    expect(device).toHaveTextContent('Notifications');
  });

  it('takes every word of the search to be in the section', async () => {
    open('/settings?area=models');
    await type('speech text');
    expect(railNames()).toEqual(['This device']);
  });

  it('shows the section that answers as the word is typed, and keeps the one on show when it answers too', async () => {
    mockBackups = { isSuccess: true };
    open('/settings?area=models');
    await type('copies');
    expect(railNames()).toEqual(['Backup']);
    expect(screen.getByTestId('backup-area')).toBeInTheDocument();
  });

  it('keeps the section on show while it still answers', async () => {
    open('/settings?area=people');
    await type('role');
    expect(railNames()).toContain('People and roles');
    expect(screen.queryByTestId('registry-section')).toBeNull();
  });

  it('opens the first answering section on Enter, and clears on Escape', async () => {
    open('/settings?area=models');
    const user = await type('notif{Enter}');
    expect(screen.getByTestId('registry-section').textContent).toBe('account');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(railNames().length).toBeGreaterThan(2);
  });

  it('says nothing matches and offers to clear the search', async () => {
    open('/settings?area=models');
    const user = await type('zzzz');
    expect(screen.getByText('No setting matches “zzzz”.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(railNames().length).toBeGreaterThan(2);
  });

  it('on a phone filters the list and stays on it until a section is chosen', async () => {
    mockPhone = true;
    open('/settings');
    const user = await type('notif');
    expect(screen.queryByTestId('registry-section')).toBeNull();
    expect(railNames()).toEqual(['Account', 'This device', 'Features']);
    await user.click(screen.getByRole('button', { name: /Features/ }));
    expect(screen.queryByRole('searchbox')).toBeNull();
  });
});

describe("the person's Memory section of Settings", () => {
  it('holds no cleanup panel: the cleanup lives on the Memory page, under Maintenance', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { PERSON_AREAS } = require('../person/areas');
    const memory = PERSON_AREAS.find((area: { id: string }) => area.id === 'memory');
    const view = memory.View();

    expect(view.props.section).toBe('memory');
    expect(view.props.children).toBeUndefined();
  });
});

describe('the bar every area stages into', () => {
  const schemaOf = (restart: string): Record<string, unknown> => ({
    properties: {
      features: { properties: { watch: { 'x-vera': { restart } } } },
      roles: { items: { properties: { members: { 'x-vera': { restart: 'render' } } } } },
    },
  });

  it('says that saving restarts the assistant, and for whom, before anything is saved', async () => {
    mockSchema = schemaOf('render');
    open('/settings?area=features');
    await userEvent.click(screen.getByRole('button', { name: 'stage feature' }));
    expect(screen.getByText('1 change to save')).toBeInTheDocument();
    expect(screen.getByTestId('save-bar-restart')).toHaveTextContent(
      'Saving restarts the assistant, which takes about three minutes.',
    );
    expect(screen.getByTestId('save-bar-who')).toHaveTextContent(
      'Reaches everyone who uses this installation.',
    );
    expect(screen.getByRole('button', { name: 'Save and restart' })).toBeInTheDocument();
    expect(mockSaveMutate).not.toHaveBeenCalled();
  });

  it('says nothing restarts, and keeps a plain Save, when every change applies on the next use', async () => {
    mockSchema = schemaOf('live');
    open('/settings?area=features');
    await userEvent.click(screen.getByRole('button', { name: 'stage feature' }));
    expect(screen.getByTestId('save-bar-restart')).toHaveTextContent(
      'Takes effect the next time it is used. Nothing restarts.',
    );
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save and restart' })).toBeNull();
  });

  it('names the role when the only change is to a role', async () => {
    mockSchema = schemaOf('live');
    open('/settings?area=features');
    await userEvent.click(screen.getByRole('button', { name: 'stage role' }));
    expect(screen.getByTestId('save-bar-who')).toHaveTextContent(
      'Reaches the people with the role Admins.',
    );
  });

  it('sends the Backup settings in their own call first and the tenant change after it', async () => {
    mockBackups = { isSuccess: true };
    mockBackupMutate.mockImplementation((_body: unknown, options: { onSuccess: () => void }) =>
      options.onSuccess(),
    );
    open('/settings?area=backup');
    await userEvent.click(screen.getByTestId('backup-area'));
    // A Backup change alone restarts nothing and reaches the whole installation.
    expect(screen.getByTestId('save-bar-restart')).toHaveTextContent('Nothing restarts');
    expect(screen.getByTestId('save-bar-who')).toHaveTextContent('Reaches everyone');
    await userEvent.click(screen.getByRole('button', { name: 'Features' }));
    await userEvent.click(screen.getByRole('button', { name: 'stage feature' }));
    expect(screen.getByText('2 changes to save')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^Save/ }));
    expect(mockBackupMutate).toHaveBeenCalledWith({ dir: '/mnt/copies' }, expect.anything());
    expect(mockSaveMutate).toHaveBeenCalledTimes(1);
    expect(mockSaveMutate.mock.calls[0][0].ops).toEqual([
      { op: 'set', path: ['features', 'watch'], value: true },
    ]);
  });
});

describe('leaving Impostazioni with something in the bar', () => {
  const start = () => {
    const router = createMemoryRouter(
      [
        { path: '/settings', element: <SettingsView /> },
        { path: '/c/new', element: <p>a chat</p> },
      ],
      { initialEntries: ['/settings?area=features'] },
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return router;
  };

  it('asks before another page opens, and stays with the change when told to stay', async () => {
    const router = start();
    await userEvent.click(screen.getByRole('button', { name: 'stage feature' }));
    await act(async () => {
      void router.navigate('/c/new');
    });
    expect(screen.getByText('Leave without saving?')).toBeInTheDocument();
    expect(screen.getByTestId('leave-guard')).toHaveTextContent('1 change in the bar is not saved');
    await userEvent.click(screen.getByRole('button', { name: 'Stay and review' }));
    expect(router.state.location.pathname).toBe('/settings');
    expect(screen.getByText('1 change to save')).toBeInTheDocument();
  });

  it('offers only to stay while a save is still running, since leaving would drop what is left to send', async () => {
    const router = start();
    await userEvent.click(screen.getByRole('button', { name: 'stage feature' }));
    mockSaving = true;
    await act(async () => {
      void router.navigate('/c/new');
    });
    expect(screen.getByTestId('leave-guard')).toHaveTextContent(
      'You can leave when saving has finished.',
    );
    expect(screen.queryByRole('button', { name: 'Leave and discard' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Stay and review' }));
    expect(router.state.location.pathname).toBe('/settings');
  });

  it('lets the person go, and drops the change, when told to leave', async () => {
    const router = start();
    await userEvent.click(screen.getByRole('button', { name: 'stage feature' }));
    await act(async () => {
      void router.navigate('/c/new');
    });
    await userEvent.click(screen.getByRole('button', { name: 'Leave and discard' }));
    expect(router.state.location.pathname).toBe('/c/new');
    expect(screen.getByText('a chat')).toBeInTheDocument();
  });

  it('does not ask when moving to another area, and not when nothing is staged', async () => {
    const router = start();
    await act(async () => {
      void router.navigate('/c/new');
    });
    expect(router.state.location.pathname).toBe('/c/new');
    await act(async () => {
      void router.navigate('/settings?area=features');
    });
    await userEvent.click(screen.getByRole('button', { name: 'stage feature' }));
    await act(async () => {
      void router.navigate('/settings?area=models');
    });
    expect(screen.queryByText('Leave without saving?')).toBeNull();
    expect(screen.getByText('1 change to save')).toBeInTheDocument();
  });

  it('asks the browser before a reload or a closed tab while something is staged', async () => {
    start();
    const before = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(before()).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'stage feature' }));
    expect(before()).toBe(true);
  });
});
