import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserEvent } from '@testing-library/user-event';
import Code from '../areas/Code';
import type { AreaProps } from '../areas/types';
import { EMPTY_STAGED, buildRequest } from '../ops';
import type { Staged } from '../ops';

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
jest.mock('../code/useCodeSetup', () => ({
  useCodeSetup: () => ({
    data: {
      trackers: [],
      machines: [
        { key: 'm1', name: 'workshop', online: true, running: 0, memoryMb: 8192, ceiling: null },
      ],
    },
  }),
}));

const config = {
  code: {
    limits: { atOnce: 1 },
    projects: [
      {
        id: 'site',
        installation: 'linear',
        repos: [{ repo: 'acme/site' }],
        credential: 'github-token',
        memoryMb: 6144,
      },
    ],
  },
};

let held: Staged = EMPTY_STAGED;

function Shell({ capabilities = [] as string[] }) {
  const [staged, setStaged] = React.useState<Staged>(EMPTY_STAGED);
  held = staged;
  return (
    <Code
      {...({
        lang: 'en',
        canWrite: true,
        staged,
        onFile: setStaged,
        state: { config, capabilities, credentials: [] },
      } as unknown as AreaProps)}
    />
  );
}

const sent = () => buildRequest(held, 'r1', '').ops;
const field = (name: string) => screen.getByRole('textbox', { name });
const TOTAL = 'In all, at most';
const MACHINE = 'On workshop, at most';
const PROJECT = 'Cards at once, at most';

/** Replaces what a field holds with the keyboard alone, from wherever the focus is. */
async function retype(user: UserEvent, name: string, text: string) {
  while (document.activeElement !== field(name)) {
    await user.tab();
  }
  await user.keyboard(`{Control>}a{/Control}{Backspace}${text}`);
}

beforeEach(() => {
  held = EMPTY_STAGED;
});

it('edits the three numbers from the keyboard and stages each as a number', async () => {
  const user = userEvent.setup();
  render(<Shell />);

  await retype(user, PROJECT, '1');
  await retype(user, TOTAL, '2');
  expect(screen.getByRole('status')).toHaveTextContent(
    'enough for 1 card at a time, not 2: a card can need up to 6 GB',
  );
  expect(screen.queryByRole('alert')).toBeNull();
  await retype(user, MACHINE, '1');
  expect(screen.queryByRole('status')).toBeNull();

  expect(field(TOTAL)).toHaveValue('2');
  expect(field(PROJECT)).toHaveValue('1');
  expect(sent()).toEqual(
    expect.arrayContaining([
      { op: 'set', path: ['code', 'projects', 0, 'atOnce'], value: 1 },
      { op: 'set', path: ['code', 'limits', 'atOnce'], value: 2 },
      { op: 'set', path: ['code', 'limits', 'machines'], value: [{ name: 'workshop', atOnce: 1 }] },
    ]),
  );
});

it('keeps a refused number on screen and says why, until it is put right', async () => {
  const user = userEvent.setup();
  render(<Shell />);

  await retype(user, MACHINE, '17');
  expect(field(MACHINE)).toHaveValue('17');
  expect(field(MACHINE)).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getByRole('alert')).toHaveTextContent('Write a whole number from 1 to 16.');

  await user.keyboard('{Backspace}{Backspace}two');
  expect(field(MACHINE)).toHaveValue('two');
  expect(screen.getByRole('alert')).toBeInTheDocument();

  await user.keyboard('{Control>}a{/Control}{Backspace}');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sent()).toEqual([]);
});

it('turns on taking ready cards only for who may manage people, and says what it does', async () => {
  const user = userEvent.setup();
  const { unmount } = render(<Shell />);
  const name = 'Takes ready cards by itself';
  expect(screen.getByRole('switch', { name })).toBeDisabled();
  unmount();

  render(<Shell capabilities={['users.manage']} />);
  expect(screen.getByText(/as if you had delegated them to her/)).toBeInTheDocument();
  await user.click(screen.getByRole('switch', { name }));
  expect(sent()).toEqual([{ op: 'set', path: ['code', 'projects', 0, 'takeReady'], value: true }]);
  await user.click(screen.getByRole('switch', { name }));
  expect(sent()).toEqual([]);
});
