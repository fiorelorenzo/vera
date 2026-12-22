const express = require('express');
const request = require('supertest');

const mockListMemoryItems = jest.fn();
const mockIsConfigured = jest.fn();
const mockListMemoryTags = jest.fn();
let mockSignedIn = true;

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = { id: 'user-1', role: 'USER' };
    next();
  },
}));
/** Which sections a person's role lists is covered by tenantAccess.spec.js. */
const mockSections = [];
jest.mock('~/server/services/tenantAccess', () => ({
  requireSection: (section) => {
    mockSections.push(section);
    return (_req, _res, next) => next();
  },
}));
const mockRemove = jest.fn();
const mockRestore = jest.fn();
jest.mock('~/server/services/memoryRemoval', () => {
  class MemoryRemovalError extends Error {
    constructor(status, code) {
      super(code);
      this.status = status;
      this.code = code;
    }
  }
  return {
    MemoryRemovalError,
    removeMemory: (...args) => mockRemove(...args),
    restoreMemory: (...args) => mockRestore(...args),
  };
});
const mockCleanupConfigured = jest.fn();
const mockCleanupRequest = jest.fn();
jest.mock('~/server/services/memoryBrowser', () => ({
  MEMORY_TYPES: ['world', 'experience', 'observation'],
  ARCHIVES: ['mine', 'group'],
  MAX_FILTER_TAGS: 8,
  MAX_TAG_CHARS: 60,
  MAX_SEARCH_CHARS: 100,
  DEFAULT_LIMIT: 24,
  MAX_LIMIT: 50,
  MAX_OFFSET: 100000,
  isMemoryBrowserConfigured: (...args) => mockIsConfigured(...args),
  listMemoryItems: (...args) => mockListMemoryItems(...args),
  listMemoryTags: (...args) => mockListMemoryTags(...args),
}));
const mockMapConfigured = jest.fn();
const mockListThemes = jest.fn();
const mockThemeEntities = jest.fn();
const mockEntityMemories = jest.fn();
const mockMemoryDetail = jest.fn();
const mockSearchMap = jest.fn();
jest.mock('~/server/services/memoryMap', () => {
  class MemoryMapNotFoundError extends Error {}
  return {
    MIN_SEARCH_CHARS: 2,
    MAX_MEMORIES: 200,
    NO_THEME: 'none',
    THEME_ID: /^th-[0-9a-f]{10}$/,
    SAFE_ID: /^[A-Za-z0-9_-]{1,100}$/,
    MemoryMapNotFoundError,
    isMemoryMapConfigured: () => mockMapConfigured(),
    listThemes: (...args) => mockListThemes(...args),
    themeEntities: (...args) => mockThemeEntities(...args),
    entityMemories: (...args) => mockEntityMemories(...args),
    memoryDetail: (...args) => mockMemoryDetail(...args),
    searchMap: (...args) => mockSearchMap(...args),
  };
});
jest.mock('~/server/services/memoryCleanup', () => ({
  isCleanupConfigured: () => mockCleanupConfigured(),
  cleanupRequest: (...args) => mockCleanupRequest(...args),
}));
const mockQuestionsConfigured = jest.fn();
const mockListQuestions = jest.fn();
const mockAnswerQuestion = jest.fn();
const mockUndoSettlement = jest.fn();
const mockReadPause = jest.fn();
const mockSetPause = jest.fn();
jest.mock('~/server/services/memoryQuestions', () => {
  class MemoryQuestionsError extends Error {
    constructor(status, code) {
      super(code);
      this.status = status;
      this.code = code;
    }
  }
  return {
    MemoryQuestionsError,
    isQuestionsConfigured: () => mockQuestionsConfigured(),
    listQuestions: (...args) => mockListQuestions(...args),
    answerQuestion: (...args) => mockAnswerQuestion(...args),
    undoSettlement: (...args) => mockUndoSettlement(...args),
    readPause: (...args) => mockReadPause(...args),
    setPause: (...args) => mockSetPause(...args),
  };
});
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../memoryBrowser');

