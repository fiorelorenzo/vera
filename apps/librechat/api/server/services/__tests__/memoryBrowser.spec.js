const http = require('http');

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const mockGetUserById = jest.fn();
jest.mock('~/models', () => ({ getUserById: (...args) => mockGetUserById(...args) }));

const fs = require('fs');
const path = require('path');
const {
  MemoryUnavailableError,
  clearSourceCache,
  isMemoryBrowserConfigured,
  listMemoryItems,
  listMemoryTags,
} = require('../memoryBrowser');

const BANK = '/v1/default/banks/luca';
const KEY = 'test-key-not-a-secret';

/** The keys Hindsight returns for an item of `memories/list`, as read from a real bank on 2026-10-07. */
const listItem = (over) => ({
  id: 'm-0',
  text: 'a memory',
  context: null,
  date: '2026-09-30T10:25:13.922146+00:00',
  fact_type: 'world',
  document_id: null,
  mentioned_at: '2026-09-30T10:25:13.922146+00:00',
  occurred_start: null,
  occurred_end: null,
  entities: null,
  chunk_id: null,
  proof_count: 1,
  tags: [],
  metadata: {},
  consolidated_at: null,
  consolidation_failed_at: null,
  state: 'valid',
  invalidation_reason: null,
  invalidated_at: null,
  edited_at: null,
  updated_at: '2026-09-30T10:25:18.661882+00:00',
  source_memory_ids: [],
  ...over,
});

const FACT = listItem({
  id: 'fact-1',
  text: 'Never claim a tool limit without looking first.',
  context: 'general',
  document_id: '67ae9333-c7ff-4626-a83e-cccc1316d808',
  chunk_id: 'luca_67ae9333',
  tags: ['lesson'],
});
const OBSERVATION = listItem({
  id: 'obs-1',
  text: 'Luca wants a draft before any send.',
  fact_type: 'observation',
  source_memory_ids: ['fact-1', 'fact-2'],
});
const ORPHAN = listItem({ id: 'orphan-1', text: 'Nothing says where this came from.' });

let server;
let requests;
let handler;

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    requests.push({
      method: req.method,
      path: url.pathname,
      params: Object.fromEntries(url.searchParams),
      tags: url.searchParams.getAll('tags'),
      authorization: req.headers.authorization,
    });
    handler(url, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.TENANT_MEMORY_URL = `http://127.0.0.1:${server.address().port}${BANK}`;
  process.env.TENANT_MEMORY_API_KEY = KEY;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  delete process.env.TENANT_MEMORY_URL;
  delete process.env.TENANT_MEMORY_API_KEY;
});

/** A bank that answers like Hindsight: a list filtered by type, totals, stats and single memories. */
function bank(
  items,
  { stats = { pending_operations: 0, last_memory_write_at: null }, memories, base = BANK } = {},
) {
  const single = memories ?? Object.fromEntries(items.map((i) => [i.id, i]));
  return (url, res) => {
    if (url.pathname === `${base}/memories/list`) {
      const type = url.searchParams.get('type');
      const q = url.searchParams.get('q');
      const wanted = url.searchParams.getAll('tags');
      /** As Hindsight reads them: `any` also lets every untagged memory through, `all_strict` asks for each tag. */
      const carries = (i) =>
        url.searchParams.get('tags_match') === 'all_strict'
          ? wanted.every((tag) => i.tags.includes(tag))
          : i.tags.length === 0 || wanted.some((tag) => i.tags.includes(tag));
      const limit = Number(url.searchParams.get('limit'));
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const matching = items.filter(
        (i) =>
          (wanted.length === 0 || carries(i)) &&
          (!type || i.fact_type === type) &&
          (!q || i.text.toLowerCase().includes(q.toLowerCase())),
      );
      return json(res, 200, {
        items: matching.slice(offset, offset + limit),
        total: matching.length,
        limit,
        offset,
      });
    }
    if (url.pathname === `${base}/tags`) {
      return json(res, 200, {
        items: [
          { tag: 'client:acme', count: 3 },
          { tag: 'by:65f0c0ffee0123456789abce', count: 2 },
          { tag: 'lesson', count: 1 },
        ],
        total: 3,
        limit: 200,
        offset: 0,
      });
    }
    if (url.pathname === `${base}/stats`) {
      return stats ? json(res, 200, stats) : json(res, 500, {});
    }
    const match = url.pathname.match(/\/memories\/([^/]+)$/);
    if (match && single[decodeURIComponent(match[1])]) {
      return json(res, 200, single[decodeURIComponent(match[1])]);
    }
    return json(res, 404, {});
  };
}

