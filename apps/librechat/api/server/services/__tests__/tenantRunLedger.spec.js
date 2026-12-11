jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const { createRunLedger } = require('../tenantRunLedger');

const pricing = {
  getMultiplier: ({ tokenType }) => (tokenType === 'completion' ? 4 : 1),
  getCacheMultiplier: () => null,
};
const USER = { id: 'a'.repeat(24), email: 'owner@example.com' };

const ended = (overrides = {}) => ({
  identifier: 'LOR-1',
  state: 'done',
  conversationId: 'c1',
  usage: { inputTokens: 1000, outputTokens: 100, costUsd: null, model: 'm1' },
  ...overrides,
});

describe('the coding-agent run ledger', () => {
  let insertRows;
  let listRuns;
  let getConvo;
  let ledger;

  beforeEach(() => {
    jest.useFakeTimers();
    insertRows = jest.fn(async (docs) => docs.length);
    listRuns = jest.fn();
    getConvo = jest.fn().mockResolvedValue({ chatProjectId: 'proj-1' });
    ledger = createRunLedger({ listRuns, insertRows, getConvo, pricing, watchMs: 1000 });
  });

  afterEach(() => {
    ledger.stopAll();
    jest.useRealTimers();
  });

  it('writes the rows of an ended run for its owner, tagged with its conversation and project', async () => {
    await expect(ledger.ingest(USER, [ended()])).resolves.toBe(2);
    expect(getConvo).toHaveBeenCalledWith(USER.id, 'c1');
    const docs = insertRows.mock.calls[0][0];
    expect(docs.map((doc) => doc.tokenType)).toEqual(['prompt', 'completion']);
    for (const doc of docs) {
      expect(doc).toMatchObject({
        user: USER.id,
        runId: 'LOR-1',
        conversationId: 'c1',
        projectId: 'proj-1',
        context: 'coding-agent',
        providerKind: 'coding-agent',
        providerId: 'omp',
        model: 'm1',
      });
    }
  });

  it('does not write a run twice, however often the list is read', async () => {
    await ledger.ingest(USER, [ended()]);
    await ledger.ingest(USER, [ended()]);
    await ledger.ingest(USER, [ended({ identifier: 'LOR-2' })]);
    expect(insertRows).toHaveBeenCalledTimes(2);
    expect(insertRows.mock.calls[1][0][0].runId).toBe('LOR-2');
  });

  it('keeps what the ledger already holds as written: a duplicate key answers zero rows, not an error', async () => {
    insertRows.mockResolvedValueOnce(0);
    await expect(ledger.ingest(USER, [ended()])).resolves.toBe(0);
    await ledger.ingest(USER, [ended()]);
    expect(insertRows).toHaveBeenCalledTimes(1);
  });

  it('writes a run whose usage is on the record while its state is still running (an issue run until its PR merges)', async () => {
    await expect(ledger.ingest(USER, [ended({ state: 'running' })])).resolves.toBe(2);
  });

  it('watches no one for a run that has usage even while it reads running', () => {
    ledger.observe(USER, [ended({ state: 'running' })]);
    expect(ledger.watching()).toEqual([]);
  });

  it('skips a run that has no usage yet, or has no identifier', async () => {
    await ledger.ingest(USER, [
      ended({ state: 'running', usage: null }),
      ended({ identifier: 'LOR-3', usage: null }),
      ended({ identifier: undefined }),
    ]);
    expect(insertRows).not.toHaveBeenCalled();
  });

  it('tries again on the next read when the write failed', async () => {
    insertRows.mockRejectedValueOnce(new Error('mongo down'));
    await expect(ledger.ingest(USER, [ended()])).resolves.toBe(0);
    await expect(ledger.ingest(USER, [ended()])).resolves.toBe(2);
  });

  it('writes a run with no conversation untagged by project', async () => {
    await ledger.ingest(USER, [ended({ conversationId: null })]);
    expect(getConvo).not.toHaveBeenCalled();
    expect(insertRows.mock.calls[0][0][0]).toMatchObject({ projectId: null });
  });

  it('writes the run when the project lookup fails', async () => {
    getConvo.mockRejectedValue(new Error('gone'));
    await expect(ledger.ingest(USER, [ended()])).resolves.toBe(2);
    expect(insertRows.mock.calls[0][0][0].projectId).toBeNull();
  });

  it('watches a person whose run is live and writes it when it ends, then stops', async () => {
    listRuns
      .mockResolvedValueOnce([ended({ state: 'running', usage: null })])
      .mockResolvedValueOnce([ended()]);
    ledger.observe(USER, [ended({ state: 'running', usage: null })]);
    expect(ledger.watching()).toEqual([USER.id]);

    await jest.advanceTimersByTimeAsync(1000);
    expect(insertRows).not.toHaveBeenCalled();
    expect(ledger.watching()).toEqual([USER.id]);

    await jest.advanceTimersByTimeAsync(1000);
    expect(insertRows).toHaveBeenCalledTimes(1);
    expect(ledger.watching()).toEqual([]);
  });

  it('watches a person once however many of their lists show a live run', () => {
    const live = [ended({ state: 'running', usage: null })];
    ledger.observe(USER, live);
    ledger.observe(USER, live);
    expect(ledger.watching()).toEqual([USER.id]);
  });

  it('starts no watcher when nothing is live', async () => {
    await ledger.observe(USER, [ended()]);
    expect(ledger.watching()).toEqual([]);
  });
});
