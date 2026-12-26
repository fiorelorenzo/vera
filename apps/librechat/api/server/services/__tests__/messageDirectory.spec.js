const mockCallTool = jest.fn();
const mockConfigs = jest.fn();
const mockDecide = jest.fn();
jest.mock('~/config', () => ({
  getMCPServersRegistry: () => ({ getAllServerConfigs: (...args) => mockConfigs(...args) }),
}));
jest.mock('~/server/services/MCP', () => ({ resolveConfigServers: async () => ({}) }));
jest.mock('~/server/services/tenantAccess', () => ({
  reachableServers: (user, configs) =>
    Object.fromEntries(Object.entries(configs).filter(([name]) => name !== 'another-persons')),
}));
jest.mock('~/server/services/tenantMcpCall', () => ({
  approvalOf: (policy, server) => async (tool) => mockDecide(policy, server, tool),
  invokeTool: (...args) => mockCallTool(...args),
}));

const { messageDirectory } = require('~/server/services/messageDirectory');

const policy = { enabled: true };
const req = {
  user: { id: 'alice', role: 'USER' },
  config: { endpoints: { agents: { toolApproval: policy } } },
};
const signal = new AbortController().signal;
const lookup = () =>
  messageDirectory(req, 'agent_acme').call(
    'whatsapp',
    'ContactFindOne',
    { contactId: 'x' },
    signal,
  );

beforeEach(() => {
  jest.clearAllMocks();
  mockConfigs.mockResolvedValue({ whatsapp: { url: 'u' }, 'another-persons': {} });
  mockDecide.mockReturnValue('allow');
  mockCallTool.mockResolvedValue({
    content: [{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }],
  });
});

it('lists only the servers the person can reach, asking the registry once', async () => {
  const directory = messageDirectory(req);
  expect(Object.keys(await directory.servers())).toEqual(['whatsapp']);
  await directory.servers();
  expect(mockConfigs).toHaveBeenCalledTimes(1);
});

it('reads as the person and the agent, under the given deadline, and answers the text', async () => {
  await expect(lookup()).resolves.toBe('one\ntwo');
  expect(mockCallTool).toHaveBeenCalledWith({
    req,
    server: 'whatsapp',
    config: { url: 'u' },
    tool: 'ContactFindOne',
    args: { contactId: 'x' },
    signal,
    agentId: 'agent_acme',
  });
});

it('never calls a tool the tenant denies', async () => {
  mockDecide.mockReturnValue('deny');
  await expect(lookup()).resolves.toBeUndefined();
  expect(mockDecide).toHaveBeenCalledWith(policy, 'whatsapp', 'ContactFindOne');
  expect(mockCallTool).not.toHaveBeenCalled();
});

it('answers nothing for a failed read', async () => {
  mockCallTool.mockResolvedValue({ isError: true, content: [{ type: 'text', text: 'no' }] });
  await expect(lookup()).resolves.toBeUndefined();
});
