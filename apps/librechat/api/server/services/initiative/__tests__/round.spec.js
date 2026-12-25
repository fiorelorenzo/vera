const mockInvoke = jest.fn();
const mockSpend = jest.fn().mockResolvedValue();
const mockFetchJobModel = jest.fn();
const mockKeepRoute = jest.fn();
const mockClientFor = jest.fn().mockReturnValue(true);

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
      model: { bindTools: () => ({ invoke: (...args) => mockInvoke(...args) }) },
      appConfig: {},
      user: {},
    },
  spend: (...args) => mockSpend(...args),
  usageOf: () => ({ promptTokens: 7, completionTokens: 3 }),
}));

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
