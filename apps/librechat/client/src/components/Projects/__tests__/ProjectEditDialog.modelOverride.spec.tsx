import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import type { TChatProject, TModelChoiceGroup } from 'librechat-data-provider';
import ProjectEditDialog from '../ProjectEditDialog';

const mockMutate = jest.fn();
let mockChoices: TModelChoiceGroup[] = [];

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { modelChoices: mockChoices } }),
  useUpdateProjectMutation: () => ({ mutate: mockMutate, isLoading: false }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

const choices: TModelChoiceGroup[] = [
  {
    id: 'openai',
    providerId: 'openai',
    label: 'OpenAI',
    kind: 'openai-compatible',
    models: [{ id: 'gpt', label: 'GPT', ref: 'openai/gpt', endpoint: 'OpenAI' }],
  },
];

const twoAccounts: TModelChoiceGroup[] = ['a1', 'a2'].map((account) => ({
  id: `claude#${account}`,
  providerId: 'claude',
  accountId: account,
  label: `Account ${account}`,
  name: `Account ${account}`,
  detail: null,
  kind: 'subscription',
  service: 'claude',
  models: [
    {
      id: 'opus',
      label: 'Opus',
      ref: `claude/opus#${account}`,
      endpoint: 'claude',
      alsoOn: account === 'a1' ? ['Account a2'] : undefined,
    },
  ],
}));

const project = (modelOverride?: string | null) =>
  ({
    _id: 'p1',
    name: 'Casa',
    conversationCount: 0,
    createdAt: '',
    updatedAt: '',
    modelOverride,
  }) as TChatProject;

describe('ProjectEditDialog default model', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockChoices = choices;
  });

  test('saves the picked model with the PATCH when only it changed', async () => {
    render(<ProjectEditDialog open onOpenChange={jest.fn()} project={project()} />);
    await userEvent.click(await screen.findByRole('radio', { name: /GPT/ }));
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
    expect(mockMutate).toHaveBeenCalledWith(
      { projectId: 'p1', name: 'Casa', description: '', modelOverride: 'openai/gpt' },
      expect.any(Object),
    );
  });

  test('saves the ref of the account whose row was picked, for a model two accounts hold', async () => {
    mockChoices = twoAccounts;
    render(<ProjectEditDialog open onOpenChange={jest.fn()} project={project()} />);
    const rows = await screen.findAllByRole('radio', { name: /Opus/ });
    expect(rows).toHaveLength(2);
    await userEvent.click(rows[1]);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
    expect(mockMutate).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p1', modelOverride: 'claude/opus#a2' }),
      expect.any(Object),
    );
  });

  test('marks the stored account and says where the answer goes when it reaches its limit', async () => {
    mockChoices = twoAccounts;
    render(<ProjectEditDialog open onOpenChange={jest.fn()} project={project('claude/opus#a1')} />);
    const rows = await screen.findAllByRole('radio', { name: /Opus/ });
    expect(rows[0]).toBeChecked();
    expect(rows[1]).not.toBeChecked();
    expect(screen.getByTestId('model-also-on')).toHaveTextContent('com_ui_model_also_on');
  });

  test('marks no row for an old ref several accounts hold, and not the voice row either', async () => {
    mockChoices = twoAccounts;
    render(<ProjectEditDialog open onOpenChange={jest.fn()} project={project('claude/opus')} />);
    const rows = await screen.findAllByRole('radio', { name: /Opus/ });
    rows.forEach((row) => expect(row).not.toBeChecked());
    expect(
      screen.getByRole('radio', { name: /com_ui_model_override_use_voice/ }),
    ).not.toBeChecked();
  });

  test('clearing the default sends null', async () => {
    render(<ProjectEditDialog open onOpenChange={jest.fn()} project={project('openai/gpt')} />);
    expect(await screen.findByRole('radio', { name: /GPT/ })).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: /com_ui_model_override_use_voice/ }));
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
    expect(mockMutate).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p1', modelOverride: null }),
      expect.any(Object),
    );
  });

  test('omits the field from the PATCH when the model did not change', async () => {
    render(<ProjectEditDialog open onOpenChange={jest.fn()} project={project('openai/gpt')} />);
    await userEvent.type(await screen.findByDisplayValue('Casa'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
    expect(mockMutate.mock.calls[0][0]).not.toHaveProperty('modelOverride');
  });

  test('has no model field when the person may pick only the voice model', () => {
    mockChoices = [];
    render(<ProjectEditDialog open onOpenChange={jest.fn()} project={project()} />);
    expect(screen.queryByTestId('project-model-field')).toBeNull();
  });
});
