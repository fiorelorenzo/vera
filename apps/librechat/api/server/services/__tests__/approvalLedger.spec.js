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

jest.mock('~/models', () => mockDb);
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
  listApprovalLedger,
  takeApprovedCall,
  takeApprovedFiles,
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

/** The digest a card showed for a workspace file travels with the approval to the call that sends it, once, and only for an approved call. */
describe('takeApprovedFiles', () => {
  const driveAction = {
    ...pendingAction,
    payload: {
      ...pendingAction.payload,
      action_requests: [
        {
          name: 'create_drive_file_mcp_gws-personal',
          tool_call_id: 'call_f',
          arguments: { base64_content: { workspace_path: 'a.pdf' } },
          files: [
            {
              argument: 'base64_content',
              path: 'a.pdf',
              name: 'a.pdf',
              sizeBytes: 9,
              sha256: 'ab'.repeat(32),
            },
            { argument: 'other', path: 'b.pdf', error: 'not found' },
          ],
        },
      ],
    },
  };
  const take = (over = {}) =>
    takeApprovedFiles({ userId: 'u1', conversationId: 'c1', toolCallId: 'call_f', ...over });

  beforeEach(() => jest.clearAllMocks());

  it('hands the approved call its digests once, and only those of files the card could read', async () => {
    await recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      pendingAction: driveAction,
      decisions: [{ tool_call_id: 'call_f', decision: 'approve' }],
    });
    expect(take({ userId: 'u2' })).toEqual([]);
    expect(take()).toEqual([
      { argument: 'base64_content', path: 'a.pdf', sha256: 'ab'.repeat(32) },
    ]);
    expect(take()).toEqual([]);
  });

  it('keeps nothing for a rejected call', async () => {
    await recordApprovalDecisions({
      userId: 'u1',
      conversationId: 'c1',
      pendingAction: driveAction,
      decisions: [{ tool_call_id: 'call_f', decision: 'reject' }],
    });
    expect(take()).toEqual([]);
  });
});
