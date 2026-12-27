const mockDb = {
  recordApprovalDecisions: jest.fn(async (rows) => rows.length),
  settleApprovalOutcome: jest.fn(async () => true),
  listApprovalLedger: jest.fn(),
};

/** `Model.find(...).select(...).lean()` answering what the test put in `rows`. */
const mockFind = (rows) => {
  const find = jest.fn(() => ({ select: () => ({ lean: async () => rows.current }) }));
  return Object.assign(find, { rows });
};
const mockUsers = mockFind({ current: [] });
const mockAgents = mockFind({ current: [] });
const mockConversations = mockFind({ current: [] });

const mockJobs = {
  getActiveJobIdsForUser: jest.fn(async () => []),
  getJob: jest.fn(async () => null),
};

const mockApps = jest.fn(async () => new Map());
jest.mock('~/server/services/outside/askedChats', () => ({
  appsOfChats: (...args) => mockApps(...args),
}));
jest.mock('~/models', () => mockDb);
jest.mock('@librechat/api', () => ({
  GenerationJobManager: mockJobs,
  buildApprovalSummary: jest.requireActual('@librechat/api').buildApprovalSummary,
  messagesSaid: jest.requireActual('@librechat/api').messagesSaid,
  createMessageDescriber: jest.requireActual('@librechat/api').createMessageDescriber,
}));
jest.mock('~/db/models', () => ({
  User: { find: (...args) => mockUsers(...args) },
  Agent: { find: (...args) => mockAgents(...args) },
  Conversation: { find: (...args) => mockConversations(...args) },
}));
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const {
  recordApprovalDecisions,
  recordApprovalOutcome,
  recordNativeCallOutcome,
  listApprovalLedger,
  listWaitingChats,
  recordAnsweredQuestion,
  takeApprovedCall,
  splitToolName,
} = require('../approvalLedger');

const pendingAction = {
  actionId: 'act_1',
  responseMessageId: 'msg_1',
  payload: {
    type: 'tool_approval',
    action_requests: [
      {
        name: 'send_gmail_message_mcp_gws-personal',
        tool_call_id: 'call_a',
        arguments: { to: 'a@example.com', body: 'secret text' },
      },
      { name: 'MessageSendText_mcp_openwa', tool_call_id: 'call_b', arguments: { text: 'hi' } },
      { name: 'execute_code', tool_call_id: 'call_c', arguments: {} },
      { name: 'manage_event_mcp_gws-personal', tool_call_id: 'call_d', arguments: {} },
    ],
    review_configs: [],
  },
};

describe('approval summary at decision time', () => {
  it('stores recipient count and domains and the facts, never the body, a local part or document text', async () => {
    mockDb.recordApprovalDecisions.mockClear();
    await recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      pendingAction: {
        actionId: 'act_s',
        payload: {
          type: 'tool_approval',
          action_requests: [
            {
              name: 'send_gmail_message_mcp_gws-personal',
              tool_call_id: 'call_s',
              arguments: {
                to: ['mario.rossi@acme.com', 'anna@gmail.com'],
                cc: 'boss.secret@acme.com',
                subject: 'Merger',
                body: 'CONFIDENTIAL merger text for mario.rossi',
                document: 'CONFIDENTIAL document text',
              },
            },
          ],
          review_configs: [],
        },
      },
      decisions: [{ tool_call_id: 'call_s', decision: 'approve' }],
    });
    const [[rows]] = mockDb.recordApprovalDecisions.mock.calls;
    expect(rows[0].summary).toEqual({
      recipients: { count: 3, domains: ['acme.com', 'gmail.com'] },
    });
    const text = JSON.stringify(rows);
    for (const leaked of ['mario', 'rossi', 'boss', 'secret', 'CONFIDENTIAL', 'Merger']) {
      expect(text).not.toContain(leaked);
    }
  });

  it('records no summary for a call whose arguments carry no fact', async () => {
    mockDb.recordApprovalDecisions.mockClear();
    await recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      pendingAction,
      decisions: [{ tool_call_id: 'call_b', decision: 'approve' }],
    });
    const [[rows]] = mockDb.recordApprovalDecisions.mock.calls;
    expect(rows[0]).not.toHaveProperty('summary');
  });
});

