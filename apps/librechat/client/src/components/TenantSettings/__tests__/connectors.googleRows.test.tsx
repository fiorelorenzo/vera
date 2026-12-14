import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import Connectors from '../areas/Connectors';
import { EMPTY_STAGED } from '../ops';
import { rememberWizard } from '../connectors/wizard/common';
import { connectorLogo, isHeadConnector, isHostedAccount } from '../labels';
import { keyStatus } from '../connectors/ops';
import { rowState } from '../connectors/rowState';
import type { AreaProps } from '../areas/types';
import type { SettingsState } from '../types';

// The people's names, avatars and memory counts are decoration the areas read from the head: none is asked here.
jest.mock('../usePeople', () => ({
  usePeopleProfiles: () => ({}),
  useMemoryCounts: () => undefined,
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (
        strings[
          typeof values?.count === 'number' ? `${key}_${values.count === 1 ? 'one' : 'other'}` : key
        ] ??
        strings[key] ??
        key
      ).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => String(values?.[name] ?? '')),
  };
});
const mockLogosAsked: unknown[] = [];
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: (logo: unknown) => {
    if (logo) mockLogosAsked.push(logo);
    return null;
  },
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));
jest.mock('../useLinkedAccounts', () => ({
  useLinkedAccounts: () => ({ data: undefined, isError: false, error: null }),
}));
// The wizards have their own tests; here only which one is opened, and where, is under test.
jest.mock('../connectors/ConnectWizard', () => ({
  ConnectWizard: () => <div data-testid="supported-wizard" />,
}));
jest.mock('../connectors/CustomWizard', () => ({
  CustomWizard: () => <div data-testid="custom-wizard" />,
}));

const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const account = {
  name: 'gws-work',
  title: 'Google Workspace Work',
  transport: { kind: 'streamable-http', url: 'http://127.0.0.1:8771/mcp' },
  auth: { kind: 'none' },
  hosted: {
    kind: 'google-workspace',
    clientFile: 'google-client-gws-work.secret',
    email: 'ada@example.org',
  },
};
// The installation's own services: on a loopback address too, and a hosted server of another kind.
const openwa = {
  name: 'openwa',
  title: 'WhatsApp',
  transport: { kind: 'streamable-http', url: 'http://127.0.0.1:2785/mcp' },
  auth: { kind: 'none' },
  hosted: { kind: 'openwa' },
};
const dispatch = { name: 'dispatch', transport: { kind: 'stdio', command: 'node', args: [] } };
const linear = {
  name: 'linear',
  title: 'Linear',
  transport: { kind: 'streamable-http', url: 'https://mcp.linear.example/mcp' },
  auth: { kind: 'oauth' },
};

const GOOGLE_ENTRY = {
  id: 'google-workspace',
  name: 'Google Workspace',
  summary: {},
  access: {},
  url: null,
  host: null,
  auth: {
    kind: 'hosted',
    hosted: 'google-workspace',
    appUrl: '',
    appHelp: {},
    apis: [],
    ports: {},
  },
  readTools: [],
  voices: 'chat',
  check: { tool: 'list_calendars', arguments: {}, noun: {} },
  added: ['gws-work'],
};

const NOW = '2026-11-02T10:00:00.000Z';
const props = (
  capabilities: string[],
  over: { servers?: unknown[]; checks?: SettingsState['connectorChecks'] } = {},
): AreaProps => ({
  schema: {},
  state: {
    revision: 'r1',
    config: {
      voices: [{ id: 'chat', label: { en: 'Chat' }, servers: ['gws-work'] }],
      servers: over.servers ?? [account, openwa, dispatch, linear],
      roles: [],
      credentials: {},
    },
    credentials: [],
    jobs: [],
    capabilities,
    connectorChecks: over.checks,
  },
  staged: EMPTY_STAGED,
  lang: 'en',
  canWrite: capabilities.includes('settings.write'),
  catalog: { servers: {}, own: {} },
  onChange: jest.fn(),
  onFile: jest.fn(),
  onJob: jest.fn(),
});

