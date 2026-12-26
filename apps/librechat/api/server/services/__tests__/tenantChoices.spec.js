const { fetchChoices, fetchJobModel, keepRoute, settingsConfigured } = require('../tenantChoices');
const { IDENTITY_ENV } = require('../../../test/identity');

const KEY = 'k'.repeat(40);
const SAM = { id: 'u1', email: 'sam@example.com' };
const GROUPS = [{ id: 'openai', providerId: 'openai', models: [] }];

describe('fetchChoices', () => {
  let spy;
  beforeEach(() => {
    process.env.TENANT_SETTINGS_URL = 'http://127.0.0.1:8340/';
    process.env.TENANT_SETTINGS_API_KEY = 'settings-key';
    Object.assign(process.env, IDENTITY_ENV);
    spy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ groups: GROUPS })));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.TENANT_SETTINGS_URL;
    delete process.env.TENANT_SETTINGS_API_KEY;
    delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
  });

  it("asks for the signed-in person's own choices, signed, and returns the groups", async () => {
    expect(await fetchChoices(SAM)).toEqual(GROUPS);
    const [url, init] = spy.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8340/v1/accounts/choices');
    expect(init.headers.authorization).toBe('Bearer settings-key');
    const claims = JSON.parse(
      Buffer.from(init.headers['x-vera-identity'].split('.')[1], 'base64url').toString(),
    );
    expect(claims).toMatchObject({ uid: 'u1', email: 'sam@example.com', aud: 'settings' });
  });

  it('asks what a job runs on, naming the turn and never a person', async () => {
    const answer = { job: 'secondRead', ref: null, reason: 'no_capable_model' };
    spy.mockResolvedValueOnce(new Response(JSON.stringify(answer)));
    const turn = { chat: 'claude/opus', account: null, exclude: ['claude/opus', null, 'a/b c'] };
    expect(await fetchJobModel(SAM, 'secondRead', turn)).toEqual(answer);
    expect(spy.mock.calls[0][0]).toBe(
      'http://127.0.0.1:8340/v1/accounts/model?job=secondRead&chat=claude%2Fopus&not=claude%2Fopus&not=a%2Fb+c',
    );
    spy.mockResolvedValueOnce(new Response(JSON.stringify({ job: 'writing', ref: 'a/b' })));
    expect(await fetchJobModel(SAM, 'secondRead')).toBeNull();
  });

  it('is configured with an address and a key, whether or not it answers', async () => {
    spy.mockRejectedValue(new Error('down'));
    expect(settingsConfigured()).toBe(true);
    process.env.TENANT_SETTINGS_API_KEY = '';
    expect(settingsConfigured()).toBe(false);
  });

  it('keeps the accounts that came with a model where the model client looks for them', () => {
    const user = { id: 'u1' };
    const route = { service: 'codex', accounts: [{ id: 'a.json', prefix: 'first' }, {}] };
    keepRoute(user, { modelId: 'gpt-5' }, route, undefined);
    expect(user.subscriptionRoutes).toEqual({
      'codex/gpt-5': { at: expect.any(Number), account: null, prefixes: ['first'] },
    });
    const none = { id: 'u2' };
    keepRoute(none, { modelId: 'gpt-5' }, { service: 'codex', accounts: [] });
    keepRoute(none, { modelId: 'gpt-5' }, undefined);
    expect(none).not.toHaveProperty('subscriptionRoutes');
  });

  it('asks every time: nothing is cached', async () => {
    await fetchChoices(SAM);
    await fetchChoices(SAM);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('fails closed: null on a missing address, key or identity, an error status, a failure or a non-list', async () => {
    spy.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    expect(await fetchChoices(SAM)).toBeNull();
    spy.mockResolvedValueOnce(new Response(JSON.stringify({ groups: 'x' })));
    expect(await fetchChoices(SAM)).toBeNull();
    spy.mockRejectedValueOnce(new Error('timeout'));
    expect(await fetchChoices(SAM)).toBeNull();
    expect(await fetchChoices(null)).toBeNull();
    for (const name of ['TENANT_SETTINGS_URL', 'TENANT_SETTINGS_API_KEY', 'VERA_IDENTITY_SIGNING_KEY_FILE',
      'VERA_TENANT_ID']) {
      const before = process.env[name];
      process.env[name] = '';
      spy.mockClear();
      expect(await fetchChoices(SAM)).toBeNull();
      expect(spy).not.toHaveBeenCalled();
      process.env[name] = before;
    }
  });
});
