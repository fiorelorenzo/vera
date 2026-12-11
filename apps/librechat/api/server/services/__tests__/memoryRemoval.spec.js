const http = require('http');

const mockInfo = jest.fn();
jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), info: (...a) => mockInfo(...a), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('~/models', () => ({ getUserById: jest.fn() }));

const { MemoryUnavailableError } = require('../memoryBrowser');
const { MemoryRemovalError, removeMemory, restoreMemory } = require('../memoryRemoval');

const KEY = 'test-key-not-a-secret';
const PERSON = { id: '65f0c0ffee0123456789abce', email: 'sam@example.com', role: 'USER' };
const ADMIN = { id: '65f0c0ffee0123456789abcd', email: 'boss@example.com', role: 'USER' };
const NOW = () => new Date('2026-12-01T10:00:00.000Z');

let server;
let requests;
/** What the bank answers to a PATCH: by default Hindsight's success. */
let answer;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({
        method: req.method,
        path: req.url,
        authorization: req.headers.authorization,
        body: chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null,
      });
      const [status, body] = answer(req.url);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}/v1/default/banks`;
  process.env.TENANT_MEMORY_URL = `${origin}/{{ASSISTANT_USER_BANK}}`;
  process.env.TENANT_GROUP_MEMORY_URL = `${origin}/team`;
  process.env.TENANT_MEMORY_API_KEY = KEY;
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    roles: [{ name: 'root', admin: true, members: ['boss@example.com'] }],
    member: {},
    memoryServer: { name: 'hindsight', identity: 'lorenzo' },
  });
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  for (const name of [
    'TENANT_MEMORY_URL',
    'TENANT_GROUP_MEMORY_URL',
    'TENANT_MEMORY_API_KEY',
    'TENANT_ACCESS',
  ]) {
    delete process.env[name];
  }
});

beforeEach(() => {
  requests = [];
  mockInfo.mockReset();
  answer = () => [200, { id: 'm-1' }];
});

describe('removing a memory', () => {
  it("invalidates it in the person's own bank through the gate, never deletes it, and records who and when", async () => {
    const result = await removeMemory({ id: 'm-1', archive: 'mine', user: PERSON, now: NOW });

    expect(result).toEqual({
      id: 'm-1',
      archive: 'mine',
      state: 'invalidated',
      at: '2026-12-01T10:00:00.000Z',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'PATCH',
      authorization: `Bearer ${KEY}`,
      body: { state: 'invalidated', reason: `removed by ${PERSON.id} from the memory page` },
    });
    expect(requests[0].path).toMatch(/\/banks\/[^/]*65f0c0ffee0123456789abce[^/]*\/memories\/m-1$/);
    expect(mockInfo.mock.calls.join(' ')).toContain(`${PERSON.id} at 2026-12-01T10:00:00.000Z`);
  });

  it('puts the memory back when the person asks, in the same bank', async () => {
    const first = await removeMemory({ id: 'm-1', archive: 'mine', user: PERSON, now: NOW });
    const back = await restoreMemory({ id: 'm-1', archive: 'mine', user: PERSON, now: NOW });

    expect(first.state).toBe('invalidated');
    expect(back.state).toBe('valid');
    expect(requests.map((r) => r.body.state)).toEqual(['invalidated', 'valid']);
    expect(requests[0].path).toBe(requests[1].path);
  });

  it("is a 404 for a memory that is not in the person's bank, whatever id they send", async () => {
    answer = () => [404, { detail: 'not found' }];

    await expect(
      removeMemory({ id: 'someone-elses', archive: 'mine', user: PERSON }),
    ).rejects.toMatchObject({
      status: 404,
      code: 'MEMORY_NOT_FOUND',
    });
  });

  it('never reaches another bank: the bank comes from the session, not from the request', async () => {
    await removeMemory({ id: 'm-1', archive: 'mine', user: PERSON, now: NOW });
    await removeMemory({ id: 'm-1', archive: 'mine', user: ADMIN, now: NOW });

    expect(requests[0].path).not.toBe(requests[1].path);
    expect(requests[0].path).not.toContain('team');
  });

  it('refuses the team archive without the administrator role, and sends nothing', async () => {
    for (const action of [removeMemory, restoreMemory]) {
      await expect(action({ id: 'g-1', archive: 'group', user: PERSON })).rejects.toMatchObject({
        status: 403,
        code: 'MEMORY_REMOVAL_FORBIDDEN',
      });
    }
    expect(requests).toEqual([]);
  });

  it('lets an administrator remove from the team archive, the same way', async () => {
    const result = await removeMemory({ id: 'g-1', archive: 'group', user: ADMIN, now: NOW });

    expect(result.archive).toBe('group');
    expect(requests[0].path).toMatch(/\/banks\/team\/memories\/g-1$/);
    expect(requests[0].body.state).toBe('invalidated');
  });

  it('says a derived memory cannot be removed, when Hindsight refuses to curate it', async () => {
    answer = () => [400, { detail: 'observations are derived' }];

    await expect(
      removeMemory({ id: 'obs-1', archive: 'mine', user: PERSON }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'MEMORY_NOT_REMOVABLE',
    });
  });

  it('is unavailable, not removed, when the bank fails', async () => {
    answer = () => [500, {}];

    await expect(removeMemory({ id: 'm-1', archive: 'mine', user: PERSON })).rejects.toThrow(
      MemoryUnavailableError,
    );
    expect(mockInfo).not.toHaveBeenCalled();
  });

  it.each(['../x', 'a/b', '', 'a b'])('refuses the id %p before anything is sent', async (id) => {
    await expect(removeMemory({ id, archive: 'mine', user: PERSON })).rejects.toBeInstanceOf(
      MemoryRemovalError,
    );
    expect(requests).toEqual([]);
  });
});
