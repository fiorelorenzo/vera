import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ConnectWizard } from '~/components/TenantSettings/connectors/ConnectWizard';
import { CustomWizard } from '~/components/TenantSettings/connectors/CustomWizard';
import { GoogleWizard } from '~/components/TenantSettings/connectors/GoogleWizard';
import { PersonalScope } from '~/components/TenantSettings/personalScope';
import type { ConnectionsState } from '~/components/TenantSettings/types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));

const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
  dataService: {
    reinitializeMCPServer: jest.fn(),
    getMCPServerConnectionStatus: () =>
      Promise.resolve({
        connectionStatus: 'disconnected',
        authorizationState: 'needs_authorization',
      }),
    getMCPOAuthStatus: jest.fn(),
    cancelMCPOAuth: jest.fn(),
  },
}));

const BASE = '/api/tenant/settings';

const LINEAR = {
  id: 'linear',
  name: 'Linear',
  summary: { en: 'Read and update your issues' },
  access: { en: 'it can read your issues' },
  url: 'https://mcp.linear.example/mcp',
  host: 'mcp.linear.example',
  auth: { kind: 'oauth' },
  readTools: ['get_*', 'list_*'],
  voices: 'chat',
  check: { tool: 'list_projects', arguments: {}, noun: { en: 'projects' } },
  added: [],
};

