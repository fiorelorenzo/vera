const mockInvoke = jest.fn().mockResolvedValue({
  content: '{"prompts":[]}',
  usage_metadata: { input_tokens: 1, output_tokens: 1 },
});
const mockOptions = jest.fn(async () => ({ provider: 'anthropic', llmConfig: {} }));
const mockInitialize = jest.fn(() => ({ invoke: mockInvoke }));

jest.mock('@librechat/agents', () => ({ initializeModel: (...a) => mockInitialize(...a) }));
jest.mock('@librechat/api', () => ({
  getProviderConfig: () => ({ getOptions: (...a) => mockOptions(...a) }),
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

  it('has a quick call think as little as its model allows, and leaves the others and other models alone', async () => {
    const routes = async () => ['acct-alice'];
    const sent = () => mockOptions.mock.calls.at(-1)[0].model_parameters;
    process.env.TENANT_EFFORT_MODELS = JSON.stringify({
      'plan/haiku': { quick: { effort: 'low' }, deep: { effort: 'xhigh' } },
    });
    await completeForPerson({ ...request, quick: true }, alice, routes);
    expect(sent()).toEqual({ model: 'haiku', effort: 'low' });
    await completeForPerson(request, alice, routes);
    expect(sent()).toEqual({ model: 'haiku' });
    delete process.env.TENANT_EFFORT_MODELS;
    await completeForPerson({ ...request, quick: true }, alice, routes);
    expect(sent()).toEqual({ model: 'haiku' });
  });
});
