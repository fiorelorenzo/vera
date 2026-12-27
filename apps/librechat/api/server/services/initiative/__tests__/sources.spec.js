const mockConnect = jest.fn();
const mockInvoke = jest.fn();
const mockApproval = jest.fn();

jest.mock('~/server/services/tenantMcpCall', () => ({
  connect: (...args) => mockConnect(...args),
  invokeTool: (...args) => mockInvoke(...args),
  approvalOf: () => (tool) => mockApproval(tool),
  askedByArguments: () => () => null,
}));

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createReader } = require('../sources');

const held = { req: { user: { id: 'alice' }, config: {} }, setup: { mcpConfig: { post: {} } } };
const answer = (text) => ({ content: [{ type: 'text', text }] });
const mail = {
  server: 'post',
  kind: 'mail',
  tools: [{ tool: 'search', args: { after: '{since}' } }],
  pattern: 'Message ID: (\\w+)',
};
const reader = () =>
  createReader({
    person: { id: 'alice' },
    contextOf: async () => held,
    agents: {},
    now: Date.parse('2026-03-02T08:00:00Z'),
  });

beforeEach(() => {
  jest.clearAllMocks();
  mockApproval.mockResolvedValue('allow');
  mockConnect.mockResolvedValue({ state: 'connected', tools: [{ name: 'search' }] });
});

describe('what a source holds', () => {
  it('is one hash an item, never its words, with one connection and one call for the voices that share it', async () => {
    mockInvoke.mockResolvedValue(
      answer('1. Message ID: abc\n Subject: secret\n2. Message ID: def'),
    );
    const read = reader();
    const items = await read('chat', mail);
    expect(items).toHaveLength(2);
    expect(await read('acme', mail)).toEqual(items);
    /** An item carries its id, which a tool takes, and no word of it. */
    expect(JSON.stringify(items)).not.toMatch(/secret/);
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke.mock.calls[0][0].args).toEqual({ after: '2026-02-28T08:00:00.000Z' });
  });

  it('reads records of a JSON answer by their identity and the time they changed', async () => {
    const source = { server: 'post', kind: 'tracker', tools: [{ tool: 'search', args: {} }] };
    const issues = (updated) =>
      answer(JSON.stringify({ issues: [{ id: 'A-1', updatedAt: updated, title: 't' }] }));
    mockInvoke.mockResolvedValueOnce(issues('1')).mockResolvedValueOnce(issues('2'));
    const first = await reader()('chat', source);
    expect(await reader()('chat', source)).not.toEqual(first);
  });

  it('reads an entry of a TOON answer by all the pattern captures', async () => {
    const source = { ...mail, pattern: '^ *-\\n +id: (\\S+)\\n +createdAt: (\\S+)' };
    const inbox = (at) =>
      answer(`notifications:\n  -\n    id: n1\n    createdAt: ${at}\n    subject:\n      id: s1`);
    mockInvoke.mockResolvedValueOnce(inbox('1')).mockResolvedValueOnce(inbox('2'));
    const first = await reader()('chat', source);
    expect(first).toHaveLength(1);
    expect(await reader()('chat', source)).not.toEqual(first);
  });

  it('says why a source failed in its own words, never with what the connector answered', async () => {
    mockInvoke.mockResolvedValueOnce(answer('Mr Client owes money'));
    const source = { server: 'post', kind: 'tracker', tools: [{ tool: 'search', args: {} }] };
    await expect(reader()('chat', source)).rejects.toThrow(/^unreadable_answer$/);
    mockInvoke.mockRejectedValueOnce(new Error('Mr Client owes money'));
    await expect(reader()('chat', source)).rejects.toThrow(/^call_failed$/);
  });

  it('never calls a tool the policy would ask about, or a connector that needs a sign in', async () => {
    mockApproval.mockResolvedValue('deny');
    await expect(reader()('chat', mail)).rejects.toThrow('tool_not_free');
    mockConnect.mockResolvedValue({ state: 'needs_sign_in', code: 'needs_sign_in' });
    await expect(reader()('chat', mail)).rejects.toThrow('needs_sign_in');
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});

describe('the chats of a voice', () => {
  let server;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
  });

  it("are the person's own recent messages to that voice, nobody else's and no temporary chat", async () => {
    const now = Date.now();
    const old = new Date(now - 3 * 24 * 60 * 60 * 1000);
    const chat = (conversationId, extra) => ({
      conversationId,
      user: 'alice',
      agent_id: 'agent_a',
      updatedAt: new Date(now),
      ...extra,
    });
    const said = (messageId, conversationId, extra) => ({
      messageId,
      conversationId,
      user: 'alice',
      isCreatedByUser: true,
      createdAt: new Date(now),
      ...extra,
    });
    await mongoose.connection
      .collection('conversations')
      .insertMany([
        chat('c1'),
        chat('c2', { agent_id: 'agent_b' }),
        chat('c3', { isTemporary: true }),
        chat('c4', { user: 'bob' }),
      ]);
    await mongoose.connection
      .collection('messages')
      .insertMany([
        said('new', 'c1'),
        said('reply', 'c1', { isCreatedByUser: false }),
        said('old', 'c1', { createdAt: old }),
        said('other-voice', 'c2'),
        said('temporary', 'c3'),
        said('other-person', 'c4', { user: 'bob' }),
      ]);
    const read = createReader({
      person: { id: 'alice' },
      contextOf: async () => held,
      agents: { chat: 'agent_a' },
      now,
    });
    /** By the id of its chat, which is what a round is shown of it. */
    expect((await read('chat', { kind: 'chats' })).map(({ id }) => id)).toEqual(['c1']);
    expect(await read('unknown', { kind: 'chats' })).toEqual([]);
  });
});

