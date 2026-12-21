import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AddPersonDialog } from '../people/AddPersonDialog';
import { LinkDialog } from '../people/LinkDialog';
import { EMPTY_STAGED } from '../ops';
import { RoleCard } from '../people/RoleCard';
import { linkProblemKey, rowAction } from '../people/invites';
import type { InviteState } from '../people/invites';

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
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
// The role card's pickers draw logos; none are fetched here.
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
}));

// Built at run time, so nothing in the file looks like a credential.
const LINK = `https://vera.example.test/invite#${'t'.repeat(43)}`;
const state = (over: Partial<InviteState> = {}): InviteState => ({
  pending: [],
  accounts: [],
  lifetimeHours: { invite: 168, reset: 24 },
  passwords: true,
  joinPolicy: null,
  ...over,
});

const wrap = (ui: React.ReactElement) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
});

describe('what a person row offers', () => {
  it('is an invite for someone with no account, a reset for someone with one, and under company sign-in only the wait for a first sign-in', () => {
    expect(rowAction('sam@example.com', undefined)).toBeNull();
    expect(rowAction('sam@example.com', state())).toEqual({ kind: 'invite', pending: null });
    expect(rowAction('Sam@Example.com', state({ accounts: ['sam@example.com'] }))).toMatchObject({
      kind: 'reset',
    });
    expect(
      rowAction('sam@example.com', state({ accounts: ['sam@example.com'], passwords: false })),
    ).toBeNull();
    expect(rowAction('sam@example.com', state({ passwords: false }))).toEqual({
      kind: 'waiting',
      pending: null,
    });
  });

  it('shows the link already made for the kind the row offers, and not another kind', () => {
    const pending = [
      {
        email: 'sam@example.com',
        kind: 'reset' as const,
        role: null,
        expiresAt: '2026-11-03T10:00:00Z',
      },
      {
        email: 'sam@example.com',
        kind: 'invite' as const,
        role: 'Support',
        expiresAt: '2026-11-08T10:00:00Z',
      },
    ];
    expect(rowAction('sam@example.com', state({ pending }))?.pending?.kind).toBe('invite');
    expect(
      rowAction('sam@example.com', state({ pending, accounts: ['sam@example.com'] }))?.pending
        ?.kind,
    ).toBe('reset');
  });

  it('words what the head refused with, and any other failure in general words', () => {
    const refused = (code: string) => ({ response: { data: { code } } });
    expect(linkProblemKey(refused('beyond'))).toBe('com_tenant_settings_people_link_error_beyond');
    expect(linkProblemKey(refused('owner'))).toBe('com_tenant_settings_people_link_error_owner');
    expect(linkProblemKey(refused('something-new'))).toBe(
      'com_tenant_settings_people_link_error_failed',
    );
    expect(linkProblemKey(new Error('network'))).toBe(
      'com_tenant_settings_people_link_error_failed',
    );
  });
});

describe('a person row in a role', () => {
  const config = {
    roles: [{ name: 'Support', members: ['new@example.com', 'old@example.com'] }],
    voices: [],
    servers: [],
  };
  const card = (onLink = jest.fn()) =>
    wrap(
      <RoleCard
        index={0}
        config={config}
        staged={EMPTY_STAGED}
        canManage
        options={{ voices: [], connectors: [] }}
        personal={false}
        onChange={jest.fn()}
        onAddPerson={jest.fn()}
        onLink={onLink}
        onEndAccess={jest.fn()}
        onChangeAddress={jest.fn()}
        language="en"
        invites={state({ accounts: ['old@example.com'] })}
      />,
    );

  it('offers the first link to the person with no account and a reset to the one who has one', () => {
    const onLink = jest.fn();
    render(card(onLink));
    expect(screen.getByText('No account yet')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'Make an invite link for new@example.com' }),
    );
    expect(onLink).toHaveBeenCalledWith('new@example.com', 'invite', 'Support');
    fireEvent.click(
      screen.getByRole('button', { name: 'Make a password reset link for old@example.com' }),
    );
    expect(onLink).toHaveBeenLastCalledWith('old@example.com', 'reset', 'Support');
  });
});

describe('a person row under company sign-in', () => {
  const config = {
    roles: [{ name: 'Support', members: ['new@example.com', 'old@example.com'] }],
    voices: [],
    servers: [],
  };

  it('says the listed person with no account is waiting for their first sign-in, with no link to make, and says nothing of the one who has signed in', () => {
    render(
      wrap(
        <RoleCard
          index={0}
          config={config}
          staged={EMPTY_STAGED}
          canManage
          options={{ voices: [], connectors: [] }}
          personal={false}
          onChange={jest.fn()}
          onAddPerson={jest.fn()}
          onLink={jest.fn()}
          onEndAccess={jest.fn()}
          onChangeAddress={jest.fn()}
          language="en"
          invites={state({
            passwords: false,
            joinPolicy: 'roster',
            accounts: ['old@example.com'],
          })}
        />,
      ),
    );
    expect(screen.getAllByText('Waiting for first sign-in')).toHaveLength(1);
    expect(screen.queryByText('No account yet')).toBeNull();
    expect(screen.queryByRole('button', { name: /invite link/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /reset link/i })).toBeNull();
  });
});

