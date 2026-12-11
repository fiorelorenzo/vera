import React, { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ConnectWizard } from '../connectors/ConnectWizard';
import { GoogleSignIn } from '../connectors/GoogleSignIn';
import { GoogleWizard } from '../connectors/GoogleWizard';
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
// The screen is the browser panel's own (its tests cover it); here only what the wizard hands it is under test.
jest.mock('~/components/Chat/BrowserPanel/ScreenView', () => ({
  __esModule: true,
  default: (props: {
    profile: string;
    label: string;
    page?: string;
    startsBrowser?: boolean;
    onRelease: () => void;
  }) => (
    <div
      data-testid="screen-stub"
      data-profile={props.profile}
      data-label={props.label}
      data-page={props.page ?? ''}
      data-starts={String(props.startsBrowser === true)}
    >
      <button type="button" data-testid="screen-release" onClick={props.onRelease} />
    </div>
  ),
}));

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
const mockDelete = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    put: (...args: unknown[]) => mockPut(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

const GOOGLE = {
  id: 'google-workspace',
  name: 'Google Workspace',
  summary: { en: 'Read your Gmail and Calendar', it: 'Leggi Gmail e Calendar' },
  access: { en: 'it can read your mail', it: 'puo leggere la posta' },
  url: null,
  host: null,
  auth: {
    kind: 'hosted',
    hosted: 'google-workspace',
    appUrl: 'https://console.example/auth/clients',
    appHelp: { en: ['Open the console', 'Make a Desktop app', 'Download the JSON'] },
    apis: [
      { id: 'gmail.googleapis.com', name: 'Gmail API' },
      { id: 'drive.googleapis.com', name: 'Google Drive API' },
    ],
    ports: { from: 8771, to: 8779 },
  },
  readTools: ['list_calendars', 'get_events'],
  voices: 'chat',
  check: { tool: 'list_calendars', arguments: {}, noun: { en: 'calendars', it: 'calendari' } },
  added: [] as string[],
};
const LINEAR = {
  id: 'linear',
  name: 'Linear',
  summary: { en: 'Read and update your issues' },
  access: { en: 'it can read your issues' },
  url: 'https://mcp.linear.example/mcp',
  host: 'mcp.linear.example',
  auth: { kind: 'oauth' },
  readTools: ['get_*'],
  voices: 'chat',
  check: { tool: 'list_projects', arguments: {}, noun: { en: 'projects' } },
  added: [] as string[],
};

const ACCOUNTS = {
  enabled: true,
  nextPort: 8771,
  taken: ['memory'],
  accounts: [],
  browsers: { enabled: true },
};

const state = (servers: Array<Record<string, unknown>> = []): SettingsState => ({
  revision: 'rev-4',
  config: {
    voices: [
      {
        id: 'chat',
        label: { en: 'Chat' },
        softDefault: true,
        servers: servers.map((server) => String(server.name)),
      },
      { id: 'acme', label: { en: 'Acme' }, client: 'acme', servers: ['memory'] },
    ],
    servers: [{ name: 'memory', transport: { kind: 'stdio' } }, ...servers],
    roles: [{ name: 'Admins', admin: true }],
    credentials: {},
  },
  credentials: [],
  jobs: [],
  capabilities: ['settings.read', 'connectors.add_supported', 'credentials.write'],
});
const ADDED = {
  name: 'gws-work',
  title: 'Google Workspace Work',
  transport: { kind: 'streamable-http', url: 'http://127.0.0.1:8771/mcp' },
  hosted: {
    kind: 'google-workspace',
    clientFile: 'google-client-gws-work.secret',
    email: 'ada@example.org',
  },
};
// The values of a client file are built at run time, so no literal of one is in the repository.
const MARKER = `marker-${'q'.repeat(12)}`;
const clientText = (marker = MARKER) =>
  JSON.stringify({
    installed: {
      client_id: `${'7'.repeat(6)}-id`,
      client_secret: marker,
      redirect_uris: ['http://localhost'],
    },
  });
const clientFile = (text: string) => new File([text], 'client.json', { type: 'application/json' });

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const ADDRESS = 'catalog=google-workspace&email=ada%40example.org&label=Work';
const setup = (
  search: string,
  current: SettingsState = state(),
  entries: unknown[] = [GOOGLE],
  Wizard: typeof GoogleWizard = GoogleWizard,
) => {
  mockGet.mockImplementation((url: string) => {
    if (url.endsWith('/connectors/catalog')) return Promise.resolve({ entries });
    if (url.endsWith('/google-accounts')) return Promise.resolve(ACCOUNTS);
    if (url.endsWith('/settings/browsers')) return Promise.resolve({ enabled: true, profiles: [] });
    if (url.includes('/jobs/'))
      return Promise.resolve({ id: 'job-1', status: 'done', message: '' });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/?area=connectors&add=supported&${search}`]}>
        <Where />
        <Wizard state={current} lang="en" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, client };
};

const calls = (mock: jest.Mock, part: string) =>
  mock.mock.calls.filter(([url]) => String(url).includes(part));

/** The requests a faked `fetch` got, as `METHOD url`. */
const posted = (fetched: jest.Mock) =>
  fetched.mock.calls.map(
    ([url, init]: [RequestInfo | URL, RequestInit?]) => `${init?.method} ${String(url)}`,
  );

beforeEach(() => {
  jest.resetAllMocks();
  location = '';
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe('the client file', () => {
  const choose = async (text: string, search = `step=google&${ADDRESS}`, current = state()) => {
    const view = setup(search, current);
    await screen.findByText('Make the Google app');
    const input = await screen.findByLabelText('Client file');
    await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
    fireEvent.change(input, { target: { files: [clientFile(text)] } });
    return { ...view, input: input as HTMLInputElement };
  };
  const everywhere = (view: { client: QueryClient }) =>
    JSON.stringify({
      page: document.body.innerHTML,
      text: document.body.textContent,
      address: location,
      queries: view.client
        .getQueryCache()
        .getAll()
        .map((q) => [q.queryKey, q.state.data, q.state.error]),
      mutations: view.client
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
      local: { ...window.localStorage },
      session: { ...window.sessionStorage },
    });

  it('goes in one request and is in no screen, address, storage, query cache or console afterwards', async () => {
    const spies = (['error', 'warn', 'log', 'info'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation(() => undefined),
    );
    mockPut.mockResolvedValue({ saved: true, clientFile: 'google-client-gws-work.secret' });
    const text = clientText();
    const view = await choose(text);
    expect(await screen.findByText('Client file saved')).toBeTruthy();
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockPut).toHaveBeenCalledWith('/api/tenant/settings/google-accounts/client', {
      server: 'gws-work',
      file: text,
    });
    await waitFor(() => expect(view.client.getMutationCache().getAll()).toHaveLength(0));
    expect(everywhere(view)).not.toContain(MARKER);
    expect(JSON.stringify(spies.map((spy) => spy.mock.calls))).not.toContain(MARKER);
    // The picker is empty and offers another file; the address holds the server name and nothing of the file.
    expect(view.input.value).toBe('');
    expect(screen.getByRole('button', { name: 'Choose another file' })).toBeTruthy();
    expect(location).toContain('server=gws-work');
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    spies.forEach((spy) => spy.mockRestore());
  });

  it('is not in an error either when the service refuses it, which says what it said and nothing of the request', async () => {
    const spies = (['error', 'warn', 'log'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation(() => undefined),
    );
    const text = clientText();
    mockPut.mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        response: { status: 500, data: { ok: false, message: 'The vault is closed.' } },
        config: { data: JSON.stringify({ server: 'gws-work', file: text }) },
        request: { body: text },
      }),
    );
    const view = await choose(text);
    expect(await screen.findByText('The vault is closed.')).toBeTruthy();
    await waitFor(() => expect(view.client.getMutationCache().getAll()).toHaveLength(0));
    expect(everywhere(view)).not.toContain(MARKER);
    expect(JSON.stringify(spies.map((spy) => spy.mock.calls))).not.toContain(MARKER);
    expect(view.input.value).toBe('');
    expect(screen.queryByText('Client file saved')).toBeNull();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
    spies.forEach((spy) => spy.mockRestore());
  });

  it('is not sent at all when it is the file of a web app, and says why', async () => {
    const web = JSON.stringify({ web: { client_id: 'a', client_secret: MARKER } });
    const view = await choose(web);
    expect(await screen.findByText(/That file is for a web app/)).toBeTruthy();
    expect(mockPut).not.toHaveBeenCalled();
    expect(everywhere(view)).not.toContain(MARKER);
    expect(view.input.value).toBe('');
  });

  it('is not sent when it is not JSON, and the picker waits for the address and the short name', async () => {
    await choose('this is not json');
    expect(await screen.findByText(/That is not the file Google gives you/)).toBeTruthy();
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('cannot be chosen before the address and the short name say which account it is for', async () => {
    setup('step=google&catalog=google-workspace');
    await screen.findByText('Make the Google app');
    const input = (await screen.findByLabelText('Client file')) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(screen.getByText(/Fill in the address and the short name first/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Google account address'), {
      target: { value: 'ada.king@example.org' },
    });
    // The short name follows the address until the person writes their own.
    await waitFor(() =>
      expect((screen.getByLabelText('Short name') as HTMLInputElement).value).toBe('Ada king'),
    );
    expect(await screen.findByText('It is filed under the short name gws-ada-king.')).toBeTruthy();
    expect(location).toContain('label=Ada+king');
    await waitFor(() => expect(input.disabled).toBe(false));
  });

  it('shows the clicks, the seven-style enable links as new-tab links, and the account fields', async () => {
    setup(`step=google&${ADDRESS}`);
    await screen.findByText('Make the Google app');
    expect(screen.getByText('Make a Desktop app')).toBeTruthy();
    const gmail = screen.getByRole('link', { name: /Turn on Gmail API/ }) as HTMLAnchorElement;
    expect(gmail.href).toBe(
      'https://console.cloud.google.com/apis/enableflow;apiid=gmail.googleapis.com',
    );
    expect(gmail.target).toBe('_blank');
    expect(gmail.rel).toContain('noopener');
    expect((screen.getByTestId('google-console') as HTMLAnchorElement).href).toBe(
      'https://console.example/auth/clients',
    );
    expect((screen.getByLabelText('Google account address') as HTMLInputElement).type).toBe(
      'email',
    );
  });

  it('is told apart from the short name it was saved for: a short name changed after asks for the file again', async () => {
    mockPut.mockResolvedValue({ saved: true, clientFile: 'x' });
    await choose(clientText());
    await screen.findByText('Client file saved');
    fireEvent.change(screen.getByLabelText('Short name'), { target: { value: 'Home' } });
    expect(await screen.findByText(/The short name changed/)).toBeTruthy();
    expect(screen.queryByText('Client file saved')).toBeNull();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
    // The file saved under the old name is taken back when the new one is saved.
    mockDelete.mockResolvedValue({ removed: true });
    fireEvent.change(screen.getByLabelText('Client file'), {
      target: { files: [clientFile(clientText())] },
    });
    await waitFor(() =>
      expect(calls(mockDelete, '/google-accounts/client/gws-work')).toHaveLength(1),
    );
    expect(mockPut).toHaveBeenLastCalledWith(expect.any(String), {
      server: 'gws-home',
      file: clientText(),
    });
  });
});

describe('leaving before the account was added', () => {
  it('takes the saved client file back when the person cancels', async () => {
    mockPut.mockResolvedValue({ saved: true, clientFile: 'x' });
    mockDelete.mockResolvedValue({ removed: true });
    setup(`step=google&${ADDRESS}`);
    await screen.findByText('Make the Google app');
    const input = (await screen.findByLabelText('Client file')) as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { files: [clientFile(clientText())] } });
    await screen.findByText('Client file saved');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(mockDelete).toHaveBeenCalledWith(
        '/api/tenant/settings/google-accounts/client/gws-work',
      ),
    );
    expect(location).not.toContain('step=');
  });

  it('takes it back when the wizard is left in any other way (the component goes away)', async () => {
    mockPut.mockResolvedValue({ saved: true, clientFile: 'x' });
    mockDelete.mockResolvedValue({ removed: true });
    const view = setup(`step=google&${ADDRESS}`);
    const input = (await screen.findByLabelText('Client file')) as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { files: [clientFile(clientText())] } });
    await screen.findByText('Client file saved');
    view.unmount();
    await waitFor(() =>
      expect(calls(mockDelete, '/google-accounts/client/gws-work')).toHaveLength(1),
    );
  });

  it('removes nothing when no file was saved, and nothing once the account is in the configuration', async () => {
    mockDelete.mockResolvedValue({ removed: true });
    const first = setup(`step=google&${ADDRESS}`);
    await screen.findByText('Make the Google app');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    first.unmount();
    expect(mockDelete).not.toHaveBeenCalled();

    const added = setup(`step=signin&server=gws-work&${ADDRESS}`, state([ADDED]));
    await screen.findByText('Sign in with Google', { selector: 'h3' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    added.unmount();
    expect(calls(mockDelete, '/google-accounts/client')).toHaveLength(0);
  });
});

describe('the steps and where a reload lands', () => {
  it('resumes on Who uses it from the address alone and adds the server of the contract on the chosen voice', async () => {
    mockPost.mockResolvedValue({ revision: 'rev-5', unchanged: false, job: { id: 'job-1' } });
    setup(`step=who&server=gws-work&${ADDRESS}`);
    await screen.findByText('Who uses it', { selector: 'h3' });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Add it', { selector: 'h3' });
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    const [url, body] = mockPost.mock.calls[0];
    expect(url).toBe('/api/tenant/settings/changes');
    expect(body).toEqual({
      ops: [
        {
          op: 'append',
          path: ['servers'],
          value: {
            name: 'gws-work',
            title: 'Google Workspace Work',
            transport: { kind: 'streamable-http', url: 'http://127.0.0.1:8771/mcp' },
            auth: { kind: 'none' },
            chatMenu: false,
            timeout: 60000,
            identity: 'ada@example.org',
            fileLinks: ['/attachments/'],
            hosted: {
              kind: 'google-workspace',
              clientFile: 'google-client-gws-work.secret',
              email: 'ada@example.org',
            },
            approval: { ask: [], deny: [] },
            writeTools: [],
            gateUnclassified: true,
            readTools: ['list_calendars', 'get_events'],
          },
        },
        { op: 'append', path: ['voices', 0, 'servers'], value: 'gws-work' },
      ],
      expectedRevision: 'rev-4',
    });
    await waitFor(() => expect(location).toContain('job=job-1'));
    expect(location).toContain('commit=rev-5');
  });

  it('opens on the sign-in for an account that was added and not signed in, whichever step the address names', async () => {
    setup(`step=who&server=gws-work&${ADDRESS}`, state([ADDED]));
    expect(await screen.findByText('Sign in with Google', { selector: 'h3' })).toBeTruthy();
    expect(screen.getByText(/Sign in as ada@example.org so the assistant/)).toBeTruthy();
    // No way back to the steps that were done, and the left button now closes.
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Skip for now' })).toBeTruthy();
  });

  it('skips the sign-in on purpose and the check says it for the person who has not signed in', async () => {
    mockPost.mockImplementation((url: string) =>
      url.includes('/check')
        ? Promise.resolve({ ok: false, state: 'needs_sign_in', tools: [] })
        : Promise.reject(new Error(`unexpected POST ${url}`)),
    );
    setup(`step=signin&server=gws-work&${ADDRESS}`, state([ADDED]));
    await screen.findByText('Sign in with Google', { selector: 'h3' });
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
    await screen.findByText('Does it work?', { selector: 'h3' });
    expect(await screen.findByText(/You are not signed in yet/)).toBeTruthy();
    expect(calls(mockPost, '/connectors/gws-work/check')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Sign in with Google again' })).toBeTruthy();
  });

  it('checks the account as the person and says which voices have it', async () => {
    mockPost.mockResolvedValue({
      ok: true,
      state: 'connected',
      tools: [],
      call: { ok: true, count: 3 },
    });
    setup(`step=check&server=gws-work&${ADDRESS}`, state([ADDED]));
    expect(
      await screen.findByText(/It works: your Google Workspace Work has 3 calendars/),
    ).toBeTruthy();
    const [, body] = mockPost.mock.calls[0];
    expect(body).toEqual({ tool: 'list_calendars', arguments: {} });
    expect(
      screen.getByText(/ada@example.org is added\. Used by: Chat\. Anything that sends/),
    ).toBeTruthy();
  });
});

describe('the list: Google Workspace is always pickable', () => {
  it('keeps the card, says Added and how many accounts there are, and starts another run when it is picked', async () => {
    const added = { ...GOOGLE, added: ['gws-work', 'gws-home'] };
    setup('step=choose', state(), [added, LINEAR], ConnectWizard);
    const card = (await screen.findByTestId('catalog-google-workspace')) as HTMLButtonElement;
    expect(within(card).getByText('Added')).toBeTruthy();
    expect(within(card).getByText(/2 accounts added/)).toBeTruthy();
    expect(card.disabled).toBe(false);
    fireEvent.click(card);
    await waitFor(() => expect(location).toContain('catalog=google-workspace'));
    expect(location).not.toContain('server=');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('Make the Google app')).toBeTruthy();
  });

  it('says one account in the singular, and leaves every other added card disabled', async () => {
    const one = { ...GOOGLE, added: ['gws-work'] };
    setup('step=choose', state(), [one, { ...LINEAR, added: ['linear'] }], ConnectWizard);
    expect(await screen.findByText(/1 account added/)).toBeTruthy();
    expect((screen.getByTestId('catalog-linear') as HTMLButtonElement).disabled).toBe(true);
  });

  it('hands over to the other wizard when a card of the list is picked instead', async () => {
    setup(`step=choose&catalog=google-workspace`, state(), [GOOGLE, LINEAR], ConnectWizard);
    fireEvent.click(await screen.findByTestId('catalog-linear'));
    await waitFor(() => expect(location).toContain('catalog=linear'));
    expect(location).toContain('server=linear');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('Connect it', { selector: 'h3' })).toBeTruthy();
  });
});

describe('the sign-in', () => {
  const flow = (over: Record<string, unknown> = {}) => ({
    id: '0123456789abcdef01234567',
    server: 'gws-work',
    email: 'ada@example.org',
    status: 'waiting',
    link: 'https://accounts.example/o/oauth2/auth?client_id=abc&state=s',
    profile: null,
    code: null,
    as: null,
    expiresAt: '2026-11-02T12:00:00.000Z',
    ...over,
  });

  let onSignedIn: jest.Mock;
  let profiles: unknown[];
  const profile = (over: Record<string, unknown> = {}) => ({
    name: 'work',
    label: 'Work',
    mountLabel: null,
    owner: 'ada@example.org',
    mine: true,
    canManage: true,
    state: 'up',
    accounts: [{ label: 'Google (ada@example.org)', host: 'google.com', source: 'detected' }],
    ...over,
  });
  const Harness = ({ canScreen, first = null }: { canScreen: boolean; first?: string | null }) => {
    const [id, setId] = useState<string | null>(first);
    return (
      <GoogleSignIn
        server="gws-work"
        email="ada@example.org"
        flowId={id}
        canScreen={canScreen}
        lang="en"
        onFlow={setId}
        onSignedIn={onSignedIn}
      />
    );
  };
  const mount = (ui: React.ReactElement) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
    return { ...view, client };
  };
  const answer = (read: () => unknown) =>
    mockGet.mockImplementation((url: string) => {
      if (url.endsWith('/settings/browsers')) return Promise.resolve({ enabled: true, profiles });
      return url.includes('/google-accounts/sign-ins/')
        ? Promise.resolve({ flow: read() })
        : Promise.reject(new Error(`unexpected GET ${url}`));
    });

  beforeEach(() => {
    onSignedIn = jest.fn();
    profiles = [];
    // Whatever else is deleted, a cancelled flow is what the service answers to the one that is.
    mockDelete.mockResolvedValue({
      removed: true,
      flow: { id: '0123456789abcdef01234567', status: 'cancelled' },
    });
  });

  // The step ends a screen's handoff with a plain `fetch`, which jsdom does not have.
  const originalFetch = global.fetch;
  beforeEach(() => {
    global.fetch = jest.fn(async () => ({ ok: true }) as Response) as unknown as typeof fetch;
  });
  // Restored once the file is done, not after each test: the cleanup that unmounts a test's tree runs after this describe's hooks and still ends a handoff.
  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('opens the person\u2019s browser that is already signed in to that account, on Google\u2019s link, never makes or removes a browser, and ends the screen it opened once', async () => {
    profiles = [profile()];
    let current = flow({ profile: 'work' });
    answer(() => current);
    mockPost.mockImplementation((url: string) =>
      url.endsWith('/google-accounts/sign-ins')
        ? Promise.resolve({ flow: current })
        : Promise.reject(new Error(`unexpected POST ${url}`)),
    );
    const realFetch = global.fetch;
    const fetched = jest.fn(async () => ({ ok: true }) as Response);
    global.fetch = fetched as unknown as typeof fetch;
    try {
      const view = mount(<Harness canScreen />);
      const start = await screen.findByRole('button', { name: 'Sign in from the browser Work' });
      expect(
        screen.getByText(
          'The browser Work is already signed in to Google as ada@example.org: you only need to confirm the access.',
        ),
      ).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Use your own browser' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
      fireEvent.click(start);
      const stub = await screen.findByTestId('screen-stub');
      expect(calls(mockPost, '/google-accounts/sign-ins')[0][1]).toEqual({
        server: 'gws-work',
        profile: 'work',
      });
      expect(stub.dataset.profile).toBe('work');
      expect(stub.dataset.label).toBe('Work');
      expect(stub.dataset.page).toBe(current.link);
      expect(stub.dataset.starts).toBe('true');
      expect(screen.getByRole('button', { name: 'Use your own browser' })).toBeTruthy();
      expect(onSignedIn).toHaveBeenLastCalledWith(false);

      current = flow({ profile: 'work', status: 'signed-in', link: null, as: 'ada@example.org' });
      await screen.findByText('Signed in as ada@example.org', {}, { timeout: 4000 });
      expect(screen.queryByTestId('screen-stub')).toBeNull();
      expect(onSignedIn).toHaveBeenLastCalledWith(true);
      view.unmount();
      // The browser was the person's before and is after: nothing made, nothing removed, no screen shut.
      expect(calls(mockPost, '/browsers')).toHaveLength(0);
      expect(calls(mockDelete, '/browsers')).toHaveLength(0);
      expect(mockDelete).not.toHaveBeenCalled();
      // The handoff the screen opened is ended once, when the flow is over, and not again when the person leaves.
      expect(posted(fetched)).toEqual(['POST /api/tenant/screen/work/done']);
    } finally {
      global.fetch = realFetch;
    }
  }, 10000);

  it('offers only the person\u2019s own browser, and makes no browser, when none of theirs is signed in to that account', async () => {
    profiles = [profile({ accounts: [] })];
    const current = flow();
    answer(() => current);
    mockPost.mockImplementation((url: string) =>
      url.endsWith('/google-accounts/sign-ins')
        ? Promise.resolve({ flow: current })
        : Promise.reject(new Error(`unexpected POST ${url}`)),
    );
    mount(<Harness canScreen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
    expect(await screen.findByRole('link', { name: /Open Google's sign-in/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sign in from the browser/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use your own browser' })).toBeNull();
    expect(calls(mockPost, '/google-accounts/sign-ins')[0][1]).toEqual({ server: 'gws-work' });
    expect(calls(mockPost, '/browsers')).toHaveLength(0);
    expect(screen.queryByTestId('screen-stub')).toBeNull();
  });

  it.each([
    [
      'a sign-in the person confirmed by hand',
      {
        accounts: [
          { label: 'google.com (Ada@Example.org)', host: 'google.com', source: 'confirmed' },
        ],
      },
      true,
    ],
    [
      'a site whose account is not known',
      {
        accounts: [{ label: 'google.com', host: 'google.com', source: 'detected', unknown: true }],
      },
      false,
    ],
    [
      'another Google account',
      { accounts: [{ label: 'Google (bob@example.org)', host: 'google.com', source: 'detected' }] },
      false,
    ],
    [
      'another site with the same address',
      { accounts: [{ label: 'GitHub (ada@example.org)', host: 'github.com', source: 'detected' }] },
      false,
    ],
    ['a browser of someone else', { mine: false, owner: 'bob@example.org' }, false],
    ['a browser the person may not manage', { canManage: false }, false],
  ])('%s: offered is %s', async (_name, over, offered) => {
    profiles = [profile(over)];
    answer(() => flow());
    mount(<Harness canScreen />);
    await screen.findByRole('button', {
      name: offered ? 'Sign in from the browser Work' : 'Sign in with Google',
    });
    expect(screen.queryByRole('button', { name: 'Use your own browser' }) !== null).toBe(offered);
  });

  it('shows one loader for each wait: the pending button alone, then the screen alone', async () => {
    profiles = [profile()];
    const current = flow({ profile: 'work' });
    answer(() => current);
    const pending = Promise.withResolvers<unknown>();
    mockPost.mockImplementation(() => pending.promise);
    const view = mount(<Harness canScreen />);
    const loaders = () =>
      view.container.querySelectorAll(
        '[data-state="busy"], [data-loading="true"], [role="status"][aria-busy="true"]',
      ).length;
    const start = await screen.findByRole('button', { name: 'Sign in from the browser Work' });
    fireEvent.click(start);
    await waitFor(() => expect(start.getAttribute('data-loading')).toBe('true'));
    expect(loaders()).toBe(1);
    await act(async () => pending.resolve({ flow: current }));
    // The screen draws its own loader: no line of words above it.
    await screen.findByTestId('screen-stub');
    expect(screen.queryByText(/Waiting for you to sign in as/)).toBeNull();
    expect(loaders()).toBe(0);
  });

  it('shows the words alone, once, while the person signs in on their own browser', async () => {
    const current = flow();
    answer(() => current);
    mockPost.mockResolvedValue({ flow: current });
    const view = mount(<Harness canScreen={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    expect(await screen.findByText('Waiting for you to sign in as ada@example.org')).toBeTruthy();
    expect(
      view.container.querySelectorAll('[data-state="busy"], [data-loading="true"]'),
    ).toHaveLength(1);
  });

  it('shows the link and a box for the address when the person\u2019s own browser is the only choice', async () => {
    // The browser harness is off: a browser that is signed in to the account is not offered.
    profiles = [profile()];
    let current = flow();
    answer(() => current);
    mockPost.mockImplementation((url: string, body: Record<string, unknown>) => {
      if (url.endsWith('/google-accounts/sign-ins')) return Promise.resolve({ flow: current });
      if (url.endsWith('/address')) {
        current = flow({ code: 'bad_address' });
        return Promise.resolve({ flow: current, sent: body.address });
      }
      return Promise.reject(new Error(`unexpected POST ${url}`));
    });
    mount(<Harness canScreen={false} />);
    expect(screen.queryByRole('button', { name: 'Use your own browser' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Sign in from the browser/ })).toBeNull();
    expect(calls(mockGet, '/settings/browsers')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    const link = (await screen.findByRole('link', {
      name: /Open Google's sign-in/,
    })) as HTMLAnchorElement;
    expect(link.href).toBe(current.link);
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
    expect(calls(mockPost, '/browsers')).toHaveLength(0);
    expect(calls(mockPost, '/google-accounts/sign-ins')[0][1]).toEqual({ server: 'gws-work' });
    expect(screen.queryByTestId('screen-stub')).toBeNull();

    const box = screen.getByLabelText('Address the browser ended on') as HTMLInputElement;
    const send = screen.getByRole('button', { name: 'Send the address' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(box, { target: { value: 'http://localhost:8771/oauth2callback?state=x' } });
    fireEvent.click(send);
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        `/api/tenant/settings/google-accounts/sign-ins/${current.id}/address`,
        { address: 'http://localhost:8771/oauth2callback?state=x' },
      ),
    );
    // A wrong address is a soft problem under the box: the flow still waits, and the box is empty to paste again.
    expect(
      await screen.findByText(/That is not the address Google sent the browser to/),
    ).toBeTruthy();
    expect(box.value).toBe('');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('can move from the browser inside the installation to the person\u2019s own: the flow on it ends and a new one waits for the address, and the browser is left alone', async () => {
    profiles = [profile()];
    let current = flow({ profile: 'work' });
    answer(() => current);
    let started = 0;
    mockPost.mockImplementation((url: string) => {
      if (url.endsWith('/google-accounts/sign-ins')) {
        started += 1;
        if (started === 2) current = flow({ id: 'f'.repeat(24), profile: null });
        return Promise.resolve({ flow: current });
      }
      return Promise.reject(new Error(`unexpected POST ${url}`));
    });
    const realFetch = global.fetch;
    const fetched = jest.fn(async () => ({ ok: true }) as Response);
    global.fetch = fetched as unknown as typeof fetch;
    try {
      mount(<Harness canScreen />);
      fireEvent.click(await screen.findByRole('button', { name: 'Sign in from the browser Work' }));
      await screen.findByTestId('screen-stub');
      fireEvent.click(screen.getByRole('button', { name: 'Use your own browser' }));
      await screen.findByLabelText('Address the browser ended on');
      expect(calls(mockPost, '/google-accounts/sign-ins')[0][1]).toEqual({
        server: 'gws-work',
        profile: 'work',
      });
      expect(calls(mockPost, '/google-accounts/sign-ins')[1][1]).toEqual({ server: 'gws-work' });
      expect(calls(mockDelete, '/google-accounts/sign-ins/')).toHaveLength(1);
      expect(calls(mockDelete, '/browsers')).toHaveLength(0);
      expect(calls(mockPost, '/browsers')).toHaveLength(0);
      expect(posted(fetched)).toEqual(['POST /api/tenant/screen/work/done']);
    } finally {
      global.fetch = realFetch;
    }
  });

  it('says in words why a sign-in failed and offers Try again, which starts a new one', async () => {
    const current = flow({ status: 'failed', code: 'wrong_account', link: null });
    answer(() => current);
    mockPost.mockResolvedValue({ flow: current });
    mount(<Harness canScreen={false} first={current.id} />);
    expect(
      await screen.findByText(
        /signed in with another Google account\. Try again with ada@example\.org/,
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(calls(mockPost, '/google-accounts/sign-ins')).toHaveLength(1));
  });

  it.each([
    ['denied', 'failed', /Google did not give access/],
    ['timeout', 'failed', /took too long/],
    ['not_ready', 'failed', /not ready for a sign-in yet/],
    [null, 'expired', /expired after ten minutes/],
    [null, 'cancelled', /was stopped/],
  ])('words the code %s of a %s flow', async (code, status, text) => {
    answer(() => flow({ status, code, link: null }));
    mount(<Harness canScreen={false} first="0123456789abcdef01234567" />);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('says so when the service no longer knows the flow (the address of a sign-in from long ago)', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGet.mockRejectedValue(Object.assign(new Error('gone'), { response: { status: 404 } }));
    mount(<Harness canScreen first="0123456789abcdef01234567" />);
    expect(await screen.findByText(/no longer known|not known any more/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('stops the flow when the person leaves while it is open and leaves the browser it read exactly as it was', async () => {
    profiles = [profile()];
    const current = flow({ profile: 'work' });
    answer(() => current);
    const realFetch = global.fetch;
    const fetched = jest.fn(async () => ({ ok: true }) as Response);
    global.fetch = fetched as unknown as typeof fetch;
    try {
      const view = mount(<Harness canScreen first={current.id} />);
      // A reload in the middle of the flow: the browser is named from the list once it arrives, never by its id.
      await waitFor(() => expect(screen.getByTestId('screen-stub').dataset.label).toBe('Work'));
      view.unmount();
      await waitFor(() =>
        expect(calls(mockDelete, `/google-accounts/sign-ins/${current.id}`)).toHaveLength(1),
      );
      expect(calls(mockDelete, '/browsers')).toHaveLength(0);
      expect(calls(mockPost, '/browsers')).toHaveLength(0);
      // The handoff the step's screen opened is ended once, and the browser is not removed.
      expect(posted(fetched)).toEqual(['POST /api/tenant/screen/work/done']);
    } finally {
      global.fetch = realFetch;
    }
  });

  it('ends the handoff when the screen is closed, once, and not again when the person leaves', async () => {
    profiles = [profile()];
    const current = flow({ profile: 'work' });
    answer(() => current);
    const realFetch = global.fetch;
    const fetched = jest.fn(async () => ({ ok: true }) as Response);
    global.fetch = fetched as unknown as typeof fetch;
    try {
      const view = mount(<Harness canScreen first={current.id} />);
      // The screen's "Close" while it is not live does not end the handoff it started: the step does.
      fireEvent.click(await screen.findByTestId('screen-release'));
      expect(posted(fetched)).toEqual(['POST /api/tenant/screen/work/done']);
      view.unmount();
      expect(posted(fetched)).toEqual(['POST /api/tenant/screen/work/done']);
    } finally {
      global.fetch = realFetch;
    }
  });

  it('ends a handoff the page before left open when it finds the flow already over', async () => {
    profiles = [profile()];
    const current = flow({ profile: 'work', status: 'failed', code: 'timeout', link: null });
    answer(() => current);
    const realFetch = global.fetch;
    const fetched = jest.fn(async () => ({ ok: true }) as Response);
    global.fetch = fetched as unknown as typeof fetch;
    try {
      const view = mount(<Harness canScreen first={current.id} />);
      await waitFor(() => expect(posted(fetched)).toEqual(['POST /api/tenant/screen/work/done']));
      view.unmount();
      expect(posted(fetched)).toHaveLength(1);
      expect(calls(mockDelete, '/browsers')).toHaveLength(0);
    } finally {
      global.fetch = realFetch;
    }
  });

  it('does not end a handoff on a browser somebody went into after the list was read', async () => {
    profiles = [profile()];
    const current = flow({ profile: 'work' });
    answer(() => current);
    mockPost.mockResolvedValue({ flow: current });
    const realFetch = global.fetch;
    const fetched = jest.fn(async () => ({ ok: true }) as Response);
    global.fetch = fetched as unknown as typeof fetch;
    try {
      const view = mount(<Harness canScreen />);
      const start = await screen.findByRole('button', { name: 'Sign in from the browser Work' });
      // The list on the page is up to fifteen seconds old: the state is read again when the person clicks.
      profiles = [profile({ state: 'signing-in' })];
      fireEvent.click(start);
      await screen.findByTestId('screen-stub');
      view.unmount();
      expect(posted(fetched)).toEqual([]);
    } finally {
      global.fetch = realFetch;
    }
  });

  it('reads an open flow again every two seconds', async () => {
    jest.useFakeTimers();
    try {
      const current = flow({ profile: 'google-ab12' });
      answer(() => current);
      mount(<Harness canScreen first={current.id} />);
      await act(async () => {
        await Promise.resolve();
      });
      const reads = () => calls(mockGet, '/google-accounts/sign-ins/').length;
      const first = reads();
      expect(first).toBeGreaterThanOrEqual(1);
      await act(async () => {
        jest.advanceTimersByTime(1900);
      });
      expect(reads()).toBe(first);
      await act(async () => {
        jest.advanceTimersByTime(200);
      });
      expect(reads()).toBe(first + 1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the wizard an address names while the catalog has not answered (LOR-1136)', () => {
  const open = (catalogAnswer: () => Promise<unknown>) => {
    mockGet.mockImplementation((url: string) => {
      if (url.endsWith('/connectors/catalog')) return catalogAnswer();
      if (url.endsWith('/google-accounts')) return Promise.resolve(ACCOUNTS);
      if (url.endsWith('/settings/browsers'))
        return Promise.resolve({ enabled: true, profiles: [] });
      return Promise.reject(new Error(`unexpected GET ${url}`));
    });
    return render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter
          initialEntries={[
            `/?area=connectors&add=supported&step=signin&server=gws-work&${ADDRESS}`,
          ]}
        >
          <ConnectWizard state={state([ADDED])} lang="en" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };
  const GENERIC_CHECK = 'Does it work?';

  it('shows only the loader while it is pending, never the generic wizard', async () => {
    open(() => new Promise(() => undefined));
    expect(await screen.findByTestId('loading')).toBeInTheDocument();
    expect(screen.queryByText(GENERIC_CHECK, { selector: 'h3' })).toBeNull();
    expect(screen.queryByText('Sign in with Google', { selector: 'h3' })).toBeNull();
  });

  it('says it failed, with a retry, instead of falling back to the generic wizard', async () => {
    let fail = true;
    open(() => (fail ? Promise.reject(new Error('down')) : Promise.resolve({ entries: [GOOGLE] })));
    expect(
      await screen.findByText('The list of services could not be loaded. Try again.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(GENERIC_CHECK, { selector: 'h3' })).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Sign in with Google', { selector: 'h3' })).toBeTruthy();
  });

  it('opens the Google wizard once the catalog has the entry', async () => {
    open(() => Promise.resolve({ entries: [GOOGLE] }));
    expect(await screen.findByText('Sign in with Google', { selector: 'h3' })).toBeTruthy();
    expect(screen.queryByText(GENERIC_CHECK, { selector: 'h3' })).toBeNull();
  });
});
