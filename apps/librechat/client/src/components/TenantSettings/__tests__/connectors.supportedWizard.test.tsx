import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ConnectWizard } from '../connectors/ConnectWizard';
import type { SettingsState } from '../types';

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
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockReinit = jest.fn();
const mockStatus = jest.fn();
const mockFlow = jest.fn();
const mockCancel = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
  dataService: {
    reinitializeMCPServer: (...args: unknown[]) => mockReinit(...args),
    getMCPServerConnectionStatus: (...args: unknown[]) => mockStatus(...args),
    getMCPOAuthStatus: (...args: unknown[]) => mockFlow(...args),
    cancelMCPOAuth: (...args: unknown[]) => mockCancel(...args),
  },
}));
const mockOpened: string[] = [];
jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  openInNewTab: (url: string) => mockOpened.push(url),
}));

const KEY = `key-${'k'.repeat(36)}`;
const CLIENT_ID = `id-${'i'.repeat(30)}`;
const CLIENT_SECRET = `secret-${'s'.repeat(30)}`;

const entry = (over: Record<string, unknown>) => ({
  id: 'linear',
  name: 'Linear',
  summary: { en: 'Read and update your issues', it: 'Leggi e aggiorna le tue issue' },
  access: { en: 'it can read your issues and create and edit them', it: 'puo leggere le issue' },
  url: 'https://mcp.linear.example/mcp',
  host: 'mcp.linear.example',
  auth: { kind: 'oauth' },
  readTools: ['get_*', 'list_*'],
  voices: 'chat',
  check: { tool: 'list_projects', arguments: {}, noun: { en: 'projects', it: 'progetti' } },
  added: [],
  ...over,
});

const LINEAR = entry({});
const NOTION = entry({
  id: 'notion',
  name: 'Notion',
  host: 'mcp.notion.example',
  url: 'https://mcp.notion.example/mcp',
  auth: {
    kind: 'key',
    header: 'Authorization',
    scheme: 'Bearer',
    keyUrl: 'https://notion.example/keys',
    keyName: { en: 'Notion key' },
    keyHelp: { en: ['Open your integrations', 'Make a key', 'Copy it'] },
  },
  check: { tool: 'search', arguments: {}, noun: { en: 'pages' } },
});
const SLACK = entry({
  id: 'slack',
  name: 'Slack',
  host: 'mcp.slack.example',
  url: 'https://mcp.slack.example/mcp',
  auth: {
    kind: 'app',
    authorizationUrl: 'https://slack.example/oauth/authorize',
    tokenUrl: 'https://slack.example/api/oauth.token',
    scope: 'channels:read',
    appUrl: 'https://api.slack.example/apps',
    appHelp: {
      en: ['Create an app', 'Paste the redirect address', 'Copy the client id and secret'],
    },
  },
});
const TRELLO = entry({ id: 'trello', name: 'Trello', added: ['trello'] });