beforeEach(() => {
  clearSourceCache();
  requests = [];
  handler = bank([FACT, OBSERVATION, ORPHAN]);
});

describe('listMemoryItems', () => {
  it('sends only GET requests, to the bank it is bound to, with the key', async () => {
    await listMemoryItems({ q: 'draft' });

    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((r) => r.method === 'GET')).toBe(true);
    expect(requests.every((r) => r.path.startsWith(`${BANK}/`))).toBe(true);
    expect(requests.every((r) => r.authorization === `Bearer ${KEY}`)).toBe(true);
  });

  it('has no write verb in its source', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'memoryBrowser.js'), 'utf8');
    const methods = [...source.matchAll(/method:\s*'([A-Z]+)'/g)].map((m) => m[1]);

    expect(methods).toEqual(['GET']);
    expect(source).not.toMatch(/\b(POST|PUT|PATCH|DELETE)\b/);
  });

  it('draws a fact from the document it was retained from, with its context and time', async () => {
    const { items, bank: name } = await listMemoryItems({});
    const fact = items.find((i) => i.id === 'fact-1');

    expect(name).toBe('luca');
    expect(fact).toMatchObject({
      type: 'world',
      tags: ['lesson'],
      provenance: {
        kind: 'document',
        documentId: '67ae9333-c7ff-4626-a83e-cccc1316d808',
        context: 'general',
        retainedAt: '2026-09-30T10:25:13.922146+00:00',
      },
    });
  });

  it('draws an observation from the documents of the memories it was built from', async () => {
    handler = bank([FACT, OBSERVATION], {
      memories: {
        'fact-1': FACT,
        'fact-2': listItem({
          id: 'fact-2',
          document_id: 'doc-2',
          mentioned_at: '2026-09-29T08:00:00+00:00',
        }),
      },
    });

    const { items } = await listMemoryItems({});
    const observation = items.find((i) => i.id === 'obs-1');

    expect(observation.provenance).toEqual({
      kind: 'derived',
      sourceCount: 2,
      documentCount: 2,
      documents: [
        { documentId: '67ae9333-c7ff-4626-a83e-cccc1316d808', retainedAt: FACT.mentioned_at },
        { documentId: 'doc-2', retainedAt: '2026-09-29T08:00:00+00:00' },
      ],
      retainedAt: OBSERVATION.mentioned_at,
    });
  });

  it('still says how many memories an observation was built from when a source cannot be read', async () => {
    handler = bank([OBSERVATION], { memories: {} });

    const { items } = await listMemoryItems({});

    expect(items[0].provenance).toMatchObject({
      kind: 'derived',
      sourceCount: 2,
      documentCount: 0,
      documents: [],
    });
  });

  it('drops an observation whose text is one of its source facts, whatever its case and spacing', async () => {
    const restated = listItem({
      id: 'obs-same',
      text: '  never claim a TOOL limit   without looking first. ',
      fact_type: 'observation',
      source_memory_ids: ['fact-1'],
    });
    handler = bank([FACT, restated, OBSERVATION]);

    const { items } = await listMemoryItems({});

    expect(items.map((i) => i.id)).toEqual(['fact-1', 'obs-1']);
  });

  it('keeps an observation whose source could not be read: only a read source proves a repeat', async () => {
    const restated = listItem({
      id: 'obs-same',
      text: FACT.text,
      fact_type: 'observation',
      source_memory_ids: ['fact-1'],
    });
    handler = bank([restated], { memories: {} });

    const { items } = await listMemoryItems({});

    expect(items.map((i) => i.id)).toEqual(['obs-same']);
  });

  it('invents no origin for an item that records none', async () => {
    const { items } = await listMemoryItems({});

    expect(items.find((i) => i.id === 'orphan-1').provenance).toEqual({ kind: 'none' });
  });

  it('never looks up a source id that is not a plain identifier', async () => {
    handler = bank([
      listItem({
        id: 'obs-x',
        fact_type: 'observation',
        source_memory_ids: ['../stats', 'a/b', 'list', 'ok-id'],
      }),
    ]);

    await listMemoryItems({});

    const lookups = requests
      .map((r) => r.path)
      .filter((p) => /\/memories\/[^/]+$/.test(p) && !p.endsWith('/list'));
    expect(lookups).toEqual([`${BANK}/memories/ok-id`]);
  });

  it('counts every memory under the same search, whatever kind is filtered', async () => {
    const page = await listMemoryItems({ type: 'world', q: 'draft' });

    expect(page.counts).toEqual({ all: 1 });
    expect(page.items).toEqual([]);
  });

  it('asks Hindsight for a literal substring: its LIKE wildcards and escape are escaped', async () => {
    await listMemoryItems({ q: '100%_\\' });

    const asked = requests.filter((r) => r.path.endsWith('/memories/list')).map((r) => r.params.q);
    expect(new Set(asked)).toEqual(new Set(['100\\%\\_\\\\']));
  });

  it('pages by offset and says where the next page starts', async () => {
    const first = await listMemoryItems({ limit: 2 });
    const second = await listMemoryItems({ limit: 2, offset: 2 });

    expect(first.items).toHaveLength(2);
    expect(first.nextOffset).toBe(2);
    expect(second.items).toHaveLength(1);
    expect(second.nextOffset).toBeNull();
  });

  it('reads a source memory once, not again for the next page of the same bank', async () => {
    handler = bank([FACT, OBSERVATION], { memories: { 'fact-1': FACT, 'fact-2': FACT } });

    await listMemoryItems({});
    await listMemoryItems({});

    const lookups = requests.filter((r) => /\/memories\/fact-\d$/.test(r.path));
    expect(lookups.map((r) => r.path).sort()).toEqual([
      `${BANK}/memories/fact-1`,
      `${BANK}/memories/fact-2`,
    ]);
  });

  it('gives a repeated tag once and never cuts a pair of surrogate halves apart', async () => {
    handler = bank([
      listItem({ id: 't-1', text: '😀'.repeat(4000), tags: ['a', 'a', 'b', 7, ''] }),
    ]);

    const { items } = await listMemoryItems({});

    expect(items[0].tags).toEqual(['a', 'b']);
    expect(items[0].text).toBe('😀'.repeat(3000));
  });

  it('says how many operations the bank is still working through', async () => {
    handler = bank([FACT], {
      stats: { pending_operations: 2, last_memory_write_at: '2026-10-07T09:00:00+00:00' },
    });

    const page = await listMemoryItems({});

    expect(page.retaining).toBe(2);
  });

  it('still lists when the bank statistics cannot be read', async () => {
    handler = bank([FACT], { stats: null });

    const page = await listMemoryItems({});

    expect(page.items).toHaveLength(1);
    expect(page.retaining).toBe(0);
  });

  it('flags a value the bank’s defence redacted', async () => {
    handler = bank([listItem({ id: 'r-1', text: 'the token is [REDACTED:github_token] for CI' })]);

    const { items } = await listMemoryItems({});

    expect(items[0].redacted).toBe(true);
  });

  it('carries invalidated and edited as flags, and a memory type it does not know as none', async () => {
    handler = bank([
      listItem({
        id: 'x-1',
        state: 'invalidated',
        edited_at: '2026-10-01T00:00:00+00:00',
        fact_type: 'strange',
      }),
    ]);

    const { items } = await listMemoryItems({});

    expect(items[0]).toMatchObject({ invalidated: true, edited: true, type: null });
  });

  it('drops an item that has no id or no text instead of drawing a blank card', async () => {
    handler = bank([
      listItem({ id: 'ok', text: 'kept' }),
      listItem({ id: 'blank', text: '' }),
      { text: 'no id' },
    ]);

    const { items } = await listMemoryItems({});

    expect(items.map((i) => i.id)).toEqual(['ok']);
  });

  it('refuses a redirect, which would carry the key somewhere else', async () => {
    handler = (_url, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
      res.end();
    };

    await expect(listMemoryItems({})).rejects.toThrow(MemoryUnavailableError);
  });

  it('fails with an error that carries no body when the bank answers an error', async () => {
    handler = (_url, res) => json(res, 500, { detail: 'secret internals' });

    const failure = await listMemoryItems({}).catch((error) => error);

    expect(failure).toBeInstanceOf(MemoryUnavailableError);
    expect(failure.message).not.toContain('secret');
  });

  it('is unconfigured, and refuses to list, without a bank URL and a key', async () => {
    const url = process.env.TENANT_MEMORY_URL;
    delete process.env.TENANT_MEMORY_API_KEY;
    try {
      expect(isMemoryBrowserConfigured()).toBe(false);
      await expect(listMemoryItems({})).rejects.toThrow(MemoryUnavailableError);
      expect(requests).toHaveLength(0);
    } finally {
      process.env.TENANT_MEMORY_API_KEY = KEY;
      process.env.TENANT_MEMORY_URL = url;
    }
  });
});