describe('a message in the ledger', () => {
  it('keeps the channel and the saved name, never the number or the words', async () => {
    mockDb.recordApprovalDecisions.mockClear();
    await recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      pendingAction: {
        actionId: 'act_m',
        payload: {
          type: 'tool_approval',
          action_requests: [
            {
              name: 'MessageSendText_mcp_openwa',
              tool_call_id: 'call_m',
              arguments: { chatId: '393330000001@c.us', text: 'secret text' },
              message: {
                channel: 'whatsapp',
                label: 'WhatsApp',
                fields: { to: ['chatId'], text: 'text' },
                editable: ['text'],
                names: { '393330000001@c.us': 'Ada Rossi' },
              },
            },
          ],
        },
      },
      decisions: [{ tool_call_id: 'call_m', decision: 'approve' }],
    });
    const [[[row]]] = mockDb.recordApprovalDecisions.mock.calls;
    expect(row.message).toEqual({ channel: 'WhatsApp', count: 1, to: 'Ada Rossi' });
    expect(JSON.stringify(row)).not.toContain('secret text');
  });
});

describe('recordApprovalDecisions', () => {
  beforeEach(() => jest.clearAllMocks());

  it('writes one row per decision with the code, the decider and the call, never the arguments', async () => {
    await recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      agentId: 'agent_x',
      pendingAction,
      decisions: [
        { tool_call_id: 'call_a', decision: 'edit', editedArguments: { to: 'b@example.com' } },
        { tool_call_id: 'call_b', decision: 'reject', reason: 'x'.repeat(900) },
        { tool_call_id: 'call_c', decision: 'respond', responseText: 'do not run' },
        { tool_call_id: 'call_d', decision: 'approve' },
      ],
    });

    const rows = mockDb.recordApprovalDecisions.mock.calls[0][0];
    expect(rows.map((r) => [r.toolCallId, r.decision])).toEqual([
      ['call_a', 'edit'],
      ['call_b', 'reject'],
      ['call_c', 'respond'],
      ['call_d', 'approve'],
    ]);
    expect(rows[0]).toMatchObject({
      user: 'u1',
      conversationId: 'c1',
      actionId: 'act_1',
      messageId: 'msg_1',
      agentId: 'agent_x',
      name: 'send_gmail_message_mcp_gws-personal',
      tool: 'send_gmail_message',
      server: 'gws-personal',
    });
    expect(rows[1].reason).toHaveLength(500);
    expect(rows[2]).toMatchObject({ tool: 'execute_code' });
    expect(rows[2].server).toBeUndefined();
    const text = JSON.stringify(rows);
    expect(text).not.toContain('secret text');
    expect(text).not.toContain('b@example.com');
    expect(text).not.toContain('do not run');
    expect(rows.filter((r) => r.reason != null)).toHaveLength(1);
  });

  it('records a pause a subagent raised under that subagent, never under the chat voice that delegated', async () => {
    await recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      agentId: 'agent_chat_voice',
      pendingAction: {
        actionId: 'act_sub',
        payload: {
          type: 'tool_approval',
          subagent: { agent_id: 'agent_client_voice', run_id: 'run_1', subagent_type: 'client' },
          action_requests: [
            { name: 'create_file', tool_call_id: 'call_f', arguments: { path: '/tmp/check.py' } },
          ],
          review_configs: [],
        },
      },
      decisions: [{ tool_call_id: 'call_f', decision: 'approve' }],
    });

    const [row] = mockDb.recordApprovalDecisions.mock.calls[0][0];
    expect(row.agentId).toBe('agent_client_voice');
    expect(row.summary).toEqual({ file: { name: 'check.py' } });
  });

  it('records the run agent when the pause is not a subagent’s', async () => {
    await recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      agentId: 'agent_chat_voice',
      pendingAction,
      decisions: [{ tool_call_id: 'call_c', decision: 'approve' }],
    });

    expect(mockDb.recordApprovalDecisions.mock.calls[0][0][0].agentId).toBe('agent_chat_voice');
  });

  it('records an unrecognized decision as the reject the resume route turns it into', async () => {
    await recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      pendingAction,
      decisions: [{ tool_call_id: 'call_a', decision: 'yes please' }],
    });

    expect(mockDb.recordApprovalDecisions.mock.calls[0][0][0].decision).toBe('reject');
  });

  it('ignores a pause that is not a tool approval', async () => {
    const written = await recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      pendingAction: { actionId: 'a', payload: { type: 'ask_user_question' } },
      decisions: [],
    });

    expect(written).toBe(0);
    expect(mockDb.recordApprovalDecisions).not.toHaveBeenCalled();
  });

  it('never throws when the store fails: the decision still applies', async () => {
    mockDb.recordApprovalDecisions.mockRejectedValueOnce(new Error('mongo down'));

    await expect(
      recordApprovalDecisions({
        userId: 'u1',
        conversationId: 'c1',
        pendingAction,
        decisions: [{ tool_call_id: 'call_a', decision: 'approve' }],
      }),
    ).resolves.toBe(0);
  });
});

