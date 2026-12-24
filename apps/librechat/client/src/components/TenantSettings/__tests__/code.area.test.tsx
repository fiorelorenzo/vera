import React, { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import { EMPTY_STAGED, buildRequest } from '../ops';
import Code from '../areas/Code';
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
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { email: 'ada@example.com' } }),
}));
jest.mock('../code/useCodeSetup', () => ({ useCodeSetup: () => ({ data: undefined }) }));

const provider = (id: string, kind: string, models: [string, string][]) => ({
  id,
  kind,
  models: models.map(([model, label]) => ({ id: model, label, enabled: true })),
});

const stateWith = (roles: Record<string, string>) =>
  ({
    revision: 'r1',
    capabilities: ['settings.read', 'settings.write', 'credentials.write'],
    config: {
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
        projects: [
          { id: 'app', installation: 'lin', repos: [{ repo: 'acme/app' }], credential: 'GH_APP' },
        ],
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

let held: Staged = EMPTY_STAGED;
function Area({ state }: { state: SettingsState }) {
  const [staged, setStaged] = useState<Staged>(EMPTY_STAGED);
  held = staged;
  return (
    <Code
      schema={{}}
      state={state}
      staged={staged}
      lang="en"
      canWrite
      catalog={{ servers: {}, own: {} }}
      onChange={() => undefined}
      onFile={(update) => setStaged(update)}
      onJob={() => undefined}
    />
  );
}

const pick = (name: string) => screen.getByRole<HTMLSelectElement>('combobox', { name });
const texts = (select: HTMLSelectElement) =>
  within(select)
    .getAllByRole('option')
    .map((option) => option.textContent);
const shown = (select: HTMLSelectElement) => select.selectedOptions[0].textContent;

describe('Settings, Code', () => {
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
    expect(buildRequest(held, 'r1').ops.map(({ path, value }) => [path.at(-1), value])).toEqual([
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

  it('offers no key of the installation as a project’s token, and keeps the one in use', () => {
    const state = stateWith({});
    render(<Area state={state} />);
    const token = pick('GitHub token');
    expect([...token.options].map((option) => option.value)).toEqual(['GH_APP', 'GH_OTHER']);
  });

  it('shows the token in use even when it is one the service would not take anew', () => {
    const state = stateWith({});
    state.config.code.projects[0].credential = 'JWT_SECRET';
    render(<Area state={state} />);
    const token = pick('GitHub token');
    expect([...token.options].map((option) => option.value)).toEqual([
      'GH_APP',
      'GH_OTHER',
      'JWT_SECRET',
    ]);
    expect(token.value).toBe('JWT_SECRET');
  });
});