const app = express();
/** The extended parser is the one that could turn a query value into an object or an array. */
app.set('query parser', 'extended');
app.use(express.json());
app.use('/api/memory-browser', router);

describe('GET /api/memory-browser/items', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    mockIsConfigured.mockReturnValue(true);
    mockListMemoryItems.mockResolvedValue({ bank: 'luca', items: [] });
  });

  it('lists with the validated query and nothing else, and is not cacheable', async () => {
    const res = await request(app).get(
      '/api/memory-browser/items?type=observation&q=%20draft%20&offset=24&limit=12',
    );

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockListMemoryItems).toHaveBeenCalledWith(
      {
        type: 'observation',
        q: 'draft',
        offset: 24,
        limit: 12,
        archive: 'mine',
        tags: [],
      },
      expect.objectContaining({ id: 'user-1' }),
    );
  });

  it('takes defaults for an empty query', async () => {
    await request(app).get('/api/memory-browser/items');

    expect(mockListMemoryItems).toHaveBeenCalledWith(
      {
        type: undefined,
        q: undefined,
        offset: 0,
        limit: 24,
        archive: 'mine',
        tags: [],
      },
      expect.objectContaining({ id: 'user-1' }),
    );
  });

  it('passes a window of days to the list', async () => {
    await request(app).get('/api/memory-browser/items?from=2026-09-01&to=2026-09-30');

    expect(mockListMemoryItems).toHaveBeenCalledWith(
      expect.objectContaining({ from: '2026-09-01', to: '2026-09-30' }),
      expect.anything(),
    );
  });

  it.each([
    ['bank_id', 'bank_id=omp-pitchbox'],
    ['bank', 'bank=seaview-gruppo-seaview'],
    ['an unknown name', 'tag=a'],
    ['another archive', 'archive=other'],
    ['an empty archive', 'archive='],
    ['a repeated archive', 'archive=mine&archive=group'],
    ['a tag with a slash', 'tags=a/b'],
    ['a tag with a space', 'tags=a%20b'],
    ['an empty tag in a list', 'tags=a,,b'],
    ['a tag over 60 characters', `tags=${'a'.repeat(61)}`],
    ['more than 8 tags', `tags=${'abcdefghi'.split('').join(',')}`],
    ['tags as an array', 'tags[]=a'],
    ['a window start that is no day', 'from=yesterday'],
    ['a window end with a time', 'to=2026-09-30T10:00:00Z'],
    ['a day that does not exist', 'from=2026-02-31'],
    ['a month that does not exist', 'to=2026-13-01'],
    ['a window that ends before it starts', 'from=2026-10-01&to=2026-09-01'],
    ['an author tag', 'tags=by:65f0c0ffee0123456789abce'],
    ['an author tag among others', 'tags=client:acme,by:x'],
    ['a bank id in an object', 'bank_id[x]=1'],
    ['a repeated name', 'type=world&type=observation'],
    ['an object', 'q[a]=1'],
    ['an unknown kind', 'type=state'],
    ['a search over 100 characters', `q=${'a'.repeat(101)}`],
    ['a negative offset', 'offset=-1'],
    ['an offset past the cap', 'offset=100001'],
    ['a fractional limit', 'limit=1.5'],
    ['a zero limit', 'limit=0'],
    ['a limit over 50', 'limit=51'],
    ['an exponent', 'limit=1e1'],
  ])('refuses %s with a code and asks nothing', async (_name, query) => {
    const res = await request(app).get(`/api/memory-browser/items?${query}`);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'INVALID_MEMORY_QUERY' });
    expect(mockListMemoryItems).not.toHaveBeenCalled();
  });

  it('reads the group archive with the tags it is given, as a list', async () => {
    await request(app).get('/api/memory-browser/items?archive=group&tags=client:acme,project:x');

    expect(mockIsConfigured).toHaveBeenCalledWith('group');
    expect(mockListMemoryItems).toHaveBeenCalledWith(
      expect.objectContaining({ archive: 'group', tags: ['client:acme', 'project:x'] }),
      expect.objectContaining({ id: 'user-1' }),
    );
  });

  it('answers 404 with a code for the group when only the personal memory is configured', async () => {
    mockIsConfigured.mockImplementation((archive) => archive !== 'group');

    const group = await request(app).get('/api/memory-browser/items?archive=group');
    const mine = await request(app).get('/api/memory-browser/items');

    expect(group.status).toBe(404);
    expect(group.body).toEqual({ code: 'MEMORY_NOT_CONFIGURED' });
    expect(mine.status).toBe(200);
    expect(mockListMemoryItems).toHaveBeenCalledTimes(1);
  });

  it('answers 404 with a code when this deployment has no memory', async () => {
    mockIsConfigured.mockReturnValue(false);

    const res = await request(app).get('/api/memory-browser/items');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'MEMORY_NOT_CONFIGURED' });
    expect(mockListMemoryItems).not.toHaveBeenCalled();
  });

  it('needs a signed-in person', async () => {
    mockSignedIn = false;

    const res = await request(app).get('/api/memory-browser/items');

    expect(res.status).toBe(401);
    expect(mockListMemoryItems).not.toHaveBeenCalled();
  });

  it('answers a code, never the failure’s text, when the memory cannot be read', async () => {
    mockListMemoryItems.mockRejectedValue(new Error('memory answered 500: secret internals'));

    const res = await request(app).get('/api/memory-browser/items');

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'MEMORY_UNAVAILABLE' });
  });
});