describe('recordNativeCallOutcome', () => {
  beforeEach(() => jest.clearAllMocks());

  const approveNative = (toolCallId, decision = 'approve') =>
    recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      pendingAction: {
        actionId: `act_${toolCallId}`,
        payload: {
          type: 'tool_approval',
          action_requests: [{ name: 'create_file', tool_call_id: toolCallId, arguments: {} }],
          review_configs: [],
        },
      },
      decisions: [{ tool_call_id: toolCallId, decision }],
    });

  it('settles the outcome of an approved tool that is not an MCP call, once', async () => {
    await approveNative('call_n1');
    const call = {
      userId: 'u1',
      conversationId: 'c1',
      toolCallId: 'call_n1',
      toolName: 'create_file',
    };

    await expect(recordNativeCallOutcome({ ...call, failed: false })).resolves.toBe(true);
    expect(mockDb.settleApprovalOutcome).toHaveBeenCalledWith({
      user: 'u1',
      conversationId: 'c1',
      toolCallId: 'call_n1',
      outcome: 'done',
      withheld: undefined,
    });
    await expect(recordNativeCallOutcome({ ...call, failed: true })).resolves.toBe(false);
    expect(mockDb.settleApprovalOutcome).toHaveBeenCalledTimes(1);
  });

  it('settles a failed call as failed', async () => {
    await approveNative('call_n2', 'edit');

    await recordNativeCallOutcome({
      userId: 'u1',
      conversationId: 'c1',
      toolCallId: 'call_n2',
      toolName: 'create_file',
      failed: true,
    });

    expect(mockDb.settleApprovalOutcome.mock.calls[0][0]).toMatchObject({ outcome: 'failed' });
  });

  it('leaves alone a call nobody approved in a card, a rejected one and an MCP call', async () => {
    await approveNative('call_n3', 'reject');
    const base = { userId: 'u1', conversationId: 'c1', failed: false };

    await recordNativeCallOutcome({ ...base, toolCallId: 'call_n3', toolName: 'create_file' });
    await recordNativeCallOutcome({ ...base, toolCallId: 'call_never', toolName: 'create_file' });
    await recordNativeCallOutcome({
      ...base,
      toolCallId: 'call_a',
      toolName: 'send_gmail_message_mcp_gws-personal',
    });

    expect(mockDb.settleApprovalOutcome).not.toHaveBeenCalled();
  });
});

describe('recordApprovalOutcome', () => {
  beforeEach(() => jest.clearAllMocks());

  it('passes the receipts word through and never throws', async () => {
    await recordApprovalOutcome({
      userId: 'u1',
      conversationId: 'c1',
      toolCallId: 'call_a',
      outcome: 'failed',
    });
    expect(mockDb.settleApprovalOutcome).toHaveBeenCalledWith({
      user: 'u1',
      conversationId: 'c1',
      toolCallId: 'call_a',
      outcome: 'failed',
      withheld: undefined,
    });

    mockDb.settleApprovalOutcome.mockRejectedValueOnce(new Error('mongo down'));
    await expect(
      recordApprovalOutcome({
        userId: 'u1',
        conversationId: 'c1',
        toolCallId: 'call_a',
        outcome: 'done',
      }),
    ).resolves.toBe(false);
  });

  it('does nothing without a call id', async () => {
    await recordApprovalOutcome({ userId: 'u1', conversationId: 'c1', outcome: 'done' });
    expect(mockDb.settleApprovalOutcome).not.toHaveBeenCalled();
  });
});

/**
 * An MCP call approved in a card is remembered until it runs, so `_call` can tell the
 * ledger how it ended even when no policy gates the tool (a browser mount's, asked by a hook).
 */
