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
  entityMemories,
  isMemoryMapConfigured,
  listThemes,
  memoryDetail,
  searchMap,
  themeEntities,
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

/** The themes of each entity spelling and each memory, as the gate's `/members` answers. */
const MEMBERS = {
  entities: {
    Seaview: T_SEAVIEW,
    'Mario Rossi': T_SEAVIEW,
    'Portale pazienti': T_SEAVIEW,
    'Élena Gallo': T_SEAVIEW,
    Vortex: T_VORTEX,
  },
  /** What the catalogue judged each of them to be; Portale pazienti was never judged and 'Élena Gallo' came back as something that is no kind. */
  kinds: {
    Seaview: 'organisation',
    'Mario Rossi': 'person',
    'Élena Gallo': 'spaceship',
    Vortex: 'project',
  },
  memories: { 'm-1': T_SEAVIEW, 'm-2': T_SEAVIEW, 'm-3': T_SEAVIEW },
};

const entity = (
  id,
  name,
  mentions,
  first = '2026-02-01T00:00:00Z',
  last = '2026-11-20T00:00:00Z',
) => ({
  id,
  canonical_name: name,
  mention_count: mentions,
  first_seen: first,
  last_seen: last,
  metadata: null,
});

/** Ada is named by more memories than any theme holds (the biggest has 600): a hub. Seaview is named by as many as its theme holds: not one. */
const ENTITIES = [
  entity('e-ada', 'Ada Fox', 1000),
  entity('e-seaview', 'Seaview', 600),
  entity('e-mario', 'Mario Rossi', 300),
  entity('e-portale', 'Portale pazienti', 288),
  entity('e-elena', 'Élena Gallo', 33, '2025-01-01T00:00:00Z', '2025-03-01T00:00:00Z'),
  entity('e-vortex', 'Vortex', 200),
  entity('e-loose', 'Loose end', 5),
];

