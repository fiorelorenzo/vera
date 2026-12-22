/** TENANT-ONLY: who re-reads a payment, within a person's grants (docs/write-approval-gate.md). */
jest.mock('~/server/services/tenantChoices', () => ({ fetchChoices: jest.fn() }));
jest.mock('~/server/services/tenantDelegatedModel', () => ({ planServes: jest.fn() }));
jest.mock('~/models', () => ({ getMessages: jest.fn() }));

const { fetchChoices } = require('~/server/services/tenantChoices');
const db = require('~/models');
const { secondReadFor } = require('..');

const PROVIDERS = {
  openai: { 'gpt-5': { providerId: 'other', providerKind: 'openai' } },
  anthropic: {
    'claude-opus-5': { providerId: 'key', providerKind: 'anthropic' },
    'claude-sonnet-5': { providerId: 'key', providerKind: 'anthropic' },
    'claude-haiku-4-5': { providerId: 'key', providerKind: 'anthropic' },
  },
};
const SETTING = {
  model: 'key/claude-sonnet-5',
  ranked: ['key/claude-opus-5', 'key/claude-sonnet-5', 'key/claude-haiku-4-5'],
};
const granted = (...ids) => [{ providerId: 'key', models: ids.map((id) => ({ id })) }];
const payment = {
  type: 'tool_approval',
  action_requests: [
    { name: 'create_payment_mcp_bank', arguments: { amount: 1200 }, tool_call_id: 'pay-1' },
  ],
  review_configs: [],
};
const answer = { text: '{"calls":[{"id":"pay-1","agrees":false,"remark":"120, not 1200."}]}' };

const read = (params) =>
  secondReadFor({
    payload: payment,
    user: { id: 'u1', email: 'member@example.com' },
    voice: { endpoint: 'anthropic', model: 'claude-opus-5' },
    conversationId: 'c1',
    messageId: 'answer-1',
    leaves: ['m1'],
    guardClass: () => undefined,
    turn: () => [{ isCreatedByUser: true, text: 'pay the 120 euro invoice' }],
    ...params,
  });

beforeEach(() => {
  jest.clearAllMocks();
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify(PROVIDERS);
  process.env.TENANT_SECOND_READ = JSON.stringify(SETTING);
  db.getMessages.mockResolvedValue([]);
  fetchChoices.mockResolvedValue(granted('claude-sonnet-5', 'claude-haiku-4-5'));
});

afterEach(() => {
  delete process.env.TENANT_MODEL_PROVIDERS;
  delete process.env.TENANT_SECOND_READ;
});

it('asks the job’s model, files the spend and answers its remark', async () => {
  const complete = jest.fn().mockResolvedValue(answer);
  const onUsage = jest.fn();
  await expect(read({ complete, onUsage })).resolves.toEqual({
    'pay-1': { state: 'remark', text: '120, not 1200.' },
  });
  expect(complete.mock.calls[0][0]).toMatchObject({
    model: 'key/claude-sonnet-5',
    context: 'second-read',
    quick: true,
    ledger: { conversationId: 'c1', messageId: 'answer-1' },
  });
  expect(onUsage).toHaveBeenCalledWith(answer);
});

it('falls to another model the person may use when they have no grant for the job’s', async () => {
  fetchChoices.mockResolvedValue(granted('claude-haiku-4-5'));
  const complete = jest.fn().mockResolvedValue(answer);
  await read({ complete });
  expect(complete.mock.calls[0][0].model).toBe('key/claude-haiku-4-5');
});

it('never re-reads a helper’s call with the helper’s own model', async () => {
  const complete = jest.fn().mockResolvedValue(answer);
  await read({ complete, caller: { endpoint: 'anthropic', model: 'claude-sonnet-5' } });
  expect(complete.mock.calls[0][0].model).toBe('key/claude-haiku-4-5');
});

it('never falls back to a provider the chat does not use', async () => {
  process.env.TENANT_SECOND_READ = JSON.stringify({
    ...SETTING,
    ranked: ['other/gpt-5', ...SETTING.ranked],
  });
  fetchChoices.mockResolvedValue([{ providerId: 'other', models: [{ id: 'gpt-5' }] }]);
  const complete = jest.fn();
  await expect(read({ complete })).resolves.toEqual({ 'pay-1': { state: 'unread' } });
  expect(complete).not.toHaveBeenCalled();
});

it('says it was not re-read where the person may use no model but the one that made the call', async () => {
  fetchChoices.mockResolvedValue(null);
  const complete = jest.fn();
  await expect(read({ complete })).resolves.toEqual({ 'pay-1': { state: 'unread' } });
  expect(complete).not.toHaveBeenCalled();
});

it('says it was not re-read when the second model is missing or unreachable', async () => {
  const complete = jest.fn().mockRejectedValue(new Error('no such model'));
  await expect(read({ complete })).resolves.toEqual({ 'pay-1': { state: 'unread' } });
});

it('does not hold the pause past its budget for a slow second model', async () => {
  const complete = jest.fn(() => Promise.withResolvers().promise);
  await expect(read({ complete, budgetMs: 10 })).resolves.toEqual({ 'pay-1': { state: 'unread' } });
});

it('says nothing for a message, and nothing where the tenant names no model for the job', async () => {
  const complete = jest.fn();
  await expect(
    read({
      complete,
      payload: {
        ...payment,
        action_requests: [
          { name: 'send_gmail_message_mcp_google', arguments: {}, tool_call_id: 'send-1' },
        ],
      },
    }),
  ).resolves.toBeUndefined();
  delete process.env.TENANT_SECOND_READ;
  await expect(read({ complete })).resolves.toBeUndefined();
  expect(complete).not.toHaveBeenCalled();
});
