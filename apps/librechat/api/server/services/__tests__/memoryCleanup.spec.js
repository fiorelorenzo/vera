const http = require('http');

const { cleanupRequest, isCleanupConfigured } = require('../memoryCleanup');

const owner = { id: '65f0c0ffee0123456789abcd', email: 'owner@example.com' };
const user = { id: '65f0c0ffee0123456789abce', email: 'sam@example.com' };
let server;
let seen;
let answer;
const base = () => `http://127.0.0.1:${server.address().port}`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen = { method: req.method, url: req.url, auth: req.headers.authorization };
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    res.end(answer.raw ?? JSON.stringify(answer.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  seen = undefined;
  answer = { status: 200, body: { running: false } };
  process.env.TENANT_MEMORY_CLEANUP_URL = `${base()}/cleanup/{{ASSISTANT_USER_BANK}}`;
  process.env.MEMORY_GATE_KEY = 'gate-key-not-a-secret';
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    ownerUserId: owner.id,
    memoryServer: { name: 'hindsight', identity: 'lorenzo' },
  });
});
afterEach(() => {
  delete process.env.TENANT_MEMORY_CLEANUP_URL;
  delete process.env.MEMORY_GATE_KEY;
  delete process.env.TENANT_ACCESS;
});

describe('memory cleanup gate client', () => {
  it('is configured only with both the URL and the key', () => {
    expect(isCleanupConfigured()).toBe(true);
    delete process.env.MEMORY_GATE_KEY;
    expect(isCleanupConfigured()).toBe(false);
  });

  it('sends the verb with the key to the URL of the session user bank', async () => {
    const out = await cleanupRequest('POST', user);

    expect(out).toEqual({ status: 200, body: { running: false } });
    expect(seen.method).toBe('POST');
    expect(seen.auth).toBe(`Bearer ${process.env.MEMORY_GATE_KEY}`);
    expect(seen.url).toBe(`/cleanup/lorenzo-${user.id}`);

    await cleanupRequest('GET', owner);
    expect(seen.url).toBe('/cleanup/lorenzo');
  });

  it.each([202, 409])('passes a %s body through', async (status) => {
    answer = { status, body: { running: true } };

    await expect(cleanupRequest('GET', user)).resolves.toEqual({ status, body: { running: true } });
  });

  it.each([401, 404, 500])('a %s from the gate is unavailable', async (status) => {
    answer = { status, body: {} };

    await expect(cleanupRequest('GET', user)).rejects.toThrow('memory cleanup answered');
  });

  it('a body that is not JSON is unavailable', async () => {
    answer = { status: 200, raw: 'nope' };

    await expect(cleanupRequest('GET', user)).rejects.toThrow('not JSON');
  });

  it('an unreachable gate is unavailable', async () => {
    process.env.TENANT_MEMORY_CLEANUP_URL = 'http://127.0.0.1:1/cleanup/x';

    await expect(cleanupRequest('GET', user)).rejects.toThrow('request failed');
  });
});
