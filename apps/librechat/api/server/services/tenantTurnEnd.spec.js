jest.mock('@librechat/api', () => ({ backgroundTaskRegistry: { list: jest.fn(() => []) } }));

const { backgroundTaskRegistry } = require('@librechat/api');
const { endBrowserTurn } = require('./tenantTurnEnd');

describe('a turn that is over closes its browser tabs', () => {
  const saved = { ...process.env };
  const turn = { conversationId: 'convo-1', userId: 'user-1' };
  beforeEach(() => {
    jest.clearAllMocks();
    backgroundTaskRegistry.list.mockReturnValue([]);
    process.env.BROWSER_GATE_KEY = `key-${'k'.repeat(36)}`;
    process.env.TENANT_BROWSER_BROKER_URL = 'http://127.0.0.1:8322';
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true });
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    process.env = saved;
  });

  it('tells the broker the conversation, with the key', async () => {
    await endBrowserTurn(turn);
    expect(global.fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:8322/turn-ended',
      expect.objectContaining({ method: 'POST', body: '{"conversation":"convo-1"}' }),
    );
    expect(global.fetch.mock.calls[0][1].headers['x-browser-gate-key']).toBe(
      process.env.BROWSER_GATE_KEY,
    );
  });

  it('leaves the tabs while a helper still works in the background', async () => {
    backgroundTaskRegistry.list.mockReturnValue([{ status: 'running' }]);
    await endBrowserTurn(turn);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('asks nothing of an installation with no browser, and never throws', async () => {
    delete process.env.TENANT_BROWSER_BROKER_URL;
    await endBrowserTurn(turn);
    expect(global.fetch).not.toHaveBeenCalled();
    process.env.TENANT_BROWSER_BROKER_URL = 'http://127.0.0.1:8322';
    global.fetch.mockRejectedValue(new Error('down'));
    await expect(endBrowserTurn(turn)).resolves.toBeUndefined();
  });
});
