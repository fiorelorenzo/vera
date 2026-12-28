jest.mock('../tenantChoices', () => ({
  fetchChoices: jest.fn(),
  fetchTurnModels: jest.fn(),
  keepRoute: jest.fn(),
  settingsConfigured: jest.fn(),
}));
const {
  fetchChoices,
  fetchTurnModels,
  keepRoute,
  settingsConfigured,
} = require('../tenantChoices');
const {
  resolveTurnModel,
  resolveRef,
  applyModelOverride,
  overrideRefusal,
  modelChoicesOf,
  modelLabelsOf,
  withoutModelOverride,
  addModelNote,
} = require('../tenantModel');

/** The registry the host renders: Claude through Vertex (the anthropic endpoint), OpenAI, a ChatGPT subscription (custom endpoint). */
const PROVIDERS = {
  anthropic: {
    'claude-sonnet-5-5': { providerId: 'claude', providerKind: 'vertex' },
    'claude-opus-5': { providerId: 'claude', providerKind: 'vertex' },
  },
  local: { 'qwen-3': { providerId: 'local', providerKind: 'openai-compatible' } },
  openAI: {
    'gpt-5': { providerId: 'openai', providerKind: 'openai' },
    'gpt-5-mini': { providerId: 'openai', providerKind: 'openai' },
  },
  chatgpt: { 'gpt-5-codex': { providerId: 'chatgpt', providerKind: 'subscription' } },
};
const CHOICES = [
  {
    id: 'claude',
    label: 'Claude',
    kind: 'vertex',
    endpoint: 'anthropic',
    models: [
      { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
      { id: 'claude-opus-5', label: 'Opus 5' },
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai',
    endpoint: 'openAI',
    models: [
      { id: 'gpt-5', label: 'GPT-5' },
      { id: 'gpt-5-mini', label: 'GPT-5 mini' },
    ],
  },
  {
    id: 'chatgpt',
    label: 'ChatGPT plan',
    kind: 'subscription',
    endpoint: 'chatgpt',
    models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }],
  },
];
const OWNER = { id: 'u0', email: 'owner@example.com' };
const SAM = { id: 'u1', email: 'sam@example.com' };
const OLGA = { id: 'u2', email: 'olga@example.com' };
const ADA = { id: 'u3', email: 'ada@example.com' };
/** A person whose Settings service answers nothing. */
const DOWN = { id: 'u4', email: 'down@example.com' };

const model = (provider, id, label, endpoint, account) => ({
  id,
  label,
  ref: account ? `${provider}/${id}#${account}` : `${provider}/${id}`,
  endpoint,
});
/** What the Settings service answers per person: a plan account for Claude, a key for OpenAI, a ChatGPT plan. */
const CLAUDE_PLAN = (models, account = 'claude-team.json') => ({
  id: `claude#${account}`,
  providerId: 'claude',
  accountId: account,
  label: 'Claude team',
  kind: 'subscription',
  service: 'claude',
  models: models.map((id) => model('claude', id, id, 'anthropic', account)),
});
const OPENAI_KEY = (models) => ({
  id: 'openai',
  providerId: 'openai',
  label: 'OpenAI',
  kind: 'openai',
  models: models.map((id) =>
    model('openai', id, id === 'gpt-5' ? 'GPT-5' : 'GPT-5 mini', 'openAI'),
  ),
});
const CHATGPT_PLAN = {
  id: 'chatgpt#codex-a.json',
  providerId: 'chatgpt',
  accountId: 'codex-a.json',
  label: 'ChatGPT plan',
  kind: 'subscription',
  service: 'codex',
  models: [model('chatgpt', 'gpt-5-codex', 'GPT-5 Codex', 'chatgpt', 'codex-a.json')],
};
const LOCAL_KEY = {
  id: 'local',
  providerId: 'local',
  label: 'Local',
  kind: 'openai-compatible',
  models: [model('local', 'qwen-3', 'Qwen 3', 'local')],
};
const EVERYTHING = [
  LOCAL_KEY,
  CLAUDE_PLAN(['claude-sonnet-5-5', 'claude-opus-5']),
  OPENAI_KEY(['gpt-5', 'gpt-5-mini']),
  CHATGPT_PLAN,
];
const GROUPS = {
  'owner@example.com': EVERYTHING,
  'ada@example.com': EVERYTHING,
  'sam@example.com': [CLAUDE_PLAN(['claude-opus-5']), OPENAI_KEY(['gpt-5-mini'])],
  'olga@example.com': [],
};

/** A voice stored on Claude, as `sync-agents` writes it. */
const voice = () => ({
  id: 'agent_vera',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  model_parameters: { maxContextTokens: 200000, maxOutputTokens: 8192, web_search: false },
});
const req = (language, body = {}) => ({ headers: { 'accept-language': language }, body });

