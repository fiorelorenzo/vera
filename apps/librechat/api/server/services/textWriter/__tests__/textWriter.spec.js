/** TENANT-ONLY: who writes what leaves in a person's name, within their grants (docs/develop/head/approvals.md, "Text in your name"). */
jest.mock('~/server/services/tenantChoices', () => ({
  fetchJobModel: jest.fn(),
  settingsConfigured: jest.fn(),
}));
jest.mock('~/models', () => ({ getMessages: jest.fn() }));

const { fetchJobModel, settingsConfigured } = require('~/server/services/tenantChoices');
const db = require('~/models');
const { textWriterFor, writingTarget } = require('..');

const PROVIDERS = {
  anthropic: {
    'claude-opus-5': { providerId: 'key', providerKind: 'anthropic' },
    'claude-sonnet-5': { providerId: 'key', providerKind: 'anthropic' },
    'claude-haiku-4-5': { providerId: 'key', providerKind: 'anthropic' },
  },
  plan: { 'claude-opus-6': { providerId: 'plan', providerKind: 'subscription' } },
};
const SETTING = { model: 'key/claude-opus-5' };
const agent = (model) => ({ id: `agent-${model}`, endpoint: 'anthropic', model });
const resolves = (ref) => fetchJobModel.mockResolvedValue({ job: 'writing', ref });
const user = { id: 'u1', email: 'member@example.com' };

const target = (params) => writingTarget({ user, ...params });

beforeEach(() => {
  jest.clearAllMocks();
  settingsConfigured.mockReturnValue(true);
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify(PROVIDERS);
});

afterEach(() => {
  delete process.env.TENANT_MODEL_PROVIDERS;
  delete process.env.TENANT_WRITER;
});

describe('writingTarget', () => {
  const voice = agent('claude-sonnet-5');
  const caller = agent('claude-haiku-4-5');

  it('asks for the person, on the chat’s model and the account picked with it', async () => {
    resolves('key/claude-opus-5');
    const picked = { ...user, subscriptionAccount: 'claude-one.json' };
    await expect(writingTarget({ user: picked, voice, caller })).resolves.toBe('key/claude-opus-5');
    expect(fetchJobModel).toHaveBeenCalledWith(picked, 'writing', {
      chat: 'key/claude-sonnet-5',
      own: 'key/claude-sonnet-5',
      account: 'claude-one.json',
    });
  });

  it('names the voice’s own model, not the one the chat was put on', async () => {
    resolves('key/claude-opus-5');
    const fast = {
      ...agent('claude-haiku-4-5'),
      modelOverrideOrigin: { provider: 'anthropic', model: 'claude-opus-5' },
    };
    await target({ voice: fast, caller: fast });
    expect(fetchJobModel.mock.calls[0][2]).toMatchObject({
      chat: 'key/claude-haiku-4-5',
      own: 'key/claude-opus-5',
    });
  });

  it('is nobody for a caller already on that model', async () => {
    resolves('key/claude-sonnet-5');
    await expect(target({ voice, caller: voice })).resolves.toBeNull();
  });

  it.each([
    ['the job stopped', { job: 'writing', ref: null, reason: 'no_model' }],
    ['it cannot be told', null],
  ])('is nobody when %s', async (_why, answer) => {
    fetchJobModel.mockResolvedValue(answer);
    await expect(target({ voice, caller })).resolves.toBeNull();
  });

  it('is the voice’s own model for another model’s run where there is no Settings service', async () => {
    settingsConfigured.mockReturnValue(false);
    await expect(target({ voice, caller })).resolves.toBe('key/claude-sonnet-5');
    await expect(target({ voice, caller: voice })).resolves.toBeNull();
    const onPlan = { id: 'agent-plan', endpoint: 'plan', model: 'claude-opus-6' };
    await expect(target({ voice: onPlan, caller })).resolves.toBeNull();
    expect(fetchJobModel).not.toHaveBeenCalled();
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
    resolves('key/claude-opus-5');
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
    resolves('key/claude-opus-5');
    db.getMessages.mockRejectedValue(new Error('down'));
    const complete = jest.fn().mockRejectedValue(new Error('no account'));
    await expect(build(complete, jest.fn()).write(write)).resolves.toBeNull();
    expect(complete).toHaveBeenCalledTimes(1);
  });
});
