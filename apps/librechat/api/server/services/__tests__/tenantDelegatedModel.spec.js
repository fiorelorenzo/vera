jest.mock('../tenantChoices', () => ({ fetchChoices: jest.fn() }));
jest.mock('../tenantAccess', () => ({
  canUseVoice: (user, voice) => !user?.denied?.includes(voice),
}));
jest.mock('@librechat/api', () => ({
  accountPrefixes: jest.fn(),
  personLanguage: jest.requireActual('../../../../packages/api/src/utils/personLanguage.ts')
    .personLanguage,
}));
const { accountPrefixes } = require('@librechat/api');
const { fetchChoices } = require('../tenantChoices');
const {
  delegatedAgent,
  delegatedVoicesOf,
  createDelegatedModelHandler,
  titleModelFor,
} = require('../tenantDelegatedModel');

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
const USER = { id: 'u1', email: 'sam@example.com' };
const stored = (id, provider = 'anthropic') => ({
  id,
  provider,
  model: 'claude-opus-5',
  model_parameters: { model: 'claude-opus-5', maxContextTokens: 200000, web_search: true },
});
const run = (agent, user = { ...USER }) => delegatedAgent({ user, appConfig, agent });

/**
 * One person with two accounts of the plan, earliest first: A holds the strong model only, B both. `switching` and `preferred` are their
 * stored preference; the route and the picker groups answer as the Settings service does for it (`accounts.mjs`, `candidates`).
 */
const ACCOUNTS = { A: ['claude-opus-5'], B: ['claude-opus-5', 'claude-sonnet-5'] };
function person({ switching = true, preferred = null } = {}) {
  accountPrefixes.mockImplementation(async ({ model, account }) => {
    const usable = Object.keys(ACCOUNTS).filter((id) => ACCOUNTS[id].includes(model));
    if (usable.includes(account)) {
      return switching ? [account, ...usable.filter((id) => id !== account)] : [account];
    }
    if (switching) return usable;
    if (preferred != null) return usable.filter((id) => id === preferred);
    return usable.slice(0, 1);
  });
  fetchChoices.mockResolvedValue(
    Object.entries(ACCOUNTS).map(([accountId, models]) => ({
      providerId: 'plan',
      accountId,
      models: models.map((id) => ({ id, ref: `plan/${id}#${accountId}` })),
    })),
  );
}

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
    expect(accountPrefixes).not.toHaveBeenCalled();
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
});

describe('a delegated run on a plan', () => {
  beforeEach(() => {
    process.env.TENANT_DELEGATED_MODELS = JSON.stringify({ posts: 'plan/claude-sonnet-5' });
  });
  const modelFor = async (preference, account) => {
    person(preference);
    const user = account ? { ...USER, subscriptionAccount: account } : { ...USER };
    return (await run(stored('agent_posts', 'plan'), user)).model;
  };

  it("runs a helper on its voice's model when the plan does not serve the helper's own", async () => {
    process.env.TENANT_HELPER_MODELS = JSON.stringify({ agent_helper: 'plan/claude-opus-5' });
    const helper = { ...stored('agent_helper', 'plan'), model: 'claude-sonnet-5' };
    person({});
    expect((await run(helper, { ...USER })).model).toBe('claude-sonnet-5');
    person({ switching: false, preferred: 'A' });
    expect((await run(helper, { ...USER })).model).toBe('claude-opus-5');
    delete process.env.TENANT_HELPER_MODELS;
  });

  it('takes the faster model where routing has an account for it', async () => {
    expect(await modelFor()).toBe('claude-sonnet-5');
    expect(await modelFor({}, 'B')).toBe('claude-sonnet-5');
    expect(await modelFor({ switching: false, preferred: 'B' })).toBe('claude-sonnet-5');
  });

  it("keeps the voice's model when the switch is off and the preferred account lacks the faster one, though another account holds it", async () => {
    expect(await modelFor({ switching: false, preferred: 'A' })).toBe('claude-opus-5');
  });

  it("keeps the voice's model when the chat is pinned to an account that lacks the faster one, so no other account is spent", async () => {
    expect(await modelFor({}, 'A')).toBe('claude-opus-5');
    expect(await modelFor({ switching: false }, 'A')).toBe('claude-opus-5');
  });

  it("keeps the voice's model when the Settings service cannot be asked", async () => {
    accountPrefixes.mockResolvedValue(null);
    expect((await run(stored('agent_posts', 'plan'))).model).toBe('claude-opus-5');
  });

  it('asks routing once a request, however many subagents it describes', async () => {
    person();
    const user = { ...USER };
    await run(stored('agent_posts', 'plan'), user);
    await run(stored('agent_posts', 'plan'), user);
    expect(accountPrefixes).toHaveBeenCalledTimes(1);
  });
});

