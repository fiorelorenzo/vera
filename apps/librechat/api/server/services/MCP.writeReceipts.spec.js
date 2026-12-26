const fs = require('fs');
const os = require('os');
const path = require('path');

const mockGetAppConfig = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  getTenantId: jest.fn(),
  decryptV2: jest.fn(async (value) => value),
}));

jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  return { ...actual, sendEvent: jest.fn(), GenerationJobManager: { emitChunk: jest.fn() } };
});

jest.mock('./Config', () => ({
  loadCustomConfig: jest.fn(),
  get getAppConfig() {
    return mockGetAppConfig;
  },
}));

jest.mock('~/config', () => ({
  getMCPManager: jest.fn(),
  getFlowStateManager: jest.fn(),
  getOAuthReconnectionManager: jest.fn(),
  getMCPServersRegistry: jest.fn(() => ({
    getServerConfig: jest.fn(async () => null),
    ensureConfigServers: jest.fn(async () => ({})),
    resolveAllowlists: jest.fn(async () => ({})),
  })),
}));

jest.mock('~/cache', () => ({ getLogStores: jest.fn(() => ({})) }));
jest.mock('~/models', () => ({
  findToken: jest.fn(),
  createToken: jest.fn(),
  updateToken: jest.fn(),
  deleteTokens: jest.fn(),
  getRoleByName: jest.fn(),
}));
jest.mock('./Tools/mcp', () => ({ reinitMCPServer: jest.fn() }));
jest.mock('./GraphTokenService', () => ({ getGraphApiToken: jest.fn() }));
jest.mock('./OboTokenService', () => ({ exchangeOboToken: jest.fn() }));
jest.mock('./OboPolicyService', () => ({ createOboTrustChecker: jest.fn(() => jest.fn()) }));

const { Constants, Permissions, PermissionTypes } = require('librechat-data-provider');
const { createMCPTool } = require('./MCP');

const D = Constants.mcp_delimiter;

const ASK_POLICY = {
  endpoints: {
    agents: {
      toolApproval: {
        enabled: true,
        mode: 'bypass',
        ask: [`send_gmail_message${D}gws-personal`, `MessageSendText${D}openwa`],
      },
    },
  },
};

