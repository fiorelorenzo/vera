import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import type { TConversation, TModelChoiceGroup } from 'librechat-data-provider';
import ModelChip from '../ModelChoice/ModelChip';

const mockMutate = jest.fn();
let mockLoading = false;
let mockChoices: TModelChoiceGroup[] = [];
let mockProject: { modelOverride?: string | null } | undefined;
let mockAgent: { provider: string; model: string } | undefined;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, string>) =>
    options != null ? `${key}:${Object.values(options).join('|')}` : key,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { modelChoices: mockChoices } }),
  useGetAgentByIdQuery: () => ({ data: mockAgent }),
  useProjectQuery: () => ({ data: mockProject }),
  useSetConversationModelOverrideMutation: () => ({ mutate: mockMutate, isLoading: mockLoading }),
}));

jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('../SpendChip/useSpend', () => ({
  useNextAccount: () => ({ account: null, isLoading: false, alerts: [0.8, 0.95], tightest: null }),
}));
jest.mock('~/components/TenantSettings/usage/useUsage', () => ({
  useUsageWindows: () => ({ data: undefined }),
}));

const groups: TModelChoiceGroup[] = [
  {
    id: 'omp',
    providerId: 'omp',
    label: 'Claude',
    kind: 'anthropic',
    models: [
      { id: 'sonnet', label: 'Sonnet', ref: 'omp/sonnet', endpoint: 'Claude' },
      { id: 'opus', label: 'Opus', ref: 'omp/opus', endpoint: 'Claude' },
    ],
  },
  {
    id: 'openai',
    providerId: 'openai',
    label: 'OpenAI',
    kind: 'openai-compatible',
    models: [{ id: 'gpt', label: 'GPT', ref: 'openai/gpt', endpoint: 'OpenAI' }],
  },
];

const saved = {
  conversationId: 'c1',
  endpoint: 'agents',
  agent_id: 'agent-1',
} as TConversation;

let latest: TConversation | null = null;

function Harness({ initial }: { initial: TConversation }) {
  const [conversation, setConversation] = useState<TConversation | null>(initial);
  latest = conversation;
  return (
    <ModelChip conversation={conversation} setConversation={setConversation} disabled={false} />
  );
}

const open = async () => userEvent.click(screen.getByTestId('model-chip-button'));

