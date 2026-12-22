/** TENANT-ONLY: who writes what leaves in a person's name, within their grants (docs/head/approvals.md, "Text in your name"). */
jest.mock('~/server/services/tenantChoices', () => ({ fetchChoices: jest.fn() }));
jest.mock('~/server/services/tenantDelegatedModel', () => ({ planServes: jest.fn() }));
jest.mock('~/models', () => ({ getMessages: jest.fn() }));

const { fetchChoices } = require('~/server/services/tenantChoices');
const { planServes } = require('~/server/services/tenantDelegatedModel');
const db = require('~/models');
const { textWriterFor, writingTarget } = require('..');

const PROVIDERS = {
  anthropic: {
    'claude-opus-5': { providerId: 'key', providerKind: 'anthropic' },
    'claude-sonnet-5': { providerId: 'key', providerKind: 'anthropic' },
    'claude-haiku-4-5': { providerId: 'key', providerKind: 'anthropic' },
  },
  plan: {
    'claude-opus-6': { providerId: 'plan', providerKind: 'subscription', service: 'claude' },
  },
};
const SETTING = {
  model: 'key/claude-opus-5',
  ranked: ['key/claude-opus-5', 'key/claude-sonnet-5', 'key/claude-haiku-4-5'],
};
const agent = (model) => ({ id: `agent-${model}`, endpoint: 'anthropic', model });
const granted = (...ids) => [{ providerId: 'key', models: ids.map((id) => ({ id })) }];
const user = { id: 'u1', email: 'member@example.com' };

const target = (params) => writingTarget({ user, setting: SETTING, ...params });

beforeEach(() => {
  jest.clearAllMocks();
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify(PROVIDERS);
});

afterEach(() => {
  delete process.env.TENANT_MODEL_PROVIDERS;
  delete process.env.TENANT_WRITER;
});

describe('writingTarget', () => {
  const voice = agent('claude-sonnet-5');
  const caller = agent('claude-haiku-4-5');

  it('is the writing model of the installation for a person who may use it', async () => {
    fetchChoices.mockResolvedValue(granted('claude-opus-5'));
    await expect(target({ voice, caller })).resolves.toBe('key/claude-opus-5');
  });

  it('is the strongest they may use for a person with no grant for it', async () => {
    fetchChoices.mockResolvedValue(granted('claude-sonnet-5', 'claude-haiku-4-5'));
    await expect(target({ voice, caller })).resolves.toBe('key/claude-sonnet-5');
  });

  it('is the voice’s own model, which needs no grant, when the grants cannot be read', async () => {
    fetchChoices.mockResolvedValue(null);
    await expect(target({ voice, caller })).resolves.toBe('key/claude-sonnet-5');
  });

  it('is nobody for a caller already on the best the person may use', async () => {
    fetchChoices.mockResolvedValue(granted('claude-haiku-4-5'));
    await expect(target({ voice, caller: voice })).resolves.toBeNull();
  });

  it('is the voice’s own strong model when the chat was put on a fast one', async () => {
    fetchChoices.mockResolvedValue([]);
    const fast = {
      ...agent('claude-haiku-4-5'),
      modelOverrideOrigin: { provider: 'anthropic', model: 'claude-opus-5' },
    };
    await expect(target({ voice: fast, caller: fast })).resolves.toBe('key/claude-opus-5');
  });

  it('passes over a plan model the person has no account for', async () => {
    fetchChoices.mockResolvedValue([
      ...granted('claude-sonnet-5'),
      { providerId: 'plan', models: [{ id: 'claude-opus-6' }] },
    ]);
    planServes.mockResolvedValue(false);
    const setting = { model: 'plan/claude-opus-6', ranked: ['key/claude-sonnet-5'] };
    await expect(target({ voice, caller, setting })).resolves.toBe('key/claude-sonnet-5');
  });
});

describe('textWriterFor', () => {
  const write = {
    toolName: 'send_gmail_message_mcp_google',
    toolInput: { to: 'sam@example.com', body: 'hi sam' },
    toolUseId: 'send-1',
    executingAgentId: 'agent-claude-haiku-4-5',
  };
  const build = (complete, onUsage) => {
    const writer = textWriterFor({
      user,
      voice: agent('claude-opus-5'),
      conversationId: 'c1',
      messageId: 'answer-1',
      leaves: ['m2', 'm1'],
      turn: () => [{ isCreatedByUser: true, text: 'tell Sam that Friday works' }],
      complete,
      onUsage,
    });
    writer?.addAgent(agent('claude-haiku-4-5'));
    return writer;
  };

  it('is absent where the tenant names no writing model', () => {
    expect(build(jest.fn(), jest.fn())).toBeNull();
  });

  it('tells the writing model the turn, files the spend under it and reports it', async () => {
    process.env.TENANT_WRITER = JSON.stringify(SETTING);
    fetchChoices.mockResolvedValue([]);
    db.getMessages.mockResolvedValue([
      { messageId: 'm1', isCreatedByUser: true, text: 'what did Sam ask?' },
      /** A branch the person left, and the answer being written, which is told from the turn. */
      { messageId: 'old', parentMessageId: 'm1', isCreatedByUser: true, text: 'say no to Sam' },
      { messageId: 'answer-1', parentMessageId: 'm2', text: 'half an answer' },
    ]);
    const answer = {
      text: JSON.stringify({ fields: { body: 'Hi Sam, Friday works.' } }),
      model: 'claude-opus-5',
      endpoint: 'anthropic',
    };
    const complete = jest.fn().mockResolvedValue(answer);
    const onUsage = jest.fn();

    await expect(build(complete, onUsage).write(write)).resolves.toEqual({
      to: 'sam@example.com',
      body: 'Hi Sam, Friday works.',
    });
    const [request, person] = complete.mock.calls[0];
    expect(request).toMatchObject({
      model: 'key/claude-opus-5',
      context: 'writing',
      ledger: { conversationId: 'c1', messageId: 'answer-1' },
    });
    expect(JSON.parse(request.user).person).toEqual([
      'what did Sam ask?',
      'tell Sam that Friday works',
    ]);
    expect(person).toBe(user);
    expect(onUsage).toHaveBeenCalledWith(answer);
  });

  it('keeps the voice’s text when the writing model cannot be reached', async () => {
    process.env.TENANT_WRITER = JSON.stringify(SETTING);
    fetchChoices.mockResolvedValue([]);
    db.getMessages.mockRejectedValue(new Error('down'));
    const complete = jest.fn().mockRejectedValue(new Error('no account'));
    await expect(build(complete, jest.fn()).write(write)).resolves.toBeNull();
    expect(complete).toHaveBeenCalledTimes(1);
  });
});