beforeEach(() => {
  fetchChoices.mockReset();
  fetchChoices.mockImplementation(async (user) => GROUPS[user?.email] ?? null);
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify(PROVIDERS);
  process.env.TENANT_MODEL_CHOICES = JSON.stringify(CHOICES);
});

afterEach(() => {
  delete process.env.TENANT_MODEL_PROVIDERS;
  delete process.env.TENANT_MODEL_CHOICES;
});

const apply = async (user, candidates, agent = voice(), request = req('en')) =>
  applyModelOverride({ user, agent, candidates, req: request });

describe('resolution order: conversation, project, voice', () => {
  it('runs the conversation choice over the project default', async () => {
    const result = await apply(OWNER, [
      { source: 'conversation', ref: 'openai/gpt-5' },
      { source: 'project', ref: 'chatgpt/gpt-5-codex' },
    ]);
    expect(result.applied).toEqual({
      source: 'conversation',
      ref: 'openai/gpt-5',
      account: null,
    });
    expect(result.agent.provider).toBe('openAI');
    expect(result.agent.model).toBe('gpt-5');
  });

  it('runs the project default when the conversation chose nothing', async () => {
    const result = await apply(OWNER, [
      { source: 'conversation', ref: null },
      { source: 'project', ref: 'chatgpt/gpt-5-codex' },
    ]);
    expect(result.applied?.source).toBe('project');
    expect(result.agent.provider).toBe('chatgpt');
    expect(result.agent.model).toBe('gpt-5-codex');
  });

  it("keeps the voice's own agent when nobody chose, and never mutates the stored one", async () => {
    const stored = voice();
    const result = await apply(OWNER, [], stored);
    expect(result.agent).toBe(stored);
    expect(result.applied).toBeNull();
    expect(result.note).toBeNull();
    await apply(OWNER, [{ source: 'conversation', ref: 'openai/gpt-5' }], stored);
    expect(stored).toEqual(voice());
  });

  it('stops at a conversation that chose the voice own model: the project is not consulted', async () => {
    const result = await apply(OWNER, [
      { source: 'conversation', ref: 'claude/claude-sonnet-5-5' },
      { source: 'project', ref: 'openai/gpt-5' },
    ]);
    expect(result.agent.model).toBe('claude-sonnet-5-5');
    expect(result.applied).toBeNull();
  });
});

