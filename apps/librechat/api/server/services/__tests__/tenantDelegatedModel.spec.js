jest.mock('../tenantChoices', () => ({ fetchChoices: jest.fn() }));
const { fetchChoices } = require('../tenantChoices');
const { delegatedAgent } = require('../tenantDelegatedModel');

const PROVIDERS = {
  anthropic: {
    'claude-opus-5': { providerId: 'claude', providerKind: 'anthropic' },
    'claude-sonnet-5': { providerId: 'claude', providerKind: 'anthropic' },
  },
  plan: {
    'claude-opus-5': { providerId: 'plan', providerKind: 'subscription', service: 'claude' },
    'claude-sonnet-5': { providerId: 'plan', providerKind: 'subscription', service: 'claude' },
  },
};
const appConfig = {
  modelSpecs: {
    list: [
      { name: 'chat', preset: { agent_id: 'agent_chat' } },
      { name: 'posts', preset: { agent_id: 'agent_posts' } },
    ],
  },
};
const USER = { email: 'sam@example.com' };
const stored = (id, provider = 'anthropic') => ({
  id,
  provider,
  model: 'claude-opus-5',
  model_parameters: { model: 'claude-opus-5', maxContextTokens: 200000, web_search: true },
});
const run = (agent, user = { ...USER }) => delegatedAgent({ user, appConfig, agent });
const group = (models) => [
  { providerId: 'plan', models: models.map((id) => ({ id, ref: `plan/${id}` })) },
];

beforeEach(() => {
  jest.clearAllMocks();
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify(PROVIDERS);
  process.env.TENANT_DELEGATED_MODELS = JSON.stringify({ posts: 'claude/claude-sonnet-5' });
});

describe('a delegated run of a voice', () => {
  it('goes to the faster model, keeping the rest of the record and leaving the stored one alone', async () => {
    const agent = stored('agent_posts');
    const delegated = await run(agent);
    expect(delegated).toMatchObject({ id: 'agent_posts', model: 'claude-sonnet-5' });
    expect(delegated.model_parameters).toEqual({
      model: 'claude-sonnet-5',
      maxContextTokens: 200000,
      web_search: true,
    });
    expect(agent.model).toBe('claude-opus-5');
  });

  it('keeps its own model when its voice has none set for delegated work, or it is no voice', async () => {
    for (const id of ['agent_chat', 'agent_personal']) {
      const agent = stored(id);
      expect(await run(agent)).toBe(agent);
    }
    delete process.env.TENANT_DELEGATED_MODELS;
    const agent = stored('agent_posts');
    expect(await run(agent)).toBe(agent);
  });

  it("keeps the voice's model for a person whose plan accounts hold it and not the faster one", async () => {
    process.env.TENANT_DELEGATED_MODELS = JSON.stringify({ posts: 'plan/claude-sonnet-5' });
    const agent = stored('agent_posts', 'plan');
    fetchChoices.mockResolvedValue(group(['claude-opus-5']));
    expect(await run(agent)).toBe(agent);
    fetchChoices.mockResolvedValue(group(['claude-opus-5', 'claude-sonnet-5']));
    expect((await run(agent)).model).toBe('claude-sonnet-5');
  });

  it('asks what a person may pick once a request, however many subagents it describes', async () => {
    process.env.TENANT_DELEGATED_MODELS = JSON.stringify({ posts: 'plan/claude-sonnet-5' });
    fetchChoices.mockResolvedValue(group(['claude-opus-5', 'claude-sonnet-5']));
    const user = { ...USER };
    await run(stored('agent_posts', 'plan'), user);
    await run(stored('agent_posts', 'plan'), user);
    expect(fetchChoices).toHaveBeenCalledTimes(1);
  });
});