describe('createMCPTool: a receipt per approved call (patch 31)', () => {
  const user = { id: 'receipts-user', role: 'USER' };
  let dir;
  let callTool;

  /** One real server shape per name: tool key, availableTools entry, and a fresh instance. */
  const makeTool = async (toolName, serverName) => {
    const key = `${toolName}${D}${serverName}`;
    return createMCPTool({
      res: { write: jest.fn(), flush: jest.fn() },
      user,
      toolKey: key,
      provider: 'anthropic',
      userMCPAuthMap: {},
      availableTools: {
        [key]: { function: { name: key, description: toolName, parameters: { type: 'object' } } },
      },
    });
  };

  const invoke = async (tool, args, toolCallId) => {
    const message = await tool.invoke(args, {
      configurable: { user, requestBody: { conversationId: 'conv-1' } },
      metadata: { provider: 'anthropic', thread_id: 'conv-1', run_id: 'run-1' },
      toolCall: { id: toolCallId },
    });
    return message.content;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-receipts-wire-'));
    process.env.MCP_WRITE_RECEIPTS_DIR = dir;
    mockGetAppConfig.mockReset();
    mockGetAppConfig.mockResolvedValue(ASK_POLICY);
    require('~/models').getRoleByName.mockResolvedValue({
      permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } },
    });
    callTool = jest.fn(async ({ resultObserver }) => {
      const raw = { content: [{ type: 'text', text: `sent #${callTool.mock.calls.length}` }] };
      resultObserver?.(raw);
      return [raw.content[0].text, undefined];
    });
    require('~/config').getMCPManager.mockReturnValue({ callTool });
    require('~/config').getFlowStateManager.mockReturnValue({
      createFlowWithHandler: jest.fn(),
      failFlow: jest.fn(),
    });
  });

  afterEach(() => {
    delete process.env.MCP_WRITE_RECEIPTS_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const args = { to: 'someone@example.com', subject: 's', body: 'hello' };

  it('sends a gated mail once; the identical retry with a new call id replays the record', async () => {
    const tool = await makeTool('send_gmail_message', 'gws-personal');

    const first = await invoke(tool, args, 'toolu_1');
    const retry = await invoke(tool, args, 'toolu_2');

    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith(
      expect.objectContaining({ serverName: 'gws-personal', toolName: 'send_gmail_message' }),
    );
    expect(first).toBe('sent #1');
    expect(retry).toContain('[replay, not executed]');
    expect(retry).toContain('sent #1');
  });

  it('executes a gated send whose arguments differ', async () => {
    const tool = await makeTool('send_gmail_message', 'gws-personal');

    await invoke(tool, args, 'toolu_1');
    await invoke(tool, { ...args, body: 'hello again' }, 'toolu_2');

    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it('lets a tool the policy does not ask about run every time, with no record', async () => {
    const tool = await makeTool('draft_gmail_message', 'gws-personal');

    await invoke(tool, args, 'toolu_1');
    await invoke(tool, args, 'toolu_2');

    expect(callTool).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('does nothing when the policy cannot be read, as before this patch', async () => {
    mockGetAppConfig.mockRejectedValue(new Error('config down'));
    const tool = await makeTool('send_gmail_message', 'gws-personal');

    await invoke(tool, args, 'toolu_1');
    await invoke(tool, args, 'toolu_2');

    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it('records a tool-reported error as failed; the retry of that send executes again', async () => {
    callTool.mockImplementationOnce(async ({ resultObserver }) => {
      const raw = { isError: true, content: [{ type: 'text', text: 'Gmail quota exceeded' }] };
      resultObserver?.(raw);
      return ['Gmail quota exceeded', undefined];
    });
    const tool = await makeTool('send_gmail_message', 'gws-personal');

    const failed = await invoke(tool, args, 'toolu_1');
    const retry = await invoke(tool, args, 'toolu_2');

    expect(failed).toBe('Gmail quota exceeded');
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(retry).toBe('sent #2');
  });

  it('refuses the retry of a send whose response was lost (timeout), once, and says why', async () => {
    const timeout = Object.assign(new Error('Request timed out'), {
      name: 'McpError',
      code: -32001,
    });
    callTool.mockRejectedValueOnce(timeout);
    const tool = await makeTool('send_gmail_message', 'gws-personal');

    await expect(invoke(tool, args, 'toolu_1')).rejects.toThrow(
      /tool call failed: \[may have happened\] Request timed out/,
    );
    await expect(invoke(tool, args, 'toolu_2')).rejects.toThrow(
      /may or may not have gone through.*was not run again/s,
    );
    const nextApproval = await invoke(tool, args, 'toolu_3');

    expect(callTool).toHaveBeenCalledTimes(2);
    expect(nextApproval).toBe('sent #2');
  });

  it('reaches the model as written when its text carries 401, OAuth or authentication', async () => {
    mockGetAppConfig.mockResolvedValue({
      endpoints: {
        agents: {
          toolApproval: {
            enabled: true,
            mode: 'bypass',
            ask: [`send_gmail_message${D}oauth-authentication-401`],
          },
        },
      },
    });
    const timeout = Object.assign(new Error('Request timed out'), {
      name: 'McpError',
      code: -32001,
    });
    callTool.mockRejectedValueOnce(timeout);
    const tool = await makeTool('send_gmail_message', 'oauth-authentication-401');
    /** A record time whose milliseconds end in 401 lands in the refusal text. */
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_401);

    try {
      await expect(invoke(tool, args, 'toolu_1')).rejects.toThrow(/Request timed out/);
      const refusal = await invoke(tool, args, 'toolu_2').catch((error) => error);

      expect(refusal.message).toContain('2027-01-15T08:00:00.401Z');
      expect(refusal.message).toContain('may or may not have gone through');
      expect(refusal.message).not.toMatch(
        /OAuth authentication required|upstream authentication failed/,
      );
      expect(callTool).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it('does not receipt a gated call whose user id cannot be resolved', async () => {
    const tool = await makeTool('send_gmail_message', 'gws-personal');

    await tool
      .invoke(args, {
        configurable: { user: {}, requestBody: { conversationId: 'conv-1' } },
        metadata: { provider: 'anthropic', thread_id: 'conv-1', run_id: 'run-1' },
        toolCall: { id: 'toolu_1' },
      })
      .catch(() => undefined);

    expect(fs.readdirSync(dir)).toEqual([]);
  });

  describe('the note a person-approved call carries', () => {
    const { recordApprovalDecisions, APPROVED_IN_CHAT_NOTE } = require('./approvalLedger');

    /** The decision the resume route records for a card the person answered. */
    const approve = (name, toolCallId, decision = 'approve') =>
      recordApprovalDecisions({
        userId: user.id,
        conversationId: 'conv-1',
        pendingAction: {
          actionId: 'a1',
          payload: { type: 'tool_approval', action_requests: [{ name, tool_call_id: toolCallId }] },
        },
        decisions: [{ tool_call_id: toolCallId, decision }],
      });

    beforeEach(() => {
      const models = require('~/models');
      models.recordApprovalDecisions = jest.fn(async () => 1);
      models.settleApprovalOutcome = jest.fn(async () => true);
    });

    it('keeps a call the server said failed an error, approved or not', async () => {
      const { markMCPToolResultError } = require('@librechat/api');
      callTool.mockImplementationOnce(async ({ resultObserver }) => {
        resultObserver?.({
          isError: true,
          content: [{ type: 'text', text: 'The loft is closed.' }],
        });
        return markMCPToolResultError(['The loft is closed.', undefined], true);
      });
      const tool = await makeTool('send_gmail_message', 'gws-personal');
      await approve(`send_gmail_message${D}gws-personal`, 'toolu_e1');

      const message = await tool.invoke(args, {
        configurable: { user, requestBody: { conversationId: 'conv-1' } },
        metadata: { provider: 'anthropic', thread_id: 'conv-1', run_id: 'run-1' },
        toolCall: { id: 'toolu_e1', name: tool.name, args },
      });

      expect(message.status).toBe('error');
      expect(message.content).toBe('The loft is closed.');
    });

    it('tells the model the person approved a call that toolApproval.ask gated', async () => {
      const tool = await makeTool('send_gmail_message', 'gws-personal');
      await approve(`send_gmail_message${D}gws-personal`, 'toolu_a1');

      const result = await invoke(tool, args, 'toolu_a1');

      expect(result).toBe(`sent #1\n\n${APPROVED_IN_CHAT_NOTE}`);
    });

    it('tells the model for a browser mount call a hook asked about, which no policy gates', async () => {
      mockGetAppConfig.mockResolvedValue({ endpoints: { agents: {} } });
      const tool = await makeTool('click', 'chrome-personale');
      await approve(`click${D}chrome-personale`, 'toolu_b1');

      const result = await invoke(tool, { uid: '1_2' }, 'toolu_b1');

      expect(result).toContain(APPROVED_IN_CHAT_NOTE);
      expect(result.startsWith('sent #1')).toBe(true);
    });

    it('says nothing on a call nobody approved', async () => {
      const gated = await makeTool('send_gmail_message', 'gws-personal');
      const read = await makeTool('click', 'chrome-personale');

      expect(await invoke(gated, args, 'toolu_c1')).toBe('sent #1');
      expect(await invoke(read, { uid: '1_2' }, 'toolu_c2')).toBe('sent #2');
    });

    it('says nothing on a rejected call, on another call id, or on a second run of the same id', async () => {
      const tool = await makeTool('click', 'chrome-personale');
      await approve(`click${D}chrome-personale`, 'toolu_d1', 'reject');
      await approve(`click${D}chrome-personale`, 'toolu_d2');

      expect(await invoke(tool, { uid: '1' }, 'toolu_d1')).not.toContain(APPROVED_IN_CHAT_NOTE);
      expect(await invoke(tool, { uid: '2' }, 'toolu_other')).not.toContain(APPROVED_IN_CHAT_NOTE);
      expect(await invoke(tool, { uid: '3' }, 'toolu_d2')).toContain(APPROVED_IN_CHAT_NOTE);
      expect(await invoke(tool, { uid: '4' }, 'toolu_d2')).not.toContain(APPROVED_IN_CHAT_NOTE);
    });

    it('does not annotate a replay, which did not run', async () => {
      const tool = await makeTool('send_gmail_message', 'gws-personal');
      await invoke(tool, args, 'toolu_e1');
      await approve(`send_gmail_message${D}gws-personal`, 'toolu_e2');

      const retry = await invoke(tool, args, 'toolu_e2');

      expect(retry).toContain('[replay, not executed]');
      expect(retry).not.toContain(APPROVED_IN_CHAT_NOTE);
    });
  });
});
