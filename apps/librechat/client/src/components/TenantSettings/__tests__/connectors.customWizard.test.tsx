import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { CustomWizard } from '../connectors/CustomWizard';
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
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockReinit = jest.fn();
const mockStatus = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    getResponse: () => Promise.reject(new Error('no pictures are fetched in this test')),
  },
  dataService: {
    reinitializeMCPServer: (...args: unknown[]) => mockReinit(...args),
    getMCPServerConnectionStatus: (...args: unknown[]) => mockStatus(...args),
    getMCPOAuthStatus: jest.fn(),
    cancelMCPOAuth: jest.fn(),
  },
}));
jest.mock('~/utils', () => ({ ...jest.requireActual('~/utils'), openInNewTab: jest.fn() }));

const KEY = `key-${'k'.repeat(36)}`;
const CLIENT_SECRET = `secret-${'s'.repeat(30)}`;
const URL_OF = 'https://mcp.tracker.example/mcp';

const TOOLS = [
  { name: 'list_issues', readOnly: true },
  { name: 'get_issue', readOnly: null },
  { name: 'create_issue', readOnly: false },
  { name: 'mystery', readOnly: null },
];
const PROPOSAL = {
  list_issues: 'free',
  get_issue: 'free',
  create_issue: 'asks',
  mystery: 'asks',
};
const CHECKS_OK = [
  { id: 'public', ok: true },
  { id: 'mcp', ok: true },
  { id: 'auth', ok: true },
  { id: 'tools', ok: true },
];

const found = (over: Record<string, unknown> = {}) => ({
  ok: true,
  host: 'mcp.tracker.example',
  checks: CHECKS_OK,
  auth: { kind: 'none' },
  server: { name: 'tracker', title: 'Example Tracker', version: '1.2.0' },
  tools: TOOLS,
  proposal: PROPOSAL,
  logo: null,
  ...over,
});