describe('a model the person may not pick is refused at execution', () => {
  it('ignores it, runs the voice, and notes it once in English', async () => {
    const result = await apply(OLGA, [{ source: 'conversation', ref: 'openai/gpt-5' }]);
    expect(result.agent).toEqual(voice());
    expect(result.applied).toBeNull();
    expect(result.note).toMatch(/not available to this person/);
    expect(result.note).toMatch(/Say so once/);
  });

  it("notes it in the person's language", async () => {
    const result = await apply(
      OLGA,
      [{ source: 'project', ref: 'openai/gpt-5' }],
      voice(),
      req('it-IT,it;q=0.9'),
    );
    expect(result.note).toMatch(/questo progetto/);
    expect(result.note).toMatch(/Dillo una volta sola/);
  });

  it('lets a person run exactly the models they were granted, and no other', async () => {
    expect(
      (await apply(SAM, [{ source: 'conversation', ref: 'openai/gpt-5-mini' }])).agent.model,
    ).toBe('gpt-5-mini');
    expect((await apply(SAM, [{ source: 'conversation', ref: 'openai/gpt-5' }])).agent.model).toBe(
      'claude-sonnet-5-5',
    );
  });

  it('lets an old reference with no account run when any account of the person grants the model', async () => {
    const result = await apply(SAM, [{ source: 'conversation', ref: 'claude/claude-opus-5' }]);
    expect(result.agent.model).toBe('claude-opus-5');
    expect(result.applied).toEqual({
      source: 'conversation',
      ref: 'claude/claude-opus-5',
      account: null,
    });
  });

  it('runs a reference that names an account the person holds, and reports the account', async () => {
    const ref = 'claude/claude-opus-5#claude-team.json';
    const result = await apply(SAM, [{ source: 'conversation', ref }]);
    expect(result.agent.model).toBe('claude-opus-5');
    expect(result.applied).toEqual({ source: 'conversation', ref, account: 'claude-team.json' });
  });

  it('refuses a reference that names an account the person does not hold, or a model that account does not grant them', async () => {
    for (const ref of [
      'claude/claude-opus-5#claude-other.json',
      'claude/claude-sonnet-5-5#claude-team.json',
      'openai/gpt-5-mini#claude-team.json',
    ]) {
      const result = await apply(SAM, [{ source: 'conversation', ref }]);
      expect([ref, result.agent]).toEqual([ref, voice()]);
      expect(result.note).not.toBeNull();
    }
  });

  it('refuses an account id that is not a credential name', async () => {
    const result = await apply(OWNER, [
      { source: 'conversation', ref: 'claude/claude-opus-5#../x' },
    ]);
    expect(result.agent).toEqual(voice());
  });

  it('splits the account at the last #', () => {
    expect(resolveRef('openai/gpt-5#a.json')).toMatchObject({
      modelId: 'gpt-5',
      account: 'a.json',
    });
    expect(resolveRef('openai/gpt-5')).toMatchObject({ modelId: 'gpt-5', account: null });
    expect(resolveRef('openai/gpt-5#')).toBeNull();
  });

  it('lets an administrator run any model of the registry', async () => {
    expect(
      (await apply(ADA, [{ source: 'conversation', ref: 'chatgpt/gpt-5-codex' }])).agent.model,
    ).toBe('gpt-5-codex');
  });

  it('falls through to the project when only the conversation choice is refused, and still says so', async () => {
    const result = await apply(SAM, [
      { source: 'conversation', ref: 'chatgpt/gpt-5-codex' },
      { source: 'project', ref: 'openai/gpt-5-mini' },
    ]);
    expect(result.agent.model).toBe('gpt-5-mini');
    expect(result.note).toMatch(/this conversation/);
  });

  it('refuses a reference the registry does not list, an administrator included', async () => {
    const result = await apply(OWNER, [{ source: 'conversation', ref: 'openai/gpt-9' }]);
    expect(result.agent).toEqual(voice());
    expect(result.note).not.toBeNull();
  });

  it('refuses everything when the Settings service cannot be asked', async () => {
    const result = await apply(DOWN, [{ source: 'conversation', ref: 'openai/gpt-5' }]);
    expect(result.agent).toEqual(voice());
    expect(result.note).not.toBeNull();
  });

  it('asks the Settings service once for a turn, and not at all when nothing is chosen', async () => {
    await apply(SAM, [
      { source: 'conversation', ref: 'openai/gpt-5' },
      { source: 'project', ref: 'openai/gpt-5-mini' },
    ]);
    expect(fetchChoices).toHaveBeenCalledTimes(1);
    fetchChoices.mockClear();
    await apply(SAM, [{ source: 'conversation', ref: null }]);
    expect(fetchChoices).not.toHaveBeenCalled();
  });

  it('is inert when the host rendered no registry', async () => {
    delete process.env.TENANT_MODEL_PROVIDERS;
    const result = await apply(OWNER, [{ source: 'conversation', ref: 'openai/gpt-5' }]);
    expect(result.agent).toEqual(voice());
  });
});

