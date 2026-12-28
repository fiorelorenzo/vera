import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import AcceptInvite, { navigation } from '../AcceptInvite';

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

const mockPost = jest.fn();
const mockSession = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    post: (...args: unknown[]) => mockPost(...args),
    refreshToken: () => mockSession(),
  },
}));

const TOKEN = 'k'.repeat(43);
const LOGIN_PAGE = 'the sign-in page';
// Built at run time, so nothing in the file looks like a credential.
const PASSWORD = `pw-${'x'.repeat(12)}`;
let assign: jest.SpyInstance;
const setError = jest.fn();
const setHeaderText = jest.fn();
const setHeaderValues = jest.fn();

function Shell() {
  return (
    <Outlet
      context={{
        setError,
        setHeaderText,
        setHeaderValues,
        startupConfig: { minPasswordLength: 8 },
      }}
    />
  );
}

const mount = () =>
  render(
    <RecoilRoot>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/invite']}>
          <Routes>
            <Route element={<Shell />}>
              <Route path="/invite" element={<AcceptInvite />} />
              <Route path="/login" element={<p>{LOGIN_PAGE}</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );

const seen = (over = {}) => ({
  kind: 'invite',
  email: 'sam@example.com',
  role: 'Support',
  passwords: true,
  ...over,
});

describe('the page behind an invite or reset link', () => {
  beforeEach(() => {
    mockPost.mockReset();
    setError.mockReset();
    window.location.hash = `#${TOKEN}`;
    assign = jest.spyOn(navigation, 'go').mockImplementation(() => {});
  });
  afterEach(() => {
    assign.mockRestore();
  });

  it('says so and offers no form when the link does not work, whatever the reason', async () => {
    mockPost.mockRejectedValue({ response: { status: 404 } });
    mount();
    expect(await screen.findByText(/used already, or it has run out/)).toBeTruthy();
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/invites/inspect', { token: TOKEN });
  });

  it('with an invite: asks the password twice, creates the account with the token in the body, and lands in the app', async () => {
    mockPost.mockImplementation(async (url: string) =>
      url.endsWith('/inspect')
        ? seen()
        : { kind: 'invite', email: 'sam@example.com', signedIn: true },
    );
    mount();
    expect(await screen.findByText(/You are joining as Support/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Sam Rivers' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: PASSWORD } });
    fireEvent.change(screen.getByLabelText('Confirm password'), {
      target: { value: `${PASSWORD}!` },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create my account' }));
    expect(await screen.findByText('Passwords do not match')).toBeTruthy();
    expect(mockPost).toHaveBeenCalledTimes(1); // only the look at the link: nothing was sent

    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Create my account' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/c/new'));
    expect(mockPost).toHaveBeenLastCalledWith('/api/tenant/invites/redeem', {
      token: TOKEN,
      password: PASSWORD,
      name: 'Sam Rivers',
    });
  });

  it('with a reset: sets the new password and sends the person to sign in, not into the app', async () => {
    mockPost.mockImplementation(async (url: string) =>
      url.endsWith('/inspect')
        ? seen({ kind: 'reset', role: null })
        : { kind: 'reset', email: 'sam@example.com', signedIn: false },
    );
    mount();
    expect(await screen.findByText(/Choose a new password for sam@example.com/)).toBeTruthy();
    expect(screen.queryByLabelText('Your name')).toBeNull();
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: PASSWORD } });
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Set the new password' }));
    expect(
      await screen.findByText('Your password is changed. Sign in with the new one.'),
    ).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(LOGIN_PAGE)).toBeTruthy();
  });

  it('with a guest link: asks for a password and no name, says until when, and lands on the guest page, whatever the installation signs in with', async () => {
    // company sign-in has no passwords for the installation's people: `passwords` is true for a guest all the same
    mockPost.mockImplementation(async (url: string) =>
      url.endsWith('/inspect')
        ? seen({ kind: 'guest', role: null, guestUntil: '2027-01-15T00:00:00.000Z' })
        : { kind: 'guest', email: 'sam@example.com', signedIn: true },
    );
    mount();
    expect(await screen.findByText(/was invited as a guest/)).toBeTruthy();
    expect(screen.getByText(/your access lasts until/)).toBeTruthy();
    expect(screen.queryByLabelText('Your name')).toBeNull();
    expect(setHeaderText).toHaveBeenCalledWith('com_tenant_invite_header_guest');

    fireEvent.change(screen.getByLabelText('Password'), { target: { value: PASSWORD } });
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Set my password' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/guest'));
    expect(mockPost).toHaveBeenLastCalledWith('/api/tenant/invites/redeem', {
      token: TOKEN,
      password: PASSWORD,
      name: undefined,
    });
  });

  it('under Google sign-in has no password to choose: it names the account and goes to Google', async () => {
    mockPost.mockResolvedValue(seen({ passwords: false }));
    mount();
    expect(await screen.findByText(/Sign in with the Google account sam@example.com/)).toBeTruthy();
    expect(screen.queryByLabelText('Password')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    expect(assign).toHaveBeenCalledWith('/oauth/openid');
  });
});

describe('the invitation of an address that holds an account of its own', () => {
  const account = (over = {}) => seen({ hasAccount: true, ended: false, team: 'Acme', ...over });
  const signedIn = (email: string) =>
    mockSession.mockResolvedValue({ token: 't', user: { email } });
  const answer = (redeem: () => Promise<unknown>, over = {}) =>
    mockPost.mockImplementation(async (url: string) =>
      url.endsWith('/inspect') ? account(over) : redeem(),
    );

  beforeEach(() => {
    mockPost.mockReset();
    mockSession.mockReset();
    window.location.hash = `#${TOKEN}`;
    assign = jest.spyOn(navigation, 'go').mockImplementation(() => {});
  });
  afterEach(() => {
    assign.mockRestore();
  });

  it('joins signed in as itself, says first what that gives the administrators, and asks no password', async () => {
    signedIn('sam@example.com');
    answer(async () => ({ kind: 'join' }));
    mount();

    expect(
      await screen.findByText(/Once you are a member of Acme, its administrators can end/),
    ).toBeTruthy();
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(setHeaderText).toHaveBeenCalledWith('com_tenant_invite_header_join');
    expect(setHeaderValues).toHaveBeenCalledWith({ team: 'Acme' });

    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/c/new'));
    expect(mockPost).toHaveBeenLastCalledWith('/api/tenant/invites/redeem', { token: TOKEN });
  });

  it('offers only to sign in where nobody is', async () => {
    mockSession.mockResolvedValue(undefined);
    answer(async () => ({ kind: 'join' }));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(LOGIN_PAGE)).toBeTruthy();
  });

  it('links each team that is still to leave', async () => {
    signedIn('sam@example.com');
    answer(async () => {
      throw {
        response: {
          status: 409,
          data: { code: 'leave_teams_first', teams: [{ id: 't1', name: 'Sales' }] },
        },
      };
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Join' }));
    const link = await screen.findByRole('link', { name: 'Open Sales' });
    expect(link.getAttribute('href')).toBe('/teams/t1');
  });

  it('says of a closed account in a team that it is open again, and how to go on', async () => {
    mockSession.mockResolvedValue(undefined);
    answer(async () => ({ kind: 'reopened' }), { ended: true });
    mount();
    expect(await screen.findByText(/your account here is closed/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByText(/Your account is open again/)).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });
});