describe('GET /api/memory-browser/tags', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    mockIsConfigured.mockReturnValue(true);
    mockListMemoryTags.mockResolvedValue({ tags: [{ tag: 'client:acme', count: 2 }] });
  });

  it('lists the tags of the personal archive by default, and of the group on request', async () => {
    const mine = await request(app).get('/api/memory-browser/tags');
    const group = await request(app).get('/api/memory-browser/tags?archive=group');

    expect(mine.status).toBe(200);
    expect(mine.headers['cache-control']).toBe('no-store');
    expect(mine.body).toEqual({ tags: [{ tag: 'client:acme', count: 2 }] });
    expect(group.status).toBe(200);
    expect(mockListMemoryTags.mock.calls.map(([archive]) => archive)).toEqual(['mine', 'group']);
  });

  it.each([
    ['another archive', 'archive=other'],
    ['a name it does not know', 'bank=x'],
    ['tags', 'tags=a'],
  ])('refuses %s', async (_name, query) => {
    const res = await request(app).get(`/api/memory-browser/tags?${query}`);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'INVALID_MEMORY_QUERY' });
    expect(mockListMemoryTags).not.toHaveBeenCalled();
  });

  it('answers 404 for an archive this deployment does not have, 502 with a code when it fails', async () => {
    mockIsConfigured.mockReturnValue(false);
    expect((await request(app).get('/api/memory-browser/tags?archive=group')).status).toBe(404);

    mockIsConfigured.mockReturnValue(true);
    mockListMemoryTags.mockRejectedValue(new Error('secret internals'));
    const res = await request(app).get('/api/memory-browser/tags');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'MEMORY_UNAVAILABLE' });
  });

  it('needs a signed-in person', async () => {
    mockSignedIn = false;
    expect((await request(app).get('/api/memory-browser/tags')).status).toBe(401);
  });
});

