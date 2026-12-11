const express = require('express');
const request = require('supertest');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'user-1', role: 'USER' };
    next();
  },
}));
jest.mock('~/server/services/tenantAccess', () => ({
  requireSection: () => (_req, _res, next) => next(),
}));
jest.mock('~/server/services/memoryBrowser', () => ({
  MEMORY_TYPES: [],
  ARCHIVES: ['mine'],
  isMemoryBrowserConfigured: () => true,
  listMemoryItems: jest.fn(),
  listMemoryTags: jest.fn(),
}));
jest.mock('~/server/services/memoryCleanup', () => ({
  isCleanupConfigured: () => false,
  cleanupRequest: jest.fn(),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../memoryBrowser');

const app = express();
app.use(express.json());
app.use('/api/memory-browser', router);

const KEY = {
  id: 'abcdef0123456789',
  name: 'laptop',
  prefix: 'mk_1a2b',
  createdAt: 'now',
  lastUsedAt: null,
};
const json = (status, body) => ({ status, json: async () => body });
const ENV = { ...process.env };

describe('/api/memory-browser/keys', () => {
  let fetchMock;
  beforeEach(() => {
    process.env.TENANT_MEMORY_GATE_URL = 'http://127.0.0.1:8333/';
    process.env.MEMORY_GATE_KEY = 'gate-secret';
    process.env.TENANT_ACCESS = JSON.stringify({
      owner: 'o@x.it',
      memoryServer: { identity: 'lorenzo' },
    });
    fetchMock = jest.fn();
    global.fetch = fetchMock;
  });
  afterAll(() => {
    process.env = ENV;
  });

  it("lists the keys of the session's bank with the remote path, and never takes a bank from the request", async () => {
    fetchMock.mockResolvedValue(json(200, { keys: [KEY] }));
    const res = await request(app)
      .get('/api/memory-browser/keys?bank=other')
      .set('X-Bank', 'other');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      keys: [KEY],
      bank: 'lorenzo-user-1',
      remotePath: '/api/memory/remote',
    });
    expect(res.headers['cache-control']).toBe('no-store');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8333/keys/lorenzo-user-1');
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer gate-secret');
  });

  it('is 404 MEMORY_KEYS_NOT_CONFIGURED without the gate URL or its key, and does not call the gate', async () => {
    delete process.env.TENANT_MEMORY_GATE_URL;
    let res = await request(app).get('/api/memory-browser/keys');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'MEMORY_KEYS_NOT_CONFIGURED' });
    process.env.TENANT_MEMORY_GATE_URL = 'http://127.0.0.1:8333';
    delete process.env.MEMORY_GATE_KEY;
    res = await request(app).post('/api/memory-browser/keys').send({ name: 'x' });
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is 502 MEMORY_UNAVAILABLE when the gate fails or answers oddly', async () => {
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('down'), { name: 'TypeError' }));
    expect((await request(app).get('/api/memory-browser/keys')).body).toEqual({
      code: 'MEMORY_UNAVAILABLE',
    });
    fetchMock.mockResolvedValueOnce(json(500, {}));
    expect((await request(app).get('/api/memory-browser/keys')).status).toBe(502);
  });

  it("creates a key for the session's bank and returns the token with the bank", async () => {
    const token = `mk_${'a'.repeat(64)}`;
    fetchMock.mockResolvedValue(json(201, { key: KEY, token }));
    const res = await request(app)
      .post('/api/memory-browser/keys')
      .send({ name: 'laptop', bank: 'other', bankId: 'other' });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      key: KEY,
      token,
      bank: 'lorenzo-user-1',
      remotePath: '/api/memory/remote',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8333/keys/lorenzo-user-1');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ name: 'laptop' });
  });

  it("passes the gate's 400 and 409 through", async () => {
    fetchMock.mockResolvedValueOnce(json(400, { error: 'bad name' }));
    let res = await request(app).post('/api/memory-browser/keys').send({ name: '' });
    expect([res.status, res.body]).toEqual([400, { error: 'bad name' }]);
    fetchMock.mockResolvedValueOnce(json(409, { error: 'limit' }));
    res = await request(app).post('/api/memory-browser/keys').send({ name: 'x' });
    expect([res.status, res.body]).toEqual([409, { error: 'limit' }]);
  });

  it('revokes a key: 204, 404 passed through, and a malformed id is 400 without calling the gate', async () => {
    fetchMock.mockResolvedValueOnce({ status: 204 });
    let res = await request(app).delete(`/api/memory-browser/keys/${KEY.id}`);
    expect(res.status).toBe(204);
    expect(fetchMock.mock.calls[0][0]).toBe(`http://127.0.0.1:8333/keys/lorenzo-user-1/${KEY.id}`);
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE');

    fetchMock.mockResolvedValueOnce(json(404, { error: 'unknown key' }));
    res = await request(app).delete(`/api/memory-browser/keys/${KEY.id}`);
    expect([res.status, res.body]).toEqual([404, { error: 'unknown key' }]);

    fetchMock.mockClear();
    res = await request(app).delete('/api/memory-browser/keys/NOT-HEX');
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
