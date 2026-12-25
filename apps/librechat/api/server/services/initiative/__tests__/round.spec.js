const mockInvoke = jest.fn();
const mockSpend = jest.fn().mockResolvedValue();
const mockFetchJobModel = jest.fn();
const mockKeepRoute = jest.fn();
const mockClientFor = jest.fn().mockReturnValue(true);
const mockLlmType = jest.fn();

jest.mock('~/models', () => ({}));
jest.mock('~/server/services/matters', () => ({}));
jest.mock('~/server/services/tenantMcpCall', () => ({}));
jest.mock('~/server/services/tenantChoices', () => ({
  fetchJobModel: (...args) => mockFetchJobModel(...args),
  keepRoute: (...args) => mockKeepRoute(...args),
}));
jest.mock('~/server/services/tenantModel', () => ({
  resolveRef: () => ({ providerKind: 'subscription', modelId: 'sonnet', endpoint: 'anthropic' }),
}));
jest.mock('~/server/services/quickPrompts/model', () => ({
  clientFor: async (request) =>
    mockClientFor(request) && {
      model: {
        _llmType: () => mockLlmType(),
        bindTools: () => ({ invoke: (...args) => mockInvoke(...args) }),
      },
      appConfig: {},
      user: {},
    },
  spend: (...args) => mockSpend(...args),
  usageOf: () => ({ promptTokens: 7, completionTokens: 3 }),
}));

const path = require('path');
const { AIMessage, HumanMessage, SystemMessage, ToolMessage } = require('@langchain/core/messages');
/** What the Anthropic client makes of the messages: the request itself. */
const { _convertMessagesToAnthropicPayload: convert } = require(
  path.join(
    path.dirname(require.resolve('@librechat/agents')),
    'llm/anthropic/utils/message_inputs.cjs',
  ),
);
const { modelFor } = require('../round');

const person = { id: 'alice' };

it('books every step as initiative on a background account, and stops when the plan fills up', async () => {
  const call = await modelFor({ person, ref: 'claude/sonnet' }, [{ name: 'read' }]);
  expect(mockClientFor).toHaveBeenCalledWith(expect.objectContaining({ noRetry: true }));
  mockInvoke.mockResolvedValue({ content: '' });
  mockFetchJobModel.mockResolvedValueOnce({
    ref: 'claude/sonnet',
    route: { service: 'claude', accounts: [{ id: 'a', prefix: 'p' }] },
  });
  expect((await call([], undefined)).used).toBe(10);
  expect(mockFetchJobModel).toHaveBeenCalledWith(person, 'initiative', {
    background: true,
    route: true,
  });
  expect(mockKeepRoute).toHaveBeenCalledTimes(1);
  expect(mockSpend.mock.calls[0][4]).toBe('initiative');

  mockFetchJobModel.mockResolvedValueOnce({ ref: null, reason: 'window' });
  await expect(call([], undefined)).rejects.toThrow('window');
  expect(mockInvoke).toHaveBeenCalledTimes(1);
});

it('marks the instructions and the latest message for the cache, a tool answer as much as any', async () => {
  mockLlmType.mockReturnValue('anthropic');
  mockInvoke.mockReset().mockResolvedValue({ content: '' });
  mockFetchJobModel.mockResolvedValue({
    ref: 'claude/sonnet',
    route: { service: 'claude', accounts: [{ id: 'a', prefix: 'p' }] },
  });
  const call = await modelFor({ person, ref: 'claude/sonnet' }, [{ name: 'read' }]);
  await call([
    new SystemMessage('Look around.'),
    new HumanMessage('Start.'),
    new AIMessage({ content: '', tool_calls: [{ id: 't1', name: 'read', args: {} }] }),
    new ToolMessage({ content: 'a long answer', tool_call_id: 't1', name: 'read' }),
  ]);
  const request = convert(mockInvoke.mock.calls[0][0]);
  const mark = { type: 'ephemeral' };
  expect(request.system[0].cache_control).toEqual(mark);
  expect(request.messages.at(-1).content.at(-1)).toMatchObject({
    type: 'tool_result',
    cache_control: mark,
  });
  expect(JSON.stringify(request.messages.slice(0, -1))).not.toContain('cache_control');
});
