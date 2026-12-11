const mockInvoke = jest.fn().mockResolvedValue({
  content: '{"prompts":[]}',
  usage_metadata: { input_tokens: 1, output_tokens: 1 },
});
const mockInitialize = jest.fn(() => ({ invoke: mockInvoke }));

jest.mock('@librechat/agents', () => ({ initializeModel: (...a) => mockInitialize(...a) }));
jest.mock('@librechat/api', () => ({
  getProviderConfig: () => ({ getOptions: async () => ({ provider: 'anthropic', llmConfig: {} }) }),
  omitTitleOptions: new Set(),
  createSafeUser: (u) => u,
  getBalanceConfig: () => ({}),
  getTransactionsConfig: () => ({}),
  ledgerTags: () => ({}),
  accountPrefixes: jest.fn(),
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: async () => ({}) }));
jest.mock('~/models', () => ({ spendTokens: jest.fn() }));

const { completeForPerson } = require('../model');

const request = { system: 's', user: 'u', model: 'plan/haiku' };
const alice = { _id: 'a1', email: 'alice@example.com' };
const bob = { _id: 'b1', email: 'bob@example.com' };

describe('a quick-prompts call on a plan model', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
      anthropic: { haiku: { providerId: 'plan', providerKind: 'subscription', service: 'claude' } },
    });
  });

  it('asks for the accounts of that person and of nobody else, and calls when they hold one', async () => {
    const routes = jest.fn(async ({ uid }) => (uid === 'a1' ? ['acct-alice'] : ['acct-other']));
    await completeForPerson(request, alice, routes);
    expect(routes).toHaveBeenCalledTimes(1);
    expect(routes).toHaveBeenCalledWith({
      service: 'claude',
      uid: 'a1',
      email: 'alice@example.com',
      model: 'haiku',
    });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('skips a person with no account: no call, a no_account refusal', async () => {
    const routes = jest.fn(async ({ uid }) => (uid === 'a1' ? ['acct-alice'] : []));
    await expect(completeForPerson(request, bob, routes)).rejects.toMatchObject({
      code: 'no_account',
    });
    expect(mockInitialize).not.toHaveBeenCalled();
    expect(routes).toHaveBeenCalledWith(expect.objectContaining({ uid: 'b1' }));
    expect(routes).not.toHaveBeenCalledWith(expect.objectContaining({ uid: 'a1' }));
  });

  it('skips a person when the Settings service cannot be asked', async () => {
    await expect(completeForPerson(request, alice, async () => null)).rejects.toMatchObject({
      code: 'no_account',
    });
    await expect(
      completeForPerson(request, alice, async () => {
        throw new Error('down');
      }),
    ).rejects.toMatchObject({ code: 'no_account' });
    expect(mockInitialize).not.toHaveBeenCalled();
  });
});