describe('GET /api/memory-browser/map', () => {
  const { MemoryMapNotFoundError } = require('~/server/services/memoryMap');
  const THEME = 'th-0123456789';
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    mockMapConfigured.mockReturnValue(true);
    mockListThemes.mockResolvedValue({ themes: [] });
    mockThemeEntities.mockResolvedValue({ nodes: [], edges: [] });
    mockEntityMemories.mockResolvedValue({ items: [] });
    mockMemoryDetail.mockResolvedValue({ id: 'm-1' });
    mockSearchMap.mockResolvedValue({ themes: [], entities: [], memories: [] });
  });

  it('reads for the signed-in person only, never cached, with no bank in the call', async () => {
    const res = await request(app).get('/api/memory-browser/map/themes');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockListThemes).toHaveBeenCalledTimes(1);
    expect(mockListThemes.mock.calls[0][0]).toMatchObject({ id: 'user-1' });
    expect(mockListThemes.mock.calls[0]).toHaveLength(1);
  });

  it('passes a theme, a window and the person to the entities read', async () => {
    await request(app).get(
      `/api/memory-browser/map/themes/${THEME}/entities?from=2026-01-01&to=2026-02-01`,
    );
    await request(app).get('/api/memory-browser/map/themes/none/entities');

    expect(mockThemeEntities.mock.calls[0]).toEqual([
      THEME,
      { from: '2026-01-01', to: '2026-02-01' },
      expect.objectContaining({ id: 'user-1' }),
    ]);
    expect(mockThemeEntities.mock.calls[1][0]).toBe('none');
  });

  it('pages the memories around an entity inside the limit the map draws', async () => {
    await request(app).get('/api/memory-browser/map/entities/e-1/memories?offset=200&limit=100');
    expect(mockEntityMemories.mock.calls[0][1]).toMatchObject({ offset: 200, limit: 100 });

    const big = await request(app).get('/api/memory-browser/map/entities/e-1/memories?limit=201');
    expect(big.status).toBe(400);
  });

  it.each([
    ['a bank in the query', '/themes?bank=other'],
    ['a theme id that is not one', '/themes/abc/entities'],
    ['an archive', '/themes/th-0123456789/entities?archive=group'],
    ['a day that is not one', '/themes/th-0123456789/entities?from=2026-02-31'],
    [
      'a window the wrong way round',
      '/themes/th-0123456789/entities?from=2026-03-01&to=2026-02-01',
    ],
    ['an entity id with a slash in it', '/entities/a%2Fb/memories'],
    ['an offset that is a list', '/entities/e-1/memories?offset=1&offset=2'],
    ['a search with one letter', '/search?q=a'],
    ['a search with a bank', '/search?q=mario&bank=x'],
    ['a memory with a query', '/memories/m-1?bank=x'],
  ])('refuses %s', async (_name, path) => {
    const res = await request(app).get(
      `/api/memory-browser/map${path.replace('/themes?', '/themes?')}`,
    );

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'INVALID_MEMORY_QUERY' });
    for (const mock of [
      mockListThemes,
      mockThemeEntities,
      mockEntityMemories,
      mockMemoryDetail,
      mockSearchMap,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('reads a memory and a search', async () => {
    const one = await request(app).get('/api/memory-browser/map/memories/m-1');
    const found = await request(app).get('/api/memory-browser/map/search?q=%20mario%20');

    expect(one.body).toEqual({ id: 'm-1' });
    expect(found.status).toBe(200);
    expect(mockSearchMap.mock.calls[0][0]).toBe('mario');
  });

  it('answers 404 with a code when the map is not configured, and when the theme or memory is not there', async () => {
    mockMapConfigured.mockReturnValue(false);
    const off = await request(app).get('/api/memory-browser/map/themes');
    expect(off.status).toBe(404);
    expect(off.body).toEqual({ code: 'MEMORY_NOT_CONFIGURED' });

    mockMapConfigured.mockReturnValue(true);
    mockMemoryDetail.mockRejectedValue(new MemoryMapNotFoundError('memory'));
    const gone = await request(app).get('/api/memory-browser/map/memories/m-9');
    expect(gone.status).toBe(404);
    expect(gone.body).toEqual({ code: 'MEMORY_MAP_NOT_FOUND' });
  });

  it('answers a code, never the failure text, when the memory cannot be read', async () => {
    mockListThemes.mockRejectedValue(new Error('secret internals'));
    const res = await request(app).get('/api/memory-browser/map/themes');

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'MEMORY_UNAVAILABLE' });
  });

  it('needs a signed-in person', async () => {
    mockSignedIn = false;
    const res = await request(app).get('/api/memory-browser/map/themes');

    expect(res.status).toBe(401);
    expect(mockListThemes).not.toHaveBeenCalled();
  });
});

