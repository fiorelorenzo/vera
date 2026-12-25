const mockInitialize = jest.fn(() => ({}));

jest.mock('@librechat/agents', () => ({ initializeModel: (...args) => mockInitialize(...args) }));
jest.mock('@librechat/api', () => ({
  getProviderConfig: () => ({
    getOptions: async () => ({ llmConfig: { maxRetries: 6, clientOptions: { maxRetries: 2 } } }),
  }),
  omitTitleOptions: new Set(),
  createSafeUser: (user) => ({ ...user }),
}));
jest.mock('~/server/services/tenantModel', () => ({ effortModels: () => ({}) }));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: async () => ({}) }));
jest.mock('~/models', () => ({}));

const { clientFor } = require('../model');

const target = { endpoint: 'anthropic', modelId: 'sonnet' };

it('has a client that must not retry try once, at both layers', async () => {
  await clientFor({ model: 'claude/sonnet', noRetry: true }, { id: 'alice' }, target);
  const { clientOptions } = mockInitialize.mock.calls[0][0];
  expect(clientOptions.maxRetries).toBe(0);
  expect(clientOptions.clientOptions.maxRetries).toBe(0);
});