const EDGES = [
  ['e-seaview', 'e-mario', 50],
  ['e-mario', 'e-portale', 30],
  ['e-ada', 'e-mario', 900],
  ['e-seaview', 'e-vortex', 9],
  ['e-portale', 'e-elena', 4],
].map(([source, target, weight]) => ({
  data: { id: `${source}-${target}`, source, target, weight, linkType: 'cooccurrence' },
}));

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
    if (rest === '/entities') {
      return json(res, 200, {
        items: ENTITIES.slice(offset, offset + limit),
        total: ENTITIES.length,
        limit,
        offset,
      });
    }
    if (rest === '/entities/graph') {
      return json(res, 200, { nodes: [], edges: EDGES, total_entities: 6, total_edges: 5, limit });
    }
    if (rest === '/memories/list') {
      const wanted = url.searchParams.get('entity_id');
      const q = url.searchParams.get('q');
      const names = wanted ? [ENTITIES.find((e) => e.id === wanted)?.canonical_name] : null;
      const start = url.searchParams.get('start_date');
      const end = url.searchParams.get('end_date');
      const matching = Object.values(MEMORIES).filter(
        (m) =>
          (names == null || names.some((n) => m.entities.includes(n))) &&
          (!q || m.text.toLowerCase().includes(q.toLowerCase())) &&
          (!start || m.mentioned_at >= start) &&
          (!end || m.mentioned_at <= end),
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

describe('memory map reads', () => {
  it('is configured only with the memory, the gate and the gate key', () => {
    expect(isMemoryMapConfigured()).toBe(true);
    delete process.env.MEMORY_GATE_KEY;
    expect(isMemoryMapConfigured()).toBe(false);
  });

  it('reads only the session bank, with GET, whatever the call', async () => {
    await listThemes(user);
    await themeEntities(T_SEAVIEW, {}, user);
    await entityMemories('e-mario', {}, user);
    await memoryDetail('m-1', user);
    await searchMap('mario', user);

    expect(requests.length).toBeGreaterThan(10);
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
    const methods = [...source.matchAll(/method:\s*'([A-Z]+)'/g)].map((m) => m[1]);
    expect(methods).toEqual(['GET']);
    expect(source).not.toMatch(/\b(POST|PUT|PATCH|DELETE)\b/);
  });
});

describe('listThemes', () => {
  it('lists the themes that hold memories, drops one with an unsafe id, and names the hubs', async () => {
    const out = await listThemes(user);

    expect(out.themes.map((t) => t.id)).toEqual([T_SEAVIEW, T_VORTEX]);
    expect(out.themes[0]).toMatchObject({
      name: 'Seaview',
      aliases: ['Seaview S.r.l.', 'Cliente Sen'],
      memories: 600,
    });
    expect(out.unthemed).toEqual({ memories: 100, entities: 2 });
    expect(out.memories).toBe(1000);
    expect(out.hubs).toEqual(['Ada Fox']);
    expect(out.totalThemes).toBe(2);
  });

  it('sends the links between the islands drawn, with how many entities each pair shares, and none to a theme that is not drawn', async () => {
    const out = await listThemes(user);
    expect(out.links).toEqual([{ a: T_SEAVIEW, b: T_VORTEX, weight: 7 }]);
  });

  it('sends no links when the catalogue holds none (a catalogue from before they were kept)', async () => {
    const { links } = CATALOGUE;
    delete CATALOGUE.links;
    try {
      expect((await listThemes(user)).links).toEqual([]);
    } finally {
      CATALOGUE.links = links;
    }
  });
});

describe('themeEntities', () => {
  it('draws the most named entities of the theme, never a hub or another theme, with links among them only', async () => {
    const out = await themeEntities(T_SEAVIEW, {}, user);

    expect(out.theme).toMatchObject({ id: T_SEAVIEW, name: 'Seaview' });
    expect(out.nodes.map((n) => n.name)).toEqual([
      'Seaview',
      'Mario Rossi',
      'Portale pazienti',
      'Élena Gallo',
    ]);
    expect(out.edges.map((e) => [e.a, e.b, e.weight])).toEqual([
      ['e-seaview', 'e-mario', 50],
      ['e-mario', 'e-portale', 30],
      ['e-portale', 'e-elena', 4],
    ]);
  });

  it('gives each entity the kind the catalogue judged it, and other for one it has not judged or whose kind is not one of the five', async () => {
    const out = await themeEntities(T_SEAVIEW, {}, user);
    expect(Object.fromEntries(out.nodes.map((n) => [n.name, n.kind]))).toEqual({
      Seaview: 'organisation',
      'Mario Rossi': 'person',
      'Portale pazienti': 'other',
      'Élena Gallo': 'other',
    });
  });

  it('keeps the entities named inside the window', async () => {
    const out = await themeEntities(T_SEAVIEW, { from: '2026-06-01', to: '2026-12-01' }, user);

    expect(out.nodes.map((n) => n.name)).not.toContain('Élena Gallo');
    expect(out.edges.every((e) => e.a !== 'e-elena' && e.b !== 'e-elena')).toBe(true);
  });

  it('follows a merged id to the theme that took its place', async () => {
    const out = await themeEntities(T_OLD, {}, user);
    expect(out.theme.id).toBe(T_SEAVIEW);
  });

  it('shows the entities no theme took as the grey island', async () => {
    const out = await themeEntities('none', {}, user);
    expect(out.theme.id).toBe('none');
    expect(out.nodes.map((n) => n.name)).toEqual(['Loose end']);
  });

  it('says a theme that is not in the catalogue is not found', async () => {
    await expect(themeEntities('th-eeeeeeeeee', {}, user)).rejects.toBeInstanceOf(
      MemoryMapNotFoundError,
    );
  });
});

describe('what a level may draw', () => {
  it('draws no more than a few hundred entities and links of a theme, the most named first', async () => {
    const extra = Array.from({ length: 400 }, (_, i) =>
      entity(`e-x${i}`, `Extra ${i}`, 120 - (i % 100)),
    );
    const links = Array.from({ length: 900 }, (_, i) => ({
      data: {
        id: `x${i}`,
        source: `e-x${i % 400}`,
        target: `e-x${(i * 7 + 1) % 400}`,
        weight: 2 + (i % 5),
      },
    })).filter((edge) => edge.data.source !== edge.data.target);
    ENTITIES.push(...extra);
    EDGES.push(...links);
    for (const row of extra) MEMBERS.entities[row.canonical_name] = T_SEAVIEW;
    try {
      const out = await themeEntities(T_SEAVIEW, {}, user);

      expect(out.nodes).toHaveLength(240);
      expect(out.total).toBe(404);
      expect(out.edges.length).toBeLessThanOrEqual(600);
      expect(out.nodes[0].name).toBe('Seaview');
      const shown = new Set(out.nodes.map((n) => n.id));
      expect(out.edges.every((e) => shown.has(e.a) && shown.has(e.b))).toBe(true);
    } finally {
      ENTITIES.length -= extra.length;
      EDGES.length -= links.length;
      for (const row of extra) delete MEMBERS.entities[row.canonical_name];
    }
  });

  it('lists the biggest themes only, and says how many there are', async () => {
    const original = CATALOGUE.themes;
    CATALOGUE.themes = Array.from({ length: 300 }, (_, i) =>
      theme(`th-${String(i).padStart(10, '0')}`, `Theme ${i}`, { memories: 10 + i }),
    );
    try {
      const out = await listThemes(user);

      expect(out.themes).toHaveLength(240);
      expect(out.totalThemes).toBe(300);
      expect(out.themes[0].memories).toBe(309);
      expect(out.themes.at(-1).memories).toBe(70);
    } finally {
      CATALOGUE.themes = original;
    }
  });
});

describe('entityMemories', () => {
  it('asks Hindsight for the entity and the window, and leaves out a memory that was removed', async () => {
    const out = await entityMemories('e-mario', { from: '2026-11-01', to: '2026-12-01' }, user);

    const asked = requests.find((r) => r.path === `${HINDSIGHT}/memories/list`);
    expect(asked.params).toMatchObject({
      entity_id: 'e-mario',
      time_field: 'mentioned_at',
      start_date: '2026-11-01T00:00:00Z',
      end_date: '2026-12-01T23:59:59.999Z',
    });
    expect(out.items.map((i) => i.id)).toEqual(['m-1', 'm-3', 'm-long']);
    expect(out.items.find((i) => i.id === 'm-long').text.length).toBeLessThanOrEqual(280);
    expect(out.total).toBe(4);
  });

  it('says what the entity is, other when the gate cannot be read', async () => {
    expect((await entityMemories('e-mario', {}, user)).kind).toBe('person');
    clearMapCaches();
    gateAnswer = 500;
    try {
      expect((await entityMemories('e-mario', {}, user)).kind).toBe('other');
    } finally {
      gateAnswer = undefined;
    }
  });

  it('points at the next page while there is one', async () => {
    const out = await entityMemories('e-mario', { limit: 2 }, user);
    expect(out.nextOffset).toBe(2);
  });
});

describe('memoryDetail', () => {
  it('carries the memory, its entities and the memories that share them, strongest first', async () => {
    const out = await memoryDetail('m-1', user);

    expect(out).toMatchObject({
      id: 'm-1',
      type: 'experience',
      removable: true,
      theme: { id: T_SEAVIEW, name: 'Seaview' },
      provenance: { kind: 'document', documentId: 'doc-1' },
    });
    expect(out.entities.map((e) => e.name)).toEqual(['Mario Rossi', 'Portale pazienti']);
    expect(out.related.map((r) => r.id)).toEqual(['m-4', 'm-2', 'm-long', 'm-3']);
    expect(out.related.every((r) => r.id !== 'm-1' && r.id !== 'm-gone')).toBe(true);
  });

  it('does not offer to remove a derived memory', async () => {
    expect((await memoryDetail('m-3', user)).removable).toBe(false);
  });

  it('does not follow a hub to relate memories', async () => {
    await memoryDetail('m-2', user);
    const listed = requests.filter((r) => r.path === `${HINDSIGHT}/memories/list`);
    expect(listed.map((r) => r.params.entity_id)).not.toContain('e-ada');
  });

  it('says a memory that is not there is not found', async () => {
    await expect(memoryDetail('nope', user)).rejects.toBeInstanceOf(MemoryMapNotFoundError);
  });
});

describe('searchMap', () => {
  it('finds a theme by an alias and an entity without its accents, with the theme each sits under', async () => {
    const byAlias = await searchMap('cliente sen', user);
    expect(byAlias.themes.map((t) => t.id)).toEqual([T_SEAVIEW]);

    const byName = await searchMap('elena', user);
    expect(byName.entities).toEqual([
      expect.objectContaining({
        id: 'e-elena',
        kind: 'other',
        theme: { id: T_SEAVIEW, name: 'Seaview' },
      }),
    ]);
  });

  it('gives a memory the theme and the entity the map goes down by', async () => {
    const out = await searchMap('piano di migrazione', user);

    expect(out.memories).toHaveLength(1);
    expect(out.memories[0]).toMatchObject({
      id: 'm-1',
      theme: { id: T_SEAVIEW },
      entity: { id: 'e-portale' },
    });
  });

  it('matches a word as a plain substring, never as a pattern', async () => {
    await searchMap('50%_', user);
    const asked = requests.find((r) => r.path === `${HINDSIGHT}/memories/list`);
    expect(asked.params.q).toBe('50\\%\\_');
  });
});