describe('takeApprovedCall', () => {
  const decide = (decisions, userId = 'u1', conversationId = 'c1') =>
    recordApprovalDecisions({ userId, conversationId, pendingAction, decisions });
  const call = (toolCallId, over = {}) => ({
    userId: 'u1',
    conversationId: 'c1',
    toolCallId,
    ...over,
  });

  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.useRealTimers());

  it('is true once for an MCP call the person approved or edited, and then spent', async () => {
    await decide([
      { tool_call_id: 'call_a', decision: 'approve' },
      { tool_call_id: 'call_b', decision: 'edit', editedArguments: { text: 'hello' } },
    ]);

    expect(takeApprovedCall(call('call_a'))).toBe(true);
    expect(takeApprovedCall(call('call_a'))).toBe(false);
    expect(takeApprovedCall(call('call_b'))).toBe(true);
  });

  it('is false for a reject, a respond, a call that is not an MCP call, and a call nobody decided', async () => {
    await decide([
      { tool_call_id: 'call_a', decision: 'reject' },
      { tool_call_id: 'call_b', decision: 'respond', responseText: 'no' },
      { tool_call_id: 'call_c', decision: 'approve' },
    ]);

    expect(takeApprovedCall(call('call_a'))).toBe(false);
    expect(takeApprovedCall(call('call_b'))).toBe(false);
    expect(takeApprovedCall(call('call_c'))).toBe(false);
    expect(takeApprovedCall(call('call_never_asked'))).toBe(false);
  });

  it('belongs to the person and the conversation that decided', async () => {
    await decide([{ tool_call_id: 'call_a', decision: 'approve' }]);

    expect(takeApprovedCall(call('call_a', { userId: 'u2' }))).toBe(false);
    expect(takeApprovedCall(call('call_a', { conversationId: 'c2' }))).toBe(false);
    expect(takeApprovedCall(call('call_a'))).toBe(true);
  });

  it('does not need the ledger write to have succeeded: the call still tells how it ended', async () => {
    mockDb.recordApprovalDecisions.mockRejectedValueOnce(new Error('mongo down'));
    await decide([{ tool_call_id: 'call_a', decision: 'approve' }]);

    expect(takeApprovedCall(call('call_a'))).toBe(true);
  });

  it('forgets an approval that never ran after an hour', async () => {
    jest.useFakeTimers();
    await decide([{ tool_call_id: 'call_a', decision: 'approve' }]);
    jest.setSystemTime(Date.now() + 61 * 60 * 1000);

    expect(takeApprovedCall(call('call_a'))).toBe(false);
  });

  it('asks nothing without the three ids', () => {
    expect(takeApprovedCall({ userId: 'u1', conversationId: 'c1' })).toBe(false);
    expect(takeApprovedCall({ userId: 'u1', toolCallId: 'call_a' })).toBe(false);
    expect(takeApprovedCall({ conversationId: 'c1', toolCallId: 'call_a' })).toBe(false);
  });
});

describe('splitToolName', () => {
  it('splits on the last delimiter and leaves a plain tool whole', () => {
    expect(splitToolName('a_mcp_b_mcp_srv')).toEqual({ tool: 'a_mcp_b', server: 'srv' });
    expect(splitToolName('execute_code')).toEqual({ tool: 'execute_code' });
  });
});

