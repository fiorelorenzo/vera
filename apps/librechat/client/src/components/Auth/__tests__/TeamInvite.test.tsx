/** The team kind of `/invite`: a new address, an existing account, company sign-in, an ended link and another session. */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createTeamsDouble, ANNA } from '../../../../test/teamsDouble';
import type { DoubleLink, TeamsDouble } from '../../../../test/teamsDouble';
import AcceptInvite, { navigation } from '../AcceptInvite';

let mockDouble: TeamsDouble;
const mockSession = jest.fn();
const mockLogout = jest.fn();

jest.mock('librechat-data-provider', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { doubleRequest } = require('../../../../test/teamsDouble');
  const double = doubleRequest(() => mockDouble);
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    apiBaseUrl: () => '',
    setTokenHeader: () => undefined,
    /* The app's sign-out goes through the data service. */
    dataService: { ...actual.dataService, logout: () => mockLogout() },
    request: {
      refreshToken: () => mockSession(),
      post: (url: string, body: unknown) => double.post(url, body),
    },
  };
});
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { localizeEnglish } = require('../../../../test/teamsStrings');
  return { useLocalize: () => localizeEnglish };
});

const TOKEN = 'k'.repeat(43);
const LOGIN_PAGE = 'the sign-in page';
// Built at run time, so nothing in the file looks like a credential.
const PASSWORD = `pw-${'x'.repeat(12)}`;
let assign: jest.SpyInstance;

const link: DoubleLink = {
  email: 'nora@example.com',
  teamName: 'Studio Nove',
  fromName: 'Marta Riva',
  people: 3,
  roles: [{ key: 'member', name: null }],
  hasAccount: false,
  passwords: true,
};

function Shell() {
  return (
    <Outlet
      context={{
        setError: jest.fn(),
        setHeaderText: jest.fn(),
        startupConfig: { minPasswordLength: 8 },
      }}
    />
  );
}

function open(over: Partial<DoubleLink> = {}) {
  mockDouble = createTeamsDouble({ me: ANNA, links: { [TOKEN]: { ...link, ...over } } });
  const client = new QueryClient();
  return render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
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
}

const redeems = () => mockDouble.calls.filter((call) => call.path.endsWith('/redeem'));

beforeEach(() => {
  window.location.hash = `#${TOKEN}`;
  localStorage.setItem('textDraft_new', btoa('a draft of the account that is signed in'));
  localStorage.setItem('boot-copy', '{}');
  mockSession.mockResolvedValue('Refresh token not provided');
  mockLogout.mockResolvedValue({});
  assign = jest.spyOn(navigation, 'go').mockImplementation(() => {});
});
afterEach(() => {
  assign.mockRestore();
});

it('asks somebody new their name and a password for the invited address, then opens the app', async () => {
  open();
  expect(
    await screen.findByRole('heading', { name: 'Marta Riva invites you to Studio Nove' }),
  ).toBeInTheDocument();
  expect(screen.getByLabelText('Address')).toHaveValue('nora@example.com');
  expect(screen.getByLabelText('Address')).toHaveAttribute('readonly');
  fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Nora Villa' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: PASSWORD } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Join Studio Nove' }));
  });
  await waitFor(() => expect(assign).toHaveBeenCalledWith('/c/new'));
  expect(redeems()[0].body).toEqual({ token: TOKEN, name: 'Nora Villa', password: PASSWORD });
});

it('says before anybody joins what the team will see and what stays theirs', async () => {
  open();
  expect(await screen.findByText('3 people. You join as Member.')).toBeInTheDocument();
  expect(screen.getByText('What they will see of you')).toBeInTheDocument();
  expect(screen.getByText('Your name and address')).toBeInTheDocument();
  expect(screen.getByText('What stays yours only')).toBeInTheDocument();
});

it.each([
  ['weak_password', 'This password is not accepted'],
  ['passwords_off', 'Passwords are off here'],
])('says %s in words of its own', async (code, words) => {
  open();
  await screen.findByLabelText('Password');
  mockDouble.fail('POST', /redeem$/, 400, code);
  fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Nora Villa' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: PASSWORD } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Join Studio Nove' }));
  });
  expect(await screen.findByRole('alert')).toHaveTextContent(words);
});

it('does not send a password of spaces alone', async () => {
  open();
  await screen.findByLabelText('Password');
  fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Nora Villa' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: ' '.repeat(10) } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Join Studio Nove' }));
  });
  expect(await screen.findByRole('alert')).toHaveTextContent('Password is required');
  expect(redeems()).toHaveLength(0);
});

it('asks somebody with an account only to sign in, never for a password', async () => {
  open({ hasAccount: true });
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
  expect(screen.getByText(LOGIN_PAGE)).toBeInTheDocument();
  expect(screen.queryByLabelText('Password')).toBeNull();
  expect(redeems()).toHaveLength(0);
});

it('has no form under company sign-in', async () => {
  open({ passwords: false });
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in with the company account' }));
  expect(assign).toHaveBeenCalledWith('/oauth/openid');
  expect(screen.queryByLabelText('Password')).toBeNull();
  expect(screen.queryByLabelText('Your name')).toBeNull();
});

it('says an ended invitation is over', async () => {
  open({ ended: true });
  expect(await screen.findByText('This invitation is no longer valid')).toBeInTheDocument();
  expect(screen.queryByLabelText('Password')).toBeNull();
});

it('says whose session this is when it is somebody else, and offers to change', async () => {
  mockSession.mockResolvedValue({ token: 't', user: { email: 'elio@example.com' } });
  open();
  expect(await screen.findByText('You are signed in as elio@example.com.')).toBeInTheDocument();
  expect(screen.queryByLabelText('Password')).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Use another account' }));
  });
  expect(mockLogout).toHaveBeenCalled();
  expect(await screen.findByLabelText('Password')).toBeInTheDocument();
  /* The app's own cleanup: what the account that left had typed and kept on this device goes with it. */
  expect(localStorage.getItem('textDraft_new')).toBeNull();
  expect(localStorage.getItem('boot-copy')).toBeNull();
});

it('follows the company’s sign-out page where the sign-out names one', async () => {
  mockSession.mockResolvedValue({ token: 't', user: { email: 'elio@example.com' } });
  mockLogout.mockResolvedValue({ redirect: 'https://id.example.com/logout' });
  open({ passwords: false });
  await screen.findByRole('button', { name: 'Use another account' });
  /* Said before the switch: whoever lands on the sign-in page with no account needs the link again. */
  expect(
    screen.getByText(
      'If you end up on the sign-in page, open the link in the mail again: it brings you back here.',
    ),
  ).toBeInTheDocument();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Use another account' }));
  });
  await waitFor(() => expect(assign).toHaveBeenCalledWith('https://id.example.com/logout'));
});

it('takes the invited person, signed in already, to where the invitation waits', async () => {
  mockSession.mockResolvedValue({ token: 't', user: { email: 'Nora@example.com' } });
  open({ hasAccount: true });
  await waitFor(() => expect(assign).toHaveBeenCalledWith('/c/new'));
});

it('warns a guest what joining ends and keeps them on the form, signed in or not', async () => {
  mockSession.mockResolvedValue({ token: 't', user: { email: 'nora@example.com' } });
  open({ guest: true });
  expect(await screen.findByRole('note')).toHaveTextContent('shared with you as a guest');
  expect(screen.getByLabelText('Password')).toBeInTheDocument();
  expect(assign).not.toHaveBeenCalled();
});
