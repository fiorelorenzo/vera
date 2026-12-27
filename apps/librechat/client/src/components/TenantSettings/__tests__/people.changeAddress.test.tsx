import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChangeAddressDialog } from '../people/ChangeAddressDialog';
import {
  addressPaths,
  changeAddressFailure,
  changeAddressProblemKey,
  newAddressProblem,
} from '../people/address';
import { RoleCard } from '../people/RoleCard';
import { EMPTY_STAGED, stage } from '../ops';
import type { SchemaNode } from '../types';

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
jest.mock('../JobStatus', () => ({
  JobStatus: ({ id }: { id: string }) => <p role="status">{id}</p>,
}));

const mockPost = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { get: jest.fn(), post: (...args: unknown[]) => mockPost(...args) },
}));

const node = (restart: string): SchemaNode => ({ 'x-vera': { restart } }) as SchemaNode;
const schema: SchemaNode = {
  properties: {
    access: { properties: { owner: node('service') } },
    roles: { items: { properties: { members: { items: node('render') } } } },
    voices: { items: { properties: { owner: node('render') } } },
    inbox: { properties: { senders: { items: { properties: { email: node('live') } } } } },
  },
} as SchemaNode;

const config = {
  access: { owner: 'owner@example.com' },
  roles: [{ name: 'Support', members: ['sue@example.com', 'sid@example.com'] }],
  voices: [{ id: 'notes', owner: 'sue@example.com' }],
  servers: [{ name: 'browser-sue', owner: 'Sue@Example.com' }],
  inbox: { senders: [{ name: 'sue', userId: 'u2', email: 'sue@example.com' }] },
};

const wrap = (ui: React.ReactElement) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