const setup = (area: AreaProps) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/?area=connectors']}>
        <Where />
        <Connectors {...area} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

const WRITER = ['settings.read', 'settings.write', 'connectors.add_supported', 'credentials.write'];

beforeEach(() => {
  jest.resetAllMocks();
  mockLogosAsked.length = 0;
  location = '';
  rememberWizard(null);
  mockGet.mockImplementation((url: string) =>
    url.endsWith('/connectors/catalog')
      ? Promise.resolve({ entries: [GOOGLE_ENTRY] })
      : Promise.reject(new Error(`unexpected GET ${url}`)),
  );
});

// The menu's popper measures its trigger; jsdom has no ResizeObserver.
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

/** The row's three-dot menu: opened from the keyboard, then an item is chosen by its name. */
const openMenu = (scope: HTMLElement | Document = document) =>
  fireEvent.keyDown(
    within(scope as HTMLElement).getByRole('button', { name: /More actions for/ }),
    { key: 'Enter' },
  );
const choose = (name: RegExp | string, scope: HTMLElement | Document = document) => {
  openMenu(scope);
  fireEvent.click(screen.getByRole('menuitem', { name }));
};

describe('which servers are connectors a person manages', () => {
  it('counts a Google account of the installation, and no other server on a loopback address', () => {
    expect(isHostedAccount(account)).toBe(true);
    expect(isHeadConnector(account)).toBe(true);
    expect(isHeadConnector(linear)).toBe(true);
    expect(isHeadConnector(openwa)).toBe(false);
    expect(isHeadConnector(dispatch)).toBe(false);
    // The marker alone is not enough, and neither is a loopback address alone.
    expect(isHostedAccount({ ...account, transport: { kind: 'stdio' } })).toBe(false);
    expect(
      isHostedAccount({
        ...account,
        transport: { ...account.transport, url: 'http://10.0.0.5:8771/mcp' },
      }),
    ).toBe(false);
    expect(isHostedAccount({ ...account, hosted: undefined })).toBe(false);
    expect(connectorLogo(account)).toEqual({ kind: 'connector', name: 'gws-work' });
    expect(keyStatus(account, [])).toBe('account');
  });

  it('reads "sign-in missing" until a check was made, then what the check found', () => {
    expect(rowState('account', undefined)).toBe('sign_in');
    expect(rowState('account', { at: NOW, ok: true })).toBe('working');
    expect(rowState('account', { at: NOW, ok: false })).toBe('failing');
  });
});

