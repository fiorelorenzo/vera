import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { EModelEndpoint } from 'librechat-data-provider';
import type { TConversation, TMessage, TModelSpec } from 'librechat-data-provider';
import type { ModelGroup } from '~/components/Chat/Input/ModelChoice/modelChoice';
import RegenerateMenu from '../RegenerateMenu';

let mockVoices: TModelSpec[] = [];
let mockGroups: ModelGroup[] = [];

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/Input/useVoiceSpecs', () => ({ __esModule: true, default: () => mockVoices }));
jest.mock('~/components/Chat/Input/ModelChoice/useModelChoice', () => ({
  useModelGroups: () => ({ groups: mockGroups, choices: [], rawGroups: undefined }),
}));
jest.mock('~/data-provider', () => ({ useGetEndpointsQuery: () => ({ data: {} }) }));
jest.mock('~/Providers', () => ({ useAgentsMapContext: () => ({}) }));
jest.mock('~/components/Chat/Menus/Endpoints/components/SpecIcon', () => ({
  __esModule: true,
  default: ({ currentSpec }: { currentSpec: TModelSpec }) => (
    <span data-testid={`voice-mark-${currentSpec.name}`} />
  ),
}));

const spec = (name: string, agentId: string): TModelSpec =>
  ({
    name,
    label: name,
    preset: { endpoint: EModelEndpoint.agents, agent_id: agentId },
  }) as unknown as TModelSpec;

const model = (id: string, label: string, kind: string, groupId = 'claude') =>
  ({
    id,
    label,
    ref: `${groupId}/${id}`,
    endpoint: groupId,
    groupId,
    groupLabel: groupId,
    providerId: groupId,
    providerKind: kind,
  }) as unknown as ModelGroup['models'][number];

const group = (id: string, kind: string, models: ModelGroup['models']): ModelGroup => ({
  id,
  providerId: id,
  label: id,
  name: null,
  detail: null,
  kind,
  models,
});

const agentsConversation = {
  conversationId: 'c1',
  endpoint: EModelEndpoint.agents,
} as TConversation;

const answer = (extra: Partial<TMessage> = {}) =>
  ({
    messageId: 'a1',
    parentMessageId: 'u1',
    conversationId: 'c1',
    isCreatedByUser: false,
    model: 'agent-vera',
    ...extra,
  }) as TMessage;

function open(options: {
  message?: TMessage;
  conversation?: TConversation | null;
  onRegenerate?: jest.Mock;
}) {
  const onRegenerate = options.onRegenerate ?? jest.fn();
  render(
    <RegenerateMenu
      message={options.message ?? answer()}
      conversation={options.conversation === undefined ? agentsConversation : options.conversation}
      onRegenerate={onRegenerate}
      isLast={true}
    />,
  );
  return onRegenerate;
}

beforeEach(() => {
  mockVoices = [spec('Vera', 'agent-vera'), spec('Seaview', 'agent-seaview')];
  mockGroups = [
    group('claude', 'anthropic', [
      model('claude-sonnet', 'Claude Sonnet', 'anthropic'),
      model('claude-opus', 'Claude Opus', 'anthropic'),
    ]),
    group('openai', 'openai', [model('gpt-5', 'GPT-5', 'openai', 'openai')]),
  ];
});

describe('RegenerateMenu', () => {
  it('lists the installation voices by their marks and the models by their logos', () => {
    open({});
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_regenerate_with' }));

    const voices = within(screen.getByTestId('regenerate-voices'));
    expect(voices.getByTestId('voice-mark-Vera')).toBeInTheDocument();
    expect(voices.getByTestId('voice-mark-Seaview')).toBeInTheDocument();
    const models = within(screen.getByTestId('regenerate-models'));
    expect(models.getAllByTestId('provider-glyph')).toHaveLength(3);
    expect(models.getByText('Claude Opus')).toBeInTheDocument();
    expect(models.getByText('GPT-5')).toBeInTheDocument();
  });

  it('regenerates with the voice picked', () => {
    const onRegenerate = open({});
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_regenerate_with' }));

    fireEvent.click(screen.getByTestId('regenerate-voice-agent-seaview'));

    expect(onRegenerate).toHaveBeenCalledWith({
      voice: { agentId: 'agent-seaview', spec: 'Seaview', iconURL: undefined },
    });
  });

  it('regenerates on the model picked', () => {
    const onRegenerate = open({});
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_regenerate_with' }));

    fireEvent.click(screen.getByTestId('regenerate-model-claude/claude-opus'));

    expect(onRegenerate).toHaveBeenCalledWith({ model: 'claude/claude-opus' });
  });

  it('marks the voice that wrote the answer and the model it ran on', () => {
    open({ message: answer({ metadata: { model: 'claude/claude-opus' } }) });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_regenerate_with' }));

    const marked = (testId: string) =>
      screen.getByTestId(testId).querySelector('svg.lucide-check') != null;
    expect(marked('regenerate-voice-agent-vera')).toBe(true);
    expect(marked('regenerate-voice-agent-seaview')).toBe(false);
    expect(marked('regenerate-model-claude/claude-opus')).toBe(true);
    expect(marked('regenerate-model-claude/claude-sonnet')).toBe(false);
  });

  it('offers only the models when the installation has a single voice', () => {
    mockVoices = [spec('Vera', 'agent-vera')];
    open({});
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_regenerate_with' }));

    expect(screen.queryByTestId('regenerate-voices')).toBeNull();
    expect(screen.getByTestId('regenerate-models')).toBeInTheDocument();
  });

  it('is not drawn when there is nothing to choose, or outside an agents conversation', () => {
    mockVoices = [spec('Vera', 'agent-vera')];
    mockGroups = [];
    const { unmount } = render(
      <RegenerateMenu
        message={answer()}
        conversation={agentsConversation}
        onRegenerate={jest.fn()}
        isLast
      />,
    );
    expect(screen.queryByTestId('regenerate-with-button')).toBeNull();
    unmount();

    mockVoices = [spec('Vera', 'agent-vera'), spec('Seaview', 'agent-seaview')];
    render(
      <RegenerateMenu
        message={answer()}
        conversation={{ conversationId: 'c1', endpoint: EModelEndpoint.openAI } as TConversation}
        onRegenerate={jest.fn()}
        isLast
      />,
    );
    expect(screen.queryByTestId('regenerate-with-button')).toBeNull();
  });
});