describe("the provider's own parameters", () => {
  it('does not send the Anthropic-only parameters to OpenAI', async () => {
    const stored = {
      ...voice(),
      model_parameters: {
        ...voice().model_parameters,
        promptCache: true,
        promptCacheTtl: '1h',
        thinking: true,
        thinkingBudget: 2000,
      },
    };
    const { agent } = await apply(OWNER, [{ source: 'conversation', ref: 'openai/gpt-5' }], stored);
    expect(agent.model_parameters).toEqual({
      maxContextTokens: 200000,
      maxOutputTokens: 8192,
      model: 'gpt-5',
      web_search: true,
    });
  });

  it('does not send them to a custom endpoint either, and asks a ChatGPT plan to search the web itself', async () => {
    const stored = {
      ...voice(),
      model_parameters: { ...voice().model_parameters, promptCache: true, thinking: true },
    };
    const { agent } = await apply(
      OWNER,
      [{ source: 'conversation', ref: 'chatgpt/gpt-5-codex' }],
      stored,
    );
    expect(agent.model_parameters).toEqual({
      maxContextTokens: 200000,
      maxOutputTokens: 8192,
      model: 'gpt-5-codex',
      web_search: true,
    });
  });

  it('sends no web_search to a provider that does not search the web itself', async () => {
    const { agent } = await apply(OWNER, [{ source: 'conversation', ref: 'local/qwen-3' }]);
    expect(agent.provider).toBe('local');
    expect(agent.model_parameters).not.toHaveProperty('web_search');
  });

  it('keeps the model searching the web itself when the override lands on a Claude plan or an Anthropic key', async () => {
    const onOpenAI = {
      ...voice(),
      provider: 'openAI',
      model_parameters: { maxContextTokens: 200000, maxOutputTokens: 8192 },
    };
    for (const kind of ['subscription', 'anthropic']) {
      process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
        ...PROVIDERS,
        anthropic: {
          ...PROVIDERS.anthropic,
          'claude-opus-5': { providerId: 'claude', providerKind: kind },
        },
      });
      const { agent } = await apply(
        OWNER,
        [{ source: 'conversation', ref: 'claude/claude-opus-5' }],
        onOpenAI,
      );
      expect(agent.provider).toBe('anthropic');
      expect(agent.model_parameters.web_search).toBe(true);
    }
  });

  it('keeps the Anthropic-only parameters for an override onto a Claude plan, a custom endpoint that speaks Anthropic, and drops them for a ChatGPT plan', async () => {
    process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
      ...PROVIDERS,
      'claude-plan': {
        'claude-opus-5': {
          providerId: 'claude-plan',
          providerKind: 'subscription',
          service: 'claude',
        },
      },
      chatgpt: {
        'gpt-5-codex': { providerId: 'chatgpt', providerKind: 'subscription', service: 'codex' },
      },
    });
    fetchChoices.mockImplementation(async () => [
      {
        id: 'claude-plan#claude-team.json',
        providerId: 'claude-plan',
        accountId: 'claude-team.json',
        label: 'Claude team',
        kind: 'subscription',
        service: 'claude',
        models: [
          model('claude-plan', 'claude-opus-5', 'Opus 5', 'claude-plan', 'claude-team.json'),
        ],
      },
      CHATGPT_PLAN,
    ]);
    const stored = {
      ...voice(),
      model_parameters: {
        ...voice().model_parameters,
        promptCache: true,
        thinking: true,
        thinkingBudget: 2000,
        effort: 'high',
        topK: 5,
      },
    };
    const onPlan = await apply(
      OWNER,
      [{ source: 'conversation', ref: 'claude-plan/claude-opus-5' }],
      stored,
    );
    expect(onPlan.agent.provider).toBe('claude-plan');
    expect(onPlan.agent.model_parameters).toEqual({
      ...stored.model_parameters,
      model: 'claude-opus-5',
      web_search: true,
    });
    const onCodex = await apply(
      OWNER,
      [{ source: 'conversation', ref: 'chatgpt/gpt-5-codex' }],
      stored,
    );
    expect(onCodex.agent.model_parameters).toEqual({
      maxContextTokens: 200000,
      maxOutputTokens: 8192,
      model: 'gpt-5-codex',
      web_search: true,
    });
  });

  it('writes web_search: false when the override lands on Anthropic', async () => {
    const onOpenAI = {
      id: 'agent_vera',
      provider: 'openAI',
      model: 'gpt-5',
      model_parameters: { maxContextTokens: 200000, maxOutputTokens: 8192 },
    };
    const { agent } = await apply(
      OWNER,
      [{ source: 'conversation', ref: 'claude/claude-opus-5' }],
      onOpenAI,
    );
    expect(agent.provider).toBe('anthropic');
    expect(agent.model_parameters).toEqual({
      maxContextTokens: 200000,
      maxOutputTokens: 8192,
      model: 'claude-opus-5',
      web_search: false,
    });
  });
});

