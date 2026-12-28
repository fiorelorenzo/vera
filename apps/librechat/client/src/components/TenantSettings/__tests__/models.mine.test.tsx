import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { RecoilRoot } from 'recoil';
import type { MyJob, MyModelsAnswer } from '../person/useMyModels';
import MyModels from '../person/MyModels';

const mockSet = jest.fn();
let mockOwnAgents = false;
let mockAnswer: MyModelsAnswer;

jest.mock('../person/useMyModels', () => ({
  useMyModels: () => ({ data: mockAnswer, isError: false, refetch: jest.fn() }),
  useSetMyModel: () => ({
    mutate: (body: unknown) => mockSet(body),
    reset: jest.fn(),
    isLoading: false,
    isError: false,
    isSuccess: false,
  }),
}));
jest.mock('~/data-provider', () => ({
  useInitiativeQuery: () => ({ data: { available: false, enabled: true } }),
  useGetStartupConfig: () => ({
    data: { modelSpecs: { list: [] }, ...(mockOwnAgents && { ownAgents: true }) },
  }),
}));
jest.mock('~/hooks/useClockFormat', () => () => undefined);
jest.mock('~/components/Nav/SettingsTabs/Account/InitiativeSwitch', () => () => null);

const job = (over: Partial<MyJob> & { id: string }): MyJob => ({
  group: 'behind',
  name: 'com_tenant_settings_services_name_titles',
  help: 'com_tenant_settings_services_help_titles',
  ref: 'claude/haiku',
  source: 'automatic',
  choosable: true,
  chosen: null,
  automatic: 'claude/haiku',
  options: ['claude/haiku', 'chatgpt/gpt'],
  ...over,
});

const answer = (jobs: MyJob[]): MyModelsAnswer => ({
  proxy: { state: 'up' },
  chatProvider: 'claude',
  models: {
    'claude/haiku': {
      id: 'haiku',
      label: 'Haiku',
      tier: 'small',
      providerId: 'claude',
      providerLabel: 'Claude',
      service: 'claude',
    },
    'chatgpt/gpt': {
      id: 'gpt',
      label: 'GPT',
      tier: 'strong',
      providerId: 'chatgpt',
      providerLabel: 'ChatGPT',
      service: 'codex',
    },
  },
  jobs,
});

const open = () =>
  render(
    <RecoilRoot>
      <MemoryRouter>
        <MyModels />
      </MemoryRouter>
    </RecoilRoot>,
  );

beforeEach(() => {
  mockSet.mockClear();
  mockOwnAgents = false;
});

it('offers each model with what it costs and saves the one picked for that job', async () => {
  mockAnswer = answer([job({ id: 'titles' })]);
  open();
  const row = screen.getByTestId('my-job-titles');
  await userEvent.click(within(row).getByRole('button', { name: /Change the model of/ }));
  const use = within(row).getByRole('button', { name: 'Use this model' });
  expect(use).toBeDisabled();
  await userEvent.click(
    within(row).getByRole('radio', { name: /^GPT\s*ChatGPT plan\..*second provider/ }),
  );
  await userEvent.click(use);
  expect(mockSet).toHaveBeenCalledWith({ job: 'titles', ref: 'chatgpt/gpt' });
});

it('goes back to Automatic from a chosen model, and says why a choice is not the one running', async () => {
  mockAnswer = answer([job({ id: 'titles', chosen: 'chatgpt/gpt', refused: 'not_held' })]);
  open();
  const row = screen.getByTestId('my-job-titles');
  expect(row).toHaveTextContent('GPT is no longer one you may use');
  await userEvent.click(within(row).getByRole('button', { name: /Change the model of/ }));
  await userEvent.click(within(row).getByRole('button', { name: 'Back to Automatic' }));
  expect(mockSet).toHaveBeenCalledWith({ job: 'titles', ref: null });
});

it('says why a job stopped, and gives no button for the model the administrator chooses', () => {
  mockAnswer = answer([
    job({ id: 'research', ref: null, source: null, stopped: { reason: 'no_capable_model' } }),
    job({ id: 'writing', choosable: false }),
  ]);
  open();
  expect(screen.getByTestId('my-job-research')).toHaveTextContent('Nobody: it does not run');
  expect(screen.getByTestId('my-job-research')).toHaveTextContent(
    'None of your models can do this',
  );
  expect(within(screen.getByTestId('my-job-writing')).queryByRole('button')).toBeNull();
});

it('sends a person with nothing to Account instead of a list of stopped work', () => {
  const none = { ref: null, source: null, stopped: { reason: 'no_model' }, options: [] };
  mockAnswer = answer([job({ id: 'titles', ...none }), job({ id: 'quickPrompts', ...none })]);
  open();
  expect(screen.queryByTestId('my-models')).toBeNull();
  expect(screen.getByRole('button', { name: 'Go to Account' })).toBeInTheDocument();
});

it('lists the job of preparing an agent only where the head offers own agents', () => {
  mockAnswer = answer([job({ id: 'titles' }), job({ id: 'agentDraft' })]);
  const off = open();
  expect(screen.getByTestId('my-job-titles')).toBeInTheDocument();
  expect(screen.queryByTestId('my-job-agentDraft')).toBeNull();
  off.unmount();

  mockOwnAgents = true;
  open();
  expect(screen.getByTestId('my-job-agentDraft')).toBeInTheDocument();
});
