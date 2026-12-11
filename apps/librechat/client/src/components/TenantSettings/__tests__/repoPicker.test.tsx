import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RepoPicker } from '../repos/RepoPicker';
import type { ReachableAnswer, ReachableRepo } from '../useRepos';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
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

const repo = (fullName: string, over: Partial<ReachableRepo> = {}): ReachableRepo => ({
  name: fullName.split('/')[1],
  fullName,
  url: `https://github.com/${fullName}`,
  private: true,
  mark: 'available',
  ...over,
});

const reachable = (repositories: ReachableRepo[]): ReachableAnswer => ({
  checkedAt: '2026-11-22T10:00:00.000Z',
  repositories,
});

const LIST = reachable([
  repo('acme/gadgets'),
  repo('acme/web-app', { mark: 'added' }),
  repo('acme/widgets', { mark: 'shared' }),
  repo('open/docs', { private: false }),
]);

/** The service's two reads: the reachable list (with or without `fresh`) and the repositories answer the picker takes the hosts from. */
function serve(list: ReachableAnswer | { error: unknown }, fresh?: ReachableAnswer) {
  mockGet.mockImplementation((url: string) => {
    if (url === '/api/tenant/settings/repos') {
      return Promise.resolve({
        enabled: true,
        revision: 'rev-1',
        canAdd: true,
        host: 'github.com',
        statusKnown: true,
        githubApp: true,
        roles: [],
        repos: [],
      });
    }
    if (url === '/api/tenant/settings/github/repositories?fresh=1' && fresh) {
      return Promise.resolve(fresh);
    }
    if (url === '/api/tenant/settings/github/repositories') {
      return 'error' in list ? Promise.reject(list.error) : Promise.resolve(list);
    }
    return Promise.reject(new Error(`unexpected ${url}`));
  });
}

const onClose = jest.fn();
const onAdded = jest.fn();

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <RepoPicker open onClose={onClose} onAdded={onAdded} />
    </QueryClientProvider>,
  );
}

const refused = (status: number, data: Record<string, unknown>) => ({
  response: { status, data },
});

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  onClose.mockReset();
  onAdded.mockReset();
});

describe('RepoPicker', () => {
  it('lists what GitHub says the person can push to, marks Added and Shared, and offers nothing for them', async () => {
    serve(LIST);
    open();
    const added = await screen.findByRole('checkbox', { name: 'acme/web-app' });
    const shared = screen.getByRole('checkbox', { name: 'acme/widgets' });
    const gadgets = screen.getByRole('checkbox', { name: 'acme/gadgets' });
    expect((added as HTMLInputElement).disabled).toBe(true);
    expect((added as HTMLInputElement).checked).toBe(true);
    expect((shared as HTMLInputElement).disabled).toBe(true);
    expect((gadgets as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByText('Added')).toBeTruthy();
    expect(screen.getByText('Shared with you')).toBeTruthy();
    expect(screen.getAllByText('Private').length).toBe(3);
    expect(screen.getByText('Public')).toBeTruthy();
    expect(screen.getByText(/^Checked /)).toBeTruthy();
  });

  it('adds the ticked ones in one request, and cannot tick an Added row', async () => {
    serve(LIST);
    mockPost.mockResolvedValue({
      repos: [],
      job: { id: 'job-1', status: 'queued', restart: 'live' },
      revision: 'rev-2',
    });
    open();
    const addButton = async () => screen.findByRole('button', { name: /^Add \(/ });
    expect(((await addButton()) as HTMLButtonElement).disabled).toBe(true);
    expect((await addButton()).textContent).toBe('Add (0)');

    fireEvent.click(await screen.findByRole('checkbox', { name: 'acme/web-app' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'acme/widgets' }));
    expect((await addButton()).textContent).toBe('Add (0)');

    fireEvent.click(screen.getByRole('checkbox', { name: 'acme/gadgets' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'open/docs' }));
    expect((await addButton()).textContent).toBe('Add (2)');
    fireEvent.click(await addButton());

    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0][0]).toBe('/api/tenant/settings/repos');
    expect(mockPost.mock.calls[0][1]).toEqual({
      urls: ['https://github.com/acme/gadgets', 'https://github.com/open/docs'],
    });
    await waitFor(() =>
      expect(onAdded).toHaveBeenCalledWith({
        id: 'job-1',
        status: 'queued',
        restart: 'live',
      }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('adds a public repository typed by its address through the same request, beside the ticked ones', async () => {
    serve(LIST);
    mockPost.mockResolvedValue({ repos: [], revision: 'rev-2' });
    open();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'acme/gadgets' }));
    const field = screen.getByLabelText('Or a public repository by its address');
    fireEvent.change(field, { target: { value: 'http://github.com/acme/nope' } });
    expect(screen.getByRole('alert').textContent).toMatch(/Only https addresses/);
    expect(screen.getByRole('button', { name: 'Add (1)' })).toBeTruthy();
    fireEvent.change(field, { target: { value: 'https://github.com/someone/public-lib' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add (2)' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0][1]).toEqual({
      urls: ['https://github.com/acme/gadgets', 'https://github.com/someone/public-lib'],
    });
  });

  it('searches the list by name', async () => {
    serve(LIST);
    open();
    await screen.findByRole('checkbox', { name: 'acme/gadgets' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search repositories' }), {
      target: { value: 'WIDG' },
    });
    const list = screen.getByRole('list', { name: 'Repositories on GitHub' });
    expect(within(list).getAllByRole('checkbox').length).toBe(1);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search repositories' }), {
      target: { value: 'zzz' },
    });
    expect(screen.getByText('Nothing matches “zzz”.')).toBeTruthy();
  });

  it('asks GitHub again on Check again, and drops a tick the new list no longer offers', async () => {
    serve(LIST, reachable([repo('acme/widgets', { mark: 'added' }), repo('acme/new-one')]));
    open();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'acme/gadgets' }));
    expect(screen.getByRole('button', { name: 'Add (1)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await screen.findByRole('checkbox', { name: 'acme/new-one' });
    expect(mockGet).toHaveBeenCalledWith('/api/tenant/settings/github/repositories?fresh=1');
    expect(screen.queryByRole('checkbox', { name: 'acme/gadgets' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add (0)' })).toBeTruthy();
  });

  it('says to connect GitHub first when the person has not, and still takes a public address', async () => {
    serve({ error: refused(409, { code: 'not_connected', message: 'x' }) });
    open();
    expect(await screen.findByText(/Connect your GitHub first/)).toBeTruthy();
    expect(screen.getByLabelText('Or a public repository by its address')).toBeTruthy();
  });

  it('words a refusal by its code: a repository an administrator shares with roles the person is not in', async () => {
    serve(LIST);
    mockPost.mockRejectedValue(
      refused(409, {
        code: 'shared',
        message: 'An administrator shares this repository with some roles; ask them for access',
      }),
    );
    open();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'acme/gadgets' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add (1)' }));
    expect(
      await screen.findByText(/An administrator shares one of these with some roles/),
    ).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});