describe('a turn of a conversation, end to end through the stored choices', () => {
  const run = async ({ user = OWNER, conversation, body = {}, project, request }) => {
    const getChatProject = jest.fn(async () => project ?? null);
    const endpointOption = { chatProjectId: body.chatProjectId };
    const result = await resolveTurnModel({
      req: { ...(request ?? req('en', body)), user, body },
      endpointOption,
      requestConversation: conversation,
      storedAgent: voice(),
      getChatProject,
    });
    return { ...result, getChatProject };
  };

  it('refuses a model written straight to the database for a person who may not pick it', async () => {
    const result = await run({
      user: OLGA,
      conversation: { conversationId: 'c1', modelOverride: 'openai/gpt-5', chatProjectId: null },
    });
    expect(result.agent.model).toBe('claude-sonnet-5-5');
    expect(result.note).not.toBeNull();
  });

  it('hands the picked account to the person of the turn, and clears it when none was picked', async () => {
    const user = { ...SAM };
    await run({
      user,
      conversation: {
        conversationId: 'c1',
        modelOverride: 'claude/claude-opus-5#claude-team.json',
      },
    });
    expect(user.subscriptionAccount).toBe('claude-team.json');
    await run({
      user,
      conversation: { conversationId: 'c1', modelOverride: 'claude/claude-opus-5' },
    });
    expect(user).not.toHaveProperty('subscriptionAccount');
    user.subscriptionAccount = 'left-over.json';
    await run({ user, conversation: { conversationId: 'c1' } });
    expect(user).not.toHaveProperty('subscriptionAccount');
  });

  it("reads a project's default from the conversation's stored project, scoped to the person", async () => {
    const result = await run({
      user: SAM,
      conversation: { conversationId: 'c1', chatProjectId: 'p1' },
      project: { modelOverride: 'openai/gpt-5-mini' },
    });
    expect(result.agent.model).toBe('gpt-5-mini');
    expect(result.getChatProject).toHaveBeenCalledWith('u1', 'p1');
  });

  it('ignores a model sent in the body for a conversation that already exists', async () => {
    const result = await run({
      conversation: { conversationId: 'c1', chatProjectId: null },
      body: { modelOverride: 'openai/gpt-5' },
    });
    expect(result.agent.model).toBe('claude-sonnet-5-5');
    expect(result.persist).toBeUndefined();
  });

  it('takes the first turn of a new conversation from the body and keeps it for the save', async () => {
    const result = await run({ conversation: null, body: { modelOverride: 'openai/gpt-5' } });
    expect(result.agent.model).toBe('gpt-5');
    expect(result.persist).toBe('openai/gpt-5');
  });

  describe('one regenerated answer on another model', () => {
    const conversation = { conversationId: 'c1', chatProjectId: null };

    it('runs that turn on the model the regenerate names, and stores nothing', async () => {
      const result = await run({
        conversation: { ...conversation, modelOverride: 'openai/gpt-5-mini' },
        body: { isRegenerate: true, turnModelOverride: 'openai/gpt-5' },
      });
      expect(result.agent.model).toBe('gpt-5');
      expect(result.applied).toMatchObject({ source: 'turn', ref: 'openai/gpt-5' });
      expect(result.persist).toBeUndefined();
    });

    it('counts only on a regenerate: a plain turn keeps the conversation choice', async () => {
      const result = await run({
        conversation: { ...conversation, modelOverride: 'openai/gpt-5-mini' },
        body: { turnModelOverride: 'openai/gpt-5' },
      });
      expect(result.agent.model).toBe('gpt-5-mini');
      expect(result.applied?.source).toBe('conversation');
    });

    it('refuses a model the person may not pick, runs the conversation choice and says so about the answer', async () => {
      const result = await run({
        user: OLGA,
        conversation,
        body: { isRegenerate: true, turnModelOverride: 'openai/gpt-5' },
      });
      expect(result.agent.model).toBe('claude-sonnet-5-5');
      expect(result.applied).toBeNull();
      expect(result.note).toContain('this answer');
    });
  });

  it('refuses a model sent by API on a new conversation and stores nothing', async () => {
    const result = await run({
      user: OLGA,
      conversation: null,
      body: { modelOverride: 'openai/gpt-5' },
    });
    expect(result.agent.model).toBe('claude-sonnet-5-5');
    expect(result.persist).toBeUndefined();
    expect(result.note).not.toBeNull();
  });

  it('uses the project the body names for a new conversation', async () => {
    const result = await run({
      conversation: null,
      body: { chatProjectId: 'p9' },
      project: { modelOverride: 'chatgpt/gpt-5-codex' },
    });
    expect(result.agent.provider).toBe('chatgpt');
    expect(result.persist).toBeUndefined();
  });

  it('runs the voice when the project lookup fails', async () => {
    const result = await resolveTurnModel({
      req: { ...req('en'), user: OWNER, body: {} },
      endpointOption: {},
      requestConversation: { conversationId: 'c1', chatProjectId: 'p1' },
      storedAgent: voice(),
      getChatProject: async () => {
        throw new Error('db down');
      },
    });
    expect(result.agent).toEqual(voice());
  });

  it('keeps the voice for titles: the origin is recorded and withoutModelOverride restores it', async () => {
    const result = await run({
      conversation: { conversationId: 'c1', modelOverride: 'openai/gpt-5' },
    });
    expect(result.origin).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5-5' });
    const config = { ...result.agent, endpoint: 'openAI', modelOverrideOrigin: result.origin };
    const forTitle = withoutModelOverride(config);
    expect(forTitle.endpoint).toBe('anthropic');
    expect(forTitle.model).toBe('claude-sonnet-5-5');
    expect(withoutModelOverride(voice())).toEqual(voice());
  });
});