describe('the memory view is read only', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    mockIsConfigured.mockReturnValue(true);
  });

  it('registers no route but GET, the two POSTs of a removal, POST /cleanup, the questions, the pause and nothing else', () => {
    const verbs = router.stack.flatMap((layer) =>
      Object.keys(layer.route?.methods ?? {}).map((verb) => `${verb} ${layer.route.path}`),
    );

    expect(verbs).toEqual([
      'get /items',
      'get /tags',
      'get /map/themes',
      'get /map/themes/:id/entities',
      'get /map/entities/:id/memories',
      'get /map/memories/:id',
      'get /map/layout',
      'get /map/layout/points/:index',
      'get /map/search',
      'post /items/:id/remove',
      'post /items/:id/restore',
      'get /cleanup',
      'post /cleanup',
      'get /questions',
      'post /questions/:id/answer',
      'post /questions/:id/undo',
      'get /pause',
      'put /pause',
    ]);
  });

  it.each(['post', 'put', 'patch', 'delete'])(
    'a %s to the memory is not an endpoint',
    async (verb) => {
      const res = await request(app)
        [verb]('/api/memory-browser/items')
        .send({ text: 'remember this' });
      const item = await request(app)
        [verb]('/api/memory-browser/items/abc')
        .send({ state: 'invalidated' });

      expect(res.status).toBe(404);
      expect(item.status).toBe(404);
      expect(mockListMemoryItems).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['get', '/api/memory-browser/keys'],
    ['post', '/api/memory-browser/keys'],
    ['delete', '/api/memory-browser/keys/0123456789ab'],
  ])('%s %s is gone: memory keys were retired for the machine relay', async (verb, path) => {
    const res = await request(app)[verb](path).send({ name: 'laptop' });

    expect(res.status).toBe(404);
  });
});

describe('POST /api/memory-browser/items/:id/remove and /restore', () => {
  const { MemoryRemovalError } = require('~/server/services/memoryRemoval');
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    mockRemove.mockResolvedValue({ id: 'm1', archive: 'mine', state: 'invalidated' });
    mockRestore.mockResolvedValue({ id: 'm1', archive: 'mine', state: 'valid' });
  });

  it('needs a signed-in person and the memory section', async () => {
    mockSignedIn = false;

    expect((await request(app).post('/api/memory-browser/items/m1/remove')).status).toBe(401);
    expect(mockRemove).not.toHaveBeenCalled();
    expect(mockSections.filter((section) => section === 'memory').length).toBeGreaterThanOrEqual(6);
  });

  it('removes for the signed-in person, in their own archive unless the group is named', async () => {
    const res = await request(app).post('/api/memory-browser/items/m1/remove');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ id: 'm1', archive: 'mine', state: 'invalidated' });
    expect(mockRemove).toHaveBeenCalledWith({
      id: 'm1',
      archive: 'mine',
      user: { id: 'user-1', role: 'USER' },
    });
    await request(app).post('/api/memory-browser/items/m1/remove?archive=group');
    expect(mockRemove).toHaveBeenLastCalledWith(expect.objectContaining({ archive: 'group' }));
  });

  it('restores through the same route shape', async () => {
    const res = await request(app).post('/api/memory-browser/items/m1/restore');

    expect(res.body.state).toBe('valid');
    expect(mockRestore).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'm1', archive: 'mine' }),
    );
  });

  it('refuses any query name but archive, and a bank is never one', async () => {
    const res = await request(app).post('/api/memory-browser/items/m1/remove?bank=other');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'INVALID_MEMORY_REMOVAL' });
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'MEMORY_REMOVAL_FORBIDDEN'],
    [404, 'MEMORY_NOT_FOUND'],
    [409, 'MEMORY_NOT_REMOVABLE'],
  ])('answers the service\u2019s refusal %s with its code', async (status, code) => {
    mockRemove.mockRejectedValue(new MemoryRemovalError(status, code));

    const res = await request(app).post('/api/memory-browser/items/m1/remove');

    expect(res.status).toBe(status);
    expect(res.body).toEqual({ code });
  });

  it('says the memory is unavailable when the bank fails', async () => {
    mockRemove.mockRejectedValue(new Error('down'));

    const res = await request(app).post('/api/memory-browser/items/m1/remove');

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'MEMORY_UNAVAILABLE' });
  });
});