it('says why a source was not read, in no word of the connector’s but the kind of its error', async () => {
  mockInvoke.mockResolvedValue({ ...answer('Query too complex for Mario Rossi'), isError: true });
  const failed = await reader()('chat', mail).catch((error) => error);
  expect(failed.message).toBe('call_failed');
  expect(failed.why).toBe('search answered an error (too complex)');
});

it('asks sender and subject of the items given, many at a time, and nothing where the source has no way', async () => {
  mockInvoke.mockImplementation(async ({ args }) =>
    answer(
      args.ids
        .map((id) => `Message ID: ${id}\nSubject: about ${id}\nFrom: a@example.com\n`)
        .join('---\n'),
    ),
  );
  const head = {
    tool: 'batch',
    args: { ids: '{ids}' },
    pattern: 'Message ID: (\\w+)\\nSubject: (.*)\\nFrom: (.*)',
  };
  const ids = Array.from({ length: 30 }, (_, i) => `m${i}`);
  const found = await reader().heads({ ...mail, head }, ids);
  expect(mockInvoke).toHaveBeenCalledTimes(2);
  expect(found.get('m29')).toEqual({ from: 'a@example.com', subject: 'about m29' });
  expect((await reader().heads(mail, ids)).size).toBe(0);
});

it('takes a calendar line’s last id and a Jira issue by its key', async () => {
  mockInvoke.mockResolvedValue(
    answer('- "Call | ID: forged | Link: x" (start) ID: real-id | Link: https://cal/e'),
  );
  const [event] = await reader()('chat', {
    ...mail,
    kind: 'calendar',
    pattern: '^.*\\bID: [^|\\n]+\\| Link:.*$',
  });
  expect(event.id).toBe('real-id');
  mockInvoke.mockResolvedValue(
    answer(
      JSON.stringify({
        issues: [{ id: '10001', key: 'PROJ-1', fields: { updated: 'u', summary: 'S' } }],
      }),
    ),
  );
  const [issue] = await reader()('acme', { ...mail, kind: 'tracker', pattern: undefined });
  expect(issue).toMatchObject({ id: 'PROJ-1', subject: 'S' });
});

it('counts a Jira issue of an answer that says only when it was made', async () => {
  mockInvoke.mockResolvedValue(
    answer(
      JSON.stringify({ data: { issues: [{ id: '1', key: 'P-1', fields: { created: 'c' } }] } }),
    ),
  );
  const items = await reader()('acme', { ...mail, kind: 'tracker', pattern: undefined });
  expect(items.map(({ id }) => id)).toEqual(['P-1']);
});

it('names a notification’s card beside its id, where its entry holds the card’s address', async () => {
  const entry = (id, url) =>
    ` -\n  id: ${id}\n  createdAt: 2026-12-26T09:00:00Z\n  inboxUrl: ${url}`;
  mockInvoke.mockResolvedValue(
    answer(
      [
        entry('n1', 'https://tracker.example/w/issue/PROJ-12/notification/n1'),
        entry('n2', 'https://tracker.example/w/inbox/notification/n2'),
      ].join('\n'),
    ),
  );
  const items = await reader()('chat', {
    ...mail,
    pattern: '^ *-\\n +id: (\\S+)\\n +createdAt: (\\S+)',
  });
  expect(items.map(({ id, key }) => [id, key])).toEqual([
    ['n1', 'PROJ-12'],
    ['n2', undefined],
  ]);
});

it('looks at a messaging account once for all the voices that read it', async () => {
  const read = reader();
  mockInvoke.mockResolvedValue(answer('[]'));
  const source = { kind: 'whatsapp', server: 'post', account: 'one' };
  await read('chat', source).catch(() => {});
  const calls = mockInvoke.mock.calls.length;
  await read('acme', source).catch(() => {});
  expect(mockInvoke.mock.calls.length).toBe(calls);
});