describe('a voice on a plan, with no choice made', () => {
  const stored = (window = 200000) => ({
    id: 'agent_vera',
    provider: 'chatgpt',
    model: 'gpt-5-codex',
    model_parameters: { model: 'gpt-5-codex', maxContextTokens: window },
  });
  const config = { modelSpecs: { list: [{ name: 'chat', preset: { agent_id: 'agent_vera' } }] } };
  const run = async ({ conversation = null, agent = stored(), user = { ...SAM }, body = {} }) => {
    const endpointOption = { model_parameters: { model: agent.model } };
    const result = await resolveTurnModel({
      req: { ...req('en', body), user, config },
      endpointOption,
      requestConversation: conversation,
      storedAgent: agent,
      getChatProject: jest.fn(async () => null),
    });
    return { ...result, user, endpointOption };
  };
  const answers = (answer) =>
    fetchTurnModels.mockImplementation(async (_user, jobs) =>
      answer == null
        ? null
        : jobs.map((entry) => (entry.job === 'voice:chat' ? { job: entry.job, ...answer } : null)),
    );
  /** The jobs of each question, in the order they were asked. */
  const asked = () => fetchTurnModels.mock.calls.map(([, jobs]) => jobs);

  beforeEach(() => {
    jest.clearAllMocks();
    settingsConfigured.mockReturnValue(true);
  });

  it('runs on the voice’s own while the service answers it, its accounts kept for the first call', async () => {
    const route = { service: 'codex', accounts: [{ prefix: 'a' }] };
    answers({ ref: 'chatgpt/gpt-5-codex', route });
    const agent = stored();
    const result = await run({ agent });
    expect(result.agent).toBe(agent);
    expect(result.automatic).toBeUndefined();
    expect(asked()).toEqual([
      [
        { job: 'voice:chat', talking: true, kept: undefined, route: true },
        { job: 'summaries' },
        { job: 'titles', own: 'chatgpt/gpt-5-codex', route: true },
      ],
    ]);
    expect(keepRoute).toHaveBeenCalledWith(
      result.user,
      expect.objectContaining({ modelId: 'gpt-5-codex' }),
      route,
    );
  });

  it('runs on the model they have, with the window that model takes, and says which the chat keeps', async () => {
    answers({ ref: 'openai/gpt-5' });
    const result = await run({ agent: stored(1000000) });
    expect(result.agent).toMatchObject({
      provider: 'openAI',
      model: 'gpt-5',
      model_parameters: { model: 'gpt-5', maxContextTokens: 400000 },
    });
    expect(result.endpointOption.model_parameters.model).toBe('gpt-5');
    expect(result.automatic).toBe('openai/gpt-5');
    expect(result.origin).toBeNull();
    expect(result.note).toBeNull();
  });

  it('asks for the model the chat is on, of the same voice only', async () => {
    answers({ ref: 'openai/gpt-5' });
    const autoModel = { agent_id: 'agent_vera', ref: 'openai/gpt-5-mini' };
    await run({ conversation: { conversationId: 'c1', autoModel } });
    expect(asked()[0][0].kept).toBe('openai/gpt-5-mini');
    await run({
      conversation: { conversationId: 'c1', autoModel: { ...autoModel, agent_id: 'agent_other' } },
    });
    expect(asked()[1][0].kept).toBeUndefined();
  });

  it('stays on the chat’s model when the service does not answer', async () => {
    answers(null);
    const autoModel = { agent_id: 'agent_vera', ref: 'openai/gpt-5-mini' };
    const result = await run({ conversation: { conversationId: 'c1', autoModel } });
    expect(result.agent.model).toBe('gpt-5-mini');
    expect(result.automatic).toBe('openai/gpt-5-mini');
  });

  it('treats a proxy that does not answer as no answer, keeping the chat’s model and the reason', async () => {
    answers({ ref: null, reason: 'proxy_unreachable' });
    const autoModel = { agent_id: 'agent_vera', ref: 'openai/gpt-5-mini' };
    const result = await run({ conversation: { conversationId: 'c1', autoModel } });
    expect(result.agent.model).toBe('gpt-5-mini');
    expect(result.automatic).toBe('openai/gpt-5-mini');
    expect(result.user.subscriptionRefusal).toBe('proxy_unreachable');
  });

  it('keeps a key model with no answer only while it is granted, a plan model always', async () => {
    answers(null);
    const autoModel = { agent_id: 'agent_vera', ref: 'openai/gpt-5-mini' };
    const conversation = { conversationId: 'c1', autoModel };
    const agent = stored();
    const refused = await run({ agent, conversation, user: { ...OLGA } });
    expect(refused.agent).toBe(agent);
    expect(refused.automatic).toBeUndefined();
    const onPlan = { agent_id: 'agent_vera', ref: 'chatgpt/gpt-5-codex' };
    const planned = await run({
      conversation: { conversationId: 'c1', autoModel: onPlan },
      user: { ...OLGA },
    });
    expect(planned.agent.model).toBe('gpt-5-codex');
  });

  it('leaves the voice’s model and tells the model client why, when nothing of theirs can answer', async () => {
    answers({ ref: null, reason: 'no_model' });
    const agent = stored();
    const result = await run({ agent });
    expect(result.agent).toBe(agent);
    expect(result.user.subscriptionRefusal).toBe('no_model');
  });

  it('asks no voice where this chat chose a model, and judges the title on the voice’s own', async () => {
    answers({ ref: 'openai/gpt-5' });
    const chosen = await run({
      conversation: { conversationId: 'c1', modelOverride: 'openai/gpt-5-mini' },
    });
    expect(chosen.agent.model).toBe('gpt-5-mini');
    await run({ conversation: null, body: { modelOverride: 'openai/gpt-5-mini' } });
    const own = 'chatgpt/gpt-5-codex';
    const summaries = { job: 'summaries' };
    expect(asked()).toEqual([
      [summaries],
      [summaries, { job: 'titles', chat: own, own, route: true }],
    ]);
    settingsConfigured.mockReturnValue(false);
    fetchTurnModels.mockClear();
    await run({});
    expect(fetchTurnModels).not.toHaveBeenCalled();
  });

  it("runs the person's own choice for the voice, on a key too, and never keeps it as Vera's pick", async () => {
    answers({ ref: 'openai/gpt-5-mini', source: 'person' });
    const result = await run({ agent: voice() });
    expect(result.agent.model).toBe('gpt-5-mini');
    expect(result.automatic).toBeUndefined();
  });

  it('answers on the model they have when what they chose is refused, and says so', async () => {
    answers({ ref: 'openai/gpt-5' });
    const result = await run({
      user: { ...OLGA },
      conversation: { conversationId: 'c1', modelOverride: 'claude/claude-opus-5' },
    });
    expect(result.agent.model).toBe('gpt-5');
    expect(result.note).not.toBeNull();
  });
});

