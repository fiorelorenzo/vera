import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import Repositories from '../areas/Repositories';
import { YourGithub } from '../github/YourGithub';
import type { GithubAnswer } from '../useGithub';
import type { AreaProps } from '../areas/types';
import { leaveTo } from '../github/links';

jest.mock('../usePeople', () => ({ usePeopleProfiles: () => ({}) }));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useAuthContext: () => ({ user: { email: 'admin@example.com' } }),
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
jest.mock('../github/links', () => ({
  ...jest.requireActual('../github/links'),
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
    put: jest.fn(),
  },
}));

const ORG = {
  id: 11,
  account: 'acme-org',
  type: 'Organization',
  selection: 'all',
  manageUrl: 'https://github.com/organizations/acme-org/settings/installations/11',
};
const USER = {
  id: 12,
  account: 'ada',
  type: 'User',
  selection: 'selected',
  manageUrl: 'https://github.com/settings/installations/12',
};

const app = (over: Record<string, unknown> = {}) => ({
  state: 'ok',
  name: 'Acme Assistant',
  slug: 'acme-assistant',
  htmlUrl: 'https://github.com/apps/acme-assistant',
  installUrl: 'https://github.com/apps/acme-assistant/installations/new',
  ownerLogin: 'acme-org',
  createdAt: '2026-10-30T09:00:00.000Z',
  installations: [ORG, USER],
  ...over,
});

const github = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  host: 'github.com',
  hosts: ['github.com'],
  canManageApp: true,
  canConnect: true,
  app: app(),
  me: { state: 'ok', login: 'ada', connectedAt: '2026-11-01T09:00:00.000Z' },
  ...over,
});

const NOT_CONNECTED = { state: 'not_connected', login: null, connectedAt: null };

const repos = () => ({
  enabled: true,
  revision: 'rev-3',
  canAdd: true,
  host: 'github.com',
  statusKnown: true,
  githubApp: true,
  roles: [{ name: 'member' }],
  repos: [],
});

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const serve = (connection: unknown) =>
  mockGet.mockImplementation((path: string) =>
    Promise.resolve(path.endsWith('/github') ? connection : repos()),
  );

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const area = (connection: unknown, entry = '/?area=repositories') => {
  serve(connection);
  return render(
    <QueryClientProvider client={client()}>
      <MemoryRouter initialEntries={[entry]}>
        <Where />
        <Repositories {...({} as AreaProps)} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

/** A person's own GitHub link, as their Connections page draws it (the administrator's area does not, LOR-953). */
const yours = (connection: Record<string, unknown>) =>
  render(
    <QueryClientProvider client={client()}>
      <YourGithub answer={connection as GithubAnswer} returnTo="connections" />
    </QueryClientProvider>,
  );

const refuse = (status: number, body: Record<string, unknown>) =>
  Promise.reject({ response: { status, data: body } });

/** What the page submitted: jsdom has no navigation, so the form's `submit` is the thing to watch. */
let submitted: Array<{ action: string; method: string; fields: Record<string, string> }> = [];
let submit: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  location = '';
  submitted = [];
  submit = jest.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function submitStub(
    this: HTMLFormElement,
  ) {
    submitted.push({
      action: this.getAttribute('action') ?? '',
      method: (this.getAttribute('method') ?? '').toLowerCase(),
      fields: Object.fromEntries(new FormData(this).entries()) as Record<string, string>,
    });
  });
});
afterEach(() => submit.mockRestore());

