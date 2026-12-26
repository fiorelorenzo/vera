import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import Code from '../areas/Code';
import { EMPTY_STAGED } from '../ops';
import type { AreaProps } from '../areas/types';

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
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { email: 'ada@example.com' } }),
}));
jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock('../code/useCodeSetup', () => ({
  useCodeSetup: () => ({
    data: {
      trackers: [{ id: 'personal', ok: true }],
      machines: [
        { key: 'm1', name: 'workshop', online: true, running: 0, memoryMb: 8192, ceiling: null },
      ],
    },
  }),
}));
jest.mock('../code/useCodeAdmin', () => ({
  useCodeChecks: () => ({
    data: {
      linear: [{ id: 'personal', connected: true }],
      webhookRefusedAt: null,
      github: {
        app: { ok: true },
        repositories: [
          { project: 'app', repo: 'acme/app', installed: true, protected: true, token: 'ok' },
        ],
      },
    },
  }),
  useCodeWrite: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  startLinear: jest.fn(),
  finishLinear: jest.fn(),
}));

/** An installation set up by hand before Settings could: Vera Code on, keys under names of its own, one tracker and one project. */
const refs = [
  'CONN_VERA_CODE_LINEAR_ID',
  'CONN_VERA_CODE_LINEAR_SECRET',
  'CONN_VERA_CODE_LINEAR_HOOK',
  'CONN_VERA_CODE_APP_KEY',
  'CONN_VERA_CODE_TOKEN',
];
const state = {
  revision: 'r1',
  capabilities: ['settings.read', 'settings.write', 'credentials.write', 'users.manage'],
  config: {
    domain: 'vera.example.com',
    features: { code: true, escalation: true },
    voices: [{ id: 'chat', label: 'Vera', servers: ['code'] }],
    code: {
      installations: [
        {
          id: 'personal',
          tracker: 'linear',
          app: { clientId: refs[0], clientSecret: refs[1], webhookSecret: refs[2] },
        },
      ],
      projects: [
        { id: 'app', installation: 'personal', repos: [{ repo: 'acme/app' }], credential: refs[4] },
      ],
      githubApp: { appId: 123, privateKey: refs[3] },
    },
  },
  credentials: refs.map((ref) => ({ ref, set: true, editable: false, usedBy: [] })),
  jobs: [],
};

it('shows an installation set up by hand whole and connected, and asks for nothing again', () => {
  render(
    <MemoryRouter initialEntries={['/settings?area=code']}>
      <Code
        {...({
          lang: 'en',
          canWrite: true,
          staged: EMPTY_STAGED,
          onFile: jest.fn(),
          onJob: jest.fn(),
          state,
        } as unknown as AreaProps)}
      />
    </MemoryRouter>,
  );
  expect(screen.getByText('Signed in')).toBeTruthy();
  expect(screen.getByText('Key accepted')).toBeTruthy();
  expect(screen.getByText('Token can merge')).toBeTruthy();
  expect(screen.getByText('workshop')).toBeTruthy();
  expect(screen.queryByText('Turn Vera Code on')).toBeNull();
  expect(screen.queryByText('Connect Linear')).toBeNull();
  /* No key, file or secret is asked for anywhere on the page. */
  expect(document.querySelector('input[type="password"], input[type="file"]')).toBeNull();
  /* What people need to sign in and link repositories is there for who wants it, behind a press. */
  fireEvent.click(screen.getByRole('button', { name: /add the client secret/ }));
  expect(document.querySelector('input[type="password"]')).toBeTruthy();
});