const URL = '/api/tenant/people/change-address';
const JUDGED = { dryRun: true, email: 'susan@example.org', from: 'sue@example.com' };
/** The head: `judge` answers a dry run, `change` the real call (each a value or a function of the body); a dry run is let through by default. */
const head = (answers: { judge?: unknown; change?: unknown } = {}) =>
  mockPost.mockImplementation((_url: string, body: { dryRun?: boolean }) => {
    const answer = body.dryRun ? (answers.judge ?? JUDGED) : answers.change;
    const next = typeof answer === 'function' ? answer(body) : answer;
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
const refusal = (status: number, data: Record<string, unknown>) =>
  Object.assign(new Error('refused'), { response: { status, data } });
const dryRunCalls = () => mockPost.mock.calls.filter(([, body]) => body.dryRun === true);
const realCalls = () => mockPost.mock.calls.filter(([, body]) => body.dryRun !== true);

beforeEach(() => {
  mockPost.mockReset();
  head();
});

describe('the row of a person in a role', () => {
  const card = (onChangeAddress = jest.fn(), canManage = true, staged = EMPTY_STAGED) =>
    render(
      wrap(
        <RoleCard
          index={0}
          config={config}
          staged={staged}
          canManage={canManage}
          options={{ voices: [], connectors: [] }}
          personal={false}
          onChange={jest.fn()}
          onAddPerson={jest.fn()}
          onLink={jest.fn()}
          onEndAccess={jest.fn()}
          onChangeAddress={onChangeAddress}
          language="en"
        />,
      ),
    );

  it('offers Change address on each person and opens it for that person and their role', () => {
    const onChangeAddress = jest.fn();
    card(onChangeAddress);
    fireEvent.click(screen.getByRole('button', { name: 'Change the address of sue@example.com' }));
    expect(onChangeAddress).toHaveBeenCalledWith('sue@example.com', 'Support');
    expect(
      screen.getByRole('button', { name: 'Change the address of sid@example.com' }),
    ).toBeTruthy();
  });

  it('is disabled for someone who does not manage users, and while the bar holds changes', () => {
    card(jest.fn(), false);
    expect(
      screen.getByRole('button', { name: 'Change the address of sue@example.com' }),
    ).toBeDisabled();
    document.body.innerHTML = '';
    const staged = stage(EMPTY_STAGED, config, ['roles', 0, 'name'], 'Helpers');
    card(jest.fn(), true, staged);
    const button = screen.getByRole('button', { name: 'Change the address of sue@example.com' });
    expect(button).toBeDisabled();
    expect(button.getAttribute('title')).toMatch(/Save or discard the changes waiting in the bar/);
  });
});

describe('changing a person’s address', () => {
  const open = (props: { roleName?: string | null; email?: string } = {}, onJob = jest.fn()) =>
    render(
      wrap(
        <ChangeAddressDialog
          open
          onClose={jest.fn()}
          email={props.email ?? 'sue@example.com'}
          roleName={props.roleName === undefined ? 'Support' : props.roleName}
          config={config}
          schema={schema}
          onJob={onJob}
        />,
      ),
    );
  const type = (value: string) =>
    fireEvent.change(screen.getByLabelText('New address'), { target: { value } });

  it('names the person, refuses what the file would refuse as the address is typed, and does not go on', () => {
    open();
    expect(screen.getByText(/sue@example.com \(Support\) has a new address/)).toBeTruthy();
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    type('not an address');
    expect(screen.getByText(/does not look like an email|not an email|valid email/i)).toBeTruthy();
    type('SUE@example.com');
    expect(screen.getByText('That is the address they already have.')).toBeTruthy();
    type('sid@example.com');
    expect(screen.getByText(/sid@example.com already belongs to someone/)).toBeTruthy();
    type('owner@example.com');
    expect(next).toBeDisabled();
    type('susan@example.org');
    expect(next).not.toBeDisabled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('says in the last step what it does, with the restart of the fields it touches and no Undo, and changes nothing before', async () => {
    open();
    type('Susan@Example.org');
    expect(mockPost).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(
      await screen.findByText('sue@example.com will be known as susan@example.org.'),
    ).toBeTruthy();
    expect(screen.getByText(/keep their role and what is theirs/)).toBeTruthy();
    expect(screen.getByText(/has no Undo/)).toBeTruthy();
    // The member's slot is a render field: the assistant restarts, and the button says so.
    expect(
      screen.getByText(/restarts the assistant, which takes about three minutes/),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change address and restart' })).toBeTruthy();
    expect(dryRunCalls()).toEqual([
      [URL, { email: 'sue@example.com', newEmail: 'susan@example.org', dryRun: true }],
    ]);
    expect(realCalls()).toEqual([]);
  });

  it('sends the person and the new address, tells the area about the job and says it is recorded', async () => {
    head({
      change: {
        changed: true,
        email: 'susan@example.org',
        from: 'sue@example.com',
        renamed: true,
        settings: { unchanged: false, job: { id: 'job-7' } },
      },
    });
    const onJob = jest.fn();
    open({}, onJob);
    type('Susan@Example.org');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Change address and restart' }));
    expect(await screen.findByText(/sue@example.com is now susan@example.org/)).toBeTruthy();
    expect(mockPost).toHaveBeenLastCalledWith(URL, {
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });
    expect(onJob).toHaveBeenCalledWith('job-7');
    expect(screen.getByText('job-7')).toBeTruthy();
  });

  it('says in words why the change was refused at the last click, and lets the person try again', async () => {
    head({ change: refusal(409, { code: 'taken' }) });
    open();
    type('susan@example.org');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Change address and restart' }));
    expect(
      await screen.findByText(/already belongs to someone else on this installation/),
    ).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Change address and restart' })).not.toBeDisabled(),
    );
    expect(realCalls()).toHaveLength(1);
  });

  it.each([
    ['sync_account', 409, /the installation's own syncs sign in with/],
    ['taken', 409, /already belongs to someone else on this installation/],
    ['ended', 409, /account whose access was ended/],
    ['forbidden', 403, /Only someone who manages users/],
    ['owner', 403, /Only an administrator changes the owner's address/],
    ['beyond', 403, /can do more than you can/],
  ])(
    'shows the refusal %s at the last step, from the dry run, with nothing to apply',
    async (code, status, words) => {
      head({ judge: refusal(status, { code }) });
      open({ email: 'owner@example.com', roleName: null });
      type('susan@example.org');
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(words);
      expect(screen.queryByRole('button', { name: /Change address/ })).toBeNull();
      expect(screen.queryByText(/will be known as/)).toBeNull();
      expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();
      expect(realCalls()).toEqual([]);
    },
  );

  it('judges again after Back, so another address gets its own answer', async () => {
    head({
      judge: (body: { newEmail: string }) =>
        body.newEmail === 'susan@example.org' ? refusal(409, { code: 'sync_account' }) : JUDGED,
    });
    open();
    type('susan@example.org');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    type('suzanne@example.org');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByRole('button', { name: 'Change address and restart' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows whose account holds the address at the last step, offers no apply button until the person confirms it, and then sends that account’s id', async () => {
    head({
      judge: (body: { confirmAccount?: string }) =>
        body.confirmAccount
          ? JUDGED
          : refusal(409, { code: 'taken', account: { id: 'u9', name: 'Susan' } }),
      change: {
        changed: true,
        email: 'susan@example.org',
        from: 'sue@example.com',
        renamed: false,
      },
    });
    open();
    type('susan@example.org');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText(/already has an account: Susan \(id u9\)/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Change address/ })).toBeNull();
    fireEvent.click(screen.getByLabelText(/that account is theirs/));
    fireEvent.click(await screen.findByRole('button', { name: 'Change address and restart' }));
    expect(await screen.findByText(/sue@example.com is now susan@example.org/)).toBeTruthy();
    expect(realCalls()).toEqual([
      [URL, { email: 'sue@example.com', newEmail: 'susan@example.org', confirmAccount: 'u9' }],
    ]);
  });

  it('is the owner’s own sentence for the owner, who is in no role', () => {
    open({ email: 'owner@example.com', roleName: null });
    expect(screen.getByText(/owner@example.com \(the owner\) has a new address/)).toBeTruthy();
  });
});

describe('where an address is written, and what the head answered', () => {
  it('finds every slot of the file, case-insensitively, as the service moves them', () => {
    expect(addressPaths(config, 'sue@example.com')).toEqual([
      ['roles', 0, 'members', 0],
      ['voices', 0, 'owner'],
      ['servers', 0, 'owner'],
      ['inbox', 'senders', 0, 'email'],
    ]);
    expect(addressPaths(config, ' OWNER@example.com ')).toEqual([['access', 'owner']]);
    expect(addressPaths(config, 'nobody@example.com')).toEqual([]);
  });

  it('refuses an address that is another person’s already, the owner’s, the same and a bad one', () => {
    expect(newAddressProblem('', 'sue@example.com', config)).toEqual({ kind: 'empty' });
    expect(newAddressProblem('x', 'sue@example.com', config)).toEqual({ kind: 'invalid' });
    expect(newAddressProblem('SUE@example.com', 'sue@example.com', config)).toEqual({
      kind: 'same',
    });
    expect(newAddressProblem('owner@example.com', 'sue@example.com', config)).toEqual({
      kind: 'owner',
    });
    expect(newAddressProblem('sid@example.com', 'sue@example.com', config)).toEqual({
      kind: 'taken',
      role: 'Support',
    });
    expect(newAddressProblem('susan@example.org', 'sue@example.com', config)).toBeNull();
  });

  it('reads the refusal code and turns it into a sentence, the general one for a code it does not know', () => {
    expect(changeAddressFailure({ response: { status: 409, data: { code: 'taken' } } })).toEqual({
      code: 'taken',
      status: 409,
      account: undefined,
    });
    expect(changeAddressFailure(new Error('network'))).toEqual({
      code: undefined,
      status: undefined,
      account: undefined,
    });
    expect(changeAddressProblemKey('taken')).toBe('com_tenant_settings_people_address_error_taken');
    expect(changeAddressProblemKey('sync_account')).toBe(
      'com_tenant_settings_people_address_error_sync_account',
    );
    expect(changeAddressProblemKey('something-new')).toBe(
      'com_tenant_settings_people_address_error_failed',
    );
  });
});

describe('what the dialog says about sign-in and plan accounts', () => {
  const dialog = (auth: Record<string, string>) =>
    render(
      wrap(
        <ChangeAddressDialog
          open
          onClose={jest.fn()}
          email="sue@example.com"
          roleName="Support"
          config={{ ...config, auth }}
          schema={schema}
          onJob={jest.fn()}
        />,
      ),
    );

  it('tells the person to change the address at the provider first under company sign-in, and only then', () => {
    dialog({ kind: 'oidc' });
    expect(screen.getByText(/change their address there first, then here/)).toBeTruthy();
  });

  it('says nothing about the provider under email sign-in', () => {
    dialog({ kind: 'email-only' });
    expect(screen.queryByText(/change their address there first/)).toBeNull();
  });

  it('says that plan accounts given by address are not moved', async () => {
    dialog({ kind: 'email-only' });
    fireEvent.change(screen.getByLabelText('New address'), {
      target: { value: 'susan@example.org' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(
      await screen.findByText(/plan accounts given to them by address are not moved/),
    ).toBeTruthy();
  });
});
