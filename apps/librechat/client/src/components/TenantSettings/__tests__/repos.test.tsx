import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import Repositories from '../areas/Repositories';
import type { AreaProps } from '../areas/types';
import type { Repo } from '../useRepos';
import { leaveTo } from '../github/links';

const mockPeople: Record<string, { name: string | null; avatar: string | null }> = {
  'ada@example.com': { name: 'Ada Lovelace', avatar: null },
};
jest.mock('../usePeople', () => ({ usePeopleProfiles: () => mockPeople }));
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
const mockPut = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
    put: (...args: unknown[]) => mockPut(...args),
  },
}));

const ADDRESS = 'https://github.com/acme/web-app';

const access = (over: Partial<Repo['use']> = {}): Repo['use'] => ({
  allowed: true,
  code: 'ok',
  message: '',
  ...over,
});

const repo = (over: Partial<Repo>): Repo => ({
  name: 'web-app',
  url: ADDRESS,
  state: 'ready',
  fetchedAt: '2026-10-30T09:00:00.000Z',
  installed: true,
  use: access(),
  setup: { command: 'npm ci', source: 'lockfile' },
  roles: null,
  ...over,
});

const answer = (over: Record<string, unknown> = {}, repos: Repo[] = [repo({})]) => ({
  enabled: true,
  revision: 'rev-3',
  canAdd: true,
  host: 'github.com',
  statusKnown: true,
  githubApp: true,
  roles: [{ name: 'member' }, { name: 'reviewer' }, { name: 'support' }],
  repos,
  ...over,
});

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const setup = (entry = '/?area=repositories') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Where />
        <Repositories {...({} as AreaProps)} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

const github = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  host: 'github.com',
  hosts: ['github.com'],
  canManageApp: true,
  canConnect: true,
  app: {
    state: 'ok',
    name: 'Acme Assistant',
    slug: 'acme-assistant',
    htmlUrl: 'https://github.com/apps/acme-assistant',
    installUrl: 'https://github.com/apps/acme-assistant/installations/new',
    ownerLogin: 'acme',
    createdAt: '2026-10-30T09:00:00.000Z',
    installations: [],
  },
  me: { state: 'ok', login: 'ada', connectedAt: '2026-11-01T09:00:00.000Z' },
  ...over,
});

const serve = (body: unknown, connection: unknown = github()) =>
  mockGet.mockImplementation((path: string) => {
    if (path.includes('/jobs/')) {
      return Promise.resolve({ id: 'j1', status: 'running', message: '', restart: 'service' });
    }
    return Promise.resolve(path.endsWith('/github') ? connection : body);
  });

const refuse = (status: number, body: Record<string, unknown>) =>
  Promise.reject({ response: { status, data: body } });

beforeEach(() => {
  jest.clearAllMocks();
  location = '';
});

