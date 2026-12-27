/**
 * Whether a model can answer a person before their first chat (`firstMinutes.js`): the screen that sends an administrator to
 * choose the models shows only where their turn would fail.
 */
const mockGetOptions = jest.fn();
const mockVoiceModelFor = jest.fn();
const mockGetAgent = jest.fn();

jest.mock('@librechat/api', () => ({
  getProviderConfig: () => ({ getOptions: mockGetOptions }),
}));
jest.mock('~/models', () => ({ getAgent: (...args) => mockGetAgent(...args) }));
jest.mock('~/server/services/tenantModel', () => ({
  voiceModelFor: (...args) => mockVoiceModelFor(...args),
}));

const { canAnswer } = require('../firstMinutes');

const request = () => ({
  user: { id: 'ada' },
  config: {
    modelSpecs: { list: [{ name: 'vera', softDefault: true, preset: { agent_id: 'agent_v' } }] },
  },
});

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.TENANT_MODEL_PROVIDERS;
  mockGetAgent.mockResolvedValue({ id: 'agent_v', provider: 'anthropic', model: 'model-a' });
  mockVoiceModelFor.mockResolvedValue(null);
});

it('is yes where the endpoint of the model builds, and no where it has no key', async () => {
  mockGetOptions.mockResolvedValue({});
  await expect(canAnswer(request())).resolves.toBe(true);
  mockGetOptions.mockRejectedValue(new Error('Anthropic API key not provided'));
  await expect(canAnswer(request())).resolves.toBe(false);
});

it('on a plan is no where the turn would be refused, and leaves the person untouched', async () => {
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
    anthropic: { 'model-a': { providerKind: 'subscription' } },
  });
  mockVoiceModelFor.mockImplementation(async ({ user }) => {
    user.subscriptionRefusal = 'no_model';
    return null;
  });
  const req = request();
  await expect(canAnswer(req)).resolves.toBe(false);
  expect(req.user.subscriptionRefusal).toBeUndefined();
  mockVoiceModelFor.mockResolvedValue(null);
  await expect(canAnswer(request())).resolves.toBe(true);
});

it('holds nobody where there is no first agent to tell by', async () => {
  await expect(canAnswer({ user: {}, config: { modelSpecs: { list: [] } } })).resolves.toBe(true);
  expect(mockGetOptions).not.toHaveBeenCalled();
});