describe('listApprovalLedger', () => {
  const mine = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const theirs = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const row = (over) => ({
    _id: { toString: () => 'row', ...over._id },
    user: mine,
    conversationId: 'c1',
    tool: 'send_gmail_message',
    server: 'gws-personal',
    agentId: 'agent_x',
    decision: 'approve',
    state: 'approved',
    outcome: 'done',
    decidedAt: new Date('2026-10-06T12:32:00.000Z'),
    ...over,
  });
  const page = (rows) => ({
    rows,
    counts: {
      all: rows.length,
      approved: rows.length,
      edited: 0,
      rejected: 0,
      answered: 0,
      pending: 0,
    },
    nextCursor: null,
    startedAt: new Date('2026-10-06T09:00:00.000Z'),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockUsers.rows.current = [
      { _id: mine, name: 'Luca' },
      { _id: theirs, name: null, username: 'anna', email: 'anna@example.com' },
    ];
    mockAgents.rows.current = [{ id: 'agent_x', name: 'Seaview' }];
    mockConversations.rows.current = [{ conversationId: 'c1' }];
  });

  it('asks the store for the viewer’s own rows unless the viewer may read all', async () => {
    mockDb.listApprovalLedger.mockResolvedValue(page([]));

    await listApprovalLedger({ viewerId: mine, canReadAll: false, state: 'rejected', q: 'x' });
    await listApprovalLedger({ viewerId: mine, canReadAll: true });

    expect(mockDb.listApprovalLedger.mock.calls[0][0]).toMatchObject({
      user: mine,
      state: 'rejected',
      q: 'x',
    });
    expect(mockDb.listApprovalLedger.mock.calls[1][0]).not.toHaveProperty('user');
  });

  it('names the decider and the voice, and offers the conversation only on the viewer’s own rows', async () => {
    mockDb.listApprovalLedger.mockResolvedValue(
      page([
        row({}),
        row({
          user: theirs,
          conversationId: 'c2',
          reason: 'wrong client',
          decision: 'reject',
          state: 'rejected',
        }),
      ]),
    );

    const result = await listApprovalLedger({ viewerId: mine, canReadAll: true });

    expect(result.scope).toBe('all');
    expect(result.startedAt).toBe('2026-10-06T09:00:00.000Z');
    expect(result.rows[0]).toMatchObject({
      decidedAt: '2026-10-06T12:32:00.000Z',
      tool: 'send_gmail_message',
      server: 'gws-personal',
      who: { name: 'Luca', own: true },
      voice: 'Seaview',
      conversation: { id: 'c1', exists: true },
    });
    expect(result.rows[1]).toMatchObject({
      who: { name: 'anna', own: false },
      reason: 'wrong client',
      conversation: null,
    });
    /** Only the viewer’s own conversations are looked up. */
    expect(mockConversations.mock.calls[0][0]).toEqual({
      user: mine,
      conversationId: { $in: ['c1'] },
    });
  });

  it('lists an answered question of Vera Code with what was asked and who answered, and no conversation', async () => {
    mockDb.listApprovalLedger.mockResolvedValue(
      page([
        row({
          conversationId: 'gate-1',
          tool: 'vera_code',
          server: undefined,
          decision: 'respond',
          state: 'answered',
          question: { title: 'Save the model', card: 'DEMO-1', answer: 'Merge' },
        }),
      ]),
    );

    const result = await listApprovalLedger({ viewerId: mine, canReadAll: false });

    expect(result.rows[0]).toMatchObject({
      state: 'answered',
      question: { title: 'Save the model', card: 'DEMO-1', answer: 'Merge' },
      who: { name: 'Luca', own: true },
      conversation: null,
    });
    expect(mockConversations).not.toHaveBeenCalled();
  });

  it('marks an own row whose conversation is gone', async () => {
    mockConversations.rows.current = [];
    mockDb.listApprovalLedger.mockResolvedValue(page([row({})]));

    const result = await listApprovalLedger({ viewerId: mine, canReadAll: false });

    expect(result.scope).toBe('own');
    expect(result.rows[0].conversation).toEqual({ id: 'c1', exists: false });
  });

  it('sends nothing the ledger does not hold: no arguments, no reply text', async () => {
    mockDb.listApprovalLedger.mockResolvedValue(page([row({ arguments: { body: 'secret' } })]));

    const result = await listApprovalLedger({ viewerId: mine, canReadAll: false });

    expect(JSON.stringify(result)).not.toContain('secret');
    expect(Object.keys(result.rows[0]).sort()).toEqual([
      'conversation',
      'decidedAt',
      'decision',
      'id',
      'outcome',
      'reason',
      'server',
      'state',
      'tool',
      'voice',
      'who',
      'withheld',
    ]);
  });
});

