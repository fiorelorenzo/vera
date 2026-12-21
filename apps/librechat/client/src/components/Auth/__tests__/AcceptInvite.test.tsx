import React from 'react';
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
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { post: (...args: unknown[]) => mockPost(...args) },
}));

const TOKEN = 'k'.repeat(43);
const LOGIN_PAGE = 'the sign-in page';
// Built at run time, so nothing in the file looks like a credential.
const PASSWORD = `pw-${'x'.repeat(12)}`;
let assign: jest.SpyInstance;
const setError = jest.fn();
const setHeaderText = jest.fn();

function Shell() {
  return <Outlet context={{ setError, setHeaderText, startupConfig: { minPasswordLength: 8 } }} />;
}

const mount = () =>
  render(
    <MemoryRouter initialEntries={['/invite']}>
      <Routes>
        <Route element={<Shell />}>
          <Route path="/invite" element={<AcceptInvite />} />
          <Route path="/login" element={<p>{LOGIN_PAGE}</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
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
