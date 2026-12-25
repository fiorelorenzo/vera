const mockCallTool = jest.fn();
jest.mock('@librechat/agents', () => ({ createToolPolicyHook: jest.fn() }));
jest.mock('@librechat/api', () => ({ createSafeUser: (user) => user }));
jest.mock('~/config', () => ({
  getMCPManager: () => ({ callTool: (...args) => mockCallTool(...args) }),
  getMCPServersRegistry: jest.fn(),
  getFlowStateManager: jest.fn(),
}));
jest.mock('~/server/services/MCP', () => ({}));
jest.mock('~/server/services/Tools/mcp', () => ({}));
jest.mock('~/server/services/Config', () => ({}));
jest.mock('~/server/services/MCPAuthorizationFenceRetry', () => ({}));
jest.mock('~/server/services/GraphTokenService', () => ({}));
jest.mock('~/server/services/OboTokenService', () => ({}));
jest.mock('~/server/services/OboPolicyService', () => ({ createOboTrustChecker: jest.fn() }));
jest.mock('~/cache', () => ({ getLogStores: jest.fn() }));
jest.mock('~/models', () => ({}));

const { invokeTool } = require('~/server/services/tenantMcpCall');

/** A service scoped by voice reads the voice from the agent the call is made as: without it the workspace refuses the call. */
it('makes the call as the agent it is given', async () => {
  mockCallTool.mockImplementation(async ({ resultObserver }) => resultObserver({ content: [] }));
  await expect(
    invokeTool({
      req: { user: { id: 'alice' } },
      server: 'workspace',
      config: {},
      tool: 'workspace_read',
      args: { path: 'a.md' },
      signal: new AbortController().signal,
      agentId: 'agent_acme',
    }),
  ).resolves.toEqual({ content: [] });
  expect(mockCallTool).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent_acme' }));
});