describe('the GitHub app: none yet', () => {
  it('lets an administrator create it with a form post of the manifest to GitHub, and says nothing of the state or binding', async () => {
    const manifest = { name: 'Acme Assistant', url: 'https://assistant.example.test' };
    mockPost.mockResolvedValue({
      action: 'https://github.com/settings/apps/new?state=abc123',
      manifest,
    });
    area(github({ app: null }));
    expect(await screen.findByText('No GitHub app yet')).toBeTruthy();
    const block = within(screen.getByTestId('github-app'));
    expect(block.getByText(/Create it once, on github.com/)).toBeTruthy();
    fireEvent.click(block.getByRole('button', { name: 'Create the GitHub app' }));
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][0]).toBe('/api/tenant/github/app/start');
    expect(mockPost.mock.calls[0][1]).toEqual({});
    expect(submitted[0]).toEqual({
      action: 'https://github.com/settings/apps/new?state=abc123',
      method: 'post',
      fields: { manifest: JSON.stringify(manifest) },
    });
    // Held until the browser has left: a second click is not a second manifest.
    expect(block.getByRole('button', { name: 'Sending you to GitHub...' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
  });

  it('sends the organisation typed, trimmed, and nothing when it is empty', async () => {
    mockPost.mockResolvedValue({
      action: 'https://github.com/organizations/acme-org/settings/apps/new?state=abc123',
      manifest: { name: 'x' },
    });
    area(github({ app: null }));
    const field = (await screen.findByLabelText('Organisation (optional)')) as HTMLInputElement;
    expect(field.type).toBe('text');
    fireEvent.change(field, { target: { value: '  acme-org ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create the GitHub app' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0][1]).toEqual({ org: 'acme-org' });
  });

  it("shows the service's refusal in words and submits nothing", async () => {
    mockPost.mockImplementation(() =>
      refuse(422, {
        ok: false,
        code: 'invalid',
        message: 'That is not the name of an organisation on GitHub.',
      }),
    );
    area(github({ app: null }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create the GitHub app' }));
    expect(
      await screen.findByText('That is not the name of an organisation on GitHub.'),
    ).toBeTruthy();
    expect(submitted).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Create the GitHub app' })).toBeEnabled();
  });

  it('does not post the manifest anywhere but an https address', async () => {
    mockPost.mockResolvedValue({ action: 'http://github.example.test/apps/new', manifest: {} });
    area(github({ app: null }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create the GitHub app' }));
    await screen.findByText('That did not work.');
    expect(submitted).toHaveLength(0);
  });

  it('tells a person who may not create it that an administrator has to, with no form', async () => {
    area(github({ app: null, canManageApp: false }));
    expect(await screen.findByText('No GitHub app yet')).toBeTruthy();
    expect(screen.getByText(/An administrator has to create the GitHub app first/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create the GitHub app' })).toBeNull();
    expect(screen.queryByLabelText('Organisation (optional)')).toBeNull();
  });
});

describe('the GitHub app: created', () => {
  it('says it works, links to it, names its owner, and lists where it is installed with a Manage link each', async () => {
    area(github());
    await screen.findByText('The app answers');
    const block = within(screen.getByTestId('github-app'));
    const link = block.getByRole('link', { name: /Acme Assistant/ });
    expect(link.getAttribute('href')).toBe('https://github.com/apps/acme-assistant');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(block.getByText(/Owned by acme-org/)).toBeTruthy();

    const org = within(screen.getByTestId('install-acme-org'));
    expect(org.getByText('Organisation')).toBeTruthy();
    expect(org.getByText('All repositories')).toBeTruthy();
    expect(org.getByRole('link', { name: 'Manage acme-org on GitHub' }).getAttribute('href')).toBe(
      'https://github.com/organizations/acme-org/settings/installations/11',
    );
    const user = within(screen.getByTestId('install-ada'));
    expect(user.getByText('User')).toBeTruthy();
    expect(user.getByText('Only selected repositories')).toBeTruthy();
    expect(user.getByRole('link', { name: 'Manage ada on GitHub' })).toBeTruthy();
  });

  it('links to install it on another account and says an organisation owner has to approve it there', async () => {
    area(github());
    const link = await screen.findByRole('link', { name: /Install it on another account/ });
    expect(link.getAttribute('href')).toBe(
      'https://github.com/apps/acme-assistant/installations/new',
    );
    expect(
      screen.getByText(/an owner of it has to approve the installation on GitHub/),
    ).toBeTruthy();
  });

  it('says it is installed nowhere, and when GitHub could not say, instead of drawing an empty table', async () => {
    const first = area(github({ app: app({ installations: [] }) }));
    expect(await screen.findByText(/The app is not installed anywhere yet/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Install it on an account/ })).toBeTruthy();
    expect(screen.queryByTestId('github-installations-grid')).toBeNull();
    first.unmount();

    area(github({ app: app({ installations: null }) }));
    expect(await screen.findByText(/GitHub did not say where the app is installed/)).toBeTruthy();
    expect(screen.queryByText(/is not installed anywhere yet/)).toBeNull();
  });

  it('words a failed check by its code, never by the English message, and offers to check again', async () => {
    area(
      github({
        app: app({
          state: 'failed',
          error: { code: 'auth', message: 'Bad credentials (401)' },
          installations: null,
        }),
      }),
    );
    await screen.findByText('The app does not answer');
    const block = within(screen.getByTestId('github-app'));
    expect(block.getByText(/GitHub did not accept the app's own key/)).toBeTruthy();
    expect(screen.queryByText(/Bad credentials/)).toBeNull();
    fireEvent.click(block.getByRole('button', { name: 'Check again' }));
    // The service forgets what it cached first, then the area reads again.
    await waitFor(() =>
      expect(mockGet.mock.calls.filter(([p]) => p.endsWith('/github'))).toHaveLength(2),
    );
    expect(mockPost.mock.calls.map(([path]) => path)).toEqual([
      '/api/tenant/settings/github/recheck',
    ]);
  });

  it('asks before removing it, says it stays on GitHub and that everyone connects again, then sends one DELETE', async () => {
    mockDelete.mockResolvedValue({ removed: true });
    area(github());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove the app' }));
    expect(mockDelete).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/it stays on GitHub, where it can be deleted/)).toBeTruthy();
    expect(within(dialog).getByText(/every person has to connect their GitHub again/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mockDelete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Remove the app' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove it' }),
    );
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete.mock.calls[0][0]).toBe('/api/tenant/settings/github/app');
    // The page asks again what is there now.
    await waitFor(() =>
      expect(mockGet.mock.calls.filter(([p]) => p.endsWith('/github')).length).toBeGreaterThan(1),
    );
  });

  it('gives a person who may not manage it the state and no way to remove it', async () => {
    area(github({ canManageApp: false }));
    await screen.findByText('The app answers');
    expect(screen.queryByRole('button', { name: 'Remove the app' })).toBeNull();
  });
});

describe('your GitHub', () => {
  it("is not in the administrator's Repositories area, connected or not: it is each person's own, on their Connections page", async () => {
    const first = area(github());
    await screen.findByText('The app answers');
    expect(screen.queryByTestId('your-github')).toBeNull();
    expect(screen.queryByText(/Connected as/)).toBeNull();
    first.unmount();

    area(github({ me: NOT_CONNECTED }));
    await screen.findByText('The app answers');
    expect(screen.queryByTestId('your-github')).toBeNull();
  });

  it('says who you are connected as and disconnects only after the confirmation, with one DELETE of your own connection', async () => {
    mockDelete.mockResolvedValue({ disconnected: true });
    yours(github());
    const mine = within(await screen.findByTestId('your-github'));
    expect(mine.getByText('Connected as @ada')).toBeTruthy();
    fireEvent.click(mine.getByRole('button', { name: 'Disconnect' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Nothing changes on GitHub itself/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mockDelete).not.toHaveBeenCalled();
    fireEvent.click(mine.getByRole('button', { name: 'Disconnect' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
    );
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete.mock.calls[0][0]).toBe('/api/tenant/settings/github/user');
  });

  it('connects through the head and goes to the address it made', async () => {
    mockPost.mockResolvedValue({ url: 'https://github.com/login/oauth/authorize?client_id=x' });
    yours(github({ me: NOT_CONNECTED }));
    const mine = within(await screen.findByTestId('your-github'));
    expect(mine.getByText('Not connected')).toBeTruthy();
    fireEvent.click(mine.getByRole('button', { name: 'Connect GitHub' }));
    await waitFor(() => expect(leaveTo).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0]).toEqual([
      '/api/tenant/github/user/start',
      { returnTo: 'connections' },
    ]);
    expect(leaveTo).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?client_id=x');
    expect(mine.getByRole('button', { name: 'Sending you to GitHub...' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
  });

  it('asks an expired connection to connect again, in words and in a button', async () => {
    yours(
      github({ me: { state: 'expired', login: 'ada', connectedAt: '2026-11-01T09:00:00.000Z' } }),
    );
    const mine = within(await screen.findByTestId('your-github'));
    expect(mine.getByText('Connection expired')).toBeTruthy();
    expect(mine.getByText(/GitHub no longer accepts your connection/)).toBeTruthy();
    expect(mine.getByRole('button', { name: 'Connect again' })).toBeTruthy();
    expect(mine.queryByRole('button', { name: 'Disconnect' })).toBeNull();
  });
});

describe('the return from GitHub', () => {
  it.each([
    ['app', /The GitHub app was created\. Install it/],
    ['connected', /Your GitHub is connected\./],
    ['installed', /Back from GitHub\. The list below shows where the app is installed/],
  ])('says %s in one line and takes it out of the address', async (kind, words) => {
    area(github(), `/?area=repositories&github=${kind}`);
    const notice = await screen.findByTestId('github-notice');
    expect(within(notice).getByText(words)).toBeTruthy();
    await waitFor(() => expect(location).toBe('/?area=repositories'));
    expect(notice.getAttribute('data-kind')).toBe(kind);
  });

  it('words an error by its reason, as an alert, and never shows a reason it does not know', async () => {
    const first = area(github(), '/?area=repositories&github=error&reason=bad_state');
    const notice = await screen.findByTestId('github-notice');
    expect(within(notice).getByRole('alert').textContent).toContain(
      'GitHub did not finish: this link has expired or was already used. Start again.',
    );
    await waitFor(() => expect(location).toBe('/?area=repositories'));
    first.unmount();

    area(github(), '/?area=repositories&github=error&reason=SELECT_*_FROM_users');
    const odd = await screen.findByTestId('github-notice');
    expect(odd.textContent).toContain('something went wrong. Try again');
    expect(odd.textContent).not.toContain('SELECT');
  });

  it('asks the service to forget its cache once on coming back from the install page, and not on the other returns', async () => {
    const first = area(github(), '/?area=repositories&github=installed');
    await screen.findByTestId('github-notice');
    await waitFor(() =>
      expect(mockGet.mock.calls.filter(([p]) => p.endsWith('/github'))).toHaveLength(1),
    );
    expect(mockPost.mock.calls.map(([path]) => path)).toEqual([
      '/api/tenant/settings/github/recheck',
    ]);
    // Nothing was read before the service had forgotten its cache.
    const firstRead = Math.min(...mockGet.mock.invocationCallOrder);
    expect(mockPost.mock.invocationCallOrder[0]).toBeLessThan(firstRead);
    first.unmount();
    mockPost.mockClear();

    area(github(), '/?area=repositories&github=connected');
    await screen.findByTestId('github-notice');
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('says nothing for an address with no return, or one that says something else', async () => {
    area(github(), '/?area=repositories&github=elsewhere');
    await screen.findByTestId('github-app');
    expect(screen.queryByTestId('github-notice')).toBeNull();
  });
});
