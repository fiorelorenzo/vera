const http = require('http');
const fs = require('fs');
const path = require('path');

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('~/models', () => ({ getUserById: jest.fn() }));

const {
  MemoryMapNotFoundError,
  clearMapCaches,
  isMemoryMapConfigured,
  memoryDetail,
  searchMap,
} = require('../memoryMap');
const { clearSourceCache } = require('../memoryBrowser');

const owner = { id: '65f0c0ffee0123456789abcd', email: 'owner@example.com' };
const user = { id: '65f0c0ffee0123456789abce', email: 'sam@example.com' };
/** Sam is not the owner, so his bank carries his user id: whatever a request names, only this bank may be read. */
const BANK = 'luca-65f0c0ffee0123456789abce';
const HINDSIGHT = `/v1/default/banks/${BANK}`;
const THEMES = `/themes/${BANK}`;
const GATE_KEY = 'gate-key-not-a-secret';

const T_SEAVIEW = 'th-aaaaaaaaaa';
const T_VORTEX = 'th-bbbbbbbbbb';
const T_OLD = 'th-cccccccccc';

const theme = (id, name, over = {}) => ({
  id,
  name,
  aliases: [],
  entities: 3,
  memories: 100,
  firstSeen: '2026-01-10T00:00:00Z',
  lastSeen: '2026-11-30T00:00:00Z',
  top: [],
  ...over,
});

const CATALOGUE = {
  bank: BANK,
  updatedAt: '2026-12-01T04:30:00Z',
  themes: [
    theme(T_SEAVIEW, 'Seaview', { aliases: ['Seaview S.r.l.', 'Cliente Sen'], memories: 600 }),
    theme(T_VORTEX, 'Vortex', { memories: 300 }),
    theme('th-dddddddddd', 'Empty', { memories: 0 }),
    theme('not-a-theme-id', 'Bad id'),
  ],
  merged: { [T_OLD]: T_SEAVIEW, x: T_SEAVIEW },
  unthemed: { memories: 100, entities: 2 },
  /** How many entities two themes share; one of an unsafe id, one to an empty theme and one to itself are not links. */
  links: [
    { a: T_SEAVIEW, b: T_VORTEX, weight: 7 },
    { a: T_SEAVIEW, b: 'th-dddddddddd', weight: 4 },
    { a: T_VORTEX, b: T_VORTEX, weight: 9 },
    { a: T_VORTEX, b: 'not-a-theme-id', weight: 3 },
  ],
};

/** The theme of each memory id, as the gate's `/members` answers. */
const MEMBERS = { memories: { 'm-1': T_SEAVIEW, 'm-2': T_SEAVIEW, 'm-3': T_SEAVIEW } };

const memory = (id, text, over = {}) => ({
  id,
  text,
  context: null,
  date: '2026-11-18T15:40:00Z',
  fact_type: 'world',
  document_id: 'doc-1',
  mentioned_at: '2026-11-18T15:40:00Z',
  entities: 'Mario Rossi, Portale pazienti',
  tags: [],
  state: 'valid',
  source_memory_ids: [],
  ...over,
});

const MEMORIES = {
  'm-1': memory('m-1', 'Mario Rossi ha approvato il piano di migrazione del portale pazienti.', {
    fact_type: 'experience',
  }),
  'm-2': memory('m-2', 'Il rilascio del portale pazienti e fissato a meta dicembre.', {
    entities: 'Portale pazienti, Ada Fox',
    mentioned_at: '2026-11-30T11:05:00Z',
  }),
  'm-3': memory('m-3', 'Mario preferisce gli aggiornamenti per email.', {
    fact_type: 'observation',
    document_id: null,
    entities: 'Mario Rossi, Ada Fox',
    mentioned_at: '2026-11-09T09:00:00Z',
  }),
  'm-4': memory('m-4', 'Il portale pazienti di Mario Rossi parte a ottobre.', {
    mentioned_at: '2026-10-01T00:00:00Z',
  }),
  'm-gone': memory('m-gone', 'Removed.', { state: 'invalidated', entities: 'Mario Rossi' }),
  'm-long': memory('m-long', 'x'.repeat(900), { entities: 'Mario Rossi' }),
};

