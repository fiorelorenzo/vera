/**
 * The loader of a turn's agent: what `asRun` makes of the stored agent is what the turn gets, and an own agent's refusal
 * reaches the person while any other failure still leaves the turn without an agent.
 */
jest.mock('~/models', () => ({ getAgentWithVersionCount: jest.fn() }));
jest.mock('~/server/services/Config', () => ({ getMCPServerTools: jest.fn() }));
jest.mock('~/server/services/MCP', () => ({ getAccessibleMCPServers: jest.fn() }));
jest.mock('~/server/services/ownAgents', () => ({
  ...jest.requireActual('~/server/services/ownAgents'),
  asRun: jest.fn(),
}));

const db = require('~/models');
const { asRun } = require('~/server/services/ownAgents');
const { buildOptions } = require('./build');

const req = { user: { id: 'u1' }, body: {}, config: {} };
const stored = { id: 'agent_own_1', instructions: 'Their text.', version: 1 };
const load = () => buildOptions(req, 'agents', { agent_id: stored.id }).agent;

beforeEach(() => {
  db.getAgentWithVersionCount.mockResolvedValue({ ...stored });
});

it('hands the turn what the stored agent compiles to', async () => {
  const compiled = { id: stored.id, instructions: 'BASE\n\n> Their text.' };
  asRun.mockResolvedValueOnce(compiled);
  await expect(load()).resolves.toBe(compiled);
  expect(asRun).toHaveBeenCalledWith(req, stored);
});

it("passes an own agent's refusal on, and no other failure", async () => {
  const refusal = Object.assign(new Error('not ready'), { code: 'own_agent_not_ready' });
  asRun.mockRejectedValueOnce(refusal);
  await expect(load()).rejects.toBe(refusal);
  asRun.mockRejectedValueOnce(new Error('down'));
  await expect(load()).resolves.toBeUndefined();
});