describe('/api/memory-browser/cleanup', () => {
  const STATUS = { bank: 'u1', running: false, schedule: { every: 'weekly' }, last: null };
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    mockCleanupConfigured.mockReturnValue(true);
    mockCleanupRequest.mockResolvedValue({ status: 200, body: STATUS });
  });

  it('both verbs need the memory section', () => {
    expect(mockSections.filter((section) => section === 'memory').length).toBeGreaterThanOrEqual(4);
  });

  it('needs a signed-in person', async () => {
    mockSignedIn = false;

    expect((await request(app).get('/api/memory-browser/cleanup')).status).toBe(401);
    expect((await request(app).post('/api/memory-browser/cleanup')).status).toBe(401);
    expect(mockCleanupRequest).not.toHaveBeenCalled();
  });

  it('reads the status for the session user, not cacheable', async () => {
    const res = await request(app).get('/api/memory-browser/cleanup?bank=other');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual(STATUS);
    expect(mockCleanupRequest).toHaveBeenCalledWith(
      'GET',
      expect.objectContaining({ id: 'user-1' }),
    );
  });

  it('starts a run with a POST and passes the 202 through', async () => {
    mockCleanupRequest.mockResolvedValue({ status: 202, body: { ...STATUS, running: true } });

    const res = await request(app).post('/api/memory-browser/cleanup').send({ bank: 'other' });

    expect(res.status).toBe(202);
    expect(res.body.running).toBe(true);
    expect(mockCleanupRequest).toHaveBeenCalledWith(
      'POST',
      expect.objectContaining({ id: 'user-1' }),
    );
  });

  it('passes a 409 through', async () => {
    mockCleanupRequest.mockResolvedValue({
      status: 409,
      body: { ...STATUS, running: true, error: 'already running' },
    });

    const res = await request(app).post('/api/memory-browser/cleanup');

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('already running');
  });

  it.each(['get', 'post'])('answers 404 when %s finds it not configured', async (verb) => {
    mockCleanupConfigured.mockReturnValue(false);

    const res = await request(app)[verb]('/api/memory-browser/cleanup');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'MEMORY_CLEANUP_NOT_CONFIGURED' });
    expect(mockCleanupRequest).not.toHaveBeenCalled();
  });

  it('answers 502 when the gate fails', async () => {
    mockCleanupRequest.mockRejectedValue(new Error('down'));

    const res = await request(app).get('/api/memory-browser/cleanup');

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: 'MEMORY_UNAVAILABLE' });
  });
});