describe('the list', () => {
  it('draws each state in words, with the sentence for a failed repository chosen by its code', async () => {
    serve(
      answer({}, [
        repo({ name: 'a-wait', state: 'pending', fetchedAt: null }),
        repo({ name: 'b-clone', state: 'cloning', fetchedAt: null }),
        repo({ name: 'c-ready', state: 'ready' }),
        repo({
          name: 'd-fail',
          state: 'failed',
          fetchedAt: null,
          error: { code: 'not_found', message: 'fatal: repository not found' },
        }),
        repo({ name: 'e-gone', state: 'removing', error: { code: 'busy', message: 'busy' } }),
        repo({
          name: 'f-stale',
          state: 'ready',
          error: { code: 'network', message: 'could not resolve host' },
        }),
      ]),
    );
    setup();
    const row = async (name: string) => within(await screen.findByTestId(`repo-${name}`));
    expect((await row('a-wait')).getByText('Waiting')).toBeTruthy();
    expect((await row('a-wait')).getByText('Not fetched yet')).toBeTruthy();
    expect((await row('b-clone')).getByText('Cloning')).toBeTruthy();
    expect((await row('c-ready')).getByText('Ready')).toBeTruthy();
    const failed = await row('d-fail');
    expect(failed.getByText('Failed')).toBeTruthy();
    expect(failed.getByText('The repository was not found at that address.')).toBeTruthy();
    // The server's English message is for a log, never for the page.
    expect(screen.queryByText(/fatal: repository not found/)).toBeNull();
    expect((await row('e-gone')).getByText('Removing')).toBeTruthy();
    expect((await row('e-gone')).getByText(/A coding agent is still working in it/)).toBeTruthy();
    // A Ready repository whose last update failed says so quietly, and is still Ready.
    const stale = await row('f-stale');
    expect(stale.getByText('Ready')).toBeTruthy();
    expect(stale.getByText(/The last update failed\. The host could not be reached/)).toBeTruthy();
  });

  it('draws unknown as neutral when the installation could not be asked, with Try again, never as a failure', async () => {
    serve(
      answer({ statusKnown: false }, [
        repo({ name: 'g-unknown', state: 'unknown', fetchedAt: null }),
      ]),
    );
    setup();
    const row = within(await screen.findByTestId('repo-g-unknown'));
    expect(row.getByText('Not known right now')).toBeTruthy();
    expect(row.queryByText('Failed')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(row.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(mockGet.mock.calls.filter(([p]) => p.endsWith('/repos'))).toHaveLength(2),
    );
  });

  it('offers Add in the empty state, and says why it is off when the person may not add', async () => {
    serve(answer({}, []));
    const { unmount } = setup();
    expect(await screen.findByText('No repositories yet')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Add a repository' })[0]).toBeEnabled();
    unmount();

    serve(answer({ canAdd: false }, []));
    setup();
    await screen.findByText('You cannot add repositories. Ask an administrator.');
    expect(screen.getByRole('button', { name: 'Add a repository' })).toBeDisabled();
  });

  it('shows the reason when repositories are off, with no Add', async () => {
    serve({ enabled: false, reason: 'Dispatch is not switched on here.', repos: [] });
    setup();
    expect(await screen.findByText('Dispatch is not switched on here.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add a repository' })).toBeNull();
  });
});

describe('what the app and the signed-in person can do on each repository', () => {
  it('says in words whether the app is installed on it and what you can do, with the wording of the reason from its code for a refusal', async () => {
    serve(
      answer({}, [
        repo({ name: 'a-ok' }),
        repo({
          name: 'b-not-installed',
          url: 'https://github.com/acme/b-not-installed',
          installed: false,
          use: access({
            allowed: false,
            code: 'not_installed',
            message: 'Service English that is never drawn.',
          }),
        }),
        repo({
          name: 'c-no-push',
          url: 'https://github.com/acme/c-no-push',
          use: access({
            allowed: false,
            code: 'no_push',
            message: 'No push, in English.',
          }),
        }),
        repo({
          name: 'd-unknown',
          installed: null,
          use: access({
            allowed: false,
            code: 'unreachable',
            message: 'GitHub could not be asked just now.',
          }),
        }),
      ]),
    );
    setup();
    const a = within(await screen.findByTestId('repo-a-ok'));
    expect(a.getByText('Installed')).toBeTruthy();
    expect(a.getByText('You can use it')).toBeTruthy();
    const b = within(screen.getByTestId('repo-b-not-installed'));
    expect(b.getByText('Not installed')).toBeTruthy();
    expect(b.getByText('You cannot use it')).toBeTruthy();
    // Worded from the code, the repository and the app's install link, never the service's English message.
    expect(
      await b.findByText(
        'The GitHub app is not installed on acme/b-not-installed. Ask an owner of acme to install it (https://github.com/apps/acme-assistant/installations/new), then ask again.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('Service English that is never drawn.')).toBeNull();
    const c = within(screen.getByTestId('repo-c-no-push'));
    expect(
      c.getByText(
        'Your GitHub account cannot push to acme/c-no-push. Ask an owner of the repository for write access, then ask again.',
      ),
    ).toBeTruthy();
    // A reason that is no fault of the person's is not drawn as a refusal of theirs.
    const d = within(screen.getByTestId('repo-d-unknown'));
    expect(d.getByText('Not known')).toBeTruthy();
    expect(d.getByText('Could not be checked')).toBeTruthy();
    expect(d.queryByText('You cannot use it')).toBeNull();
    // None of these is something connecting would change.
    expect(screen.queryByRole('button', { name: /Connect GitHub to use/ })).toBeNull();
  });

  it('offers to connect on a repository only when connecting is the reason, and goes to the address the head made', async () => {
    serve(
      answer({}, [
        repo({
          name: 'a-none',
          use: access({
            allowed: false,
            code: 'not_connected',
            message: 'Connect your GitHub to use acme/a-none.',
          }),
        }),
        repo({
          name: 'b-expired',
          use: access({
            allowed: false,
            code: 'expired',
            message: 'Your GitHub connection expired. Connect it again.',
          }),
        }),
        repo({ name: 'c-ok' }),
      ]),
      github({ me: { state: 'not_connected', login: null, connectedAt: null } }),
    );
    mockPost.mockResolvedValue({ url: 'https://github.com/login/oauth/authorize?client_id=x' });
    setup();
    await screen.findByTestId('repo-a-none');
    expect(screen.getAllByRole('button', { name: /Connect GitHub to use/ })).toHaveLength(2);
    expect(
      within(screen.getByTestId('repo-c-ok')).queryByRole('button', { name: /Connect GitHub/ }),
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub to use b-expired' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0][0]).toBe('/api/tenant/github/user/start');
    expect(mockPost.mock.calls[0][1]).toEqual({ returnTo: 'settings' });
    await waitFor(() =>
      expect(leaveTo).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?client_id=x'),
    );
  });

  it('does not leave for an address that is not https, and says so', async () => {
    serve(
      answer({}, [
        repo({
          name: 'a-none',
          use: access({ allowed: false, code: 'not_connected', message: 'Connect your GitHub.' }),
        }),
      ]),
      github({ me: { state: 'not_connected', login: null, connectedAt: null } }),
    );
    mockPost.mockResolvedValue({ url: 'javascript:alert(1)' });
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect GitHub to use a-none' }));
    await screen.findByText('That did not work.');
    expect(leaveTo).not.toHaveBeenCalled();
  });

  it('says there is no app yet in the app column of every row', async () => {
    serve(
      answer({ githubApp: false }, [
        repo({
          installed: false,
          use: access({
            allowed: false,
            code: 'no_app',
            message: 'No app, in English.',
          }),
        }),
      ]),
      github({ app: null }),
    );
    setup();
    const row = within(await screen.findByTestId('repo-web-app'));
    expect(row.getByText('No app yet')).toBeTruthy();
    expect(
      row.getByText(
        "An administrator has not created this installation's GitHub app yet. Ask them to create it in Settings, Connections, Repositories, then ask again.",
      ),
    ).toBeTruthy();
  });
});

describe('adding a repository', () => {
  const start = async (entry = '/?area=repositories&add=1&step=address', over = {}) => {
    serve(answer(over, []));
    setup(entry);
    await screen.findByRole('button', { name: 'Cancel' });
    return screen.queryByLabelText('Repository address') as HTMLElement;
  };
  const type = (field: HTMLElement, value: string) =>
    fireEvent.change(field, { target: { value } });

  it('refuses a bad address before any request, with the first rule it breaks, and does not let Next through', async () => {
    const field = await start();
    type(field, 'http://github.com/acme/web-app');
    expect(await screen.findByText('Only https addresses are cloned.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    type(field, 'https://gitlab.com/acme/web-app');
    expect(await screen.findByText('Only repositories on github.com are cloned.')).toBeTruthy();
    type(field, 'https://github.com/acme');
    expect(await screen.findByText(/Write the address of the repository itself/)).toBeTruthy();
    expect(mockPost).not.toHaveBeenCalled();
    type(field, `${ADDRESS}.git`);
    expect(await screen.findByText('It will be cloned as web-app')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  });

  it('resumes from the address bar: a reload on a later step with a good address keeps it', async () => {
    await start(`/?area=repositories&add=1&step=offer&repo=${encodeURIComponent(ADDRESS)}`);
    expect(await screen.findByText('Step 2 of 3: Who may use it')).toBeTruthy();
  });

  it('has no key and no private choice: who may use it is the one question, and the app is what reads it', async () => {
    await start(`/?area=repositories&add=1&step=offer&repo=${encodeURIComponent(ADDRESS)}`);
    expect(await screen.findByText(/Who may give this repository to a coding agent/)).toBeTruthy();
    expect(screen.queryByLabelText(/key/i)).toBeNull();
    expect(screen.queryByRole('radio', { name: 'It is private' })).toBeNull();
    expect(screen.getByText(/where the GitHub app is installed on it/)).toBeTruthy();
  });

  it('says there is no app when there is none, on the step and in the summary', async () => {
    await start(`/?area=repositories&add=1&step=offer&repo=${encodeURIComponent(ADDRESS)}`, {
      githubApp: false,
    });
    expect(await screen.findByText(/There is no GitHub app yet, so no coding agent/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText(/There is no GitHub app yet: no coding agent/)).toBeTruthy();
  });

  it('sends the address, the chosen roles only when not everyone, the revision and that it is shared, and nothing else', async () => {
    mockPost.mockResolvedValue({
      repo: { name: 'web-app', url: ADDRESS },
      job: { id: 'job-3333333', status: 'queued', restart: 'none' },
      revision: 'rev-5',
    });
    const field = await start();
    type(field, ADDRESS);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'support' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('It is offered to these roles: member, reviewer.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0][0]).toBe('/api/tenant/settings/repos');
    expect(mockPost.mock.calls[0][1]).toEqual({
      url: ADDRESS,
      roles: ['member', 'reviewer'],
      expectedRevision: 'rev-3',
      shared: true,
    });
    expect(await screen.findByTestId('settings-job')).toBeTruthy();
    expect(location).toBe('/?area=repositories');
  });

  it('offers it to everyone by sending no roles at all', async () => {
    mockPost.mockResolvedValue({
      repo: { name: 'web-app', url: ADDRESS },
      job: { id: 'job-1234567', status: 'queued', restart: 'none' },
      revision: 'rev-4',
    });
    const field = await start();
    type(field, ADDRESS);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0][1]).toEqual({
      url: ADDRESS,
      expectedRevision: 'rev-3',
      shared: true,
    });
  });

  it('shows the server message for a refusal and keeps the typed address', async () => {
    mockPost.mockImplementation(() =>
      refuse(422, {
        ok: false,
        code: 'invalid',
        message: 'That repository is already added.',
        problems: [{ path: 'url', message: 'web-app is taken' }],
      }),
    );
    const field = await start();
    type(field, ADDRESS);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add it' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('That repository is already added. - web-app is taken');
    // The page went back to the address, which is still typed; the refusal is a cross line under the checklist.
    expect((await screen.findByLabelText('Repository address')) as HTMLInputElement).toHaveValue(
      ADDRESS,
    );
    expect(screen.getAllByText(/That repository is already added/).length).toBeGreaterThan(0);
  });
});

/** A row's three-dot menu: opened from the keyboard, then an item chosen by its name. */
const openRowMenu = (name: string) =>
  fireEvent.keyDown(screen.getByTestId(`repo-menu-${name}`), { key: 'Enter' });
const chooseRemove = (name: string) => {
  openRowMenu(name);
  fireEvent.click(screen.getByRole('menuitem', { name: `Remove ${name}` }));
};

describe('removing a repository', () => {
  it('asks once, then sends one DELETE for that repository', async () => {
    serve(answer({}, [repo({ name: 'web-app.v2' })]));
    mockDelete.mockResolvedValue({
      removed: 'web-app.v2',
      job: { id: 'job-7654321', status: 'queued', restart: 'none' },
    });
    setup();
    await screen.findByTestId('repo-web-app.v2');
    chooseRemove('web-app.v2');
    expect(mockDelete).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/The folder of web-app.v2 is deleted/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove it' }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete.mock.calls[0][0]).toBe('/api/tenant/settings/repos/web-app.v2');
    expect(await screen.findByTestId('settings-job')).toBeTruthy();
  });

  it('sends nothing when the person cancels', async () => {
    serve(answer({}, [repo({})]));
    setup();
    await screen.findByTestId('repo-web-app');
    chooseRemove('web-app');
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mockDelete).not.toHaveBeenCalled();
  });
});

describe('who is offered a repository', () => {
  it('draws the setup command and who it is offered to', async () => {
    serve(
      answer({}, [
        repo({
          name: 'a-conn',
          setup: { command: 'pnpm install', source: 'settings' },
          roles: ['reviewer', 'support'],
        }),
        repo({ name: 'b-ro', setup: { command: null, source: 'none' } }),
        repo({ name: 'c-new', state: 'cloning', fetchedAt: null, setup: null }),
      ]),
    );
    setup();
    const a = within(await screen.findByTestId('repo-a-conn'));
    expect(a.getByText('pnpm install').tagName).toBe('CODE');
    expect(a.getByText('(from settings)')).toBeTruthy();
    expect(a.getByText('reviewer, support')).toBeTruthy();
    const b = within(screen.getByTestId('repo-b-ro'));
    expect(b.getByText('No setup command')).toBeTruthy();
    expect(b.getByText('Everyone')).toBeTruthy();
    expect(within(screen.getByTestId('repo-c-new')).getByText(/read after cloning/)).toBeTruthy();
  });

  it('changes who is offered it in place with one PUT, and every role selected is null', async () => {
    serve(answer({}, [repo({ name: 'a-conn', roles: ['reviewer'] })]));
    mockPut.mockResolvedValue({
      repo: { name: 'a-conn', roles: null },
      job: { id: 'job-6666666', status: 'queued', restart: 'none' },
      revision: 'rev-11',
    });
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Change who is offered a-conn' }));
    const reviewer = (await screen.findByRole('checkbox', {
      name: 'reviewer',
    })) as HTMLInputElement;
    expect(reviewer.checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'support' }) as HTMLInputElement).checked).toBe(
      false,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: 'member' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'support' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0][0]).toBe('/api/tenant/settings/repos/a-conn');
    expect(mockPut.mock.calls[0][1]).toEqual({ roles: null });
    expect(await screen.findByTestId('settings-job')).toBeTruthy();
  });

  it('does not let a repository be offered to no role', async () => {
    serve(answer({}, [repo({ name: 'a-conn', roles: ['reviewer'] })]));
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Change who is offered a-conn' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'reviewer' }));
    expect(screen.getByText('Choose at least one role.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('hides the change for a person who may not add', async () => {
    serve(answer({ canAdd: false }, [repo({})]));
    setup();
    await screen.findByTestId('repo-web-app');
    expect(screen.queryByRole('button', { name: /Change who is offered/ })).toBeNull();
  });
});

describe('Remove without the capability the server checks', () => {
  it('is disabled with the reason for a person who may not write settings', async () => {
    serve(answer({ canAdd: false }, [repo({})]));
    setup();
    await screen.findByTestId('repo-web-app');
    openRowMenu('web-app');
    expect(screen.getByRole('menuitem', { name: 'Remove web-app' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByText('You cannot remove repositories. Ask an administrator.')).toBeTruthy();
  });
});

describe('the owner of each repository (LOR-943)', () => {
  const personal = (name: string, owners: string[]) =>
    repo({ name, url: `https://github.com/acme/${name}`, owners, mine: false, roles: null });
  const others = (name: string, owners: string[]) => ({ name, owners, personal: true as const });

  it('shows a person’s repository by its name and owner only, read only, with the installation’s own beside it', async () => {
    serve(
      answer({}, [
        repo({ name: 'shared-app', roles: ['reviewer'] }),
        others('ada-notes', ['ada@example.com']) as never,
      ]),
    );
    setup();
    const mine = within(await screen.findByTestId('repo-ada-notes'));
    expect(mine.getByText('Ada Lovelace')).toBeTruthy();
    expect(mine.getByText('ada@example.com')).toBeTruthy();
    expect(mine.getByText('A personal repository: only its owners see more of it.')).toBeTruthy();
    // No address, state, access, or any action on it.
    expect(mine.queryByText(/github\.com/)).toBeNull();
    expect(mine.queryByRole('button')).toBeNull();
    const shared = within(screen.getByTestId('repo-shared-app'));
    expect(shared.getByText('The installation')).toBeTruthy();
    expect(shared.getByText('reviewer')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Owner' })).toBeTruthy();
  });

  it('lets the administrator remove their own personal repository, and change nothing about who is offered it', async () => {
    serve(answer({ canAdd: false }, [personal('my-notes', ['admin@example.com'])]));
    setup();
    const row = within(await screen.findByTestId('repo-my-notes'));
    expect(row.getByText('Its owners only')).toBeTruthy();
    expect(row.getByText(/\(you\)/)).toBeTruthy();
    expect(row.queryByRole('button', { name: /Change who is offered/ })).toBeNull();
    openRowMenu('my-notes');
    expect(screen.getByRole('menuitem', { name: 'Remove my-notes' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('filters by person when more than one has repositories, and counts each person’s', async () => {
    serve(
      answer({}, [
        repo({ name: 'shared-app' }),
        personal('ada-one', ['ada@example.com']),
        personal('ada-two', ['ada@example.com']),
        others('grace-one', ['grace@example.com']) as never,
      ]),
    );
    setup();
    await screen.findByTestId('repo-shared-app');
    expect(screen.getByRole('radio', { name: 'All 4' })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Ada Lovelace 2' }));
    expect(screen.getByTestId('repo-ada-one')).toBeTruthy();
    expect(screen.getByTestId('repo-ada-two')).toBeTruthy();
    expect(screen.queryByTestId('repo-shared-app')).toBeNull();
    expect(screen.queryByTestId('repo-grace-one')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'All 4' }));
    expect(screen.getByTestId('repo-shared-app')).toBeTruthy();
  });

  it('has no filter when one person or nobody owns a repository', async () => {
    serve(answer({}, [repo({ name: 'shared-app' }), personal('ada-one', ['ada@example.com'])]));
    setup();
    await screen.findByTestId('repo-shared-app');
    expect(screen.queryByRole('radiogroup', { name: 'Show the repositories of' })).toBeNull();
  });
});
