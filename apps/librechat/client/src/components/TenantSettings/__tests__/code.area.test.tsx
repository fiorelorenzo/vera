import React, { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import Code from '../areas/Code';
import type { AreaProps } from '../areas/types';
import { EMPTY_STAGED, buildRequest } from '../ops';
import type { Staged } from '../ops';
import type { SettingsState } from '../types';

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
jest.mock('../code/useCodeAdmin', () => ({
  useCodeChecks: () => ({ data: undefined }),
  useCodeWrite: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  startLinear: jest.fn(),
  finishLinear: jest.fn(),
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

let held: Staged = EMPTY_STAGED;

function Area({ state }: { state: unknown }) {
  const [staged, setStaged] = useState<Staged>(EMPTY_STAGED);
  held = staged;
  return (
    <Code
      {...({
        lang: 'en',
        canWrite: true,
        staged,
        onFile: setStaged,
        state,
      } as unknown as AreaProps)}
    />
  );
}

beforeEach(() => {
  held = EMPTY_STAGED;
});

describe('the models and the token of a run', () => {
  const provider = (id: string, kind: string, models: [string, string][]) => ({
    id,
    kind,
    models: models.map(([model, label]) => ({ id: model, label, enabled: true })),
  });

  const stateWith = (roles: Record<string, string>, credential = 'GH_APP') =>
    ({
      revision: 'r1',
      capabilities: ['settings.read', 'settings.write', 'credentials.write'],
      config: {
        features: { code: true },
        models: {
          providers: [
            { id: 'claude', kind: 'subscription', service: 'claude' },
            { id: 'api', kind: 'anthropic' },
            { id: 'chatgpt', kind: 'subscription', service: 'codex' },
            { id: 'oai', kind: 'openai' },
            { id: 'gem', kind: 'google' },
          ],
        },
        code: {
          projects: [{ id: 'app', installation: 'lin', repos: [{ repo: 'acme/app' }], credential }],
          agent: { models: { roles }, advisor: { enabled: true } },
        },
      },
      modelCatalog: {
        providers: [
          provider('claude', 'subscription', [['claude-sonnet-5-6', 'Claude Sonnet 5.6']]),
          provider('api', 'anthropic', [
            ['claude-sonnet-5-6', 'Claude Sonnet 5.6'],
            ['claude-haiku-5', 'Claude Haiku 5'],
          ]),
          provider('chatgpt', 'subscription', [['gpt-6', 'GPT-6']]),
          provider('oai', 'openai', [['gpt-6-mini', 'GPT-6 mini']]),
          provider('gem', 'google', [['gemini-4', 'Gemini 4']]),
        ],
        retired: [],
      },
      credentials: [
        { ref: 'GH_APP' },
        { ref: 'GH_OTHER' },
        { ref: 'JWT_SECRET', installation: true },
        { ref: 'SETTINGS_API_KEY', installation: true },
      ],
      jobs: [],
    }) as unknown as SettingsState;

  const pick = (name: string) => screen.getByRole<HTMLSelectElement>('combobox', { name });
  const texts = (select: HTMLSelectElement) =>
    within(select)
      .getAllByRole('option')
      .map((option) => option.textContent);
  const shown = (select: HTMLSelectElement) => select.selectedOptions[0].textContent;
  const values = (select: HTMLSelectElement) => [...select.options].map((option) => option.value);

  it('writes each kind of model in the form a run takes, and offers none a run cannot call', async () => {
    render(<Area state={stateWith({})} />);
    expect(texts(pick('Main model')).slice(1)).toEqual([
      'Claude Sonnet 5.6',
      'Claude Haiku 5',
      'GPT-6',
      'GPT-6 mini',
    ]);
    await userEvent.selectOptions(pick('Main model'), 'Claude Sonnet 5.6');
    await userEvent.selectOptions(pick('Small jobs'), 'GPT-6');
    await userEvent.selectOptions(pick('Reviewer'), 'GPT-6 mini');
    expect(
      buildRequest(held, 'r1', '').ops.map((op) => [
        op.path.at(-1),
        'value' in op ? op.value : undefined,
      ]),
    ).toEqual([
      ['default', 'anthropic/claude-sonnet-5-6'],
      ['smol', 'openai/gpt-6'],
      ['advisor', 'openai/gpt-6-mini'],
    ]);
    expect(shown(pick('Main model'))).toBe('Claude Sonnet 5.6');
  });

  it('shows a saved model by its name, once, with or without an effort', () => {
    render(
      <Area
        state={stateWith({
          default: 'anthropic/claude-sonnet-5-6',
          smol: 'openai/gpt-6:high',
          advisor: 'anthropic/claude-haiku-5',
        })}
      />,
    );
    const main = pick('Main model');
    expect(shown(main)).toBe('Claude Sonnet 5.6');
    expect(texts(main).filter((text) => text === 'Claude Sonnet 5.6')).toHaveLength(1);
    expect(texts(main)).not.toContain('anthropic/claude-sonnet-5-6');
    expect(shown(pick('Small jobs'))).toBe('GPT-6');
    expect(pick('Small jobs').value).toBe('openai/gpt-6:high');
    expect(shown(pick('Reviewer'))).toBe('Claude Haiku 5');
  });

  it('offers no key of the installation as a project’s token', () => {
    render(<Area state={stateWith({})} />);
    expect(values(pick('GitHub token'))).toEqual(['GH_APP', 'GH_OTHER']);
  });

  it('shows the token in use even when it is one the service would not take anew', () => {
    render(<Area state={stateWith({}, 'JWT_SECRET')} />);
    expect(values(pick('GitHub token'))).toEqual(['GH_APP', 'GH_OTHER', 'JWT_SECRET']);
    expect(pick('GitHub token').value).toBe('JWT_SECRET');
  });
});

describe('the number of cards at once', () => {
  const state = {
    config: {
      features: { code: true },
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
    },
    capabilities: [],
    credentials: [],
  };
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

  it('edits the three numbers from the keyboard and stages each as a number', async () => {
    const user = userEvent.setup();
    render(<Area state={state} />);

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
        {
          op: 'set',
          path: ['code', 'limits', 'machines'],
          value: [{ name: 'workshop', atOnce: 1 }],
        },
      ]),
    );
  });

  it('keeps a refused number on screen and says why, until it is put right', async () => {
    const user = userEvent.setup();
    render(<Area state={state} />);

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
});

it('turns on taking ready cards only for who may manage people, and says what it does', async () => {
  const user = userEvent.setup();
  const state = (capabilities: string[]) => ({
    capabilities,
    credentials: [],
    config: {
      features: { code: true },
      code: {
        projects: [
          {
            id: 'site',
            installation: 'linear',
            repos: [{ repo: 'acme/site' }],
            credential: 'github-token',
          },
        ],
      },
    },
  });
  const sent = () => buildRequest(held, 'r1', '').ops;
  const name = 'Takes ready cards by itself';
  const { unmount } = render(<Area state={state([])} />);
  expect(screen.getByRole('switch', { name })).toBeDisabled();
  unmount();

  render(<Area state={state(['users.manage'])} />);
  expect(screen.getByText(/as if you had delegated them to her/)).toBeInTheDocument();
  await user.click(screen.getByRole('switch', { name }));
  expect(sent()).toEqual([{ op: 'set', path: ['code', 'projects', 0, 'takeReady'], value: true }]);
  await user.click(screen.getByRole('switch', { name }));
  expect(sent()).toEqual([]);
});
