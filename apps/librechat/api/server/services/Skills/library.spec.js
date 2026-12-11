const KEY = 'k'.repeat(64);
const USER = { id: '65f0c0ffee0123456789abcd', email: 'ada@example.com', name: 'Ada' };
const OTHER = { id: '65f0c0ffee0123456789abce', email: 'bo@example.com', name: 'Bo' };

const { createLibraryClient, LibraryError } = require('./library');

const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

function setup({ env = {}, answers = [] } = {}) {
  const calls = [];
  const queue = [...answers];
  const fetchImpl = jest.fn(async (url, init) => {
    calls.push({ url, init });
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return typeof next === 'function' ? next(url, init) : next;
  });
  let at = 1_000;
  const clock = { tick: (ms) => (at += ms) };
  const client = createLibraryClient({
    fetchImpl,
    now: () => at,
    env: {
      TENANT_SKILLS_URL: 'http://127.0.0.1:8330/',
      SKILLS_API_KEY: 'bearer-key',
      DEPLOYMENT_SKILLS_PEOPLE_DIR: '/people',
      TENANT_VOICE_AGENTS: JSON.stringify({ agent_a: 'chat', agent_b: 'work', agent_c: 'chat' }),
      ...env,
    },
  });
  return { client, calls, fetchImpl, clock };
}