describe('listMemoryItems with a bank per person', () => {
  /** Read when each test starts: the bank's URL only exists once `beforeAll` has started the server. */
  const saved = {};
  const base = () => process.env.TENANT_MEMORY_URL.split('/v1/')[0];
  const owner = { id: '65f0c0ffee0123456789abcd', email: 'owner@example.com' };
  const sam = { id: '65f0c0ffee0123456789abce', email: 'sam@example.com' };

  beforeEach(() => {
    saved.url = process.env.TENANT_MEMORY_URL;
    saved.access = process.env.TENANT_ACCESS;
    process.env.TENANT_MEMORY_URL = `${base()}/v1/default/banks/{{VERA_USER_BANK}}`;
    process.env.TENANT_ACCESS = JSON.stringify({
      owner: 'owner@example.com',
      ownerUserId: owner.id,
      memoryServer: { name: 'hindsight', identity: 'luca' },
    });
    handler = (url, res) => json(res, 200, { items: [], total: 0, limit: 1, offset: 0 });
  });
  afterEach(() => {
    process.env.TENANT_MEMORY_URL = saved.url;
    if (saved.access === undefined) delete process.env.TENANT_ACCESS;
    else process.env.TENANT_ACCESS = saved.access;
  });

  it("reads the owner's bare bank for the owner and another person's own bank for them", async () => {
    await listMemoryItems({}, owner);
    expect(requests.every((r) => r.path.startsWith('/v1/default/banks/luca/'))).toBe(true);
    requests = [];
    await listMemoryItems({}, sam);
    expect(requests.length).toBeGreaterThan(0);
    expect(
      requests.every((r) => r.path.startsWith('/v1/default/banks/luca-65f0c0ffee0123456789abce/')),
    ).toBe(true);
  });

  it('refuses a session whose id is unsafe in a bank name, and sends nothing', async () => {
    await expect(listMemoryItems({}, { id: 'a/b', email: 'x@example.com' })).rejects.toThrow();
    expect(requests).toEqual([]);
  });
});