describe('the model a title is written with', () => {
  const title = (preference, account, endpoint = 'plan') => {
    person(preference);
    const user = account ? { ...USER, subscriptionAccount: account } : { ...USER };
    return titleModelFor({ user, endpoint, model: 'claude-sonnet-5', own: 'claude-opus-5' });
  };

  it("is the title model where the person's plan routes it, else the conversation's own", async () => {
    expect(await title()).toBe('claude-sonnet-5');
    expect(await title({ switching: false, preferred: 'A' })).toBe('claude-opus-5');
    expect(await title({}, 'A')).toBe('claude-opus-5');
  });

  it('is the title model on a key, whoever asks', async () => {
    expect(await title({ switching: false, preferred: 'A' }, undefined, 'anthropic')).toBe(
      'claude-sonnet-5',
    );
  });
});

describe("a person's own model for delegated work", () => {
  const granted = () =>
    fetchChoices.mockResolvedValue([{ providerId: 'claude', models: [{ id: 'claude-opus-5' }] }]);
  const choosing = (model) => ({
    ...USER,
    personalization: { delegatedModels: [{ voice: 'posts', model }] },
  });

  it('runs on it while their role grants it', async () => {
    granted();
    const agent = stored('agent_posts');
    await expect(run(agent, choosing('claude/claude-opus-5'))).resolves.toBe(agent);
  });

  it("takes the installation's where the grant is gone", async () => {
    fetchChoices.mockResolvedValue([]);
    await expect(
      run(stored('agent_posts'), choosing('claude/claude-opus-5')),
    ).resolves.toMatchObject({ model: 'claude-sonnet-5' });
  });

  it('lists the delegated voices the role allows, with the installation model named', () => {
    expect(delegatedVoicesOf(USER)).toEqual([{ voice: 'posts', label: 'Claude Sonnet 5' }]);
    expect(delegatedVoicesOf({ ...USER, denied: ['posts'] })).toEqual([]);
  });

  const put = async (body, user = USER) => {
    const updateUser = jest.fn().mockResolvedValue({});
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await createDelegatedModelHandler(updateUser)({ user, body, headers: {} }, res);
    return { updateUser, status: res.status.mock.calls[0][0] };
  };

  it('stores a granted model, and null takes the choice out', async () => {
    granted();
    const set = await put({ voice: 'posts', model: 'claude/claude-opus-5' });
    expect(set.status).toBe(200);
    expect(set.updateUser).toHaveBeenCalledWith('u1', {
      'personalization.delegatedModels': [{ voice: 'posts', model: 'claude/claude-opus-5' }],
    });
    const cleared = await put({ voice: 'posts', model: null }, choosing('claude/claude-opus-5'));
    expect(cleared.updateUser).toHaveBeenCalledWith('u1', {
      'personalization.delegatedModels': [],
    });
  });

  it('refuses a model the person was not granted, and a voice that is not theirs or not delegated', async () => {
    granted();
    for (const [body, user] of [
      [{ voice: 'posts', model: 'claude/claude-sonnet-5' }, USER],
      [{ voice: 'chat', model: null }, USER],
      [
        { voice: 'posts', model: null },
        { ...USER, denied: ['posts'] },
      ],
    ]) {
      const refused = await put(body, user);
      expect(refused.status).toBe(403);
      expect(refused.updateUser).not.toHaveBeenCalled();
    }
  });
});
