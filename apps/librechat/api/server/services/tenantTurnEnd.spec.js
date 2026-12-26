jest.mock('@librechat/api', () => {
  const marked = new Set();
  return {
    backgroundTaskRegistry: { list: jest.fn(() => []) },
    markBrowserConversation: (id) => marked.add(id),
    takeBrowserConversation: (id) => marked.delete(id),
  };
});
jest.mock('~/models', () => ({ listActiveSubagentThreadLeases: jest.fn(async () => []) }));

const { backgroundTaskRegistry, markBrowserConversation } = require('@librechat/api');
const db = require('~/models');
const { endBrowserTurn } = require('./tenantTurnEnd');

describe('a turn that is over closes its browser tabs', () => {
  const saved = { ...process.env };
  const turn = { conversationId: 'convo-1', userId: 'user-1' };
  const answer = (pending) => ({ ok: true, json: async () => ({ pending }) });
  beforeEach(() => {
    jest.clearAllMocks();
    backgroundTaskRegistry.list.mockReturnValue([]);
    db.listActiveSubagentThreadLeases.mockResolvedValue([]);
    process.env.BROWSER_GATE_KEY = `key-${'k'.repeat(36)}`;
    process.env.TENANT_BROWSER_BROKER_URL = 'http://127.0.0.1:8322';
    jest.spyOn(global, 'fetch').mockResolvedValue(answer(false));
    markBrowserConversation(turn.conversationId);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    process.env = saved;
  });

  it('tells the broker the conversation once, with the key, and nothing of a turn with no browser', async () => {
    await endBrowserTurn(turn);
    await endBrowserTurn(turn);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:8322/turn-ended',
      expect.objectContaining({ method: 'POST', body: '{"conversation":"convo-1"}' }),
    );
    expect(global.fetch.mock.calls[0][1].headers['x-browser-gate-key']).toBe(
      process.env.BROWSER_GATE_KEY,
    );
  });

  it('tells it again at the next turn end while tabs are still to be looked at', async () => {
    global.fetch.mockResolvedValue(answer(true));
    await endBrowserTurn(turn);
    global.fetch.mockRejectedValue(new Error('down'));
    await expect(endBrowserTurn(turn)).resolves.toBeUndefined();
    await endBrowserTurn(turn);
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  it('leaves the tabs while a background tool or a detached subagent still works', async () => {
    backgroundTaskRegistry.list.mockReturnValue([{ status: 'running' }]);
    await endBrowserTurn(turn);
    backgroundTaskRegistry.list.mockReturnValue([]);
    db.listActiveSubagentThreadLeases.mockResolvedValue([{ parentConversationId: 'convo-1' }]);
    await endBrowserTurn(turn);
    expect(global.fetch).not.toHaveBeenCalled();
    db.listActiveSubagentThreadLeases.mockResolvedValue([{ parentConversationId: 'another' }]);
    await endBrowserTurn(turn);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('asks nothing of an installation with no browser', async () => {
    delete process.env.TENANT_BROWSER_BROKER_URL;
    await endBrowserTurn(turn);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
