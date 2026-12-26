import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { JobsTable } from '../models/JobsTable';
import { EMPTY_STAGED, stage } from '../ops';
import type { Staged } from '../ops';
import type { AccountsAnswer } from '../accounts/types';
import type { ModelJob } from '../types';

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
jest.mock('../accounts/useAccounts', () => ({ useAccountAccess: () => ({}) }));
jest.mock('../useTenantSettings', () => ({ problemText: () => '' }));

const config = {
  voices: [
    { id: 'chat', label: 'Vera' },
    { id: 'posts', label: 'Studio' },
  ],
  models: {
    providers: [
      {
        id: 'plan',
        kind: 'subscription',
        service: 'claude',
        label: 'Claude plan',
        models: [
          { id: 'opus', label: 'Opus' },
          { id: 'sonnet', label: 'Sonnet' },
          { id: 'haiku', label: 'Haiku' },
        ],
      },
      {
        id: 'local',
        kind: 'openai-compatible',
        label: 'Local',
        models: [{ id: 'llama', label: 'Llama' }],
      },
    ],
    services: { titles: { model: 'plan/sonnet' } },
  },
};

const job = (id: string, group: string, over: Partial<ModelJob> = {}): ModelJob => ({
  id,
  kind: id,
  group,
  name: `com_tenant_settings_services_name_${id}`,
  help: `com_tenant_settings_services_help_${id}`,
  path: ['models', 'services', id, 'model'],
  fallback: 'plan/haiku',
  ...over,
});
const JOBS: ModelJob[] = [
  job('voice:posts', 'answer', {
    kind: 'delegated',
    voice: 'posts',
    name: undefined,
    help: 'com_tenant_settings_jobs_help_delegated',
    path: ['voices', 1, 'model'],
    fallback: 'plan/sonnet',
    direct: 'plan/opus',
  }),
  job('titles', 'behind', { pays: 'person' }),
  job('quickPrompts', 'behind', { follows: 'titles' }),
  job('summaries', 'behind', { follows: 'conversation', fallback: 'plan/opus' }),
  job('research', 'alone', { kinds: ['subscription'], pays: 'person' }),
  job('skills', 'alone', { pays: 'person', inactive: 'skills' }),
  job('memory', 'alone', {
    holder: 'memory',
    path: ['models', 'routing', 'memoryAgent'],
    stops: 'com_tenant_settings_services_none_memory',
  }),
];
const answer: AccountsAnswer = {
  proxy: { state: 'up' },
  services: ['claude'],
  accounts: [],
  people: ['ada@example.com'],
  memoryWaiting: ['ada@example.com'],
};

const setup = (over: { staged?: Staged; jobs?: ModelJob[] } = {}) => {
  const onChange = jest.fn();
  render(
    <JobsTable
      config={config}
      staged={over.staged ?? EMPTY_STAGED}
      jobs={over.jobs ?? JOBS}
      accounts={answer}
      lang="en"
      canWrite
      canManage
      onChange={onChange}
    />,
  );
  return onChange;
};
const row = (id: string) => within(screen.getByTestId(`job-${id}`));

describe('the table of jobs', () => {
  it('says on the memory row that each archive is its person\u2019s and the group\u2019s is the accounts given, and who waits', () => {
    setup();
    expect(row('memory').getByText("Each person's archive: that person.")).toBeTruthy();
    expect(row('memory').getByText('The group archive:')).toBeTruthy();
    expect(row('memory').getByTestId('memory-waiting').textContent).toContain('ada@example.com');
    expect(row('research').queryByTestId('memory-waiting')).toBeNull();
  });

  it('draws the jobs the service lists under their captions, each with its model and whether it is chosen', () => {
    setup();
    expect(screen.getAllByRole('rowheader').map((header) => header.textContent)).toEqual([
      'Who answers',
      'Behind a chat',
      'By itself',
    ]);
    expect(row('voice:posts').getByText('Studio')).toBeTruthy();
    expect(row('voice:posts').getByText('Sonnet (Claude plan)')).toBeTruthy();
    expect(row('voice:posts').getByText('When you talk to it: Opus (Claude plan)')).toBeTruthy();
    expect(row('voice:posts').getByText("Vera's default")).toBeTruthy();
    expect(row('titles').getByText('Chosen')).toBeTruthy();
    expect(row('quickPrompts').getByText('Follows: Conversation titles')).toBeTruthy();
    expect(row('quickPrompts').getByText('Sonnet (Claude plan)')).toBeTruthy();
    expect(row('summaries').getByText("The conversation's model")).toBeTruthy();
    expect(row('skills').getByText('Not running')).toBeTruthy();
    expect(row('skills').getByText('Off: it spends nothing.')).toBeTruthy();
  });

  it('opens a row on the picker, with the default first and only the providers the job may run on', () => {
    const onChange = setup();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    fireEvent.click(
      row('research').getByRole('button', { name: 'Change the model of Web research' }),
    );
    const picker = within(row('research').getByRole('radiogroup'));
    expect(
      picker.getByRole('radio', { name: "Vera's default: Haiku (Claude plan)" }),
    ).toBeChecked();
    expect(picker.queryByRole('radio', { name: 'Llama' })).toBeNull();
    fireEvent.click(picker.getByRole('radio', { name: 'Opus' }));
    expect(onChange).toHaveBeenCalledWith(['models', 'services', 'research', 'model'], 'plan/opus');
    fireEvent.click(
      row('research').getByRole('button', { name: 'Close the models of Web research' }),
    );
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('puts a chosen job back on the default, and only a chosen one offers it', () => {
    const onChange = setup();
    expect(row('quickPrompts').queryByRole('button', { name: /back on the default/ })).toBeNull();
    fireEvent.click(
      row('titles').getByRole('button', { name: 'Put Conversation titles back on the default' }),
    );
    expect(onChange).toHaveBeenCalledWith(['models', 'services', 'titles', 'model'], undefined);
  });

  it('says an edit is not saved yet, and lets a following job move with it', () => {
    setup({
      staged: stage(EMPTY_STAGED, config, ['models', 'services', 'titles', 'model'], 'plan/opus'),
    });
    expect(row('titles').getByText('Chosen, not saved')).toBeTruthy();
    expect(row('quickPrompts').getByText('Opus (Claude plan)')).toBeTruthy();
  });

  it('warns where a job on a plan has no account, and offers to give one', () => {
    setup();
    expect(screen.getByTestId('job-warning-memory').textContent).toContain(
      'nothing new is remembered',
    );
    expect(row('memory').getByRole('button', { name: /^Manage Memory/ })).toBeTruthy();
    expect(row('titles').queryByRole('button', { name: /Manage/ })).toBeNull();
    expect(row('research').queryByRole('button', { name: /Manage/ })).toBeNull();
  });

  it('draws a job it has never heard of from its entry alone', () => {
    setup({
      jobs: [
        job('browser', 'alone', {
          name: 'com_tenant_settings_services_name_research',
          help: 'com_tenant_settings_services_help_research',
        }),
      ],
    });
    expect(row('browser').getByText('Web research')).toBeTruthy();
    expect(row('browser').getByText('Haiku (Claude plan)')).toBeTruthy();
  });
});