describe('a head the host rendered no registry for', () => {
  it('offers nothing and refuses every reference, on the very first read', async () => {
    delete process.env.TENANT_MODEL_PROVIDERS;
    delete process.env.TENANT_MODEL_CHOICES;
    expect(await modelChoicesOf(OWNER)).toEqual([]);
    expect(resolveRef('claude/claude-opus-5')).toBeNull();
  });
});

describe('what a person is offered and may store', () => {
  it("lists the service's groups for the person, with their names", async () => {
    const sam = await modelChoicesOf(SAM);
    expect(sam.map((group) => group.id)).toEqual(['claude#claude-team.json', 'openai']);
    expect(sam[1].models).toEqual([
      { id: 'gpt-5-mini', label: 'GPT-5 mini', ref: 'openai/gpt-5-mini', endpoint: 'openAI' },
    ]);
    expect(sam[0]).toMatchObject({ accountId: 'claude-team.json', label: 'Claude team' });
    expect(sam[0].models.map((m) => m.ref)).toEqual(['claude/claude-opus-5#claude-team.json']);
  });

  it('lists nothing for a person with no grant, or when the Settings service cannot be asked', async () => {
    expect(await modelChoicesOf(OLGA)).toEqual([]);
    expect(await modelChoicesOf(DOWN)).toEqual([]);
  });

  it('drops a model the registry does not list under that provider', async () => {
    fetchChoices.mockResolvedValue([
      OPENAI_KEY(['gpt-5', 'gpt-9']),
      { ...OPENAI_KEY(['gpt-5']), id: 'x', providerId: 'someone-else' },
    ]);
    const groups = await modelChoicesOf(SAM);
    expect(groups.map((group) => group.models.map((m) => m.id))).toEqual([['gpt-5']]);
  });

  it('labels every model of the catalog, including the ones a role may not pick', async () => {
    expect(modelLabelsOf().anthropic['claude-sonnet-5-5']).toBe('Sonnet 5.5');
    expect(modelLabelsOf().openAI).toEqual({ 'gpt-5': 'GPT-5', 'gpt-5-mini': 'GPT-5 mini' });
    expect((await modelChoicesOf(SAM)).flatMap((p) => p.models.map((m) => m.id))).not.toContain(
      'claude-sonnet-5-5',
    );
  });

  it('reads a model of the registry the catalog does not name by a label derived from its id', async () => {
    process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
      anthropic: {
        'claude-sonnet-5-5': { providerId: 'claude', providerKind: 'vertex' },
        'claude-opus-5-5': { providerId: 'claude', providerKind: 'vertex' },
      },
    });
    expect(modelLabelsOf().anthropic).toMatchObject({
      'claude-sonnet-5-5': 'Sonnet 5.5',
      'claude-opus-5-5': 'Claude Opus 5.5',
    });
  });

  it('derives every label when the host rendered no names', async () => {
    delete process.env.TENANT_MODEL_CHOICES;
    expect(modelLabelsOf().openAI).toEqual({ 'gpt-5': 'GPT 5', 'gpt-5-mini': 'GPT 5 mini' });
  });

  it('derives the name of a catalog model whose label only repeats its id, in the labels and the choices', async () => {
    process.env.TENANT_MODEL_CHOICES = JSON.stringify(
      CHOICES.map((provider) =>
        provider.id === 'claude'
          ? { ...provider, models: [{ id: 'claude-opus-5', label: 'claude-opus-5' }] }
          : provider,
      ),
    );
    expect(modelLabelsOf().anthropic['claude-opus-5']).toBe('Claude Opus 5');
    fetchChoices.mockResolvedValue([
      {
        ...CLAUDE_PLAN([]),
        models: [
          model('claude', 'claude-opus-5', 'claude-opus-5', 'anthropic', 'claude-team.json'),
        ],
      },
    ]);
    const claude = (await modelChoicesOf(OWNER))[0];
    expect(claude.models).toEqual([
      expect.objectContaining({ id: 'claude-opus-5', label: 'Claude Opus 5' }),
    ]);
  });

  it('lists every model of the registry for an administrator', async () => {
    expect((await modelChoicesOf(OWNER)).flatMap((group) => group.models)).toHaveLength(6);
  });

  it('refuses to store a model that is not granted, names an account the person lacks, or is not in the registry, in the person language', async () => {
    expect(await overrideRefusal(SAM, 'openai/gpt-5-mini', req('en'))).toBeNull();
    expect(await overrideRefusal(SAM, 'claude/claude-opus-5', req('en'))).toBeNull();
    expect(
      await overrideRefusal(SAM, 'claude/claude-opus-5#claude-team.json', req('en')),
    ).toBeNull();
    const refused = 'This model is not available to you.';
    expect(await overrideRefusal(SAM, 'openai/gpt-5', req('en'))).toBe(refused);
    expect(await overrideRefusal(SAM, 'claude/claude-opus-5#claude-other.json', req('en'))).toBe(
      refused,
    );
    expect(await overrideRefusal(OWNER, 'openai/gpt-9', req('it'))).toBe(
      'Questo modello non è disponibile per te.',
    );
    expect(await overrideRefusal(DOWN, 'openai/gpt-5', req('en'))).toBe(refused);
  });

  it('adds the note to the additional instructions, after anything already there', async () => {
    const config = { additional_instructions: 'Reach of this person: ...' };
    addModelNote(config, 'Model choice: ...');
    expect(config.additional_instructions).toBe('Reach of this person: ...\n\nModel choice: ...');
    addModelNote(config, null);
    expect(config.additional_instructions).toBe('Reach of this person: ...\n\nModel choice: ...');
  });
});

