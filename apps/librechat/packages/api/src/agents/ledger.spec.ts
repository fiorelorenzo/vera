import type { UsageMetadata } from '../stream/interfaces/IJobStore';
import type { PricingFns } from './transactions';
import type { TransactionData } from '@librechat/data-schemas';
import { createDetachedSubagentUsageRecorder, recordCollectedUsage } from './usage';
import { ledgerTags, legacyChatProvider, modelProviderIndex, resolveModelProvider } from './ledger';
import { prepareRunLedgerDocs } from './runUsage';

/** gpt-5 is served twice: by an OpenAI key and, on a custom endpoint, by a ChatGPT plan. */
const PROVIDERS = JSON.stringify({
  anthropic: { 'claude-sonnet-5-5': { providerId: 'gateway', providerKind: 'subscription' } },
  openAI: { 'gpt-5': { providerId: 'openai-key', providerKind: 'openai' } },
  'ChatGPT plan': {
    'gpt-5': { providerId: 'chatgpt', providerKind: 'subscription' },
    broken: { providerId: 'only-an-id' },
  },
  notAnEndpoint: 'x',
});

/** 1 credit per prompt token, 4 per completion token, no cache pricing. */
const pricing: PricingFns = {
  getMultiplier: ({ tokenType }) => (tokenType === 'completion' ? 4 : 1),
  getCacheMultiplier: () => null,
};

describe('the provider of a model', () => {
  it('is looked up by endpoint and model, so one model served twice resolves to each provider', () => {
    expect(resolveModelProvider('gpt-5', 'openAI', PROVIDERS)).toEqual({
      providerId: 'openai-key',
      providerKind: 'openai',
    });
    expect(resolveModelProvider('gpt-5', 'ChatGPT plan', PROVIDERS)).toEqual({
      providerId: 'chatgpt',
      providerKind: 'subscription',
    });
  });

  it('scans every endpoint only when the endpoint is unknown or not given', () => {
    expect(resolveModelProvider('claude-sonnet-5-5', undefined, PROVIDERS).providerId).toBe(
      'gateway',
    );
    expect(resolveModelProvider('claude-sonnet-5-5', 'someone-else', PROVIDERS).providerId).toBe(
      'gateway',
    );
  });

  it('does not second-guess a known endpoint that does not list the model', () => {
    expect(resolveModelProvider('claude-sonnet-5-5', 'openAI', PROVIDERS)).toEqual({
      providerId: null,
      providerKind: null,
    });
  });

  it('is null for a model the registry does not list, or no model', () => {
    for (const model of ['unlisted', undefined, '']) {
      expect(resolveModelProvider(model, 'openAI', PROVIDERS).providerKind).toBeNull();
    }
  });

  it('treats a missing, unparsable or malformed map as empty, never as a guess', () => {
    for (const raw of [undefined, '', 'not json', '[]', '"x"', 'null', '{"openAI":[]}']) {
      expect(resolveModelProvider('gpt-5', 'openAI', raw).providerKind).toBeNull();
    }
    // an entry without a kind is no entry
    expect(resolveModelProvider('broken', 'ChatGPT plan', PROVIDERS).providerId).toBeNull();
  });
});

describe('the model to provider index', () => {
  it('lists every model once, the first endpoint serving it winning, without entries that lack a kind', () => {
    expect({ ...modelProviderIndex(PROVIDERS) }).toEqual({
      'claude-sonnet-5-5': { providerId: 'gateway', providerKind: 'subscription' },
      'gpt-5': { providerId: 'openai-key', providerKind: 'openai' },
    });
  });

  it('is empty for a missing or malformed map', () => {
    for (const raw of [undefined, '', 'not json', '[]']) {
      expect({ ...modelProviderIndex(raw) }).toEqual({});
    }
  });
});

describe('the legacy chat provider', () => {
  it('is the provider of the anthropic endpoint, nothing without one', () => {
    expect(legacyChatProvider(PROVIDERS)).toEqual({
      providerId: 'gateway',
      providerKind: 'subscription',
    });
    expect(legacyChatProvider(JSON.stringify({ openAI: PROVIDERS }))).toBeUndefined();
    expect(legacyChatProvider(undefined)).toBeUndefined();
  });
});

