import React, { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { EMPTY_STAGED, buildRequest, signInUntested, stage } from '../ops';
import SignIn from '../areas/SignIn';
import type { SettingsState } from '../types';
import type { Staged } from '../ops';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name: string) => values?.[name] ?? ''),
  };
});

/** What the provider "answered" the last started test. */
const PASSED = {
  ok: true,
  at: '2026-12-23T13:32:00Z',
  email: 'ada@example.com',
  name: 'Ada',
  emailVerified: true,
  domain: { name: 'example.com', allowed: true },
  listed: { role: 'admin', kind: 'admin' },
};
const mockStart = jest.fn();
jest.mock('../useSignIn', () => ({
  useSignInView: () => ({
    data: {
      owner: true,
      redirectUri: 'https://vera.example.com/oauth/openid/callback',
      clientId: 'client-1',
      secretSet: true,
    },
  }),
  useStartSignInTest: () => ({
    mutate: (body: unknown, callbacks: { onSuccess: (answer: { id: string }) => void }) => {
      mockStart(body);
      callbacks.onSuccess({ id: 'test-1' });
    },
    isLoading: false,
    error: null,
  }),
  useSignInTest: (id: string | null) => ({
    data: id ? { status: 'done', result: PASSED } : undefined,
    isError: false,
  }),
}));

const state = {
  revision: 'r1',
  config: {
    access: { owner: 'ada@example.com' },
    auth: { kind: 'oidc', provider: 'google', allowedDomains: ['example.com'] },
  },
  jobs: [],
} as unknown as SettingsState;

let held: Staged = EMPTY_STAGED;
function Area() {
  const [staged, setStaged] = useState<Staged>(EMPTY_STAGED);
  held = staged;
  return (
    <SignIn
      schema={{}}
      state={state}
      staged={staged}
      lang="en"
      canWrite
      catalog={{ servers: {}, own: {} }}
      onChange={(path, value) => setStaged((s) => stage(s, state.config, path, value))}
      // A new function on every render, as the shell hands it.
      onFile={(update) => setStaged(update)}
      onJob={() => undefined}
    />
  );
}

it('lets a new secret be saved only after a test passed with exactly it', async () => {
  window.open = jest.fn(() => null);
  render(<Area />);

  await userEvent.click(screen.getByRole('button', { name: 'Replace' }));
  await userEvent.type(screen.getByLabelText('Client secret'), 'new-secret');
  expect(signInUntested(held)).toBe(true);

  await userEvent.click(screen.getByRole('button', { name: 'Test sign-in' }));
  expect(mockStart).toHaveBeenCalledWith({
    allowedDomains: ['example.com'],
    clientSecret: 'new-secret',
  });
  expect(screen.getByText('yes, role Administrator')).toBeInTheDocument();
  expect(signInUntested(held)).toBe(false);
  expect(buildRequest(held, 'r1').credentials).toEqual([
    { ref: 'OIDC_CLIENT_SECRET', action: 'set', value: 'new-secret' },
  ]);

  await userEvent.type(screen.getByLabelText('Client secret'), '!');
  expect(signInUntested(held)).toBe(true);
});
