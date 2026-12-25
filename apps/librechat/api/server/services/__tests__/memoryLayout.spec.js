const http = require('http');
const express = require('express');
const request = require('supertest');
const { gzipSync } = require('zlib');

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('~/models', () => ({ getUserById: jest.fn() }));
let mockUser;
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));
jest.mock('~/server/services/tenantAccess', () => ({
  requireSection: () => (_req, _res, next) => next(),
}));

const owner = { id: '65f0c0ffee0123456789abcd', email: 'owner@example.com' };
const sam = { id: '65f0c0ffee0123456789abce', email: 'sam@example.com' };
/** Sam is not the owner, so his bank carries his user id. */
const BANK = 'luca-65f0c0ffee0123456789abce';
const GATE_KEY = 'gate-key-not-a-secret';
const VERSION = '0123456789abcdef';
const DOWNLOAD = gzipSync(Buffer.from('VMAP and the columns'));
const LINKS = gzipSync(Buffer.from('VMLK and the links'));

/** The memory gate and Hindsight in one server, recording every request. */
const requests = [];
const fake = http.createServer((req, res) => {
  requests.push(`${req.method} ${req.url}`);
  const url = new URL(req.url, 'http://fake');
  const json = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === `/map/${BANK}`) {
    if (req.headers.authorization !== `Bearer ${GATE_KEY}`) {
      return json(401, {});
    }
    const etag = `"${VERSION}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', etag });
    return res.end(DOWNLOAD);
  }
  if (url.pathname === `/map/${BANK}/links`) {
    if (url.searchParams.get('v') !== VERSION) {
      return json(409, {});
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    return res.end(LINKS);
  }
  if (url.pathname.startsWith(`/map/${BANK}/points/`)) {
    return url.searchParams.get('v') === VERSION
      ? json(200, {
          id: 'm-1',
          neighbours: [
            { index: 4, id: 'm-2' },
            { index: 9, id: 'm-gone' },
          ],
        })
      : json(409, {});
  }
  const memory = url.pathname.match(new RegExp(`^/v1/default/banks/${BANK}/memories/(m-\\d)$`));
  if (memory) {
    return json(200, { id: memory[1], text: `about ${memory[1]}`, type: 'world', tags: [] });
  }
  json(404, {});
});

let app;
beforeAll(async () => {
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${fake.address().port}`;
  process.env.TENANT_MEMORY_URL = `${origin}/v1/default/banks/{{VERA_USER_BANK}}`;
  process.env.TENANT_MEMORY_API_KEY = 'bank-key-not-a-secret';
  process.env.TENANT_MEMORY_GATE_URL = origin;
  process.env.MEMORY_GATE_KEY = GATE_KEY;
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: owner.email,
    ownerUserId: owner.id,
    memoryServer: { identity: 'luca' },
  });
  app = express();
  app.use('/api/memory-browser', require('../../routes/memoryBrowser'));
});

afterAll(() => new Promise((resolve) => fake.close(resolve)));

beforeEach(() => {
  requests.length = 0;
  mockUser = sam;
});

const binary = (res, done) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => done(null, Buffer.concat(chunks)));
};

it('passes the download of the session bank through, compressed and versioned, and a second visit downloads nothing', async () => {
  const first = await request(app).get('/api/memory-browser/map/layout').buffer().parse(binary);
  expect(first.status).toBe(200);
  expect(first.headers['content-encoding']).toBe('gzip');
  expect(first.headers['cache-control']).toBe('private, no-cache');
  expect(first.headers.etag).toBe(`"${VERSION}"`);
  expect(first.body.toString()).toBe('VMAP and the columns');

  const again = await request(app)
    .get('/api/memory-browser/map/layout')
    .set('If-None-Match', first.headers.etag);
  expect(again.status).toBe(304);
  expect(requests).toEqual([`GET /map/${BANK}`, `GET /map/${BANK}`]);
});

it('never takes a bank from the request', async () => {
  const res = await request(app).get('/api/memory-browser/map/layout?bank=luca');
  expect(res.status).toBe(400);
  expect(requests).toEqual([]);
});

it('passes the links of a version through once, and says so when the map has moved on', async () => {
  const url = `/api/memory-browser/map/layout/links?v=${VERSION}`;
  const first = await request(app).get(url).buffer().parse(binary);
  expect(first.status).toBe(200);
  expect(first.headers['content-encoding']).toBe('gzip');
  expect(first.body.toString()).toBe('VMLK and the links');

  const again = await request(app).get(url).set('If-None-Match', first.headers.etag);
  expect(again.status).toBe(304);
  expect(requests).toEqual([`GET /map/${BANK}/links?v=${VERSION}`]);

  const stale = await request(app).get('/api/memory-browser/map/layout/links?v=ffffffffffffffff');
  expect(stale.status).toBe(409);
  expect(stale.body).toEqual({ code: 'MEMORY_MAP_STALE' });
  expect(stale.headers['cache-control']).toBe('no-store');
});

it('turns a point into its memory and its neighbours, leaving out one removed since', async () => {
  const res = await request(app).get(`/api/memory-browser/map/layout/points/3?v=${VERSION}`);
  expect(res.status).toBe(200);
  expect(res.body.memory).toMatchObject({ index: 3, id: 'm-1', text: 'about m-1' });
  expect(res.body.neighbours).toMatchObject([{ index: 4, id: 'm-2' }]);
});

it('says the map has moved on for a point of an older download', async () => {
  const res = await request(app).get('/api/memory-browser/map/layout/points/3?v=ffffffffffffffff');
  expect(res.status).toBe(409);
  expect(res.body).toEqual({ code: 'MEMORY_MAP_STALE' });
});
