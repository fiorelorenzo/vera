jest.mock('../tenantChoices', () => ({
  fetchChoices: jest.fn(),
  fetchJobModel: jest.fn(),
  keepRoute: jest.fn(),
  settingsConfigured: jest.fn(),
}));
jest.mock('../tenantAccess', () => ({
  canUseVoice: (user, voice) => !user?.denied?.includes(voice),
}));
jest.mock('@librechat/api', () => ({
  accountPrefixes: jest.fn(),
  personLanguage: jest.requireActual('../../../../packages/api/src/utils/personLanguage.ts')
    .personLanguage,
  getModelMaxTokens: (model) => (model === 'gpt-small' ? 128000 : undefined),
}));
const { accountPrefixes } = require('@librechat/api');
const { fetchChoices, fetchJobModel, keepRoute, settingsConfigured } = require('../tenantChoices');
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
  chatgpt: {
    'gpt-small': { providerId: 'codex', providerKind: 'subscription', service: 'codex' },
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

/** The Settings service answers `ref` for every job; `null` is a service that does not answer. */
const answers = (ref, extra) =>
  fetchJobModel.mockImplementation(async (_user, job) =>
    ref === undefined ? null : { job, ref, ...extra },
  );

beforeEach(() => {
  jest.clearAllMocks();
  settingsConfigured.mockReturnValue(true);
  answers(undefined);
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

  it('takes the model the service answers for the person, its accounts kept for the first call', async () => {
    const route = { service: 'codex', accounts: [{ id: 'mine.json', prefix: 'a' }] };
    answers('codex/gpt-small', { route });
    const user = { ...USER, subscriptionAccount: 'mine.json' };
    const delegated = await run(stored('agent_posts', 'plan'), user);
    /** The window is the voice's, and never more than the model it moved to takes. */
    expect(delegated).toMatchObject({
      provider: 'chatgpt',
      model: 'gpt-small',
      model_parameters: { model: 'gpt-small', maxContextTokens: 128000 },
    });
    expect(fetchJobModel).toHaveBeenCalledWith(user, 'voice:posts', {
      choice: null,
      account: 'mine.json',
      route: true,
    });
    expect(keepRoute).toHaveBeenCalledWith(
      user,
      expect.objectContaining({ modelId: 'gpt-small' }),
      route,
      'mine.json',
    );
    expect(accountPrefixes).not.toHaveBeenCalled();
  });

  it("keeps the voice's model where the person has nothing that can do the job", async () => {
    answers(null, { reason: 'no_model' });
    const agent = stored('agent_posts', 'plan');
    expect(await run(agent)).toBe(agent);
  });

  it('runs a helper on the model the service answers for its job, the helper’s own off a plan', async () => {
    process.env.TENANT_HELPER_JOBS = JSON.stringify({ agent_helper: 'reading' });
    answers('codex/gpt-small');
    const helper = { ...stored('agent_helper', 'plan'), model: 'claude-sonnet-5' };
    await expect(run(helper)).resolves.toMatchObject({ provider: 'chatgpt', model: 'gpt-small' });
    expect(fetchJobModel.mock.calls[0][1]).toBe('reading');
    fetchJobModel.mockClear();
    const onKey = stored('agent_helper');
    expect(await run(onKey)).toBe(onKey);
    settingsConfigured.mockReturnValue(false);
    expect(await run(helper)).toBe(helper);
    expect(fetchJobModel).not.toHaveBeenCalled();
    delete process.env.TENANT_HELPER_JOBS;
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
  const title = async (preference, account, endpoint = 'plan') => {
    person(preference);
    const user = account ? { ...USER, subscriptionAccount: account } : { ...USER };
    const own = { endpoint, model: 'claude-opus-5' };
    return (await titleModelFor({ user, endpoint, model: 'claude-sonnet-5', own })).model;
  };

  it("is the title model where the person's plan routes it, else the conversation's own", async () => {
    expect(await title()).toBe('claude-sonnet-5');
    expect(await title({ switching: false, preferred: 'A' })).toBe('claude-opus-5');
    expect(await title({}, 'A')).toBe('claude-opus-5');
  });

  it('is a model of the person’s own where their plan does not serve the title model', async () => {
    person({ switching: false, preferred: 'A' });
    answers('codex/gpt-small');
    await expect(
      titleModelFor({
        user: { ...USER },
        endpoint: 'plan',
        model: 'claude-sonnet-5',
        own: { endpoint: 'plan', model: 'claude-opus-5' },
      }),
    ).resolves.toEqual({ endpoint: 'chatgpt', model: 'gpt-small' });
    expect(fetchJobModel.mock.calls[0].slice(1)).toEqual([
      'titles',
      { chat: 'plan/claude-opus-5', account: undefined, route: true },
    ]);
  });

  it('is the job’s model for a run Vera moved, though no title model sits on its endpoint', async () => {
    answers('codex/gpt-small');
    const own = { endpoint: 'chatgpt', model: 'gpt-strong' };
    await expect(
      titleModelFor({ user: { ...USER }, endpoint: 'chatgpt', own, moved: true }),
    ).resolves.toEqual({ endpoint: 'chatgpt', model: 'gpt-small' });
    expect(fetchJobModel.mock.calls[0][1]).toBe('titles');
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

  it('asks the service with it, and runs on what it answers', async () => {
    answers('claude/claude-opus-5');
    const agent = stored('agent_posts');
    await expect(run(agent, choosing('claude/claude-opus-5'))).resolves.toBe(agent);
    expect(fetchJobModel.mock.calls[0][2]).toMatchObject({ choice: 'claude/claude-opus-5' });
  });

  it("takes the installation's where the service does not answer", async () => {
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