describe('the tags of a ledger row', () => {
  it('carry the voice, project and run the caller knows plus the provider of the endpoint and model', () => {
    expect(
      ledgerTags(
        { agentId: 'agent_a', projectId: 'proj', runId: 'run-1', endpoint: 'ChatGPT plan' },
        'gpt-5',
        undefined,
        PROVIDERS,
      ),
    ).toEqual({
      agentId: 'agent_a',
      projectId: 'proj',
      providerId: 'chatgpt',
      providerKind: 'subscription',
      runId: 'run-1',
    });
  });

  it('prefers the endpoint of the row over the one of the context', () => {
    expect(ledgerTags({ endpoint: 'ChatGPT plan' }, 'gpt-5', 'openAI', PROVIDERS).providerId).toBe(
      'openai-key',
    );
  });

  it('are null for everything unknown, and an empty string is unknown', () => {
    expect(ledgerTags({ agentId: '', projectId: undefined }, 'nope', undefined, PROVIDERS)).toEqual(
      {
        agentId: null,
        projectId: null,
        providerId: null,
        providerKind: null,
        runId: null,
      },
    );
    expect(ledgerTags(undefined, undefined, undefined, PROVIDERS).providerId).toBeNull();
  });
});

describe('tagging a chat turn and a subagent turn', () => {
  const previous = process.env.TENANT_MODEL_PROVIDERS;
  beforeEach(() => {
    process.env.TENANT_MODEL_PROVIDERS = PROVIDERS;
  });
  afterEach(() => {
    if (previous === undefined) {
      delete process.env.TENANT_MODEL_PROVIDERS;
    } else {
      process.env.TENANT_MODEL_PROVIDERS = previous;
    }
  });

  it('writes the voice and project on every bulk row, the provider from each row model', async () => {
    const insertMany = jest.fn().mockResolvedValue(undefined);
    const usage: UsageMetadata[] = [
      { input_tokens: 100, output_tokens: 10, model: 'claude-sonnet-5-5' },
      // a foreground subagent on another provider joins the parent's batch
      {
        input_tokens: 50,
        output_tokens: 5,
        model: 'gpt-5',
        provider: 'ChatGPT plan',
        usage_type: 'subagent',
      },
      { input_tokens: 20, output_tokens: 2, model: 'unlisted', usage_type: 'summarization' },
    ];
    await recordCollectedUsage(
      {
        spendTokens: jest.fn(),
        spendStructuredTokens: jest.fn(),
        pricing,
        bulkWriteOps: { insertMany, updateBalance: jest.fn() },
      },
      {
        user: 'u1',
        conversationId: 'c1',
        collectedUsage: usage,
        balance: { enabled: false },
        transactions: { enabled: true },
        ledger: { agentId: 'agent_voice', projectId: 'proj-1', endpoint: 'anthropic' },
      },
    );

    const docs: TransactionData[] = insertMany.mock.calls[0][0];
    expect(docs).toHaveLength(6);
    const byContext = (context: string) => docs.filter((doc) => doc.context === context);
    expect(byContext('message').map((d) => [d.providerId, d.providerKind])).toEqual([
      ['gateway', 'subscription'],
      ['gateway', 'subscription'],
    ]);
    expect(byContext('subagent').map((d) => [d.providerId, d.providerKind])).toEqual([
      ['chatgpt', 'subscription'],
      ['chatgpt', 'subscription'],
    ]);
    expect(byContext('summarization').map((d) => d.providerKind)).toEqual([null, null]);
    for (const doc of docs) {
      expect(doc).toMatchObject({ agentId: 'agent_voice', projectId: 'proj-1', runId: null });
    }
  });

  it('attributes a subagent row to the plan when its agent runs on the plan endpoint, though the row says provider anthropic', async () => {
    /** A Claude plan (custom endpoint `claude-plan`) and an Anthropic key (built-in `anthropic`) serve one model id. */
    process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
      anthropic: { 'claude-sonnet-5': { providerId: 'key', providerKind: 'anthropic' } },
      'claude-plan': {
        'claude-sonnet-5': { providerId: 'plan', providerKind: 'subscription', service: 'claude' },
      },
    });
    const insertMany = jest.fn().mockResolvedValue(undefined);
    const subagent = (agentId: string): UsageMetadata => ({
      input_tokens: 50,
      output_tokens: 5,
      model: 'claude-sonnet-5',
      provider: 'anthropic',
      usage_type: 'subagent',
      agentId,
    });
    await recordCollectedUsage(
      {
        spendTokens: jest.fn(),
        spendStructuredTokens: jest.fn(),
        pricing,
        bulkWriteOps: { insertMany, updateBalance: jest.fn() },
      },
      {
        user: 'u1',
        conversationId: 'c1',
        collectedUsage: [subagent('agent_plan'), subagent('agent_key')],
        balance: { enabled: false },
        transactions: { enabled: true },
        ledger: {
          agentId: 'agent_voice',
          endpoint: 'anthropic',
          endpointByAgentId: new Map([
            ['agent_plan', 'claude-plan'],
            ['agent_key', 'anthropic'],
          ]),
        },
      },
    );
    const docs: TransactionData[] = insertMany.mock.calls[0][0];
    expect(docs.map((d) => d.providerId)).toEqual(['plan', 'plan', 'key', 'key']);
  });

  it('tags a detached subagent call with the voice that started it', async () => {
    const spendTokens = jest.fn().mockResolvedValue(undefined);
    const recorder = createDetachedSubagentUsageRecorder(
      { spendTokens, spendStructuredTokens: jest.fn().mockResolvedValue(undefined) },
      {
        user: 'u1',
        conversationId: 'c1',
        messageId: 'm1',
        model: 'claude-sonnet-5-5',
        transactions: { enabled: true },
        ledger: { agentId: 'agent_voice', projectId: 'proj-1' },
      },
    );
    await recorder({
      usage_type: 'subagent',
      input_tokens: 12,
      output_tokens: 4,
      model: 'gpt-5',
      provider: 'openAI',
    });
    expect(spendTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        context: 'subagent',
        agentId: 'agent_voice',
        projectId: 'proj-1',
        providerId: 'openai-key',
        providerKind: 'openai',
        runId: null,
      }),
      { promptTokens: 12, completionTokens: 4 },
    );
  });

  it('writes rows with transactions on and the balance off, and none with transactions off', async () => {
    const run = (transactions: { enabled: boolean }) => {
      const insertMany = jest.fn().mockResolvedValue(undefined);
      const updateBalance = jest.fn();
      return recordCollectedUsage(
        {
          spendTokens: jest.fn(),
          spendStructuredTokens: jest.fn(),
          pricing,
          bulkWriteOps: { insertMany, updateBalance },
        },
        {
          user: 'u1',
          conversationId: 'c1',
          collectedUsage: [{ input_tokens: 10, output_tokens: 1, model: 'gpt-5' }],
          balance: { enabled: false },
          transactions,
        },
      ).then(() => ({ insertMany, updateBalance }));
    };
    const on = await run({ enabled: true });
    expect(on.insertMany).toHaveBeenCalledTimes(1);
    expect(on.updateBalance).not.toHaveBeenCalled();
    const off = await run({ enabled: false });
    expect(off.insertMany).not.toHaveBeenCalled();
  });
});