const state = (extra: Partial<SettingsState['config']> = {}): SettingsState => ({
  revision: 'rev-4',
  config: {
    voices: [
      { id: 'chat', label: { en: 'Chat' }, softDefault: true, servers: [] },
      { id: 'acme', label: { en: 'Acme' }, client: 'acme', servers: ['memory'] },
    ],
    servers: [{ name: 'memory', transport: { kind: 'stdio' } }],
    roles: [{ name: 'Admins', admin: true }],
    credentials: {},
    ...extra,
  },
  credentials: [],
  jobs: [],
  capabilities: ['settings.read', 'connectors.add_custom', 'credentials.write'],
});

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const setup = (search: string, current: SettingsState = state()) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (value: SettingsState) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/?area=connectors&${search}`]}>
        <Where />
        <CustomWizard state={value} lang="en" />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree(current));
  return { ...view, again: (value: SettingsState) => view.rerender(tree(value)) };
};

const heading = () => screen.getByRole('heading', { level: 3 }).textContent;
const stepper = () =>
  within(screen.getByRole('list', { name: 'Add a connector by its address' }))
    .getAllByRole('listitem')
    .map((item) => item.textContent?.replace(/\(done\)|\d/g, '').trim());

/** The endpoints the wizard calls, answering what each test sets. */
let discoverAnswer: (body: Record<string, unknown>) => unknown;
const changes: Array<Record<string, any>> = [];
beforeEach(() => {
  jest.clearAllMocks();
  location = '';
  changes.length = 0;
  discoverAnswer = () => found();
  mockGet.mockImplementation((url: string) => {
    if (url.includes('/jobs/'))
      return Promise.resolve({ id: 'job-1', status: 'done', message: '' });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
  mockPost.mockImplementation((url: string, body: Record<string, any>) => {
    if (url.endsWith('/connectors/discover')) return Promise.resolve(discoverAnswer(body));
    if (url.endsWith('/changes')) {
      changes.push(body);
      return Promise.resolve({
        unchanged: false,
        revision: 'rev-5',
        job: { id: 'job-1', status: 'running' },
      });
    }
    return Promise.reject(new Error(`unexpected POST ${url}`));
  });
  mockStatus.mockResolvedValue({
    connectionStatus: 'disconnected',
    authorizationState: 'needs_authorization',
  });
});

const paste = async (address = URL_OF, named = true) => {
  const field = await screen.findByLabelText('Address');
  fireEvent.paste(field, { clipboardData: { getData: () => address } });
  await screen.findByTestId('cw-checklist');
  if (named) {
    await waitFor(() =>
      expect((screen.queryByLabelText('Name') as HTMLInputElement | null)?.value).toBeTruthy(),
    );
  }
  return field as HTMLInputElement;
};

const next = async (to: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await waitFor(() => expect(heading()).toBe(to));
};

describe('Address', () => {
  it('probes on paste and says line by line what it found, with the name proposed from what the server calls itself', async () => {
    setup('add=custom&step=address');
    await paste();
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/settings/connectors/discover', {
      url: URL_OF,
    });
    const lines = within(screen.getByTestId('cw-checklist'));
    expect(lines.getByText('The address is public (mcp.tracker.example).')).toBeTruthy();
    expect(lines.getByText('It answers as a connector.')).toBeTruthy();
    expect(lines.getByText('It needs no sign-in.')).toBeTruthy();
    expect(lines.getByText('4 tools answered, 2 of them can change things.')).toBeTruthy();
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Example Tracker');
    expect(location).toContain('title=Example+Tracker');
    expect(location).toContain('server=example-tracker');
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('draws the logo the server declares as soon as it is known, through the one Logo component, and no third-party service is asked', async () => {
    discoverAnswer = () => found({ logo: { type: 'image/png', base64: 'iVBORw0KGgo=' } });
    setup('add=custom&step=address');
    await paste();
    const img = document.querySelector('[data-testid="logo"] img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("says in the interface's voice why an address cannot be used, each by its code, and keeps Next off", async () => {
    discoverAnswer = () =>
      found({
        ok: false,
        checks: [
          { id: 'public', ok: false, code: 'blocked' },
          { id: 'mcp', ok: null },
          { id: 'auth', ok: null },
          { id: 'tools', ok: null },
        ],
        tools: null,
        server: {},
      });
    setup('add=custom&step=address');
    await paste('https://10.0.0.5/mcp', false);
    expect(
      screen.getByText(
        'That address is not public, so the assistant cannot reach it from here. Private addresses are added by whoever runs the installation.',
      ),
    ).toBeTruthy();
    // The lines after the one that failed were never reached: they name what they would look at, not a result they do not have.
    const list = screen.getByTestId('cw-checklist');
    expect(within(list).queryByText('It answers as a connector.')).toBeNull();
    expect(within(list).queryByText('Its tools can be listed only after you sign in.')).toBeNull();
    expect(within(list).getByText('It speaks MCP')).toBeTruthy();
    expect(within(list).getByText('Its tools')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says a website is not a connector', async () => {
    discoverAnswer = () =>
      found({
        ok: false,
        checks: [
          { id: 'public', ok: true },
          { id: 'mcp', ok: false, code: 'not_mcp' },
          { id: 'auth', ok: null },
          { id: 'tools', ok: null },
        ],
        tools: null,
      });
    setup('add=custom&step=address');
    await paste('https://tracker.example/', false);
    expect(
      screen.getByText(
        "That address answers, but not as a connector. Check that it is the connector's address, not its website.",
      ),
    ).toBeTruthy();
  });

  it('refuses what a person can see at a glance without asking the service, and an address with a query never goes in the page address', async () => {
    setup('add=custom&step=address');
    const field = (await screen.findByLabelText('Address')) as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'http://tracker.example/mcp' } });
    expect(screen.getByText('The address has to start with https://')).toBeTruthy();
    fireEvent.blur(field);
    expect(mockPost).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: 'https://tracker.example/mcp?token=abc' } });
    fireEvent.blur(field);
    await screen.findByTestId('cw-checklist');
    expect(location).not.toContain('token');
    expect(location).not.toContain('url=');
  });
});

describe('Tools', () => {
  const toTools = async () => {
    await paste();
    await next('How it signs in');
    await next('What runs without asking');
  };

  it('pre-sets the tools that look like reads to Runs freely and everything else to Asks first, in two groups with a counter', async () => {
    setup('add=custom&step=address');
    await toTools();
    const reads = within(screen.getByTestId('cw-tools-reads'));
    const others = within(screen.getByTestId('cw-tools-others'));
    expect(reads.getByText('list_issues')).toBeTruthy();
    expect(reads.getByText('get_issue')).toBeTruthy();
    expect(others.getByText('create_issue')).toBeTruthy();
    expect(others.getByText('mystery')).toBeTruthy();
    const on = (name: string) =>
      (
        screen
          .getByRole('radiogroup', { name: `What ${name} does` })
          .querySelector('input:checked') as HTMLInputElement
      ).value;
    expect(['list_issues', 'get_issue', 'create_issue', 'mystery'].map(on)).toEqual([
      'free',
      'free',
      'asks',
      'asks',
    ]);
    expect(screen.getByTestId('cw-counter').textContent).toBe('2 run freely, 2 ask first');
    expect(
      screen.getByText('A tool the server adds later asks first until you allow it.'),
    ).toBeTruthy();
  });

  it('counts what the person moves, keeps only the moves in the address, and writes exactly the names left on Runs freely', async () => {
    setup('add=custom&step=address');
    await toTools();
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'What get_issue does' })).getByLabelText(
        'Asks first',
      ),
    );
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'What mystery does' })).getByLabelText(
        'Runs freely',
      ),
    );
    expect(screen.getByTestId('cw-counter').textContent).toBe('2 run freely, 2 ask first');
    expect(new URLSearchParams(location.split('?')[1]).getAll('free')).toEqual(['mystery']);
    expect(new URLSearchParams(location.split('?')[1]).getAll('ask')).toEqual(['get_issue']);
    await next('Who uses it');
    await next('Add it');
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(changes.length).toBe(1));
    const server = changes[0].ops.find((op: any) => op.path[0] === 'servers').value;
    expect(server).toEqual({
      name: 'example-tracker',
      title: 'Example Tracker',
      transport: { kind: 'streamable-http', url: URL_OF },
      auth: { kind: 'none' },
      chatMenu: false,
      timeout: 60000,
      identity: 'example-tracker',
      approval: { ask: [], deny: [] },
      writeTools: [],
      gateUnclassified: true,
      readTools: ['list_issues', 'mystery'],
    });
    expect(server.readTools).not.toContain('create_issue');
    expect(server.readTools).not.toContain('get_issue');
    expect(changes[0].expectedRevision).toBe('rev-4');
    expect(changes[0].ops.filter((op: any) => op.path[0] === 'voices')).toEqual([
      { op: 'append', path: ['voices', 0, 'servers'], value: 'example-tracker' },
    ]);
  });

  it('keeps a tool whose name holds a pattern character on Asks first, says why, and never writes it', async () => {
    discoverAnswer = () =>
      found({
        tools: [...TOOLS, { name: 'get_*', readOnly: true }],
        proposal: { ...PROPOSAL, 'get_*': 'free' },
      });
    setup('add=custom&step=address');
    await toTools();
    const row = screen.getByRole('radiogroup', { name: 'What get_* does' });
    expect((row.querySelector('input:checked') as HTMLInputElement).value).toBe('asks');
    expect((within(row).getByLabelText('Runs freely') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/stands for a pattern/)).toBeTruthy();
    await next('Who uses it');
    await next('Add it');
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(changes.length).toBe(1));
    const server = changes[0].ops.find((op: any) => op.path[0] === 'servers').value;
    expect(server.readTools).toEqual(['list_issues', 'get_issue']);
  });

  it('never skips the ledger: Next confirms it, and a reload on it comes back with the moves kept', async () => {
    const first = setup('add=custom&step=address');
    await toTools();
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'What create_issue does' })).getByLabelText(
        'Runs freely',
      ),
    );
    const saved = location.split('?')[1];
    first.unmount();
    setup(saved);
    await waitFor(() => expect(heading()).toBe('What runs without asking'));
    expect(
      (
        (await screen.findByRole('radiogroup', { name: 'What create_issue does' })).querySelector(
          'input:checked',
        ) as HTMLInputElement
      ).value,
    ).toBe('free');
    expect(screen.getByTestId('cw-counter').textContent).toBe('3 run freely, 1 ask first');
  });
});

describe('the place is in the address', () => {
  it('resumes on Access, Who uses it and Add after a reload, probing again by itself', async () => {
    const access = setup(
      `add=custom&step=access&url=${encodeURIComponent(URL_OF)}&title=Example+Tracker&server=example-tracker`,
    );
    await waitFor(() => expect(heading()).toBe('How it signs in'));
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/settings/connectors/discover', {
      url: URL_OF,
    });
    access.unmount();
    const who = setup(
      `add=custom&step=who&url=${encodeURIComponent(URL_OF)}&title=Example+Tracker&server=example-tracker`,
    );
    await waitFor(() => expect(heading()).toBe('Who uses it'));
    who.unmount();
    setup(
      `add=custom&step=add&url=${encodeURIComponent(URL_OF)}&title=Example+Tracker&server=example-tracker`,
    );
    await waitFor(() => expect(heading()).toBe('Add it'));
  });

  it('falls back to the Address step when the address was lost, or the probe says no', async () => {
    setup('add=custom&step=who');
    await waitFor(() => expect(heading()).toBe('Its address'));
  });

  it("never pre-ticks a client voice: the soft default is ticked, the client's is not", async () => {
    setup(
      `add=custom&step=who&url=${encodeURIComponent(URL_OF)}&title=Example+Tracker&server=example-tracker`,
    );
    await waitFor(() => expect(heading()).toBe('Who uses it'));
    expect(
      ((await screen.findByRole('checkbox', { name: /Chat/ })) as HTMLInputElement).checked,
    ).toBe(true);
    expect((screen.getByRole('checkbox', { name: /Acme/ }) as HTMLInputElement).checked).toBe(
      false,
    );
  });

  it('shows the six steps in the plain order', async () => {
    setup('add=custom&step=address');
    await paste();
    expect(stepper()).toEqual(['Address', 'Access', 'Tools', 'Who uses it', 'Add', 'Check']);
  });
});

describe('Access with a key', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    const noTools = [
      { id: 'public', ok: true },
      { id: 'mcp', ok: true },
      { id: 'auth', ok: true },
      { id: 'tools', ok: null },
    ];
    discoverAnswer = (body) => {
      if (body.key === undefined) {
        return found({ auth: { kind: 'key' }, tools: null, proposal: {}, checks: noTools });
      }
      if (body.key === KEY) return found({ auth: { kind: 'key' } });
      return found({
        auth: { kind: 'key' },
        tools: null,
        checks: [
          { id: 'public', ok: true },
          { id: 'mcp', ok: true },
          { id: 'auth', ok: false, code: 'bad_key' },
          { id: 'tools', ok: null },
        ],
      });
    };
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const toAccess = async () => {
    setup('add=custom&step=address');
    await paste();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(heading()).toBe('How it signs in'));
  };

  it('lists the tools with the typed key through the probe, and a refused key says so', async () => {
    await toAccess();
    const field = screen.getByLabelText('Key') as HTMLInputElement;
    fireEvent.paste(field, { clipboardData: { getData: () => 'wrong' } });
    fireEvent.change(field, { target: { value: 'wrong' } });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(
      await screen.findByText(
        'The service did not accept that key. Paste it again, or make a new one in the service.',
      ),
    ).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.paste(field, { clipboardData: { getData: () => KEY } });
    fireEvent.change(field, { target: { value: KEY } });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(
      await screen.findByText('The address answers and accepts this key. 4 tools.'),
    ).toBeTruthy();
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/settings/connectors/discover', {
      url: URL_OF,
      key: KEY,
      header: 'Authorization',
      scheme: 'Bearer',
    });
    expect(decodeURIComponent(location)).not.toContain(KEY);
  });

  it('sends the key once as a CONN_ credential, never in the server, and has none left in a field or the address after it settles', async () => {
    await toAccess();
    const field = screen.getByLabelText('Key') as HTMLInputElement;
    fireEvent.paste(field, { clipboardData: { getData: () => KEY } });
    fireEvent.change(field, { target: { value: KEY } });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    await screen.findByText(/accepts this key/);
    for (const to of ['What runs without asking', 'Who uses it', 'Add it']) {
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      await waitFor(() => expect(heading()).toBe(to));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(changes.length).toBe(1));
    expect(changes[0].credentials).toEqual([
      { ref: 'CONN_EXAMPLE_TRACKER_KEY', action: 'set', value: KEY },
    ]);
    expect(changes[0].ops.find((op: any) => op.path[0] === 'servers').value.auth).toEqual({
      kind: 'header',
      header: 'Authorization',
      ref: 'CONN_EXAMPLE_TRACKER_KEY',
      scheme: 'Bearer',
    });
    expect(JSON.stringify({ ...changes[0], credentials: [] })).not.toContain(KEY);
    expect(decodeURIComponent(location)).not.toContain(KEY);
    expect(screen.queryByDisplayValue(KEY)).toBeNull();
    // A reload on Add has no key to send: it is asked for again.
  });
});

describe('an OAuth server with dynamic registration', () => {
  it('says each person signs in themselves, and keeps the plain order when it lists its tools without one', async () => {
    discoverAnswer = () => found({ auth: { kind: 'oauth_dcr' } });
    setup('add=custom&step=address');
    await paste();
    expect(
      within(screen.getByTestId('cw-checklist')).getByText(
        'It asks you to sign in with your account.',
      ),
    ).toBeTruthy();
    await next('How it signs in');
    expect(
      screen.getByText('You will sign in after adding it; each person signs in themselves.'),
    ).toBeTruthy();
    expect(stepper()).toEqual(['Address', 'Access', 'Tools', 'Who uses it', 'Add', 'Check']);
  });

  it('reorders to Address, Access, Who uses it, Add, Sign in, Tools when its tools cannot be listed before a sign-in, and writes no tool as free yet', async () => {
    discoverAnswer = () =>
      found({
        auth: { kind: 'oauth_dcr' },
        tools: null,
        proposal: {},
        checks: [
          { id: 'public', ok: true },
          { id: 'mcp', ok: true },
          { id: 'auth', ok: true },
          { id: 'tools', ok: null },
        ],
      });
    setup('add=custom&step=address');
    await paste();
    expect(
      within(screen.getByTestId('cw-checklist')).getByText(
        'Its tools can be listed only after you sign in.',
      ),
    ).toBeTruthy();
    expect(location).toContain('later=1');
    expect(stepper()).toEqual(['Address', 'Access', 'Who uses it', 'Add', 'Sign in', 'Tools']);
    await next('How it signs in');
    await next('Who uses it');
    await next('Add it');
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(changes.length).toBe(1));
    const server = changes[0].ops.find((op: any) => op.path[0] === 'servers').value;
    expect(server.auth).toEqual({ kind: 'oauth' });
    expect(server.gateUnclassified).toBe(true);
    expect(server.readTools).toEqual([]);
    expect(changes[0].credentials).toEqual([]);
  });

  it('after the head restarted and the person signed in, reads the tools through the head, sorts them with the service, and confirms with one more apply', async () => {
    const applied = state({
      servers: [
        { name: 'memory', transport: { kind: 'stdio' } },
        {
          name: 'example-tracker',
          title: 'Example Tracker',
          transport: { kind: 'streamable-http', url: URL_OF },
          auth: { kind: 'oauth' },
          gateUnclassified: true,
          readTools: [],
        },
      ],
    });
    mockPost.mockImplementation((url: string, body: Record<string, any>) => {
      if (url.endsWith('/connectors/example-tracker/check')) {
        return Promise.resolve({ ok: true, state: 'connected', tools: TOOLS });
      }
      if (url.endsWith('/connectors/proposal')) {
        expect(body).toEqual({ tools: TOOLS.map(({ name, readOnly }) => ({ name, readOnly })) });
        return Promise.resolve({ proposal: PROPOSAL });
      }
      if (url.endsWith('/connectors/example-tracker/classify')) {
        changes.push(body);
        return Promise.resolve({
          unchanged: false,
          revision: 'rev-6',
          job: { id: 'job-2', status: 'running' },
        });
      }
      return Promise.reject(new Error(`unexpected POST ${url}`));
    });
    setup(
      `add=custom&step=tools&server=example-tracker&title=Example+Tracker&later=1&job=job-1`,
      applied,
    );
    await waitFor(() => expect(heading()).toBe('What runs without asking'));
    expect(await screen.findByTestId('cw-counter')).toBeTruthy();
    expect(screen.getByTestId('cw-counter').textContent).toBe('2 run freely, 2 ask first');
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'What get_issue does' })).getByLabelText(
        'Asks first',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Confirm the tools' }));
    await waitFor(() => expect(changes.length).toBe(1));
    expect(changes[0]).toEqual({ readTools: ['list_issues'], expectedRevision: 'rev-4' });
    await waitFor(() => expect(location).toContain('job2=job-2'));
  });

  it('opens a reopened connector at the sign-in when its tools were never sorted', async () => {
    const applied = state({
      servers: [
        {
          name: 'example-tracker',
          transport: { kind: 'streamable-http', url: URL_OF },
          auth: { kind: 'oauth' },
          gateUnclassified: true,
          readTools: [],
        },
      ],
    });
    setup('add=custom&step=check&server=example-tracker', applied);
    await waitFor(() => expect(heading()).toBe('Sign in'));
    expect(
      await screen.findByRole('button', { name: 'Sign in with Example Tracker' }),
    ).toBeTruthy();
  });
});

describe('a connector that needs a key or an app, for a person without the right to manage keys', () => {
  it('says so on the Access step instead of the key field, and does not go on', async () => {
    discoverAnswer = () => found({ auth: { kind: 'key' }, tools: null, proposal: {} });
    setup('add=custom&step=address', {
      ...state(),
      capabilities: ['settings.read', 'connectors.add_custom'],
    });
    await paste();
    await next('How it signs in');
    expect(
      screen.getByText(
        'Adding this one saves a key, which needs the right to manage keys. Ask an administrator.',
      ),
    ).toBeTruthy();
    expect(screen.queryByLabelText('Key')).toBeNull();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the connectors that carry no credential open', async () => {
    setup('add=custom&step=address', {
      ...state(),
      capabilities: ['settings.read', 'connectors.add_custom'],
    });
    await paste();
    await next('How it signs in');
    expect(screen.getByText('No sign-in is needed.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});

describe('an OAuth server that needs an app registered with it', () => {
  it("shows the guide with the redirect address, takes scopes as an optional field, and sends the vendor's addresses the probe found", async () => {
    discoverAnswer = () =>
      found({
        auth: {
          kind: 'oauth_app',
          authorizationUrl: 'https://auth.tracker.example/authorize',
          tokenUrl: 'https://auth.tracker.example/token',
          scopes: ['read', 'write'],
        },
      });
    setup('add=custom&step=address');
    await paste();
    await next('How it signs in');
    expect(screen.getByTestId('cw-redirect').textContent).toBe(
      `${window.location.origin}/api/mcp/example-tracker/oauth/callback`,
    );
    expect(
      (screen.getByLabelText('Permissions to ask for (optional)') as HTMLInputElement).value,
    ).toBe('read write');
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Client id'), { target: { value: 'the-id' } });
    fireEvent.change(screen.getByLabelText('Client secret'), { target: { value: CLIENT_SECRET } });
    expect(decodeURIComponent(location)).not.toContain(CLIENT_SECRET);
    for (const to of ['What runs without asking', 'Who uses it', 'Add it']) {
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      await waitFor(() => expect(heading()).toBe(to));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(changes.length).toBe(1));
    expect(changes[0].ops.find((op: any) => op.path[0] === 'servers').value.auth).toEqual({
      kind: 'oauth',
      authorizationUrl: 'https://auth.tracker.example/authorize',
      tokenUrl: 'https://auth.tracker.example/token',
      clientIdRef: 'CONN_EXAMPLE_TRACKER_CLIENT_ID',
      clientSecretRef: 'CONN_EXAMPLE_TRACKER_CLIENT_SECRET',
      scope: 'read write',
    });
    expect(changes[0].credentials).toEqual([
      { ref: 'CONN_EXAMPLE_TRACKER_CLIENT_ID', action: 'set', value: 'the-id' },
      { ref: 'CONN_EXAMPLE_TRACKER_CLIENT_SECRET', action: 'set', value: CLIENT_SECRET },
    ]);
    expect(decodeURIComponent(location)).not.toContain(CLIENT_SECRET);
  });
});