const state = (): ConnectionsState => ({
  revision: 'rev-4',
  // What the service sends a person: no voice, no role, a stub for a connector that is not theirs.
  config: { voices: [], roles: [], servers: [{ name: '' }, { name: 'memory' }], credentials: {} },
  credentials: [],
  jobs: [],
  capabilities: ['connectors.add_supported'],
  mine: [],
  signIns: [],
  may: { supported: true, custom: false, browser: false, repositories: false },
  browsers: { enabled: false, profiles: [] },
});

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const setup = (search: string) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/connections?${search}`]}>
        <Where />
        <PersonalScope>
          <ConnectWizard state={state()} lang="en" />
        </PersonalScope>
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

const heading = () => screen.getByRole('heading', { level: 3 }).textContent;
const sentChange = () => mockPost.mock.calls.find(([url]) => String(url).endsWith('/changes'));

beforeEach(() => {
  jest.clearAllMocks();
  location = '';
  mockGet.mockImplementation((url: string) => {
    if (url.endsWith('/connectors/catalog')) return Promise.resolve({ entries: [LINEAR] });
    if (url.includes('/jobs/')) return Promise.resolve({ id: 'job-1', status: 'done' });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
});

/** Choose, Connect and Add: the steps a person walks. */
const toAdd = async () => {
  fireEvent.click(await screen.findByTestId('catalog-linear'));
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await waitFor(() => expect(heading()).toBe('Connect it'));
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await waitFor(() => expect(heading()).toBe('Add it'));
};

describe('the supported wizard in the personal scope', () => {
  it('has no "Who uses it" step, and says the connector is theirs alone on the Add step', async () => {
    setup('add=supported&step=choose');
    await toAdd();
    expect(screen.queryByText('Who uses it')).toBeNull();
    expect(screen.getByText('It is yours alone: only your chats can use it.')).toBeTruthy();
    expect(screen.queryByText(/voices/i)).toBeNull();
  });

  it('adds with one change to /connections/changes and no operation on a voice', async () => {
    mockPost.mockResolvedValue({ unchanged: false, revision: 'rev-5', job: { id: 'job-1' } });
    setup('add=supported&step=choose');
    await toAdd();
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(sentChange()).toBeDefined());
    const [url, body] = sentChange()!;
    expect(url).toBe(`${BASE}/connections/changes`);
    expect(body.expectedRevision).toBe('rev-4');
    expect(body.ops.map((op: { op: string; path: unknown[] }) => [op.op, op.path[0]])).toEqual([
      ['append', 'servers'],
    ]);
    expect(body.ops.some((op: { path: unknown[] }) => op.path[0] === 'voices')).toBe(false);
    expect(body.ops[0].value).toMatchObject({ name: 'linear', title: 'Linear' });
    await waitFor(() => expect(location).toContain('job=job-1'));
  });

  it('answers a name that is taken in words and gives the connector the next free name', async () => {
    mockPost.mockRejectedValue({
      response: { status: 409, data: { code: 'name_taken', message: 'The name linear is taken.' } },
    });
    setup('add=supported&step=choose');
    await toAdd();
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    expect(await screen.findByText(/name was already taken, perhaps by someone else/)).toBeTruthy();
    await waitFor(() => expect(location).toContain('server=linear-2'));
    expect(screen.queryByText('The name linear is taken.')).toBeNull();
  });

  it('says in words that none of the voices a person uses can carry the connector', async () => {
    mockPost.mockRejectedValue({
      response: { status: 422, data: { code: 'no_voice', message: 'No voice.' } },
    });
    setup('add=supported&step=choose');
    await toAdd();
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    expect(
      await screen.findByText(/None of the voices you use can carry this connector/),
    ).toBeTruthy();
  });

  it('opens on the Check step of a connector the person only signs in to, whatever they may add', async () => {
    mockGet.mockImplementation((url: string) =>
      url.endsWith('/connectors/catalog')
        ? Promise.reject({ response: { status: 403, data: { message: 'Not allowed.' } } })
        : Promise.reject(new Error(`unexpected GET ${url}`)),
    );
    mockPost.mockResolvedValue({ ok: true, state: 'connected', tools: [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const shared: ConnectionsState = {
      ...state(),
      config: {
        voices: [],
        roles: [],
        servers: [
          {
            name: 'linear',
            title: 'Linear',
            transport: { kind: 'streamable-http', url: 'https://mcp.linear.example/mcp' },
            auth: { kind: 'oauth' },
          },
        ],
        credentials: {},
      },
      signIns: ['linear'],
      may: { supported: false, custom: false, browser: false, repositories: false },
    };
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/connections?add=supported&step=check&server=linear']}>
          <PersonalScope>
            <ConnectWizard state={shared} lang="en" />
          </PersonalScope>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(heading()).toBe('Does it work?'));
  });
});

describe('the other wizards in the personal scope', () => {
  const stepsOf = (view: ReturnType<typeof render>) =>
    Array.from(view.container.querySelectorAll('ol > li')).map((li) =>
      (li.textContent ?? '')
        .replace(/^\d+/, '')
        .replace(/\(.*\)/, '')
        .trim(),
    );

  const open = (scoped: boolean, search: string, which: 'custom' | 'google') => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wizard =
      which === 'custom' ? (
        <CustomWizard state={state()} lang="en" />
      ) : (
        <GoogleWizard state={state()} lang="en" />
      );
    return render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/connections?${search}`]}>
          {scoped ? <PersonalScope>{wizard}</PersonalScope> : wizard}
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it('drops "Who uses it" from the address wizard, and keeps it in Settings', async () => {
    const mine = open(true, 'add=custom&step=address', 'custom');
    await screen.findByRole('heading', { level: 3 });
    expect(stepsOf(mine).some((label) => label.startsWith('Who'))).toBe(false);
    expect(stepsOf(mine)).toContain('Address');
    mine.unmount();
    const shared = open(false, 'add=custom&step=address', 'custom');
    await screen.findByRole('heading', { level: 3 });
    expect(stepsOf(shared).some((label) => label.startsWith('Who'))).toBe(true);
  });

  it('drops "Who uses it" from the Google account wizard too', async () => {
    const mine = open(true, 'add=supported&step=choose&catalog=google-workspace', 'google');
    await screen.findByRole('heading', { level: 3 });
    expect(stepsOf(mine).some((label) => label.startsWith('Who'))).toBe(false);
    mine.unmount();
    const shared = open(false, 'add=supported&step=choose&catalog=google-workspace', 'google');
    await screen.findByRole('heading', { level: 3 });
    expect(stepsOf(shared).some((label) => label.startsWith('Who'))).toBe(true);
  });
});
