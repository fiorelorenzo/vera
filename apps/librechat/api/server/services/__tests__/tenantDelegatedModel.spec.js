jest.mock('../tenantChoices', () => ({
  fetchChoices: jest.fn(),
  fetchJobModel: jest.fn(),
  fetchTurnModels: jest.fn(),
  keepRoute: jest.fn(),
  settingsConfigured: jest.fn(),
}));
jest.mock('@librechat/api', () => ({
  accountPrefixes: jest.fn(),
  personLanguage: jest.requireActual('../../../../packages/api/src/utils/personLanguage.ts')
    .personLanguage,
  getModelMaxTokens: (model) => (model === 'gpt-small' ? 128000 : undefined),
}));
const { accountPrefixes } = require('@librechat/api');
const {
  fetchChoices,
  fetchJobModel,
  fetchTurnModels,
  keepRoute,
  settingsConfigured,
} = require('../tenantChoices');
const { askTurn } = require('../tenantTurnModels');
const { delegatedAgent, titleModelFor } = require('../tenantDelegatedModel');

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

  it('runs on what the service answers for the person on a key too, their choice before the installation’s', async () => {
    answers('claude/claude-opus-5');
    const agent = stored('agent_posts');
    await expect(run(agent)).resolves.toBe(agent);
    expect(fetchJobModel.mock.calls[0][1]).toBe('voice:posts');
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

  it('runs a helper on the model the service answers for its job, on a key too, and on its own with no service', async () => {
    process.env.TENANT_HELPER_JOBS = JSON.stringify({ agent_helper: 'reading' });
    answers('codex/gpt-small');
    const helper = { ...stored('agent_helper', 'plan'), model: 'claude-sonnet-5' };
    await expect(run(helper)).resolves.toMatchObject({ provider: 'chatgpt', model: 'gpt-small' });
    expect(fetchJobModel.mock.calls[0][1]).toBe('reading');
    fetchJobModel.mockClear();
    await expect(run(stored('agent_helper'))).resolves.toMatchObject({ model: 'gpt-small' });
    fetchJobModel.mockClear();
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

  it('is the turn’s own for somebody only in a team, whatever title model and endpoint are set', async () => {
    const user = { ...USER, role: 'PERSON' };
    const own = { endpoint: 'openAI', model: 'gpt-5.6-terra' };
    await expect(
      titleModelFor({ user, endpoint: 'Installation', model: 'installation-small', own }),
    ).resolves.toEqual(own);
    expect(fetchJobModel).not.toHaveBeenCalled();
  });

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
      { chat: 'plan/claude-opus-5', own: 'plan/claude-opus-5', account: undefined, route: true },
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

  it('takes what the turn was answered without asking again, unless the run is on another provider', async () => {
    fetchTurnModels.mockResolvedValue([{ job: 'titles', ref: 'claude/claude-sonnet-5' }]);
    const user = { ...USER };
    askTurn(user, [{ job: 'titles', chat: 'claude/claude-opus-5' }]);
    const own = { endpoint: 'anthropic', model: 'claude-opus-5' };
    await expect(titleModelFor({ user, endpoint: 'anthropic', own })).resolves.toEqual({
      endpoint: 'anthropic',
      model: 'claude-sonnet-5',
    });
    expect(fetchJobModel).not.toHaveBeenCalled();
    answers('codex/gpt-small');
    await expect(
      titleModelFor({
        user,
        endpoint: 'chatgpt',
        own: { endpoint: 'chatgpt', model: 'gpt-small' },
      }),
    ).resolves.toEqual({ endpoint: 'chatgpt', model: 'gpt-small' });
    expect(fetchJobModel.mock.calls[0][1]).toBe('titles');
  });

  it('is the title model on a key where the service does not answer', async () => {
    expect(await title({ switching: false, preferred: 'A' }, undefined, 'anthropic')).toBe(
      'claude-sonnet-5',
    );
  });

  it('is what the service answers on a key, their choice before the configured title model', async () => {
    answers('claude/claude-opus-5');
    expect(await title({}, undefined, 'anthropic')).toBe('claude-opus-5');
  });

  it('is the conversation’s model on the title endpoint where none is configured and no service answers', async () => {
    settingsConfigured.mockReturnValue(false);
    const own = { endpoint: 'plan', model: 'claude-opus-5' };
    await expect(titleModelFor({ user: { ...USER }, endpoint: 'anthropic', own })).resolves.toEqual(
      { endpoint: 'anthropic', model: 'claude-opus-5' },
    );
  });
});