/** A pause that waits for an answer is in the job store, the one place that holds it until a person decides. */
describe('listWaitingChats', () => {
  const mine = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const pausedAt = Date.parse('2026-12-15T18:46:00.000Z');
  /** What the job store holds for a run paused on one call: a subagent's, which waits on its parent's job. */
  const pausedJob = (over = {}) => ({
    status: 'requires_action',
    createdAt: pausedAt - 1000,
    metadata: {
      userId: mine,
      agent_id: 'agent_x',
      pendingAction: {
        actionId: 'act_w',
        conversationId: 'c9',
        createdAt: pausedAt,
        payload: {
          type: 'tool_approval',
          action_requests: [
            {
              name: 'CallWixSiteAPI_mcp_wix-site',
              tool_call_id: 'toolu_nested',
              arguments: { path: '/secret-argument' },
            },
          ],
          review_configs: [],
        },
      },
      ...over,
    },
  });
  const holdJobs = (jobs) => {
    mockJobs.getActiveJobIdsForUser.mockResolvedValue(Object.keys(jobs));
    mockJobs.getJob.mockImplementation(async (id) => jobs[id] ?? null);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockConversations.rows.current = [{ conversationId: 'c9', title: 'Seaview site' }];
    holdJobs({});
  });

  it('names a paused chat by its title and the calls it holds, and never their arguments', async () => {
    holdJobs({ c9: pausedJob() });

    const chats = await listWaitingChats({ viewerId: mine });

    expect(mockJobs.getActiveJobIdsForUser).toHaveBeenCalledWith(mine, undefined);
    expect(chats).toEqual([
      {
        conversationId: 'c9',
        title: 'Seaview site',
        tools: ['CallWixSiteAPI'],
        asks: [],
        since: '2026-12-15T18:46:00.000Z',
      },
    ]);
    expect(JSON.stringify(chats)).not.toContain('secret-argument');
  });

  it('names the app whose question a waiting chat is', async () => {
    holdJobs({ c9: pausedJob() });
    mockApps.mockResolvedValueOnce(new Map([['c9', 'Ledger Desk']]));

    const [chat] = await listWaitingChats({ viewerId: mine });

    expect(mockApps).toHaveBeenCalledWith(mine, ['c9']);
    expect(chat.app).toBe('Ledger Desk');
  });

  it('lists a chat that asked a question of its own, with no call to name', async () => {
    const asked = pausedJob();
    asked.metadata.pendingAction.payload = { type: 'ask_user_question', question: 'Which one?' };
    holdJobs({ c9: asked });

    const chats = await listWaitingChats({ viewerId: mine });

    expect(chats.map((chat) => [chat.conversationId, chat.tools])).toEqual([['c9', []]]);
  });

  it('asks the store for the viewer’s tenant, and lists nobody else’s runs', async () => {
    holdJobs({ c9: pausedJob({ userId: 'someone-else' }) });

    const chats = await listWaitingChats({ viewerId: mine, tenantId: 'acme' });

    expect(mockJobs.getActiveJobIdsForUser).toHaveBeenCalledWith(mine, 'acme');
    expect(chats).toEqual([]);
  });

  it('is not there for a run that is running or one the store no longer holds', async () => {
    holdJobs({ running: { ...pausedJob(), status: 'running' }, gone: null });

    expect(await listWaitingChats({ viewerId: mine })).toEqual([]);
  });

  it('puts the chat that has waited longest first, one row each, with no title when none is kept', async () => {
    const earlier = pausedJob();
    earlier.metadata.pendingAction = {
      ...earlier.metadata.pendingAction,
      conversationId: 'c7',
      createdAt: pausedAt - 60_000,
    };
    holdJobs({ c9: pausedJob(), c7: earlier });

    const chats = await listWaitingChats({ viewerId: mine });

    expect(chats.map((chat) => [chat.conversationId, chat.title])).toEqual([
      ['c7', null],
      ['c9', 'Seaview site'],
    ]);
  });
});

describe('recordAnsweredQuestion', () => {
  const mine = 'aaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    jest.clearAllMocks();
    mockDb.recordApprovalDecisions.mockResolvedValue(1);
  });

  it('keeps who answered, what was asked and the answer chosen, under the question’s own id', async () => {
    await recordAnsweredQuestion({
      userId: mine,
      gateId: 'gate-1',
      asked: { title: 'Save the model', card: 'DEMO-1', answer: 'Merge' },
    });

    expect(mockDb.recordApprovalDecisions).toHaveBeenCalledWith([
      {
        user: mine,
        conversationId: 'gate-1',
        actionId: 'gate-1',
        toolCallId: 'gate-1',
        name: 'vera_code',
        tool: 'vera_code',
        decision: 'respond',
        question: { title: 'Save the model', card: 'DEMO-1', answer: 'Merge' },
      },
    ]);
  });

  it('never fails the answer when the ledger cannot be written', async () => {
    mockDb.recordApprovalDecisions.mockRejectedValue(new Error('store down'));

    await expect(
      recordAnsweredQuestion({ userId: mine, gateId: 'gate-1', asked: { title: 'x' } }),
    ).resolves.toBe(0);
  });
});