describe('the head’s client of the skills service’s library (LOR-920)', () => {
  beforeEach(() => {
    process.env.TENANT_ACCESS = JSON.stringify({ owner: 'ada@example.com' });
    process.env.ASSISTANT_IDENTITY_KEY = KEY;
  });
  afterEach(() => {
    delete process.env.TENANT_ACCESS;
    delete process.env.ASSISTANT_IDENTITY_KEY;
  });

  it('is enabled only with the tenant layer, the service’s address and key, and the people directory', () => {
    expect(setup().client.enabled()).toBe(true);
    expect(setup({ env: { TENANT_SKILLS_URL: '' } }).client.enabled()).toBe(false);
    expect(setup({ env: { SKILLS_API_KEY: ' ' } }).client.enabled()).toBe(false);
    expect(setup({ env: { DEPLOYMENT_SKILLS_PEOPLE_DIR: '' } }).client.enabled()).toBe(false);
    delete process.env.TENANT_ACCESS;
    expect(setup().client.enabled()).toBe(false);
  });

  it('names the tenant’s voices once each, from the agent map the render writes', () => {
    expect(setup().client.voices().sort()).toEqual(['chat', 'work']);
    expect(setup({ env: { TENANT_VOICE_AGENTS: 'not json' } }).client.voices()).toEqual([]);
    expect(setup({ env: { TENANT_VOICE_AGENTS: '' } }).client.voices()).toEqual([]);
  });

  it('calls the library with the bearer and the person’s signed identity for the skills audience', async () => {
    const { client, calls } = setup({ answers: [reply(200, { ok: true, action: 'create' })] });
    const payload = {
      description: 'Use when X.',
      body: 'Body',
      audience: { voices: ['chat'], agents: false },
    };
    await expect(client.write(USER, 'my-skill', payload)).resolves.toEqual({
      ok: true,
      action: 'create',
    });

    const [{ url, init }] = calls;
    expect(url).toBe('http://127.0.0.1:8330/v1/library/skills/my-skill');
    expect(init.method).toBe('PUT');
    expect(init.headers.authorization).toBe('Bearer bearer-key');
    expect(init.headers['content-type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual(payload);
    const [, claims] = init.headers['x-assistant-identity'].split('.');
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      uid: USER.id,
      email: 'ada@example.com',
      aud: 'skills',
    });
  });

  it('reads, lists and removes through the same routes, and reads an unknown name as null', async () => {
    const { client, calls } = setup({
      answers: [
        reply(200, { name: 'a', body: 'b' }),
        reply(404, { ok: false, code: 'not_found', message: 'no such skill' }),
        reply(200, { skills: [], databaseCopy: { complete: false } }),
        reply(200, { ok: true }),
      ],
    });
    expect(await client.get(USER, 'a')).toEqual({ name: 'a', body: 'b' });
    expect(await client.get(USER, 'gone')).toBeNull();
    await client.list(USER);
    await client.remove(USER, 'a');
    expect(
      calls.map(({ url, init }) => `${init.method} ${url.replace('http://127.0.0.1:8330', '')}`),
    ).toEqual([
      'GET /v1/library/skills/a',
      'GET /v1/library/skills/gone',
      'GET /v1/library/skills',
      'DELETE /v1/library/skills/a',
    ]);
    expect(calls[0].init.body).toBeUndefined();
  });

  it('refuses to send a call it cannot sign, and reports an unreachable or unreadable service', async () => {
    const unsigned = setup({ answers: [reply(200, {})] });
    await expect(unsigned.client.get({ id: USER.id }, 'a')).rejects.toMatchObject({
      status: 401,
      code: 'unidentified',
    });
    expect(unsigned.fetchImpl).not.toHaveBeenCalled();

    const down = setup({ answers: [() => Promise.reject(new Error('ECONNREFUSED'))] });
    await expect(down.client.list(USER)).rejects.toMatchObject({
      status: 502,
      code: 'unreachable',
    });

    const garbled = setup({ answers: [reply(200, '<html>')] });
    await expect(garbled.client.list(USER)).rejects.toMatchObject({
      status: 502,
      code: 'bad_gateway',
    });
  });

  it('carries the service’s refusal and its problems, and never turns its 401 into the person’s', async () => {
    const refused = setup({
      answers: [
        reply(400, {
          ok: false,
          code: 'refused',
          message: 'the skill was refused',
          problems: [{ message: 'too short' }],
        }),
      ],
    });
    const error = await refused.client.write(USER, 'a', {}).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryError);
    expect(error).toMatchObject({
      status: 400,
      code: 'refused',
      problems: [{ message: 'too short' }],
    });

    const bearer = setup({
      answers: [reply(401, { ok: false, code: 'unauthorized', message: 'no' })],
    });
    await expect(bearer.client.list(USER)).rejects.toMatchObject({ status: 502 });
  });

  describe('whether a person’s database skills are copied (databaseCopy.complete)', () => {
    it('is true on the service’s word, remembered for good and kept per person', async () => {
      const { client, fetchImpl, clock } = setup({
        answers: [reply(200, { skills: [], databaseCopy: { complete: true } })],
      });
      expect(await client.copyComplete(USER)).toBe(true);
      clock.tick(3_600_000);
      expect(await client.copyComplete(USER)).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      // another person is asked for themselves
      expect(await client.copyComplete(OTHER)).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('is false until the service says so, asked again only after a while, and false while the service is down', async () => {
      const { client, fetchImpl, clock } = setup({
        answers: [
          reply(200, { skills: [], databaseCopy: { complete: false } }),
          () => Promise.reject(new Error('down')),
          reply(200, { skills: [], databaseCopy: { complete: true } }),
        ],
      });
      expect(await client.copyComplete(USER)).toBe(false);
      expect(await client.copyComplete(USER)).toBe(false);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      clock.tick(11_000);
      expect(await client.copyComplete(USER)).toBe(false); // the service is down: the database skills stay readable
      clock.tick(11_000);
      expect(await client.copyComplete(USER)).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    });

    it('is false, without a call, when the library is not enabled or the person has no usable key', async () => {
      const off = setup({ env: { TENANT_SKILLS_URL: '' } });
      expect(await off.client.copyComplete(USER)).toBe(false);
      const { client, fetchImpl } = setup({ answers: [reply(200, {})] });
      expect(await client.copyComplete({ id: 'not a key!', email: 'x@example.com' })).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('learns it from a list the page asked for', async () => {
      const { client, fetchImpl } = setup({
        answers: [reply(200, { skills: [], databaseCopy: { complete: true } })],
      });
      await client.list(USER);
      expect(await client.copyComplete(USER)).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });
});