let server;
let requests;
let gateAnswer;
const base = () => `http://127.0.0.1:${server.address().port}`;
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
      authorization: req.headers.authorization,
    });
    if (url.pathname.startsWith('/themes/')) {
      if (gateAnswer) return json(res, gateAnswer, {});
      if (url.pathname === THEMES) return json(res, 200, CATALOGUE);
      if (url.pathname === `${THEMES}/members`) return json(res, 200, MEMBERS);
      return json(res, 404, {});
    }
    if (!url.pathname.startsWith(`${HINDSIGHT}/`)) {
      return json(res, 403, { detail: 'another bank' });
    }
    const rest = url.pathname.slice(HINDSIGHT.length);
    const limit = Number(url.searchParams.get('limit') ?? 100);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (rest === '/memories/list') {
      const q = url.searchParams.get('q');
      const matching = Object.values(MEMORIES).filter(
        (m) => !q || m.text.toLowerCase().includes(q.toLowerCase()),
      );
      return json(res, 200, {
        items: matching.slice(offset, offset + limit),
        total: matching.length,
        limit,
        offset,
      });
    }
    const one = rest.match(/^\/memories\/(.+)$/);
    if (one) {
      return MEMORIES[one[1]] ? json(res, 200, MEMORIES[one[1]]) : json(res, 404, { detail: 'no' });
    }
    return json(res, 404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  requests = [];
  gateAnswer = undefined;
  clearMapCaches();
  clearSourceCache();
  process.env.TENANT_MEMORY_URL = `${base()}/v1/default/banks/{{VERA_USER_BANK}}`;
  process.env.TENANT_MEMORY_API_KEY = 'hindsight-key-not-a-secret';
  process.env.TENANT_MEMORY_GATE_URL = base();
  process.env.MEMORY_GATE_KEY = GATE_KEY;
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: owner.email,
    ownerUserId: owner.id,
    memoryServer: { name: 'hindsight', identity: 'luca' },
  });
});
afterEach(() => {
  for (const name of [
    'TENANT_MEMORY_URL',
    'TENANT_MEMORY_API_KEY',
    'TENANT_MEMORY_GATE_URL',
    'MEMORY_GATE_KEY',
    'TENANT_ACCESS',
  ]) {
    delete process.env[name];
  }
});

describe('the memory of a point, and the search', () => {
  it('is configured only with the memory, the gate and the gate key', () => {
    expect(isMemoryMapConfigured()).toBe(true);
    delete process.env.MEMORY_GATE_KEY;
    expect(isMemoryMapConfigured()).toBe(false);
  });

  it('reads only the session bank, with GET, the gate with its key', async () => {
    await memoryDetail('m-1', user);
    await searchMap('mario', user);

    expect(requests.every((r) => r.method === 'GET')).toBe(true);
    expect(
      requests.every((r) => r.path.startsWith(`${HINDSIGHT}/`) || r.path.startsWith(THEMES)),
    ).toBe(true);
    expect(
      requests
        .filter((r) => r.path.startsWith('/themes/'))
        .every((r) => r.authorization === `Bearer ${GATE_KEY}`),
    ).toBe(true);
  });

  it('has no write verb in its source', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'memoryMap.js'), 'utf8');
    expect(source).not.toMatch(/\b(POST|PUT|PATCH|DELETE)\b/);
  });

  it('carries the memory with its theme, and offers to remove only one that is not derived', async () => {
    const detail = await memoryDetail('m-1', user);
    expect(detail).toMatchObject({ id: 'm-1', theme: { id: T_SEAVIEW, name: 'Seaview' } });
    expect(detail.removable).toBe(true);
    expect((await memoryDetail('m-3', user)).removable).toBe(false);
  });

  it('says a memory that is not there is not found', async () => {
    await expect(memoryDetail('m-none', user)).rejects.toBeInstanceOf(MemoryMapNotFoundError);
  });

  it('finds a theme by an alias, and memories by their words with the theme of each, never a removed one', async () => {
    expect((await searchMap('cliente sen', user)).themes).toEqual([
      { id: T_SEAVIEW, name: 'Seaview', memories: 600 },
    ]);
    const { memories } = await searchMap('portale', user);
    expect(memories.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-4']);
    expect(memories[0].theme).toEqual({ id: T_SEAVIEW, name: 'Seaview' });
    expect((await searchMap('Removed', user)).memories).toEqual([]);
  });
});