describe('a Google account in the Connectors area', () => {
  it('is a row of the list with the Google logo, its title and its address, and an installation service is not', async () => {
    setup(props(WRITER));
    const rowEl = await screen.findByTestId('connector-gws-work');
    expect(within(rowEl).getByText('Google Workspace Work')).toBeTruthy();
    expect(within(rowEl).getByText('ada@example.org')).toBeTruthy();
    expect(within(rowEl).getByText('Signs in with Google')).toBeTruthy();
    expect(within(rowEl).queryByText(/127\.0\.0\.1/)).toBeNull();
    expect(mockLogosAsked.map((logo) => JSON.stringify(logo))).toContain(
      JSON.stringify({ kind: 'connector', name: 'gws-work' }),
    );
    expect(screen.getByTestId('connector-linear')).toBeTruthy();
    expect(screen.queryByTestId('connector-openwa')).toBeNull();
    expect(screen.queryByTestId('connector-dispatch')).toBeNull();
    expect(screen.queryAllByText('Google Workspace Work')).toHaveLength(1);
  });

  it('never lists an installation server as a connector, nor as a built-in block', async () => {
    const browser = {
      name: 'browser-work',
      transport: { kind: 'stdio', command: 'node', args: ['browser-guard/mcp-shim.mjs'] },
    };
    setup(props(WRITER, { servers: [account, openwa, dispatch, browser, linear] }));
    await screen.findByTestId('connector-linear');
    for (const name of ['openwa', 'dispatch', 'browser-work']) {
      expect(screen.queryByTestId(`connector-${name}`)).toBeNull();
    }
    expect(screen.queryByRole('button', { name: /Built-in connectors/ })).toBeNull();
    expect(screen.queryByText('WhatsApp')).toBeNull();
    expect(screen.queryByText('Dispatch')).toBeNull();
  });

  it('is in the strip while it was never checked, and Finish there reopens the wizard at its sign-in', async () => {
    setup(props(WRITER));
    const item = await screen.findByTestId('strip-connector:gws-work:sign_in');
    expect(within(item).getByText(/Google Workspace Work: nobody has signed in yet/)).toBeTruthy();
    fireEvent.click(within(item).getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(location).toContain('step=signin'));
    expect(location).toContain('add=supported');
    expect(location).toContain('catalog=google-workspace');
    expect(location).toContain('server=gws-work');
    expect(await screen.findByTestId('supported-wizard')).toBeTruthy();
  });

  it('offers Sign in with Google on its row unless the last check passed, to redo a failed or expired sign-in', async () => {
    const view = setup(
      props(WRITER, { checks: { 'gws-work': { at: NOW, ok: false, reason: 'No token' } } }),
    );
    const failing = await screen.findByTestId('connector-gws-work');
    expect(
      within(screen.getByTestId('connector-state-gws-work')).getByText('Failing'),
    ).toBeTruthy();
    expect(screen.getByTestId('strip-connector:gws-work:failing')).toBeTruthy();
    fireEvent.click(
      within(failing).getByRole('button', {
        name: 'Sign in with Google for Google Workspace Work',
      }),
    );
    await waitFor(() => expect(location).toContain('step=signin'));
    expect(location).toContain('server=gws-work');
    view.unmount();

    setup(
      props(WRITER, {
        servers: [account, openwa, dispatch],
        checks: { 'gws-work': { at: NOW, ok: true, tools: 36 } },
      }),
    );
    const working = await screen.findByTestId('connector-gws-work');
    expect(
      within(screen.getByTestId('connector-state-gws-work')).getByText('Connected'),
    ).toBeTruthy();
    expect(within(working).queryByRole('button', { name: /Sign in with Google/ })).toBeNull();
    expect(screen.queryByTestId('connectors-strip')).toBeNull();
  });

  it('is checked by the head as the person, with the catalog\u2019s read call, and says how many tools answered', async () => {
    mockPost.mockResolvedValue({
      ok: true,
      state: 'connected',
      tools: new Array(36).fill({ name: 't' }),
      call: { ok: true, count: 3 },
    });
    setup(props(WRITER));
    const rowEl = await screen.findByTestId('connector-gws-work');
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    choose('Test the connection', rowEl);
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/connectors/gws-work/check', {
      tool: 'list_calendars',
      arguments: {},
    });
    expect(await screen.findByText('Connected: 36 tools answer')).toBeTruthy();
  });

  it('says that it is not signed in when the head finds so, instead of a connection error', async () => {
    mockPost.mockResolvedValue({ ok: false, state: 'needs_sign_in', tools: [] });
    setup(props(WRITER));
    choose('Test the connection', await screen.findByTestId('connector-gws-work'));
    expect(await screen.findByText(/You are not signed in yet/)).toBeTruthy();
  });

  it('has no wizard to reopen for a person who may only add by address: the strip only shows the row', async () => {
    setup(props(['settings.read', 'connectors.add_custom']));
    const item = await screen.findByTestId('strip-connector:gws-work:sign_in');
    expect(within(item).queryByRole('button', { name: 'Finish' })).toBeNull();
    expect(within(item).getByRole('button', { name: 'Show' })).toBeTruthy();
    expect(
      within(screen.getByTestId('connector-gws-work')).queryByRole('button', {
        name: /Sign in with Google/,
      }),
    ).toBeNull();
  });
});