describe("a person's own agent", () => {
  const config = { modelSpecs: { list: [{ name: 'chat', preset: { agent_id: 'agent_vera' } }] } };
  const compiled = (ownModel) => ({
    ...voice(),
    id: 'agent_own_1',
    voiceAgentId: 'agent_vera',
    ...(ownModel && { ownModel }),
  });
  const run = async (agent, user = SAM) =>
    resolveTurnModel({
      req: { ...req('en'), user: { ...user }, config },
      endpointOption: { model_parameters: { model: agent.model } },
      requestConversation: null,
      storedAgent: agent,
      getChatProject: jest.fn(async () => null),
    });

  beforeEach(() => {
    settingsConfigured.mockReturnValue(true);
    fetchTurnModels.mockReset();
    fetchTurnModels.mockImplementation(async (_user, jobs) =>
      jobs.map((entry) =>
        entry.job === 'voice:chat' ? { job: entry.job, ref: 'openai/gpt-5-mini' } : null,
      ),
    );
  });

  it('answers on the model it names, when the person may pick it', async () => {
    const result = await run(compiled('openai/gpt-5-mini'));
    expect(result.agent).toMatchObject({ provider: 'openAI', model: 'gpt-5-mini' });
    expect(result.note).toBeNull();
  });

  it('answers as the first voice does when it names none, or one they may not pick', async () => {
    const unnamed = await run(compiled());
    expect(unnamed.agent).toMatchObject({ provider: 'openAI', model: 'gpt-5-mini' });
    const refused = await run(compiled('openai/gpt-5'));
    expect(refused.agent).toMatchObject({ provider: 'openAI', model: 'gpt-5-mini' });
    expect(refused.note).toContain('this agent');
  });

  it('is put on it where no turn resolution runs, and left with a note when they may not', async () => {
    const { onChosenModel } = require('../ownAgents');
    const run = (agent) => onChosenModel({ ...req('en'), user: { ...SAM } }, agent);
    const named = await run(compiled('openai/gpt-5-mini'));
    expect(named.agent).toMatchObject({ provider: 'openAI', model: 'gpt-5-mini' });
    expect(named.agent.additional_instructions).toBeUndefined();
    const refused = await run(compiled('openai/gpt-5'));
    expect(refused.agent).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5' });
    expect(refused.agent.additional_instructions).toContain('this agent');
    const other = voice();
    await expect(run(other)).resolves.toEqual({ agent: other });
    expect(named.account).toBeNull();
  });

  it("keeps a named model that is the first voice's own, whatever the voice is answered on", async () => {
    const result = await run(compiled('claude/claude-sonnet-5-5'));
    expect(result.agent).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5' });
  });
});
