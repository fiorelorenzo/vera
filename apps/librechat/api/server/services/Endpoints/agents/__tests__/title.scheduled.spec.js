const mockSaveConvo = jest.fn(async () => undefined);
const mockCache = new Map();

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('~/models', () => ({ saveConvo: (...args) => mockSaveConvo(...args) }));
jest.mock('~/cache/getLogStores', () => () => ({
  set: async (key, value) => mockCache.set(key, value),
  get: async (key) => mockCache.get(key),
  delete: async (key) => mockCache.delete(key),
}));

const addTitle = require('../title');

const run = (req, client) =>
  addTitle(req, { text: 'Riassumi', conversationId: 'convo-1', client, immediate: true });

beforeEach(() => {
  mockSaveConvo.mockClear();
  mockCache.clear();
});

describe('the title of a conversation a schedule started (LOR-729)', () => {
  it('is the schedule’s name, without asking a model', async () => {
    const titleConvo = jest.fn(async () => 'A model title');
    await run(
      { user: { id: 'u1' }, body: {}, _scheduleTitle: 'Riepilogo mattina' },
      { options: {}, titleConvo },
    );

    expect(titleConvo).not.toHaveBeenCalled();
    expect(mockSaveConvo).toHaveBeenCalledWith(
      expect.anything(),
      { conversationId: 'convo-1', title: 'Riepilogo mattina' },
      expect.anything(),
    );
  });

  it('is never taken from the request body, which anyone can write', async () => {
    const titleConvo = jest.fn(async () => 'A model title');
    await run(
      { user: { id: 'u1' }, body: { _scheduleTitle: 'Forged', scheduleName: 'Forged' } },
      { options: {}, titleConvo },
    );

    expect(titleConvo).toHaveBeenCalled();
    expect(mockSaveConvo.mock.calls[0][1].title).toBe('A model title');
  });
});
