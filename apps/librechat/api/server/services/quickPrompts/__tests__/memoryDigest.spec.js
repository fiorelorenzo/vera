const { listMemoryForDigest } = require('~/server/services/memoryBrowser');

const ITEMS = [
  { id: 'a', text: 'Prefers short answers', fact_type: 'world', tags: ['project:x'] },
  { id: 'b', text: 'Works on the Acme migration', fact_type: 'experience', tags: ['client:acme'] },
  { id: 'c', text: 'Card ending [REDACTED:card] was used', fact_type: 'world', tags: [] },
  { id: 'd', text: 'An old belief', fact_type: 'observation', state: 'invalidated', tags: [] },
  { id: 'e', text: 'Writes in Italian', fact_type: 'observation', tags: [] },
  { id: 'f', text: 'Not a type the page lists', fact_type: 'mental_model', tags: [] },
  { id: 'g', text: 'Tagged in capitals', fact_type: 'world', tags: ['Client:Beta'] },
];

describe('the memory the quick prompts digest may read', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it('skips client items, redacted items, invalidated items and types the page does not list', async () => {
    process.env.TENANT_MEMORY_URL = 'http://memory.test/v1/default/banks/own';
    process.env.TENANT_MEMORY_API_KEY = 'key';
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ items: ITEMS, total: ITEMS.length }),
    });
    const out = await listMemoryForDigest({ id: 'u1' }, { limit: 20 });
    expect(out.map((item) => item.id)).toEqual(['a', 'e']);
    // One read, GET only, of the person's bank.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('/banks/own/memories/list');
    expect(fetchMock.mock.calls[0][1].method).toBe('GET');
  });

  it('stops at the limit', async () => {
    process.env.TENANT_MEMORY_URL = 'http://memory.test/v1/default/banks/own';
    process.env.TENANT_MEMORY_API_KEY = 'key';
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => ({ items: ITEMS }) });
    expect(await listMemoryForDigest({ id: 'u1' }, { limit: 1 })).toHaveLength(1);
  });

  it('reads as empty where no memory is configured', async () => {
    delete process.env.TENANT_MEMORY_URL;
    expect(await listMemoryForDigest({ id: 'u1' })).toEqual([]);
  });
});