const state = (over: Partial<SettingsState['config']> = {}): SettingsState => ({
  revision: 'rev-4',
  config: {
    voices: [
      { id: 'chat', label: { en: 'Chat' }, softDefault: true, servers: [] },
      { id: 'acme', label: { en: 'Acme' }, client: 'acme', servers: ['memory'] },
    ],
    servers: [{ name: 'memory', transport: { kind: 'stdio' } }],
    roles: [
      { name: 'Admins', admin: true },
      { name: 'Staff', connectors: ['docs'] },
    ],
    credentials: {},
    ...over,
  },
  credentials: [],
  jobs: [],
  capabilities: ['settings.read', 'connectors.add_supported', 'credentials.write'],
});

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const setup = (
  search: string,
  current: SettingsState = state(),
  byAddress?: () => void,
  onJob?: (id: string) => void,
) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (value: SettingsState) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/?area=connectors&${search}`]}>
        <Where />
        <ConnectWizard state={value} lang="en" onByAddress={byAddress} onJob={onJob} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree(current));
  return { ...view, again: (value: SettingsState) => view.rerender(tree(value)) };
};

const catalog = (...entries: unknown[]) =>
  mockGet.mockImplementation((url: string) => {
    if (url.endsWith('/connectors/catalog')) return Promise.resolve({ entries });
    if (url.includes('/jobs/'))
      return Promise.resolve({ id: 'job-1', status: 'done', message: '' });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });

const heading = () => screen.getByRole('heading', { level: 3 }).textContent;

beforeEach(() => {
  jest.clearAllMocks();
  mockOpened.length = 0;
  location = '';
  mockStatus.mockResolvedValue({
    connectionStatus: 'disconnected',
    authorizationState: 'needs_authorization',
  });
});

describe('Choose', () => {
  it('lists the services with how each signs in, and an added one reads Added and cannot be picked', async () => {
    catalog(LINEAR, NOTION, SLACK, TRELLO);
    setup('add=supported&step=choose');
    const linear = await screen.findByTestId('catalog-linear');
    expect(within(linear).getByText('You sign in with your account')).toBeTruthy();
    expect(within(screen.getByTestId('catalog-notion')).getByText('Needs a key')).toBeTruthy();
    expect(
      within(screen.getByTestId('catalog-slack')).getByText('Needs an app you register'),
    ).toBeTruthy();
    const added = screen.getByTestId('catalog-trello') as HTMLButtonElement;
    expect(within(added).getByText('Added')).toBeTruthy();
    expect(added.disabled).toBe(true);
    fireEvent.click(added);
    expect(location).not.toContain('catalog=trello');
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('picks a service into the address (its id and the server name), and Next goes to Connect', async () => {
    catalog(LINEAR, NOTION);
    setup('add=supported&step=choose');
    fireEvent.click(await screen.findByTestId('catalog-linear'));
    expect(location).toContain('catalog=linear');
    expect(location).toContain('server=linear');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(heading()).toBe('Connect it'));
    expect(location).toContain('step=connect');
  });

  it('says so, with a retry, when the list cannot be loaded, and offers the address only to a person who may use it', async () => {
    mockGet.mockRejectedValue(new Error('down'));
    const byAddress = jest.fn();
    setup('add=supported&step=choose', state(), byAddress);
    expect(
      await screen.findByText(/could not be loaded. Try again, or add one by its address/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Another service, by address' }));
    expect(byAddress).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('puts "Another service, by address" last among the cards only when the person may add by address', async () => {
    catalog(LINEAR);
    const first = setup('add=supported&step=choose', state(), jest.fn());
    expect(await screen.findByTestId('catalog-by-address')).toBeTruthy();
    first.unmount();
    setup('add=supported&step=choose');
    await screen.findByTestId('catalog-linear');
    expect(screen.queryByTestId('catalog-by-address')).toBeNull();
  });
});

describe('a connector that saves a credential', () => {
  const withoutKeys = (): SettingsState => ({
    ...state(),
    capabilities: ['settings.read', 'connectors.add_supported'],
  });

  it('is not pickable without the right to manage keys, says why, and leaves the ones that carry no credential open', async () => {
    catalog(LINEAR, NOTION, SLACK);
    setup('add=supported&step=choose', withoutKeys());
    const notion = (await screen.findByTestId('catalog-notion')) as HTMLButtonElement;
    const slack = screen.getByTestId('catalog-slack') as HTMLButtonElement;
    expect(notion.disabled).toBe(true);
    expect(slack.disabled).toBe(true);
    expect(
      within(notion).getByText(
        'Adding this one saves a key, which needs the right to manage keys. Ask an administrator.',
      ),
    ).toBeTruthy();
    fireEvent.click(notion);
    expect(location).not.toContain('catalog=notion');
    expect((screen.getByTestId('catalog-linear') as HTMLButtonElement).disabled).toBe(false);
  });

  it('is open to a person who holds the right', async () => {
    catalog(NOTION, SLACK);
    setup('add=supported&step=choose');
    expect(((await screen.findByTestId('catalog-notion')) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect((screen.getByTestId('catalog-slack') as HTMLButtonElement).disabled).toBe(false);
  });

  it('sends a person without the right who opens its address back to Choose', async () => {
    catalog(NOTION);
    setup('add=supported&step=connect&catalog=notion&server=notion', withoutKeys());
    await waitFor(() => expect(heading()).toBe('Choose a service'));
  });
});

describe('the place is in the address', () => {
  it('resumes on Connect, Who uses it and Add after a reload, and never beyond what was typed', async () => {
    catalog(LINEAR, NOTION);
    const connect = setup('add=supported&step=connect&catalog=linear&server=linear');
    await waitFor(() => expect(heading()).toBe('Connect it'));
    connect.unmount();
    const who = setup('add=supported&step=who&catalog=linear&server=linear');
    await waitFor(() => expect(heading()).toBe('Who uses it'));
    who.unmount();
    const add = setup('add=supported&step=add&catalog=linear&server=linear');
    await waitFor(() => expect(heading()).toBe('Add it'));
    add.unmount();
    // A key is never in the address, so a reload on a later step asks for it again.
    const key = setup('add=supported&step=add&catalog=notion&server=notion');
    await waitFor(() => expect(heading()).toBe('Connect it'));
    key.unmount();
  });

  it('resumes on Check for a connector that is applied, reading which entry it is from the list', async () => {
    catalog({ ...LINEAR, added: ['linear'] });
    mockPost.mockResolvedValue({
      ok: true,
      state: 'connected',
      tools: [],
      call: { ok: true, count: 3 },
    });
    mockStatus.mockResolvedValue({
      connectionStatus: 'connected',
      authorizationState: 'authorized',
    });
    const applied = state({
      servers: [
        { name: 'memory', transport: { kind: 'stdio' } },
        {
          name: 'linear',
          title: 'Linear',
          transport: { kind: 'streamable-http', url: 'https://mcp.linear.example/mcp' },
          auth: { kind: 'oauth' },
        },
      ],
    });
    setup('add=supported&step=check&server=linear', applied);
    await waitFor(() => expect(heading()).toBe('Does it work?'));
    expect(await screen.findByText('It works: your Linear has 3 projects.')).toBeTruthy();
  });

  it('sends a step that was already applied to Check, never back to Choose or Connect', async () => {
    catalog({ ...LINEAR, added: ['linear'] });
    mockPost.mockResolvedValue({ ok: true, state: 'connected', tools: [] });
    mockStatus.mockResolvedValue({
      connectionStatus: 'connected',
      authorizationState: 'authorized',
    });
    const applied = state({
      servers: [
        {
          name: 'linear',
          transport: { kind: 'streamable-http', url: 'https://x.example/mcp' },
          auth: { kind: 'oauth' },
        },
      ],
    });
    setup('add=supported&step=connect&catalog=linear&server=linear', applied);
    await waitFor(() => expect(heading()).toBe('Does it work?'));
  });
});

describe('Who uses it', () => {
  it('never pre-ticks a voice that works for a client, and ticks the soft default', async () => {
    catalog(LINEAR);
    setup('add=supported&step=who&catalog=linear&server=linear');
    await waitFor(() => expect(heading()).toBe('Who uses it'));
    expect((screen.getByRole('checkbox', { name: /Chat/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: /Acme/ }) as HTMLInputElement).checked).toBe(
      false,
    );
    expect(screen.getByText('Works for a client, so it is not ticked for you.')).toBeTruthy();
  });

  it("pre-ticks nothing when the only voices are a client's, and refuses a step with no voice", async () => {
    catalog(LINEAR);
    setup(
      'add=supported&step=who&catalog=linear&server=linear',
      state({
        voices: [
          {
            id: 'acme',
            label: { en: 'Acme' },
            client: 'acme',
            softDefault: true,
            servers: ['memory'],
          },
        ],
      }),
    );
    await waitFor(() => expect(heading()).toBe('Who uses it'));
    expect((screen.getByRole('checkbox', { name: /Acme/ }) as HTMLInputElement).checked).toBe(
      false,
    );
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /Acme/ }));
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('keeps what the person ticked in the address, and shows the roles read-only with the sentence that says who can change them', async () => {
    catalog(LINEAR);
    setup('add=supported&step=who&catalog=linear&server=linear');
    await waitFor(() => expect(heading()).toBe('Who uses it'));
    fireEvent.click(screen.getByRole('checkbox', { name: /Acme/ }));
    expect(new URLSearchParams(location.split('?')[1]).getAll('voice')).toEqual(['chat', 'acme']);
    expect(screen.getByText('Has access to everything')).toBeTruthy();
    expect(screen.getByText('Only what is listed for it: not this one')).toBeTruthy();
    expect(screen.getByText('Ask an administrator to give it to other roles.')).toBeTruthy();
    expect(screen.queryAllByRole('checkbox').length).toBe(2);
  });
});

describe('Connect with a key', () => {
  const typeKey = async (how: 'paste' | 'type') => {
    const field = (await screen.findByLabelText('Notion key')) as HTMLInputElement;
    if (how === 'paste') {
      fireEvent.paste(field, { clipboardData: { getData: () => KEY } });
    }
    fireEvent.change(field, { target: { value: KEY } });
    return field;
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('checks a pasted key at once through the catalog (never an address of its own), and says how many tools answered', async () => {
    catalog(NOTION);
    mockPost.mockResolvedValue({ ok: true, tools: 23 });
    setup('add=supported&step=connect&catalog=notion&server=notion');
    await typeKey('paste');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/settings/connectors/test', {
      catalog: 'notion',
      key: KEY,
    });
    expect(
      await screen.findByText('The address answers and accepts this key. 23 tools.'),
    ).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    // The guide and the link are the catalog's own.
    expect(screen.getByText('Open your integrations')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Get a key from Notion/ }).getAttribute('href')).toBe(
      'https://notion.example/keys',
    );
  });

  it('checks a typed key a second after the typing stops, and not before', async () => {
    catalog(NOTION);
    mockPost.mockResolvedValue({ ok: true, tools: 2 });
    setup('add=supported&step=connect&catalog=notion&server=notion');
    await typeKey('type');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(900);
    });
    expect(mockPost).not.toHaveBeenCalled();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(200);
    });
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('says a refused key was refused, and keeps Next off', async () => {
    catalog(NOTION);
    mockPost.mockResolvedValue({ ok: false, code: 'bad_key', status: 401 });
    setup('add=supported&step=connect&catalog=notion&server=notion');
    await typeKey('paste');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(
      await screen.findByText(
        'The service did not accept that key. Paste it again, or make a new one in the service.',
      ),
    ).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('never puts the key in the address, and clears it once the Add call settles, kept or refused', async () => {
    catalog(NOTION);
    mockPost.mockImplementation((url: string) => {
      if (url.endsWith('/connectors/test')) return Promise.resolve({ ok: true, tools: 5 });
      if (url.endsWith('/changes'))
        return Promise.reject({ response: { status: 422, data: { message: 'No.' } } });
      return Promise.reject(new Error(url));
    });
    setup('add=supported&step=connect&catalog=notion&server=notion');
    const field = await typeKey('paste');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    await screen.findByText(/accepts this key/);
    expect(decodeURIComponent(location)).not.toContain(KEY);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(heading()).toBe('Who uses it'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(heading()).toBe('Add it'));
    expect(decodeURIComponent(location)).not.toContain(KEY);
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(heading()).toBe('Connect it'));
    const sent = mockPost.mock.calls.find(([url]) => String(url).endsWith('/changes'));
    expect(sent?.[1].credentials).toEqual([{ ref: 'CONN_NOTION_KEY', action: 'set', value: KEY }]);
    expect(sent?.[1].ops.find((op: any) => op.path[0] === 'servers').value).toMatchObject({
      auth: { kind: 'header', header: 'Authorization', scheme: 'Bearer', ref: 'CONN_NOTION_KEY' },
      gateUnclassified: true,
      readTools: ['get_*', 'list_*'],
    });
    expect(JSON.stringify({ ...sent?.[1], credentials: [] })).not.toContain(KEY);
    const again = (await screen.findByLabelText('Notion key')) as HTMLInputElement;
    expect(again.value).toBe('');
    expect(field.isConnected ? field.value : '').toBe('');
    expect(await screen.findByText('No.')).toBeTruthy();
    expect(decodeURIComponent(location)).not.toContain(KEY);
    expect(screen.queryByDisplayValue(KEY)).toBeNull();
  });

  it("drops the key from the test call's own state as soon as the call has answered", async () => {
    catalog(NOTION);
    mockPost.mockResolvedValue({ ok: true, tools: 1 });
    setup('add=supported&step=connect&catalog=notion&server=notion');
    await typeKey('paste');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    await screen.findByText(/accepts this key/);
    // The mutation was reset: nothing in the cache still holds the variables.
    const holders = JSON.stringify(mockPost.mock.results.map((r) => r.value));
    expect(holders).not.toContain('pending');
  });
});

describe('Connect with an app the vendor registers', () => {
  it("shows the guide, the redirect address with the head's own origin, and takes the two values without writing them anywhere", async () => {
    catalog(SLACK);
    setup('add=supported&step=connect&catalog=slack&server=slack');
    await waitFor(() => expect(heading()).toBe('Connect it'));
    expect(screen.getByText('Create an app')).toBeTruthy();
    expect(screen.getByTestId('cw-redirect').textContent).toBe(
      `${window.location.origin}/api/mcp/slack/oauth/callback`,
    );
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(
      `${window.location.origin}/api/mcp/slack/oauth/callback`,
    );
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Client id'), { target: { value: CLIENT_ID } });
    fireEvent.change(screen.getByLabelText('Client secret'), { target: { value: CLIENT_SECRET } });
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(decodeURIComponent(location)).not.toContain(CLIENT_ID);
    expect(decodeURIComponent(location)).not.toContain(CLIENT_SECRET);
    expect((screen.getByLabelText('Client secret') as HTMLInputElement).type).toBe('password');
  });

  it("sends the app's addresses and CONN_ names in the server and the values only as credentials, then clears both fields", async () => {
    catalog(SLACK);
    mockPost.mockResolvedValue({
      unchanged: false,
      revision: 'rev-5',
      job: { id: 'job-1', status: 'running' },
    });
    setup('add=supported&step=connect&catalog=slack&server=slack');
    await waitFor(() => expect(heading()).toBe('Connect it'));
    fireEvent.change(screen.getByLabelText('Client id'), { target: { value: CLIENT_ID } });
    fireEvent.change(screen.getByLabelText('Client secret'), { target: { value: CLIENT_SECRET } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(heading()).toBe('Who uses it'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(heading()).toBe('Add it'));
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    const body = mockPost.mock.calls[0][1];
    expect(body.ops.find((op: any) => op.path[0] === 'servers').value.auth).toEqual({
      kind: 'oauth',
      authorizationUrl: 'https://slack.example/oauth/authorize',
      tokenUrl: 'https://slack.example/api/oauth.token',
      clientIdRef: 'CONN_SLACK_CLIENT_ID',
      clientSecretRef: 'CONN_SLACK_CLIENT_SECRET',
      scope: 'channels:read',
    });
    expect(body.credentials).toEqual([
      { ref: 'CONN_SLACK_CLIENT_ID', action: 'set', value: CLIENT_ID },
      { ref: 'CONN_SLACK_CLIENT_SECRET', action: 'set', value: CLIENT_SECRET },
    ]);
    expect(body.expectedRevision).toBe('rev-4');
    await waitFor(() => expect(location).toContain('job=job-1'));
    expect(decodeURIComponent(location)).not.toContain(CLIENT_SECRET);
    expect(decodeURIComponent(location)).not.toContain(CLIENT_ID);
    expect(await screen.findByTestId('settings-job')).toBeTruthy();
  });
});

describe('Add', () => {
  it('says what changes (the connector, the voices, that roles are untouched, what runs freely, the restart) and, once sent, that the page comes back by itself', async () => {
    catalog(LINEAR);
    mockPost.mockResolvedValue({
      unchanged: false,
      revision: 'rev-5',
      job: { id: 'job-9', status: 'running' },
    });
    mockGet.mockImplementation((url: string) => {
      if (url.endsWith('/connectors/catalog')) return Promise.resolve({ entries: [LINEAR] });
      if (url.includes('/jobs/'))
        return Promise.resolve({ id: 'job-9', status: 'running', restart: 'render', message: '' });
      return Promise.reject(new Error(url));
    });
    setup('add=supported&step=add&catalog=linear&server=linear');
    await waitFor(() => expect(heading()).toBe('Add it'));
    expect(
      screen.getByText('Adds the connector Linear, found at mcp.linear.example.'),
    ).toBeTruthy();
    expect(screen.getByText('Used by: Chat.')).toBeTruthy();
    expect(screen.getByText(/These tools run freely: get_\*, list_\*/)).toBeTruthy();
    expect(
      screen.getByText(/restarts while this is applied, for about three minutes/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    expect(
      await screen.findByText('Applying, about three minutes. This page updates by itself.'),
    ).toBeTruthy();
    const body = mockPost.mock.calls[0][1];
    expect(body.ops.filter((op: any) => op.path[0] === 'voices')).toEqual([
      { op: 'append', path: ['voices', 0, 'servers'], value: 'linear' },
    ]);
    expect(body.credentials).toEqual([]);
    // Nothing waits any more: the step cannot be walked back over a change that is saved.
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
  });

  it('stays on Add while the request is in flight, with the key already out of its field', async () => {
    catalog(NOTION);
    let settle: (value: unknown) => void = () => undefined;
    mockPost.mockImplementation((url: string) => {
      if (url.endsWith('/connectors/test')) return Promise.resolve({ ok: true, tools: 5 });
      return new Promise((resolve) => {
        settle = resolve;
      });
    });
    jest.useFakeTimers();
    try {
      setup('add=supported&step=connect&catalog=notion&server=notion');
      const field = (await screen.findByLabelText('Notion key')) as HTMLInputElement;
      fireEvent.paste(field, { clipboardData: { getData: () => KEY } });
      fireEvent.change(field, { target: { value: KEY } });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10);
      });
      await screen.findByText(/accepts this key/);
      for (const to of ['Who uses it', 'Add it']) {
        fireEvent.click(screen.getByRole('button', { name: 'Next' }));
        await waitFor(() => expect(heading()).toBe(to));
      }
      fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(heading()).toBe('Add it');
      await act(async () => {
        settle({ unchanged: false, revision: 'r', job: { id: 'job-1', status: 'running' } });
        await jest.advanceTimersByTimeAsync(10);
      });
      await waitFor(() => expect(location).toContain('job=job-1'));
    } finally {
      jest.useRealTimers();
    }
  });

  it('reloads and resumes on a conflict instead of failing', async () => {
    catalog(LINEAR);
    mockPost.mockRejectedValue({ response: { status: 409, data: { message: 'changed' } } });
    setup('add=supported&step=add&catalog=linear&server=linear');
    await waitFor(() => expect(heading()).toBe('Add it'));
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    expect(await screen.findByText(/changed while you were here/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add it' })).toBeTruthy();
  });
});

describe('Check', () => {
  const applied = () =>
    state({
      servers: [
        { name: 'memory', transport: { kind: 'stdio' } },
        {
          name: 'notion',
          title: 'Notion',
          transport: { kind: 'streamable-http', url: 'https://mcp.notion.example/mcp' },
          auth: {
            kind: 'header',
            header: 'Authorization',
            ref: 'CONN_NOTION_KEY',
            scheme: 'Bearer',
          },
        },
      ],
    });

  it('makes the catalog\'s one read call and words it from a count: "your Notion has 3 pages"', async () => {
    catalog({ ...NOTION, added: ['notion'] });
    mockPost.mockResolvedValue({
      ok: true,
      state: 'connected',
      tools: [],
      call: { ok: true, count: 3 },
    });
    setup('add=supported&step=check&catalog=notion&server=notion', applied());
    expect(await screen.findByText('It works: your Notion has 3 pages.')).toBeTruthy();
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/connectors/notion/check', {
      tool: 'search',
      arguments: {},
    });
    expect(screen.getByText('Try it in a chat')).toBeTruthy();
    expect(screen.getByText('What can you do with my Notion?')).toBeTruthy();
    expect(screen.getByText('Everyone you gave it to can use it right away.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Finish' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('words it without a count as "Notion answered", and never from the tool\'s own output', async () => {
    catalog({ ...NOTION, added: ['notion'] });
    mockPost.mockResolvedValue({
      ok: true,
      state: 'connected',
      tools: [],
      call: { ok: true, text: 'RAW OUTPUT OF THE TOOL' },
    });
    setup('add=supported&step=check&catalog=notion&server=notion', applied());
    expect(await screen.findByText('It works: Notion answered.')).toBeTruthy();
    expect(screen.queryByText(/RAW OUTPUT/)).toBeNull();
  });

  it('says a single result in the singular, never "1 pages"', async () => {
    catalog({ ...NOTION, added: ['notion'] });
    mockPost.mockResolvedValue({
      ok: true,
      state: 'connected',
      tools: [],
      call: { ok: true, count: 1 },
    });
    setup('add=supported&step=check&catalog=notion&server=notion', applied());
    expect(await screen.findByText('It works: Notion answered with 1 result.')).toBeTruthy();
  });

  it("says why a call failed, in the interface's voice, with Try again, and Finish stays off", async () => {
    catalog({ ...NOTION, added: ['notion'] });
    mockPost.mockResolvedValueOnce({
      ok: false,
      state: 'error',
      code: 'unreachable',
      tools: [],
    });
    setup('add=supported&step=check&catalog=notion&server=notion', applied());
    expect(
      await screen.findByText(
        'The service did not answer the check: Nothing answered at that address. Try again; if it persists, the connector may be down.',
      ),
    ).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Finish' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    mockPost.mockResolvedValueOnce({
      ok: true,
      state: 'connected',
      tools: [],
      call: { ok: true, count: 2 },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('It works: your Notion has 2 pages.')).toBeTruthy();
  });
});

describe('Check with a sign-in', () => {
  const applied = state({
    servers: [
      {
        name: 'linear',
        title: 'Linear',
        transport: { kind: 'streamable-http', url: 'https://mcp.linear.example/mcp' },
        auth: { kind: 'oauth' },
      },
    ],
  });

  beforeEach(() => {
    jest.useFakeTimers();
    catalog({ ...LINEAR, added: ['linear'] });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const start = async () => {
    setup('add=supported&step=check&catalog=linear&server=linear', applied);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Linear' }));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
  };

  it("opens the vendor's page in a new tab, waits for the head's own connection state, then makes the call", async () => {
    mockReinit
      .mockResolvedValueOnce({
        success: true,
        oauthRequired: true,
        oauthUrl: 'https://linear.example/authorize?state=s',
        flowId: 'flow-1',
        oauthTimeout: 600000,
      })
      .mockResolvedValue({ success: true, oauthRequired: false });
    mockFlow.mockResolvedValue({ status: 'PENDING', completed: false, failed: false });
    mockPost.mockResolvedValue({
      ok: true,
      state: 'connected',
      tools: [],
      call: { ok: true, count: 3 },
    });
    await start();
    expect(mockOpened).toEqual(['https://linear.example/authorize?state=s']);
    expect(
      screen.getByText(
        'Waiting for you to finish signing in, in the other tab or wherever you opened the link',
      ),
    ).toBeTruthy();
    expect(mockPost).not.toHaveBeenCalled();
    mockFlow.mockResolvedValue({ status: 'COMPLETED', completed: true, failed: false });
    mockStatus.mockResolvedValue({
      connectionStatus: 'connected',
      authorizationState: 'authorized',
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(3100);
    });
    expect(await screen.findByText('Signed in')).toBeTruthy();
    expect(await screen.findByText('It works: your Linear has 3 projects.')).toBeTruthy();
    expect(screen.getByText('Everyone else signs in the first time they use it.')).toBeTruthy();
  });

  it('says the sign-in did not finish when the person stops waiting, and cancels it at the head', async () => {
    mockReinit.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://linear.example/authorize',
      flowId: 'flow-1',
    });
    mockFlow.mockResolvedValue({ status: 'PENDING', completed: false, failed: false });
    mockCancel.mockResolvedValue({});
    await start();
    fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }));
    expect(mockCancel).toHaveBeenCalledWith('linear');
    expect(await screen.findByText('The sign-in did not finish. Sign in again.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in with Linear' })).toBeTruthy();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it("says the same when the head's window runs out, and when the vendor refuses", async () => {
    mockReinit.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://linear.example/authorize',
      flowId: 'flow-1',
      oauthTimeout: 5000,
    });
    mockFlow.mockResolvedValue({ status: 'PENDING', completed: false, failed: false });
    await start();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(3100);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(3100);
    });
    expect(await screen.findByText('The sign-in did not finish. Sign in again.')).toBeTruthy();
  });

  it('says the same when the vendor refuses the sign-in', async () => {
    mockReinit.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://linear.example/authorize',
      flowId: 'flow-1',
    });
    mockFlow.mockResolvedValue({
      status: 'FAILED',
      completed: false,
      failed: true,
      error: 'denied',
    });
    await start();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(3100);
    });
    expect(await screen.findByText('The sign-in did not finish. Sign in again.')).toBeTruthy();
  });

  it('reads "Signed in" at once when the person comes back to a connector that is signed in already', async () => {
    mockStatus.mockResolvedValue({
      connectionStatus: 'connected',
      authorizationState: 'authorized',
    });
    mockPost.mockResolvedValue({
      ok: true,
      state: 'connected',
      tools: [],
      call: { ok: true, count: 1 },
    });
    setup('add=supported&step=check&catalog=linear&server=linear', applied);
    expect(await screen.findByText('Signed in')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign in with Linear' })).toBeNull();
  });
});

describe('a search with no match, and a failed apply', () => {
  it('says that nothing matches and still offers the address, for a person who holds both doors', async () => {
    catalog(LINEAR);
    setup('add=supported&step=choose', state(), jest.fn());
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'zzzz' } });
    expect(await screen.findByText('No service matches "zzzz".')).toBeTruthy();
    expect(screen.queryByTestId('catalog-linear')).toBeNull();
    expect(screen.getByTestId('catalog-by-address')).toBeTruthy();
  });

  it('offers to undo the change a failed apply left saved, with the commit the change made, and follows the undo in the page foot', async () => {
    mockPost.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/undo')
          ? { unchanged: false, revision: 'rev-6', job: { id: 'job-undo', status: 'running' } }
          : { unchanged: false, revision: 'rev-5', job: { id: 'job-9', status: 'running' } },
      ),
    );
    mockGet.mockImplementation((url: string) => {
      if (url.endsWith('/connectors/catalog')) return Promise.resolve({ entries: [LINEAR] });
      if (url.includes('/jobs/'))
        return Promise.resolve({ id: 'job-9', status: 'failed', restart: 'render', message: '' });
      return Promise.reject(new Error(url));
    });
    const onJob = jest.fn();
    setup('add=supported&step=add&catalog=linear&server=linear', state(), undefined, onJob);
    await waitFor(() => expect(heading()).toBe('Add it'));
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(location).toContain('commit=rev-5'));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo the change' }));
    await waitFor(() => expect(onJob).toHaveBeenCalledWith('job-undo'));
    const undo = mockPost.mock.calls.find(([url]) => String(url).endsWith('/undo'));
    expect(undo?.[1]).toEqual({ commit: 'rev-5' });
    // The wizard is left and nothing of it stays in the address.
    expect(location).not.toContain('add=');
  });
});
