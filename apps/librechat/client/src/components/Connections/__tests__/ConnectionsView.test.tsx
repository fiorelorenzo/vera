import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import ConnectionsView from '../ConnectionsView';
import { rememberWizard } from '~/components/TenantSettings/connectors/wizard/common';
import type { BrowserProfile } from '~/components/TenantSettings/useBrowsers';
import type { ConnectionsState } from '~/components/TenantSettings/types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useAuthContext: () => ({ user: { id: 'u1' } }),
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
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
// The wizards have their own tests; here only which one opens, and with what, is under test.
jest.mock('~/components/TenantSettings/connectors/ConnectWizard', () => ({
  ConnectWizard: ({ state }: { state: ConnectionsState }) => (
    <div data-testid="supported-wizard" data-voices={(state.config.voices ?? []).length} />
  ),
}));
jest.mock('~/components/TenantSettings/connectors/CustomWizard', () => ({
  CustomWizard: () => <div data-testid="custom-wizard" />,
}));
jest.mock('~/components/TenantSettings/browsers/ProfileWizard', () => ({
  ProfileWizard: () => <div data-testid="profile-wizard" />,
}));

// The head's per-person word on each connector is a query of the chat's own; here only what the rows make of it is under test.
let mockMcpStatus: Record<string, unknown> = {};
jest.mock('~/hooks/MCP/useMCPConnectionStatus', () => ({
  useMCPConnectionStatus: () => ({ connectionStatus: mockMcpStatus }),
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

const BASE = '/api/tenant/settings';
const NO_ACCESS = { rows: [], keys: {}, summary: { secrets: [], people: [] }, truncated: false };

const linear = {
  name: 'linear',
  title: 'Linear',
  transport: { kind: 'streamable-http', url: 'https://mcp.linear.example/mcp' },
  auth: { kind: 'oauth' },
};
const notes = {
  name: 'notes',
  title: 'Notes',
  transport: { kind: 'streamable-http', url: 'https://mcp.notes.example/mcp' },
  auth: { kind: 'header', header: 'Authorization', ref: 'CONN_NOTES_KEY', scheme: 'Bearer' },
  approval: { ask: ['create_*'], deny: [] },
};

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

const answer = (over: Partial<ConnectionsState> = {}): ConnectionsState => ({
  revision: 'rev-1',
  config: { voices: [], roles: [], servers: [], credentials: {} },
  credentials: [],
  jobs: [],
  capabilities: [],
  mine: [],
  signIns: [],
  may: { supported: false, custom: false, browser: false, repositories: false },
  browsers: { enabled: true, canCreate: false, profiles: [] },
  ...over,
});

/** What the linked accounts list answers (the person's own WhatsApp and Telegram), when a test sets it. */
let mockLinked: unknown = null;

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const setup = (state: ConnectionsState | Error, search = '') => {
  // The page reads two things: the connections (an error here is the whole page's) and the person's machines (none, here).
  mockGet.mockImplementation((url: string) => {
    if (url === '/api/machines') {
      return Promise.resolve({
        machines: [],
        remotePath: '/api/machines/remote',
      });
    }
    if (url === `${BASE}/linked-accounts`) return Promise.resolve(mockLinked);
    // The person's own access (the Access tab's): nothing used, in these tests of the other tabs.
    if (url.startsWith(`${BASE}/access`)) return Promise.resolve(NO_ACCESS);
    // The person's repositories (the Repositories tab's): this page's tests are of the other tabs, so the installation runs no coding agents here.
    if (url === `${BASE}/repos`) return Promise.resolve({ enabled: false, reason: '', repos: [] });
    return state instanceof Error ? Promise.reject(state) : Promise.resolve(state);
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

const buttons = (name: string) => screen.queryAllByRole('button', { name });

beforeEach(() => {
  jest.clearAllMocks();
  location = '';
  mockLinked = null;
  mockMcpStatus = {};
  mockStartup = { settingsEnabled: true };
  rememberWizard(null, true);
  mockPost.mockResolvedValue({ unchanged: false, revision: 'rev-2' });
});

describe('a member who may add connectors and has none', () => {
  const state = () =>
    answer({
      may: { supported: true, custom: true, browser: true, repositories: false },
      capabilities: ['connectors.add_supported', 'connectors.add_custom'],
      browsers: { enabled: true, canCreate: true, profiles: [] },
    });

  it('asks GET /connections, shows the empty state with one add button, and Add opens the list of supported connectors', async () => {
    setup(state());
    expect(await screen.findByText(/You have not added a connector yet/)).toBeTruthy();
    expect(mockGet).toHaveBeenCalledWith(`${BASE}/connections`);
    expect(screen.getByRole('heading', { level: 2, name: 'Connections' })).toBeTruthy();
    expect(buttons('Add a connector')).toHaveLength(1);
    expect(screen.queryByText(/No voice uses it yet/)).toBeNull();
    fireEvent.click(buttons('Add a connector')[0]);
    expect(await screen.findByTestId('supported-wizard')).toBeTruthy();
    expect(location).toContain('add=supported');
    expect(location).toContain('step=choose');
  });

  it('hands the wizard the Connections state, with no voice in it', async () => {
    setup(state(), '?add=supported&step=choose');
    const wizard = await screen.findByTestId('supported-wizard');
    expect(wizard.getAttribute('data-voices')).toBe('0');
  });

  it('opens the address wizard when the person may only add by address', async () => {
    setup({
      ...state(),
      may: { supported: false, custom: true, browser: false, repositories: false },
    });
    fireEvent.click((await screen.findAllByRole('button', { name: 'Add a connector' }))[0]);
    expect(await screen.findByTestId('custom-wizard')).toBeTruthy();
    expect(location).toContain('add=custom');
  });

  it('offers a browser with its own add button and opens the profile wizard', async () => {
    setup(state(), '?tab=browsers');
    expect(await screen.findByText('Your browsers')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add a browser' }));
    expect(await screen.findByTestId('profile-wizard')).toBeTruthy();
    expect(location).toContain('add=profile');
  });

  it('resumes a wizard left open, from its own place in the session', async () => {
    rememberWizard('add=supported&step=choose', true);
    setup(state());
    expect(await screen.findByTestId('supported-wizard')).toBeTruthy();
  });
});

describe('a member with connectors of their own', () => {
  const state = () =>
    answer({
      config: {
        voices: [],
        roles: [],
        servers: [{ name: 'other-shared' }, notes],
        credentials: { CONN_NOTES_KEY: 'conn_notes_key.secret' },
      },
      credentials: [
        {
          ref: 'CONN_NOTES_KEY',
          set: true,
          updatedAt: null,
          source: 'vault',
          editable: true,
          reason: null,
          usedBy: ['server notes'],
        },
      ],
      mine: ['notes'],
      voices: [
        { id: 'chat', label: 'Vera', client: false },
        { id: 'acme', label: 'Acme', client: true },
      ],
      mounts: { notes: ['chat'] },
      may: { supported: true, custom: false, browser: false, repositories: false },
      capabilities: ['connectors.add_supported', 'credentials.write'],
    });

  it('lists them with the voices that use them, and the add button is in the header', async () => {
    setup(state());
    const row = await screen.findByTestId('connector-notes');
    expect(within(row).getByText('Notes')).toBeTruthy();
    expect(within(row).getByText('Vera')).toBeTruthy();
    expect(buttons('Add a connector')).toHaveLength(1);
  });

  it('brings the connection a notification speaks of into view', async () => {
    const seen: string[] = [];
    Element.prototype.scrollIntoView = function () {
      seen.push(this.getAttribute('data-testid') ?? '');
    };
    setup(state(), '?connection=notes');
    await screen.findByTestId('connector-notes');
    await waitFor(() => expect(seen).toContain('connector-notes'));
  });

  it('saves the actions that ask first at /connections/changes by the connector index', async () => {
    setup(state());
    const row = await screen.findByTestId('connector-notes');
    fireEvent.click(within(row).getByRole('button', { name: 'Edit Notes' }));
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /create_\*/ }));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(mockPost).toHaveBeenCalledWith(`${BASE}/connections/changes`, {
      ops: [{ op: 'set', path: ['servers', 1, 'approval', 'ask'], value: [] }],
      expectedRevision: 'rev-1',
    });
    expect(await screen.findByText('Saved.')).toBeTruthy();
  });

  it("gives it to a client's voice only when the person ticks it, and never with nobody", async () => {
    setup(state());
    const row = await screen.findByTestId('connector-notes');
    fireEvent.click(within(row).getByRole('button', { name: 'Edit Notes' }));
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(screen.getByText('Works for a client')).toBeTruthy();
    // Nobody: the save is off and the page says why.
    fireEvent.click(screen.getByRole('checkbox', { name: /Vera/ }));
    expect(save.disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe('Pick at least one voice.');
    fireEvent.click(screen.getByRole('checkbox', { name: /Acme/ }));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(mockPost).toHaveBeenCalledWith(`${BASE}/connections/changes`, {
      ops: [{ op: 'set', path: ['mounts', 'notes'], value: ['acme'] }],
      expectedRevision: 'rev-1',
    });
  });

  it('replaces the key through the same personal route, with the value in the credentials list only', async () => {
    setup(state());
    const row = await screen.findByTestId('connector-notes');
    fireEvent.click(within(row).getByRole('button', { name: 'Edit Notes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace the key' }));
    fireEvent.change(document.querySelector('input[type="password"]') as HTMLInputElement, {
      target: { value: ' new-key ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save the key' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(mockPost).toHaveBeenCalledWith(`${BASE}/connections/changes`, {
      ops: [],
      credentials: [{ ref: 'CONN_NOTES_KEY', action: 'set', value: 'new-key' }],
      expectedRevision: 'rev-1',
    });
  });

  it('removes one with no voice operation, through the personal route', async () => {
    setup(state());
    const row = await screen.findByTestId('connector-notes');
    fireEvent.click(within(row).getByRole('button', { name: 'Edit Notes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove this connector' }));
    expect(screen.getByText('Remove Notes?')).toBeTruthy();
    expect(screen.queryByText(/These voices can no longer use it/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(mockPost).toHaveBeenCalledWith(`${BASE}/connections/changes`, {
      ops: [
        { op: 'unset', path: ['servers', 1] },
        { op: 'unset', path: ['credentials', 'CONN_NOTES_KEY'] },
      ],
      credentials: [{ ref: 'CONN_NOTES_KEY', action: 'remove' }],
      expectedRevision: 'rev-1',
    });
  });
});

describe('a member with their own WhatsApp and Telegram', () => {
  const whatsapp = {
    name: 'whatsapp-ann',
    title: 'WhatsApp',
    transport: { kind: 'streamable-http', url: 'http://127.0.0.1:3101/mcp' },
    hosted: { kind: 'openwa', account: 'ann' },
  };
  const telegram = {
    name: 'telegram-ann',
    title: 'Telegram',
    transport: { kind: 'streamable-http', url: 'http://127.0.0.1:3102/mcp' },
    hosted: { kind: 'telegram', account: 'ann' },
  };
  const state = () =>
    answer({
      config: { voices: [], roles: [], servers: [whatsapp, telegram], credentials: {} },
      mine: ['whatsapp-ann', 'telegram-ann'],
      voices: [{ id: 'chat', label: 'Vera', client: false }],
      mounts: { 'whatsapp-ann': ['chat'], 'telegram-ann': ['chat'] },
      may: { supported: true, custom: false, browser: false, repositories: false },
      capabilities: ['connectors.add_supported'],
    });
  const account = (kind: 'whatsapp' | 'telegram', over: Record<string, unknown> = {}) => ({
    kind,
    server: `${kind}-ann`,
    owner: 'ann@example.com',
    mine: true,
    state: 'not-linked',
    as: null,
    blocked: null,
    canLink: true,
    canRemove: true,
    tools: [],
    allTools: false,
    flow: null,
    ...over,
  });
  const linked = (accounts: unknown[]) => ({
    accounts,
    may: { add: { whatsapp: true, telegram: true } },
    telegram: { needsKey: false, keyPending: false, canSaveKey: false },
  });

  it('lists both with the live state read from the linked accounts service, and Link or Link again by that state', async () => {
    mockLinked = linked([
      account('whatsapp', { state: 'linked', as: '+393331234567' }),
      account('telegram'),
    ]);
    setup(state());
    const wa = await screen.findByTestId('connector-whatsapp-ann');
    await waitFor(() =>
      expect(within(wa).getByTestId('connector-state-whatsapp-ann').textContent).toBe(
        'Linked as +393331234567',
      ),
    );
    expect(within(wa).getByRole('button', { name: 'Link WhatsApp again' })).toBeTruthy();
    const tg = screen.getByTestId('connector-telegram-ann');
    expect(within(tg).getByTestId('connector-state-telegram-ann').textContent).toBe('Not linked');
    expect(within(tg).getByRole('button', { name: 'Link Telegram' })).toBeTruthy();
    // Neither is a connector the generic check can test, nor a Google account to sign in to.
    expect(buttons('Test WhatsApp')).toHaveLength(0);
    expect(buttons('Sign in to WhatsApp')).toHaveLength(0);
    expect(mockGet).toHaveBeenCalledWith(`${BASE}/linked-accounts`);
  });

  it('says a link that ran out and a service that is not running', async () => {
    mockLinked = linked([
      account('whatsapp', { state: 'expired' }),
      account('telegram', { state: 'not-running', canLink: true }),
    ]);
    setup(state());
    await waitFor(() =>
      expect(screen.getByTestId('connector-state-whatsapp-ann').textContent).toBe('Link expired'),
    );
    expect(screen.getByTestId('connector-state-telegram-ann').textContent).toContain(
      'Service not running',
    );
    expect(
      (screen.getByRole('button', { name: 'Link Telegram' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('opens the linking dialog for the row whose Link again is pressed', async () => {
    mockLinked = linked([account('whatsapp', { state: 'linked', as: '+39333' })]);
    setup(state());
    fireEvent.click(await screen.findByRole('button', { name: 'Link WhatsApp again' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.getByText(/approval card/)).toBeTruthy();
  });

  it('removes the account through DELETE /linked-accounts/accounts/:server, not the generic change, after a confirmation', async () => {
    mockLinked = linked([account('whatsapp', { state: 'linked', as: '+39333' })]);
    mockDelete.mockResolvedValue({ removed: true, job: { id: 'job-9' } });
    setup(state());
    const row = await screen.findByTestId('connector-whatsapp-ann');
    fireEvent.keyDown(within(row).getByRole('button', { name: /More actions for/ }), {
      key: 'Enter',
    });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove this connector' }));
    expect(screen.getByText('Remove WhatsApp?')).toBeTruthy();
    expect(screen.getByText(/is signed out and its saved session is deleted/)).toBeTruthy();
    expect(mockDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    await waitFor(() =>
      expect(mockDelete).toHaveBeenCalledWith(`${BASE}/linked-accounts/accounts/whatsapp-ann`),
    );
    expect(mockPost).not.toHaveBeenCalledWith(`${BASE}/connections/changes`, expect.anything());
    // The page's foot follows the job the service returned.
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith(`${BASE}/connections/jobs/job-9`));
  });
});

describe('a member with only sign-ins and a browser', () => {
  const state = () =>
    answer({
      config: { voices: [], roles: [], servers: [{ name: '' }, linear], credentials: {} },
      signIns: ['linear'],
      browsers: { enabled: true, canCreate: false, profiles: [profile()] },
    });

  it('has the two blocks and no add button of any kind', async () => {
    setup(state());
    const row = await screen.findByTestId('signin-linear');
    expect(within(row).getByText('Linear')).toBeTruthy();
    expect(within(row).getByText('Not connected')).toBeTruthy();
    expect(screen.queryByText('Your connectors')).toBeNull();
    expect(buttons('Add a connector')).toHaveLength(0);
    expect(buttons('Add a browser')).toHaveLength(0);
    expect(screen.queryByText('Nothing to connect yet')).toBeNull();
    // The browsers are their own tab now.
    expect(screen.queryByTestId('browsers-grid')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Browsers/ }));
    expect(await screen.findByTestId('browsers-grid')).toBeTruthy();
    expect(buttons('Add a browser')).toHaveLength(0);
  });

  it('reopens the wizard at its Check step on the connector when Sign in is pressed', async () => {
    setup(state());
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Linear' }));
    expect(await screen.findByTestId('supported-wizard')).toBeTruthy();
    expect(location).toContain('add=supported');
    expect(location).toContain('step=check');
    expect(location).toContain('server=linear');
  });

  it('does not open a wizard for an address that names a connector the person has no right to', async () => {
    setup(state(), '?add=supported&step=check&server=someone-elses');
    await screen.findByTestId('signin-linear');
    expect(screen.queryByTestId('supported-wizard')).toBeNull();
  });
});

describe('a person with nothing to connect', () => {
  it('is told what a connection is, that it is theirs alone and what their role does not allow', async () => {
    setup(answer());
    expect(await screen.findByText('Nothing to connect yet')).toBeTruthy();
    expect(screen.getByText(/stays yours alone/)).toBeTruthy();
    expect(
      screen.getByText(/Your role does not allow you to add connectors or browsers/),
    ).toBeTruthy();
    expect(screen.queryByText('Your connectors')).toBeNull();
    expect(screen.queryByText('Your browsers')).toBeNull();
    expect(buttons('Add a connector')).toHaveLength(0);
  });
});

describe('when the page cannot be drawn', () => {
  it('says the service words when the read is refused', async () => {
    setup(
      Object.assign(new Error('refused'), {
        response: { status: 503, data: { message: 'The Settings service is restarting.' } },
      }),
    );
    expect(await screen.findByText('The Settings service is restarting.')).toBeTruthy();
  });

  it('says so in words for a role without the connections section', async () => {
    mockStartup = { settingsEnabled: true, sections: ['approvals'] };
    setup(answer());
    expect(await screen.findByText('You do not have access to connections.')).toBeTruthy();
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('the sign-in state of every connection row', () => {
  const sharedState = () =>
    answer({
      config: { voices: [], roles: [], servers: [{ name: '' }, linear], credentials: {} },
      signIns: ['linear'],
    });
  const shared = (state: string) => screen.findByTestId(`signin-state-${state}`);

  it('says Connected on a shared connector the person is signed in to, with nothing to fix', async () => {
    mockMcpStatus = { linear: { requiresOAuth: true, connectionState: 'connected' } };
    setup(sharedState());
    const badge = await shared('linear');
    await waitFor(() => expect(badge).toHaveAttribute('data-state', 'connected'));
    expect(badge).toHaveTextContent('Connected');
    expect(badge.querySelector('svg')).not.toBeNull();
    expect(buttons('Sign in to Linear')).toHaveLength(0);
  });

  it('says Not connected on a shared connector with Sign in, which reopens the check', async () => {
    mockMcpStatus = {
      linear: {
        requiresOAuth: true,
        connectionState: 'disconnected',
        authorizationState: 'needs_authorization',
      },
    };
    setup(sharedState());
    const badge = await shared('linear');
    expect(badge).toHaveAttribute('data-state', 'not-connected');
    expect(badge).toHaveTextContent('Not connected');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Linear' }));
    expect(await screen.findByTestId('supported-wizard')).toBeTruthy();
  });

  it('says Expired on a shared connector whose sign-in stopped working, with Sign in again', async () => {
    mockMcpStatus = {
      linear: { requiresOAuth: true, connectionState: 'error', authorizationState: 'error' },
    };
    setup(sharedState());
    const badge = await shared('linear');
    await waitFor(() => expect(badge).toHaveAttribute('data-state', 'expired'));
    expect(badge).toHaveTextContent('Expired');
    expect(screen.getByRole('button', { name: 'Sign in again to Linear' })).toBeTruthy();
  });

  const google = {
    name: 'google-work',
    title: 'Work Google',
    transport: { kind: 'streamable-http', url: 'http://127.0.0.1:8101/mcp' },
    hosted: { kind: 'google-workspace', email: 'ann@example.com' },
  };
  const personal = (check?: Record<string, unknown>) =>
    answer({
      config: { voices: [], roles: [], servers: [google], credentials: {} },
      mine: ['google-work'],
      may: { supported: true, custom: false, browser: false, repositories: false },
      ...(check
        ? {
            connectorChecks: { 'google-work': { at: '2026-12-01T09:00:00.000Z', ...check } as any },
          }
        : {}),
    });
  const own = () => screen.findByTestId('connector-signin-google-work');

  it("says Not connected on the person's own Google account never checked, with Sign in", async () => {
    setup(personal());
    const badge = await own();
    expect(badge).toHaveAttribute('data-state', 'not-connected');
    expect(badge).toHaveTextContent('Not connected');
    expect(screen.getByRole('button', { name: 'Sign in to Work Google' })).toBeTruthy();
  });

  it("says Connected on the person's own Google account whose last check passed", async () => {
    setup(personal({ ok: true, tools: 12 }));
    const badge = await own();
    expect(badge).toHaveAttribute('data-state', 'connected');
    expect(badge).toHaveTextContent('Connected');
    expect(buttons('Sign in to Work Google')).toHaveLength(0);
  });

  it('says Expired when the signed-in account asks to sign in again, with Sign in again', async () => {
    setup(personal({ ok: false, code: 'needs_sign_in' }));
    const badge = await own();
    expect(badge).toHaveAttribute('data-state', 'expired');
    expect(badge).toHaveTextContent('Expired');
    expect(screen.getByRole('button', { name: 'Sign in again to Work Google' })).toBeTruthy();
  });

  it('says Wrong account, which address was expected and the way to fix it', async () => {
    setup(personal({ ok: false, code: 'wrong_account' }));
    const badge = await own();
    expect(badge).toHaveAttribute('data-state', 'wrong-account');
    expect(badge).toHaveTextContent('Wrong account');
    expect(badge.querySelector('svg')).not.toBeNull();
    expect(screen.getByText(/Try again with ann@example\.com/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'Sign in to Work Google with the right account' }),
    );
    expect(await screen.findByTestId('supported-wizard')).toBeTruthy();
    expect(location).toContain('step=signin');
  });
});