describe('the Maintenance tab: /questions and /pause', () => {
  const ID = 'a1b2c3d4e5f60718';
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignedIn = true;
    mockQuestionsConfigured.mockReturnValue(true);
    mockListQuestions.mockResolvedValue({ open: [], openCount: 0, settled: [], settledCount: 0 });
    mockAnswerQuestion.mockResolvedValue({ id: ID, openCount: 0 });
    mockUndoSettlement.mockResolvedValue({ id: ID, openCount: 1 });
    mockReadPause.mockResolvedValue({ paused: false });
    mockSetPause.mockResolvedValue({ paused: true });
  });

  it('every route needs a signed-in person', async () => {
    mockSignedIn = false;

    expect((await request(app).get('/api/memory-browser/questions')).status).toBe(401);
    expect((await request(app).post(`/api/memory-browser/questions/${ID}/answer`)).status).toBe(
      401,
    );
    expect((await request(app).post(`/api/memory-browser/questions/${ID}/undo`)).status).toBe(401);
    expect((await request(app).get('/api/memory-browser/pause')).status).toBe(401);
    expect(
      (await request(app).put('/api/memory-browser/pause').send({ paused: true })).status,
    ).toBe(401);
    expect(mockListQuestions).not.toHaveBeenCalled();
    expect(mockSetPause).not.toHaveBeenCalled();
  });

  it('lists a page of the session archive, never the one a body or a bank in the query names', async () => {
    const res = await request(app).get(
      '/api/memory-browser/questions?archive=group&offset=25&limit=10',
    );

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockListQuestions).toHaveBeenCalledWith({
      user: expect.objectContaining({ id: 'user-1' }),
      archive: 'group',
      offset: 25,
      limit: 10,
    });
    await request(app).get('/api/memory-browser/questions');
    expect(mockListQuestions).toHaveBeenLastCalledWith(
      expect.objectContaining({ archive: 'mine', offset: 0, limit: 25 }),
    );
    for (const query of [
      'bank=other',
      'archive=everyone',
      'limit=0',
      'limit=500',
      'offset=-1',
      'limit[]=1',
    ]) {
      expect((await request(app).get(`/api/memory-browser/questions?${query}`)).status).toBe(400);
    }
    expect(mockListQuestions).toHaveBeenCalledTimes(2);
  });

  it('answers a question as the session person, and a refusal of the group archive is a code', async () => {
    const res = await request(app)
      .post(`/api/memory-browser/questions/${ID}/answer`)
      .send({ answer: { kind: 'keep_b' }, by: 'someone-else' });

    expect(res.status).toBe(200);
    expect(mockAnswerQuestion).toHaveBeenCalledWith({
      user: expect.objectContaining({ id: 'user-1' }),
      archive: 'mine',
      id: ID,
      answer: { kind: 'keep_b' },
    });

    const { MemoryQuestionsError } = require('~/server/services/memoryQuestions');
    mockAnswerQuestion.mockRejectedValue(
      new MemoryQuestionsError(403, 'MEMORY_QUESTIONS_FORBIDDEN'),
    );
    const refused = await request(app)
      .post(`/api/memory-browser/questions/${ID}/answer?archive=group`)
      .send({ answer: { kind: 'keep_a' } });
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual({ code: 'MEMORY_QUESTIONS_FORBIDDEN' });
  });

  it('refuses a question id that is not one, and a body that is not an answer', async () => {
    expect(
      (
        await request(app)
          .post('/api/memory-browser/questions/..%2Fkeys/answer')
          .send({ answer: { kind: 'later' } })
      ).status,
    ).toBe(400);
    expect(
      (await request(app).post(`/api/memory-browser/questions/${ID}/answer`).send({})).status,
    ).toBe(400);
    expect((await request(app).post('/api/memory-browser/questions/nope/undo')).status).toBe(400);
    expect(mockAnswerQuestion).not.toHaveBeenCalled();
    expect(mockUndoSettlement).not.toHaveBeenCalled();
  });

  it('undoes a settlement', async () => {
    const res = await request(app).post(`/api/memory-browser/questions/${ID}/undo`);

    expect(res.status).toBe(200);
    expect(mockUndoSettlement).toHaveBeenCalledWith({
      user: expect.objectContaining({ id: 'user-1' }),
      archive: 'mine',
      id: ID,
    });
  });

  it('is 404 without a gate and 502 when the gate fails, with a code and never its words', async () => {
    mockQuestionsConfigured.mockReturnValue(false);
    const none = await request(app).get('/api/memory-browser/questions');
    expect(none.status).toBe(404);
    expect(none.body).toEqual({ code: 'MEMORY_QUESTIONS_NOT_CONFIGURED' });

    mockQuestionsConfigured.mockReturnValue(true);
    mockListQuestions.mockRejectedValue(new Error('gate said something private'));
    const down = await request(app).get('/api/memory-browser/questions');
    expect(down.status).toBe(502);
    expect(down.body).toEqual({ code: 'MEMORY_UNAVAILABLE' });
  });

  it('reads the pause, and sets it only to a true or a false', async () => {
    expect((await request(app).get('/api/memory-browser/pause')).body).toEqual({ paused: false });

    const on = await request(app).put('/api/memory-browser/pause').send({ paused: true });
    expect(on.status).toBe(200);
    expect(mockSetPause).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), true);
    for (const body of [{ paused: 'true' }, {}, { paused: 1 }]) {
      expect((await request(app).put('/api/memory-browser/pause').send(body)).status).toBe(400);
    }
    expect(
      (await request(app).put('/api/memory-browser/pause?bank=other').send({ paused: true }))
        .status,
    ).toBe(400);
    expect(mockSetPause).toHaveBeenCalledTimes(1);
  });
});
