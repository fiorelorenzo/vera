import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EndAccessDialog } from '../people/EndAccessDialog';
import { endAccessFailure, endAccessProblemKey } from '../people/endAccess';
import { RoleCard } from '../people/RoleCard';
import { EMPTY_STAGED } from '../ops';
import { RESTART_TEXT } from '../reach';
import type { RestartClass } from '../reach';
import restartFixture from './restart-classes.json';
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const en = require('~/locales/en/translation.json') as Record<string, string>;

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
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));
// The status line of the job the roster change starts is its own component, with its own tests.
jest.mock('../JobStatus', () => ({
  JobStatus: ({ id }: { id: string }) => <p role="status">{id}</p>,
}));

const mockPost = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { get: jest.fn(), post: (...args: unknown[]) => mockPost(...args) },
}));

const wrap = (ui: React.ReactElement) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

beforeEach(() => mockPost.mockReset());

describe('the row of a person in a role', () => {
  const config = {
    access: { owner: 'owner@example.com' },
    roles: [{ name: 'Support', members: ['owner@example.com', 'sue@example.com'] }],
    voices: [],
    servers: [],
  };
  const card = (onEndAccess = jest.fn(), canManage = true) =>
    render(
      wrap(
        <RoleCard
          index={0}
          config={config}
          staged={EMPTY_STAGED}
          canManage={canManage}
          options={{ voices: [], connectors: [] }}
          personal={false}
          onChange={jest.fn()}
          onAddPerson={jest.fn()}
          onLink={jest.fn()}
          onEndAccess={onEndAccess}
          onChangeAddress={jest.fn()}
          language="en"
        />,
      ),
    );

  it('offers to remove all access, beside the plain removal from the role, and never for the owner', () => {
    const onEndAccess = jest.fn();
    card(onEndAccess);
    expect(
      screen.queryByRole('button', { name: 'Remove all access of owner@example.com' }),
    ).toBeNull();
    // The staged removal from a role is a different thing and keeps its own words.
    expect(
      screen.getByRole('button', { name: 'Remove sue@example.com from Support' }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove all access of sue@example.com' }));
    expect(onEndAccess).toHaveBeenCalledWith('sue@example.com', 'Support');
  });

  it('is disabled for someone who does not manage users', () => {
    card(jest.fn(), false);
    expect(
      screen.getByRole('button', { name: 'Remove all access of sue@example.com' }),
    ).toBeDisabled();
  });
});

describe('ending a person’s access', () => {
  const open = (onClose = jest.fn(), onJob = jest.fn()) =>
    render(
      wrap(
        <EndAccessDialog
          open
          onClose={onClose}
          email="sue@example.com"
          roleName="Support"
          onJob={onJob}
        />,
      ),
    );

  it('says what happens and what does not before anything is done', () => {
    open();
    expect(screen.getByText(/sue@example.com \(Support\) will lose access/)).toBeTruthy();
    expect(screen.getByText(/open tabs stop working at the next request/)).toBeTruthy();
    expect(screen.getByText(/with a password, with Google or with an invite link/)).toBeTruthy();
    expect(
      screen.getByText(
        /Their data is kept: chats, memory, files and browser profiles stay where they are/,
      ),
    ).toBeTruthy();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('names the restart the roster change causes, as the bar words it, and who it reaches, before the confirm', () => {
    // The class the service gives the roster path the apply changes, not a constant of the dialog's: stop restarting there and this fails.
    const entry = (restartFixture.paths as Array<{ path: unknown[]; restart: string }>).find(
      ({ path }) => path[0] === 'roles' && path[2] === 'members',
    );
    const restart = entry?.restart as RestartClass;
    open();
    expect(screen.getByText(new RegExp(escapeRegExp(en[RESTART_TEXT[restart]])))).toBeTruthy();
    expect(screen.getByText(/Reaches everyone who uses this installation/)).toBeTruthy();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('does it when confirmed, tells the area about the job the roster change starts, and says it is recorded', async () => {
    mockPost.mockResolvedValue({
      ended: true,
      email: 'sue@example.com',
      settings: { unchanged: false, job: { id: 'job-1' } },
    });
    const onJob = jest.fn();
    open(jest.fn(), onJob);
    fireEvent.click(screen.getByRole('button', { name: 'Remove access now' }));
    expect(await screen.findByText(/access of sue@example.com has ended/)).toBeTruthy();
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/people/end-access', {
      email: 'sue@example.com',
    });
    await waitFor(() => expect(onJob).toHaveBeenCalledWith('job-1'));
    expect(onJob).toHaveBeenCalledTimes(1);
    expect(screen.getByText('job-1')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove access now' })).toBeNull();
  });

  it('tells the area about the roster job even when a clean-up step failed, and says so', async () => {
    mockPost.mockRejectedValue({
      response: {
        status: 500,
        data: { code: 'incomplete', ended: true, settings: { job: { id: 'job-9' } } },
      },
    });
    const onJob = jest.fn();
    open(jest.fn(), onJob);
    fireEvent.click(screen.getByRole('button', { name: 'Remove access now' }));
    expect(await screen.findByText(/clean-up step failed/)).toBeTruthy();
    await waitFor(() => expect(onJob).toHaveBeenCalledWith('job-9'));
  });

  it('tells the administrator to add another inbox sender when the last one cannot be handed over', async () => {
    mockPost.mockRejectedValue({
      response: { status: 409, data: { code: 'last_sender', ended: true } },
    });
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Remove access now' }));
    expect(await screen.findByText(/Add another inbox sender or record the owner id/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Finish removing' })).toBeTruthy();
  });

  it('words a refusal and keeps the question open', async () => {
    mockPost.mockRejectedValue({ response: { status: 403, data: { code: 'beyond' } } });
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Remove access now' }));
    expect(await screen.findByText(/only an administrator can remove their access/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove access now' })).toBeTruthy();
  });

  it('says the person is already locked out when only the list failed, and offers to finish it', async () => {
    mockPost.mockRejectedValueOnce({
      response: { status: 502, data: { code: 'settings_unreachable', ended: true } },
    });
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Remove access now' }));
    expect(await screen.findByText(/already locked out/)).toBeTruthy();

    mockPost.mockResolvedValueOnce({
      ended: true,
      email: 'sue@example.com',
      settings: { unchanged: true },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Finish removing' }));
    expect(await screen.findByText(/access of sue@example.com has ended/)).toBeTruthy();
    expect(mockPost).toHaveBeenCalledTimes(2);
  });
});

describe('what the head answered', () => {
  it('reads the refusal code and whether the person is locked out already', () => {
    expect(endAccessFailure({ response: { data: { code: 'owner', ended: false } } })).toEqual({
      code: 'owner',
      ended: false,
    });
    expect(endAccessFailure({ response: { data: { code: 'x', ended: true } } }).ended).toBe(true);
    expect(endAccessFailure(new Error('network'))).toEqual({ code: undefined, ended: false });
    expect(endAccessProblemKey('owner', false)).toBe('com_tenant_settings_people_end_error_owner');
    expect(endAccessProblemKey('something-new', false)).toBe(
      'com_tenant_settings_people_end_error_failed',
    );
    expect(endAccessProblemKey('owner', true)).toBe('com_tenant_settings_people_end_error_half');
    expect(endAccessProblemKey('last_sender', true)).toBe(
      'com_tenant_settings_people_end_error_last_sender',
    );
    expect(
      endAccessFailure({ response: { data: { ended: true, settings: { job: { id: 'j' } } } } }).job,
    ).toEqual({ id: 'j' });
  });
});