describe('the group archive and tag filters', () => {
  const GROUP_BANK = '/v1/default/banks/team';
  const author = '65f0c0ffee0123456789abce';
  // The tenant's administrators, not LibreChat's own ADMIN role: the owner and the members of an admin role.
  const admin = { id: '65f0c0ffee0123456789abcd', email: 'boss@example.com', role: 'USER' };
  const owner = { id: '65f0c0ffee0123456789abcc', email: 'owner@example.com', role: 'USER' };
  const member = { id: author, email: 'sam@example.com', role: 'USER' };
  const upstreamAdmin = {
    id: '65f0c0ffee0123456789abcf',
    email: 'root@example.com',
    role: 'ADMIN',
  };
  const GROUP_ITEM = listItem({
    id: 'g-1',
    text: 'The team signs off on Friday.',
    tags: ['project:launch', `by:${author}`],
  });

  beforeEach(() => {
    mockGetUserById.mockReset();
    process.env.TENANT_GROUP_MEMORY_URL = `${process.env.TENANT_MEMORY_URL.split('/v1/')[0]}${GROUP_BANK}`;
    process.env.TENANT_ACCESS = JSON.stringify({
      owner: 'owner@example.com',
      roles: [{ name: 'root', admin: true, members: ['boss@example.com'] }],
      member: {},
    });
    handler = bank([GROUP_ITEM], { base: GROUP_BANK });
  });
  afterEach(() => {
    delete process.env.TENANT_GROUP_MEMORY_URL;
    delete process.env.TENANT_ACCESS;
  });

  it('reports the group archive configured only with its own URL', () => {
    expect(isMemoryBrowserConfigured('group')).toBe(true);
    delete process.env.TENANT_GROUP_MEMORY_URL;
    expect(isMemoryBrowserConfigured('group')).toBe(false);
    expect(isMemoryBrowserConfigured()).toBe(true);
  });

  it('reads the fixed group bank, not the person’s, whoever asks', async () => {
    const page = await listMemoryItems({ archive: 'group' }, member);
    expect(page.bank).toBe('team');
    expect(requests.every((r) => r.path.startsWith(`${GROUP_BANK}/`))).toBe(true);
    expect(requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('lists only memories carrying every chosen tag, on the page and in every count: no untagged one slips through', async () => {
    const both = listItem({
      id: 'both-1',
      text: 'Acme wants the invoice by the fifth.',
      tags: ['project:homebase', 'client:acme'],
    });
    handler = bank([FACT, both, ORPHAN]);
    const page = await listMemoryItems({ tags: ['project:homebase', 'client:acme'] });
    const listed = requests.filter((r) => r.path.endsWith('/memories/list'));
    expect(listed.length).toBe(1);
    for (const r of listed) {
      expect(r.tags).toEqual(['project:homebase', 'client:acme']);
    }
    expect(page.items.map((i) => i.id)).toEqual(['both-1']);
    expect(page.counts.all).toBe(1);
  });

  it('sends no tag filter when none is chosen', async () => {
    handler = bank([FACT]);
    await listMemoryItems({});
    expect(requests.every((r) => r.tags.length === 0 && r.params.tags_match === undefined)).toBe(
      true,
    );
  });

  it('gives an admin the name behind the author tag, and never shows the key as a tag', async () => {
    mockGetUserById.mockResolvedValue({ name: 'Sam Rossi' });
    const page = await listMemoryItems({ archive: 'group' }, admin);
    expect(mockGetUserById).toHaveBeenCalledWith(author, 'name username');
    expect(page.items[0].addedBy).toBe('Sam Rossi');
    expect(page.items[0].tags).toEqual(['project:launch']);
    expect(JSON.stringify(page)).not.toContain(author);
  });

  it('gives the owner the author too', async () => {
    mockGetUserById.mockResolvedValue({ name: 'Sam Rossi' });
    const page = await listMemoryItems({ archive: 'group' }, owner);
    expect(page.items[0].addedBy).toBe('Sam Rossi');
  });

  it.each([
    ['a member', () => member],
    ['an upstream ADMIN who is no administrator of the tenant', () => upstreamAdmin],
    ['no one at all', () => undefined],
  ])('gives %s no author, and looks nobody up', async (_name, who) => {
    const page = await listMemoryItems({ archive: 'group' }, who());
    expect(mockGetUserById).not.toHaveBeenCalled();
    expect(page.items[0]).not.toHaveProperty('addedBy');
    expect(page.items[0]).not.toHaveProperty('authorKey');
    expect(JSON.stringify(page)).not.toContain(author);
  });

  it('shows no author when the head cannot resolve the name', async () => {
    mockGetUserById.mockResolvedValue(null);
    const page = await listMemoryItems({ archive: 'group' }, admin);
    expect(page.items[0]).not.toHaveProperty('addedBy');
  });

  it('lists the bank’s tags with counts, leaving the author tags out', async () => {
    handler = bank([]);
    const result = await listMemoryTags('mine', admin);
    expect(result).toEqual({
      tags: [
        { tag: 'client:acme', count: 3 },
        { tag: 'lesson', count: 1 },
      ],
    });
    expect(requests[0]).toMatchObject({ method: 'GET', path: `${BANK}/tags` });
  });

  it('reads every page of the tags, so a bank with thousands of them loses none', async () => {
    const all = Array.from({ length: 2500 }, (_, at) => ({ tag: `topic-${at}`, count: 2500 - at }));
    handler = (url, res) => {
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Math.min(Number(url.searchParams.get('limit')), 1000);
      return json(res, 200, {
        items: all.slice(offset, offset + limit),
        total: all.length,
        limit,
        offset,
      });
    };
    const { tags } = await listMemoryTags('mine', admin);
    expect(tags).toHaveLength(2500);
    expect(tags[2499]).toEqual({ tag: 'topic-2499', count: 1 });
    expect(requests.map((r) => r.params.offset)).toEqual(['0', '1000', '2000']);
  });

  it('cuts the page and every count to a window on the day a memory is about', async () => {
    handler = bank([FACT]);
    await listMemoryItems({ from: '2026-09-01', to: '2026-09-30' });
    const listed = requests.filter((r) => r.path.endsWith('/memories/list'));
    expect(listed.length).toBe(1);
    for (const r of listed) {
      expect(r.params).toMatchObject({
        time_field: 'mentioned_at',
        start_date: '2026-09-01T00:00:00Z',
        end_date: '2026-09-30T23:59:59.999Z',
      });
    }
    requests = [];
    await listMemoryItems({});
    expect(requests.every((r) => r.params.time_field === undefined)).toBe(true);
  });

  it('gives each memory its day and says whether this person may remove it', async () => {
    handler = bank([FACT, OBSERVATION, listItem({ id: 'gone', state: 'invalidated' })]);
    const mine = await listMemoryItems({}, member);
    expect(mine.items.map((i) => [i.id, i.removable])).toEqual([
      ['fact-1', true],
      ['obs-1', false],
      ['gone', false],
    ]);
    expect(mine.items[0].at).toBe('2026-09-30T10:25:13.922146+00:00');

    handler = bank([GROUP_ITEM], { base: GROUP_BANK });
    expect((await listMemoryItems({ archive: 'group' }, member)).items[0].removable).toBe(false);
    expect((await listMemoryItems({ archive: 'group' }, admin)).items[0].removable).toBe(true);
  });

  it('refuses to list the group when it is not configured', async () => {
    delete process.env.TENANT_GROUP_MEMORY_URL;
    await expect(listMemoryItems({ archive: 'group' }, member)).rejects.toThrow(
      MemoryUnavailableError,
    );
    await expect(listMemoryTags('group', member)).rejects.toThrow(MemoryUnavailableError);
    expect(requests).toEqual([]);
  });
});