describe('the ledger rows of a coding-agent run', () => {
  const base = {
    user: 'u1',
    runId: 'LOR-1',
    conversationId: 'c1',
    projectId: 'proj-1',
    pricing,
    providers: PROVIDERS,
  };

  it('tags the run, conversation, project and owner and prices by the fork table', () => {
    const docs = prepareRunLedgerDocs({
      ...base,
      usage: { inputTokens: 1000, outputTokens: 100, model: 'unlisted' },
    });
    expect(docs).toHaveLength(2);
    expect(docs[0]).toMatchObject({
      user: 'u1',
      context: 'coding-agent',
      tokenType: 'prompt',
      rawAmount: -1000,
      tokenValue: -1000,
      runId: 'LOR-1',
      conversationId: 'c1',
      projectId: 'proj-1',
      agentId: null,
      providerId: 'omp',
      providerKind: 'coding-agent',
      model: 'unlisted',
    });
    expect(docs[1]).toMatchObject({ tokenType: 'completion', rawAmount: -100, tokenValue: -400 });
  });

  it('takes the provider of a model the registry lists', () => {
    const [prompt] = prepareRunLedgerDocs({
      ...base,
      endpoint: 'ChatGPT plan',
      usage: { inputTokens: 10, outputTokens: 1, model: 'gpt-5' },
    });
    expect(prompt).toMatchObject({ providerId: 'chatgpt', providerKind: 'subscription' });
  });

  it('writes cache reads and writes on top of the input', () => {
    const docs = prepareRunLedgerDocs({
      ...base,
      usage: { inputTokens: 100, cachedTokens: 900, cachedWriteTokens: 50, outputTokens: 10 },
    });
    expect(docs[0]).toMatchObject({ inputTokens: -100, readTokens: -900, writeTokens: -50 });
  });

  it('scales the rows so they sum to the cost the agent reported, split like the table prices them', () => {
    const docs = prepareRunLedgerDocs({
      ...base,
      // the table says 1000 + 400 credits; the agent says 0.0028 USD = 2800 credits: twice
      usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.0028 },
    });
    expect(docs.map((doc) => doc.tokenValue)).toEqual([-2000, -800]);
    expect(docs.reduce((sum, doc) => sum + (doc.tokenValue ?? 0), 0)).toBeCloseTo(-2800, 6);
  });

  it('writes nothing for a run that used nothing and cost nothing', () => {
    expect(
      prepareRunLedgerDocs({
        ...base,
        usage: { inputTokens: 0, outputTokens: null, costUsd: null },
      }),
    ).toEqual([]);
  });

  it('writes nothing with transactions off', () => {
    expect(
      prepareRunLedgerDocs({
        ...base,
        transactions: { enabled: false },
        usage: { inputTokens: 10, outputTokens: 1 },
      }),
    ).toEqual([]);
  });
});