describe('making a link for a person already listed', () => {
  const open = (kind: 'invite' | 'reset', onClose = jest.fn()) =>
    wrap(
      <LinkDialog
        open
        onClose={onClose}
        email="sam@example.com"
        kind={kind}
        roleName="Support"
        state={state()}
        language="en"
      />,
    );

  it('asks first, then shows the link once in a field to copy', async () => {
    mockPost.mockResolvedValue({
      link: LINK,
      kind: 'invite',
      email: 'sam@example.com',
      role: 'Support',
      expiresAt: '2026-11-08T10:00:00Z',
    });
    render(open('invite'));
    expect(screen.queryByDisplayValue(LINK)).toBeNull();
    expect(screen.getByText(/They open it, choose a password and arrive as Support/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Make the link' }));
    expect(await screen.findByDisplayValue(LINK)).toBeTruthy();
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/invites', {
      email: 'sam@example.com',
      kind: 'invite',
    });
    expect(screen.getByText(/only time the link is shown/)).toBeTruthy();
  });

  it('says why in words when the head refuses, and shows no link', async () => {
    mockPost.mockRejectedValue({ response: { status: 403, data: { code: 'beyond' } } });
    render(open('reset'));
    fireEvent.click(screen.getByRole('button', { name: 'Make the link' }));
    expect(await screen.findByText(/only an administrator can make their link/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('adding a person ends on their link, made only once the change is applied', () => {
  const config = { roles: [{ name: 'Support', members: [] }], voices: [], servers: [] };

  it('does not ask for the link while the change is still being applied, then asks once and shows it', async () => {
    let polls = 0;
    mockGet.mockImplementation(async (url: string) => {
      if (url.endsWith('/jobs/job-1')) {
        polls += 1;
        return {
          id: 'job-1',
          status: polls < 2 ? 'running' : 'done',
          restart: 'sync',
          message: '',
        };
      }
      return {};
    });
    mockPost.mockImplementation(async (url: string) => {
      if (url.endsWith('/changes'))
        return {
          unchanged: false,
          revision: 'r2',
          job: { id: 'job-1', status: 'running', message: '' },
        };
      return {
        link: LINK,
        kind: 'invite',
        email: 'new@example.com',
        role: 'Support',
        expiresAt: '2026-11-08T10:00:00Z',
      };
    });
    const onJob = jest.fn();
    render(
      wrap(
        <AddPersonDialog
          open
          onClose={jest.fn()}
          config={config}
          revision="r1"
          initialRole={0}
          onJob={onJob}
          onAddRole={jest.fn()}
          invites={state()}
          language="en"
        />,
      ),
    );

    fireEvent.change(screen.getByLabelText('Email address'), {
      target: { value: 'New@Example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add and make a link' }));

    await waitFor(() => expect(onJob).toHaveBeenCalledWith('job-1'));
    expect(mockPost.mock.calls.filter(([url]) => String(url).endsWith('/invites'))).toHaveLength(0);

    expect(await screen.findByDisplayValue(LINK, {}, { timeout: 6000 })).toBeTruthy();
    expect(mockPost.mock.calls.filter(([url]) => String(url).endsWith('/invites'))).toEqual([
      ['/api/tenant/invites', { email: 'new@example.com', kind: 'invite' }],
    ]);
  });

  it('follows the retry of a change that failed: the link comes when the new job is done', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url.endsWith('/jobs/job-1'))
        return { id: 'job-1', status: 'failed', restart: 'render', message: '' };
      if (url.endsWith('/jobs/job-2'))
        return { id: 'job-2', status: 'done', restart: 'render', message: '' };
      return {};
    });
    mockPost.mockImplementation(async (url: string) => {
      if (url.endsWith('/changes'))
        return {
          unchanged: false,
          revision: 'r2',
          job: { id: 'job-1', status: 'running', message: '' },
        };
      if (url.endsWith('/jobs/job-1/retry'))
        return { job: { id: 'job-2', status: 'running', message: '' } };
      return {
        link: LINK,
        kind: 'invite',
        email: 'new@example.com',
        role: 'Support',
        expiresAt: '2026-11-08T10:00:00Z',
      };
    });
    render(
      wrap(
        <AddPersonDialog
          open
          onClose={jest.fn()}
          config={config}
          revision="r1"
          initialRole={0}
          onJob={jest.fn()}
          onAddRole={jest.fn()}
          invites={state()}
          language="en"
        />,
      ),
    );
    fireEvent.change(screen.getByLabelText('Email address'), {
      target: { value: 'new@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add and make a link' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByDisplayValue(LINK, {}, { timeout: 6000 })).toBeTruthy();
  });
});

describe('adding a person under company sign-in', () => {
  const config = { roles: [{ name: 'Support', members: [] }], voices: [], servers: [] };

  it('saves them, makes the invite that lifts an ended person once applied, shows no link and ends on the wait for their first sign-in', async () => {
    mockGet.mockImplementation(async (url: string) =>
      url.endsWith('/jobs/job-9')
        ? { id: 'job-9', status: 'done', restart: 'sync', message: '' }
        : {},
    );
    mockPost.mockImplementation(async (url: string) =>
      url.endsWith('/changes')
        ? { unchanged: false, revision: 'r2', job: { id: 'job-9', status: 'done', message: '' } }
        : {},
    );
    render(
      wrap(
        <AddPersonDialog
          open
          onClose={jest.fn()}
          config={config}
          revision="r1"
          initialRole={0}
          onJob={jest.fn()}
          onAddRole={jest.fn()}
          invites={state({ passwords: false, joinPolicy: 'roster' })}
          language="en"
        />,
      ),
    );

    fireEvent.change(screen.getByLabelText('Email address'), {
      target: { value: 'New@Example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.queryByText(/one-time link/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add person' }));

    expect(await screen.findByText(/Waiting for first sign-in/)).toBeTruthy();
    expect(screen.getByText(/Their first sign-in/)).toBeTruthy();
    await waitFor(() =>
      expect(mockPost.mock.calls.filter(([url]) => String(url).endsWith('/invites'))).toEqual([
        ['/api/tenant/invites', { email: 'new@example.com', kind: 'invite' }],
      ]),
    );
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