describe('ModelChip', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLoading = false;
    mockChoices = groups;
    mockProject = undefined;
    mockAgent = { provider: 'Claude', model: 'sonnet' };
    latest = null;
  });

  test('is hidden when the person may pick only the voice model', () => {
    mockChoices = [];
    render(<Harness initial={saved} />);
    expect(screen.queryByTestId('model-chip')).toBeNull();
  });

  test('is hidden outside the agents endpoint', () => {
    render(<Harness initial={{ ...saved, endpoint: 'openAI' } as TConversation} />);
    expect(screen.queryByTestId('model-chip')).toBeNull();
  });

  test('shows the voice model, from the voice', async () => {
    render(<Harness initial={saved} />);
    expect(screen.getByTestId('model-chip-button')).toHaveTextContent('Sonnet');
    await open();
    expect(screen.getByTestId('model-chip-source')).toHaveTextContent(
      'com_ui_model_override_in_use_voice',
    );
  });

  test('labels a voice model that is not among the choices by a readable name, never its raw id', () => {
    mockAgent = { provider: 'Other', model: 'claude-opus-5-5' };
    render(<Harness initial={saved} />);
    expect(screen.getByTestId('model-chip-button')).toHaveTextContent('Claude Opus 5.5');
  });

  test('the project default wins over the voice and is captioned', async () => {
    mockProject = { modelOverride: 'openai/gpt' };
    render(<Harness initial={{ ...saved, chatProjectId: 'p1' } as TConversation} />);
    expect(screen.getByTestId('model-chip-button')).toHaveTextContent('GPT');
    await open();
    expect(screen.getByTestId('model-chip-source')).toHaveTextContent(
      'com_ui_model_override_in_use_project',
    );
  });

  test('the conversation override wins over the project', async () => {
    mockProject = { modelOverride: 'openai/gpt' };
    render(
      <Harness
        initial={{ ...saved, chatProjectId: 'p1', modelOverride: 'omp/opus' } as TConversation}
      />,
    );
    expect(screen.getByTestId('model-chip-button')).toHaveTextContent('Opus');
    await open();
    expect(screen.getByTestId('model-chip-source')).toHaveTextContent(
      'com_ui_model_override_in_use_conversation',
    );
    expect(screen.getByRole('menuitemradio', { name: /Opus/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  test('picking a model on a saved conversation calls the route and updates the state', async () => {
    mockMutate.mockImplementation((_vars, options) =>
      options.onSuccess({ conversationId: 'c1', modelOverride: 'openai/gpt' }),
    );
    render(<Harness initial={saved} />);
    await open();
    await userEvent.click(await screen.findByRole('menuitemradio', { name: /GPT/ }));
    expect(mockMutate).toHaveBeenCalledWith(
      { conversationId: 'c1', modelOverride: 'openai/gpt' },
      expect.any(Object),
    );
    expect(latest?.modelOverride).toBe('openai/gpt');
  });

  test('clearing calls the route with null and says what it returns to', async () => {
    mockProject = { modelOverride: 'openai/gpt' };
    mockMutate.mockImplementation((_vars, options) =>
      options.onSuccess({ conversationId: 'c1', modelOverride: null }),
    );
    render(
      <Harness
        initial={{ ...saved, chatProjectId: 'p1', modelOverride: 'omp/opus' } as TConversation}
      />,
    );
    await open();
    await userEvent.click(
      await screen.findByRole('menuitem', { name: /com_ui_model_override_use_voice_project:GPT/ }),
    );
    expect(mockMutate).toHaveBeenCalledWith(
      { conversationId: 'c1', modelOverride: null },
      expect.any(Object),
    );
    expect(latest?.modelOverride).toBeNull();
  });

  test('shows the refusal inline and keeps the previous model', async () => {
    mockMutate.mockImplementation((_vars, options) =>
      options.onError({ response: { status: 403, data: { error: 'model_not_allowed' } } }),
    );
    render(<Harness initial={saved} />);
    await open();
    await userEvent.click(await screen.findByRole('menuitemradio', { name: /GPT/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_model_override_refused');
    expect(screen.getByTestId('model-chip-button')).toHaveTextContent('Sonnet');
  });

  test('is disabled while saving', () => {
    mockLoading = true;
    render(<Harness initial={saved} />);
    expect(screen.getByTestId('model-chip-button')).toBeDisabled();
  });

  test('a new conversation keeps the choice in client state and calls no route', async () => {
    render(<Harness initial={{ ...saved, conversationId: 'new' } as TConversation} />);
    await open();
    await userEvent.click(await screen.findByRole('menuitemradio', { name: /Opus/ }));
    expect(mockMutate).not.toHaveBeenCalled();
    expect(latest?.modelOverride).toBe('omp/opus');
    expect(screen.getByTestId('model-chip-button')).toHaveTextContent('Opus');
  });

  describe('with accounts', () => {
    const accounts: TModelChoiceGroup[] = [
      {
        id: 'claude#a1',
        providerId: 'claude',
        accountId: 'a1',
        label: 'Claude di Seaview',
        name: 'Claude di Seaview',
        detail: 'tech@example.com',
        kind: 'subscription',
        service: 'claude',
        models: [
          {
            id: 'opus',
            label: 'Opus 5',
            ref: 'claude/opus#a1',
            endpoint: 'claude',
            alsoOn: ['me@example.com'],
          },
          { id: 'sonnet', label: 'Sonnet 5', ref: 'claude/sonnet#a1', endpoint: 'claude' },
        ],
      },
      {
        id: 'claude#a2',
        providerId: 'claude',
        accountId: 'a2',
        label: 'me@example.com',
        name: null,
        detail: 'me@example.com',
        kind: 'subscription',
        service: 'claude',
        models: [{ id: 'opus', label: 'Opus 5', ref: 'claude/opus#a2', endpoint: 'claude' }],
      },
      groups[1],
    ];
    const inGroup = (name: RegExp) => within(screen.getByRole('group', { name }));

    beforeEach(() => {
      mockChoices = accounts;
      mockAgent = { provider: 'claude', model: 'sonnet' };
    });

    test('draws one group per account and key, with the plan and address, or "API key", under the name', async () => {
      render(<Harness initial={saved} />);
      await open();
      const seaview = screen.getByRole('group', { name: /Claude di Seaview/ });
      expect(seaview).toHaveTextContent('com_tenant_settings_models_service_claude');
      expect(seaview).toHaveTextContent('tech@example.com');
      // The address is the heading already: it is not said twice.
      const own = screen.getByRole('group', { name: /me@example.com/ });
      expect(own.textContent?.match(/me@example\.com/g)).toHaveLength(1);
      expect(screen.getByRole('group', { name: /OpenAI/ })).toHaveTextContent(
        'com_ui_model_api_key',
      );
    });

    test('lists the same model of two accounts as two rows and picking one sends the ref with its account', async () => {
      mockMutate.mockImplementation((_vars, options) =>
        options.onSuccess({ conversationId: 'c1', modelOverride: 'claude/opus#a2' }),
      );
      render(<Harness initial={saved} />);
      await open();
      expect(screen.getAllByRole('menuitemradio', { name: /Opus 5/ })).toHaveLength(2);
      await userEvent.click(
        await inGroup(/me@example.com/).findByRole('menuitemradio', { name: /Opus 5/ }),
      );
      expect(mockMutate).toHaveBeenCalledWith(
        { conversationId: 'c1', modelOverride: 'claude/opus#a2' },
        expect.any(Object),
      );
      expect(latest?.modelOverride).toBe('claude/opus#a2');
    });

    test('marks only the row of the account that was picked', async () => {
      render(<Harness initial={{ ...saved, modelOverride: 'claude/opus#a2' } as TConversation} />);
      await open();
      expect(inGroup(/me@example.com/).getByRole('menuitemradio')).toHaveAttribute(
        'aria-checked',
        'true',
      );
      expect(
        inGroup(/Claude di Seaview/).getByRole('menuitemradio', { name: /Opus 5/ }),
      ).toHaveAttribute('aria-checked', 'false');
    });

    test('an old ref without an account marks the row only when one group holds the model, and the chip names it either way', async () => {
      const { unmount } = render(
        <Harness initial={{ ...saved, modelOverride: 'claude/sonnet' } as TConversation} />,
      );
      expect(screen.getByTestId('model-chip-button')).toHaveTextContent('Sonnet 5');
      await open();
      expect(screen.getByRole('menuitemradio', { name: /Sonnet 5/ })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      unmount();
      render(<Harness initial={{ ...saved, modelOverride: 'claude/opus' } as TConversation} />);
      expect(screen.getByTestId('model-chip-button')).toHaveTextContent('Opus 5');
      await open();
      screen
        .getAllByRole('menuitemradio', { name: /Opus 5/ })
        .forEach((row) => expect(row).toHaveAttribute('aria-checked', 'false'));
    });

    test('puts the account name in the chip title and label, not in its text', () => {
      render(<Harness initial={{ ...saved, modelOverride: 'claude/opus#a2' } as TConversation} />);
      const chip = screen.getByTestId('model-chip-button');
      expect(chip).toHaveAttribute(
        'aria-label',
        'com_ui_model_override_chip_account:Opus 5|me@example.com',
      );
      expect(chip).toHaveTextContent(/^Opus 5$/);
    });

    test('says under the selected model where the answer goes when the account reaches its limit', async () => {
      render(<Harness initial={{ ...saved, modelOverride: 'claude/opus#a1' } as TConversation} />);
      await open();
      expect(screen.getByTestId('model-also-on')).toHaveTextContent(
        'com_ui_model_also_on:me@example.com',
      );
    });

    test('says nothing about another account when the model is not selected or the server names none', async () => {
      const { unmount } = render(<Harness initial={saved} />);
      await open();
      expect(screen.queryByTestId('model-also-on')).toBeNull();
      unmount();
      mockChoices = accounts.map((group) => ({
        ...group,
        models: group.models.map(({ alsoOn: _alsoOn, ...rest }) => rest),
      }));
      render(<Harness initial={{ ...saved, modelOverride: 'claude/opus#a1' } as TConversation} />);
      await open();
      expect(screen.queryByTestId('model-also-on')).toBeNull();
    });

    test('shows the model in use as unavailable, in words, when it is a plan model no offered account holds', async () => {
      // The plan's only account holds no model the person may use: it is not drawn, it still tells which plan the model needs.
      mockChoices = [groups[1], { ...accounts[1], id: 'claude#a3', accountId: 'a3', models: [] }];
      render(
        <Harness initial={{ ...saved, modelOverride: 'claude/sonnet#a1' } as TConversation} />,
      );
      expect(screen.getByTestId('model-chip-button')).toHaveTextContent('Sonnet');
      expect(screen.getByTestId('model-chip-button')).toHaveTextContent(
        'com_ui_model_choice_needs_account_short',
      );
      await open();
      expect(await screen.findByTestId('model-chip-needs-plan')).toHaveTextContent(
        'com_ui_model_choice_needs_account',
      );
    });

    test('keeps the warning off when the plan of the missing model cannot be derived', () => {
      mockChoices = [groups[1]];
      mockAgent = { provider: 'Claude', model: 'sonnet' };
      render(
        <Harness initial={{ ...saved, modelOverride: 'claude/sonnet#a1' } as TConversation} />,
      );
      expect(screen.getByTestId('model-chip-button')).not.toHaveTextContent(
        'com_ui_model_choice_needs_account_short',
      );
    });
  });
});
