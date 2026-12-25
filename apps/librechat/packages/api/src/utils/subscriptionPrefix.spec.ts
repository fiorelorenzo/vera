import { createHmac } from 'node:crypto';
import {
  accountPrefixes,
  subscriptionFetch,
  subscriptionKindOf,
  SUBSCRIPTION_AWAY_CODE,
  SUBSCRIPTION_NO_MODEL_CODE,
  SUBSCRIPTION_UNAVAILABLE_CODE,
  subscriptionRefusalCode,
  SUBSCRIPTION_ACCOUNT_MESSAGE,
} from './subscriptionPrefix';
import type { SubscriptionRoutes } from './subscriptionPrefix';

const KEY = '0123456789abcdef0123456789abcdef';
const PREFIX = 'addc35e7efcbf02b66ad6e2d7';
const SECOND = 'a0123456789abcdef01234567';
const URL = 'http://127.0.0.1:8331/v1/messages';

const MAP = {
  anthropic: {
    'claude-opus-4-8': { providerId: 'claude', providerKind: 'subscription', service: 'claude' },
    'claude-sonnet-4-6': { providerId: 'gateway', providerKind: 'anthropic' },
  },
  chatgpt: {
    'gpt-5-codex': { providerId: 'chatgpt', providerKind: 'subscription', service: 'codex' },
  },
  openAI: { 'gpt-5': { providerId: 'openai', providerKind: 'openai' } },
};

const saved = {
  providers: process.env.TENANT_MODEL_PROVIDERS,
  key: process.env.VERA_IDENTITY_KEY,
  settingsUrl: process.env.TENANT_SETTINGS_URL,
  settingsKey: process.env.TENANT_SETTINGS_API_KEY,
};

const sentBody = (fetchMock: jest.Mock, call = 0) =>
  JSON.parse(fetchMock.mock.calls[call][1].body as string) as Record<string, unknown>;

beforeEach(() => {
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify(MAP);
  process.env.VERA_IDENTITY_KEY = KEY;
});

afterEach(() => {
  for (const [name, value] of [
    ['TENANT_MODEL_PROVIDERS', saved.providers],
    ['VERA_IDENTITY_KEY', saved.key],
    ['TENANT_SETTINGS_URL', saved.settingsUrl],
    ['TENANT_SETTINGS_API_KEY', saved.settingsKey],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

describe('subscriptionKindOf', () => {
  it('reads the kind of the model on the endpoint, per call', () => {
    expect(subscriptionKindOf('anthropic', 'claude-opus-4-8')).toBe('subscription');
    expect(subscriptionKindOf('anthropic', 'claude-sonnet-4-6')).toBe('other');
    expect(subscriptionKindOf('anthropic', 'claude-unlisted')).toBe('other');
    expect(subscriptionKindOf('chatgpt', 'gpt-5-codex')).toBe('subscription');
    expect(subscriptionKindOf('chatgpt', 'anything-the-proxy-lists')).toBe('subscription');
    expect(subscriptionKindOf('openAI', 'gpt-5')).toBe('none');
    expect(subscriptionKindOf('absent', 'gpt-5')).toBe('none');
    expect(subscriptionKindOf('__proto__', 'x')).toBe('none');
  });

  it('treats an absent, empty or invalid map as no subscription endpoint', () => {
    delete process.env.TENANT_MODEL_PROVIDERS;
    expect(subscriptionKindOf('chatgpt', 'gpt-5-codex')).toBe('none');
    process.env.TENANT_MODEL_PROVIDERS = '';
    expect(subscriptionKindOf('chatgpt', 'gpt-5-codex')).toBe('none');
    process.env.TENANT_MODEL_PROVIDERS = '{not json';
    expect(subscriptionKindOf('chatgpt', 'gpt-5-codex')).toBe('none');
    process.env.TENANT_MODEL_PROVIDERS = '[1]';
    expect(subscriptionKindOf('chatgpt', 'gpt-5-codex')).toBe('none');
  });
});

describe('subscriptionFetch', () => {
  const user = { id: 'user-1', email: 'ada@example.com' };
  const make = (
    baseFetch: jest.Mock,
    endpoint = 'anthropic',
    who: object | null = user,
    routes: SubscriptionRoutes = async () => [PREFIX],
  ) => subscriptionFetch({ endpoint, user: who, baseFetch, routes })!;
  const ok = () =>
    jest.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{"ok":true}'));
  const refusalText = async (response: Response) => {
    const body = (await response.json()) as {
      message: string;
      error: { message: string; type: string };
    };
    expect(body.message).toBe(SUBSCRIPTION_ACCOUNT_MESSAGE);
    expect(body.error.message).toBe(SUBSCRIPTION_ACCOUNT_MESSAGE);
    return body;
  };

  it('is undefined for an endpoint with no subscription model', () => {
    expect(subscriptionFetch({ endpoint: 'openAI', user })).toBeUndefined();
    expect(subscriptionFetch({ endpoint: 'absent', user })).toBeUndefined();
    expect(subscriptionFetch({ endpoint: undefined, user })).toBeUndefined();
  });

  it('puts the prefix of the session user in front of the model and changes nothing else', async () => {
    const base = ok();
    const request = {
      model: 'claude-opus-4-8',
      max_tokens: 64,
      stream: true,
      thinking: { type: 'enabled', budget_tokens: 32 },
      system: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }],
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    };
    const response = await make(base)(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '999', 'x-api-key': 'k' },
      body: JSON.stringify(request),
    });

    expect(response.status).toBe(200);
    expect(sentBody(base)).toEqual({ ...request, model: `${PREFIX}/claude-opus-4-8` });
    const headers = new Headers((base.mock.calls[0][1] as RequestInit).headers);
    expect(headers.get('content-length')).toBeNull();
    expect(headers.get('x-api-key')).toBe('k');
    expect(base.mock.calls[0][0]).toBe(URL);
  });

  it('prefixes a Uint8Array body and every call, with the user of the client', async () => {
    const base = ok();
    const call = make(base, 'chatgpt');
    const encode = (model: string) => new TextEncoder().encode(JSON.stringify({ model }));
    await call(URL, { method: 'POST', body: encode('gpt-5-codex') });
    await call(URL, { method: 'POST', body: encode('gpt-5-codex') });
    expect(sentBody(base, 0).model).toBe(`${PREFIX}/gpt-5-codex`);
    expect(sentBody(base, 1).model).toBe(`${PREFIX}/gpt-5-codex`);
  });

  it('never prefixes with a value a request carries', async () => {
    const base = ok();
    await make(base)(URL, {
      method: 'POST',
      headers: { 'x-vera-prefix': 'uforged' },
      body: JSON.stringify({ model: 'claude-opus-4-8', prefix: 'uforged', user: 'user-2' }),
    });
    expect(sentBody(base).model).toBe(`${PREFIX}/claude-opus-4-8`);
  });

  it('leaves a model of another kind on the same endpoint name untouched', async () => {
    const base = ok();
    const init = {
      method: 'POST',
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 8 }),
    };
    await make(base)(URL, init);
    expect(base.mock.calls[0][1]).toBe(init);
  });

  it('passes a call with no body through (a model list spends no account)', async () => {
    const base = ok();
    await make(base, 'chatgpt')('http://127.0.0.1:8331/v1/models');
    expect(base).toHaveBeenCalledWith('http://127.0.0.1:8331/v1/models', undefined);
  });

  it('refuses, and sends nothing, with no session user or a user the head cannot sign', async () => {
    const body = JSON.stringify({ model: 'claude-opus-4-8' });
    for (const who of [
      null,
      {},
      { id: 'a b', email: 'ada@example.com' },
      { id: 'x'.repeat(65), email: 'ada@example.com' },
      { id: 'user-1' },
      { id: 'user-1', email: 'not an email' },
      // a guest is signed for no service, so it has no account to spend
      { id: 'user-1', email: 'ada@example.com', role: 'GUEST' },
    ]) {
      const base = ok();
      const routes = jest.fn(async () => [PREFIX]);
      const response = await make(base, 'anthropic', who, routes)(URL, { method: 'POST', body });
      expect(response.status).toBe(400);
      await refusalText(response);
      expect(base).not.toHaveBeenCalled();
      expect(routes).not.toHaveBeenCalled();
    }
  });

  it('refuses, and sends nothing, when the accounts of the person cannot be told or there is none', async () => {
    const body = JSON.stringify({ model: 'claude-opus-4-8' });
    const none: Array<SubscriptionRoutes> = [async () => null, async () => []];
    for (const routes of none) {
      const base = ok();
      const response = await make(base, 'anthropic', user, routes)(URL, { method: 'POST', body });
      expect(response.status).toBe(400);
      await refusalText(response);
      expect(base).not.toHaveBeenCalled();
    }
  });

  it('takes the accounts asked with the model for the first call only, and only for that account', async () => {
    const base = ok();
    const routes = jest.fn(async () => [SECOND]);
    const who = {
      ...user,
      subscriptionRoutes: {
        'claude/claude-opus-4-8': { at: Date.now(), account: null, prefixes: [PREFIX] },
      },
    };
    const send = make(base, 'anthropic', who, routes);
    const body = JSON.stringify({ model: 'claude-opus-4-8' });
    await send(URL, { method: 'POST', body });
    await send(URL, { method: 'POST', body });
    expect(sentBody(base, 0).model).toBe(`${PREFIX}/claude-opus-4-8`);
    expect(sentBody(base, 1).model).toBe(`${SECOND}/claude-opus-4-8`);
    expect(routes).toHaveBeenCalledTimes(1);

    for (const kept of [
      { at: Date.now() - 60_000, account: null, prefixes: [PREFIX] },
      { at: Date.now(), account: 'other.json', prefixes: [PREFIX] },
      { at: Date.now(), account: null, prefixes: ['not a prefix'] },
    ]) {
      const fresh = ok();
      await make(
        fresh,
        'anthropic',
        { ...user, subscriptionRoutes: { 'claude/claude-opus-4-8': kept } },
        routes,
      )(URL, { method: 'POST', body });
      expect(sentBody(fresh).model).toBe(`${SECOND}/claude-opus-4-8`);
    }
  });

  it.each([
    ['no_model', SUBSCRIPTION_NO_MODEL_CODE],
    ['account_unavailable', SUBSCRIPTION_UNAVAILABLE_CODE],
    ['proxy_unreachable', SUBSCRIPTION_AWAY_CODE],
  ])('refuses in the words of the reason %s the head found for the voice', async (reason, code) => {
    const base = ok();
    const who = { ...user, subscriptionRefusal: reason };
    const response = await make(base, 'anthropic', who, async () => [])(URL, {
      method: 'POST',
      body: JSON.stringify({ model: 'claude-opus-4-8' }),
    });
    const body = (await response.json()) as { message: string; error: { code: string } };
    expect(body.error.code).toBe(code);
    expect(subscriptionRefusalCode({ message: body.message })).toBe(code);
    expect(base).not.toHaveBeenCalled();
  });

  describe('while a service restarts', () => {
    const body = JSON.stringify({ model: 'claude-opus-4-8' });
    const away = () =>
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
      });

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('waits for the Settings service and then sends the call', async () => {
      let asked = 0;
      const base = ok();
      const answer = make(base, 'anthropic', user, async () => {
        asked += 1;
        if (asked < 10) {
          throw away();
        }
        return [PREFIX];
      })(URL, { method: 'POST', body });
      await jest.advanceTimersByTimeAsync(20_000);
      expect((await answer).status).toBe(200);
      expect(asked).toBe(10);
      expect(base).toHaveBeenCalledTimes(1);
    });

    it('waits for the proxy when no connection was made, on every address, and never repeats a request that may have been read', async () => {
      const both = Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new AggregateError([away().cause, away().cause]), {
          code: 'ECONNREFUSED',
        }),
      });
      const base = ok().mockRejectedValueOnce(away()).mockRejectedValueOnce(both);
      const answer = make(base)(URL, { method: 'POST', body });
      await jest.advanceTimersByTimeAsync(5000);
      expect((await answer).status).toBe(200);
      expect(base).toHaveBeenCalledTimes(3);

      const cut = Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
      });
      const once = ok().mockRejectedValue(cut);
      await expect(make(once)(URL, { method: 'POST', body })).rejects.toBe(cut);
      expect(once).toHaveBeenCalledTimes(1);
    });

    it('says what is not answering, not that the person has no account, when it does not come back', async () => {
      const base = ok();
      const answer = make(base, 'anthropic', user, async () => {
        throw away();
      })(URL, { method: 'POST', body });
      await jest.advanceTimersByTimeAsync(100_000);
      const response = await answer;
      expect(response.status).toBe(400);
      const said = (await response.json()) as { error: { code: string; message: string } };
      expect(said.error.code).toBe(SUBSCRIPTION_AWAY_CODE);
      expect(subscriptionRefusalCode(said)).toBe(SUBSCRIPTION_AWAY_CODE);
      expect(base).not.toHaveBeenCalled();
    });

    it('stops waiting at once when the answer is stopped', async () => {
      const stop = new AbortController();
      const answer = make(ok(), 'anthropic', user, async () => {
        throw away();
      })(URL, { method: 'POST', body, signal: stop.signal });
      const ended = answer.catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(2000);
      stop.abort(new Error('stopped'));
      expect(await ended).toEqual(new Error('stopped'));
    });
  });

  it('asks for the accounts of the session user and the service of the model, never of the request', async () => {
    const base = ok();
    const routes = jest.fn(async () => [PREFIX]);
    await make(
      base,
      'chatgpt',
      user,
      routes,
    )(URL, {
      method: 'POST',
      headers: { 'x-vera-prefix': 'uforged', 'x-user': 'user-2' },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        user: 'user-2',
        prefix: 'uforged',
        service: 'claude',
      }),
    });
    expect(routes).toHaveBeenCalledWith({
      service: 'codex',
      uid: 'user-1',
      email: 'ada@example.com',
      model: 'gpt-5-codex',
    });
    expect(sentBody(base).model).toBe(`${PREFIX}/gpt-5-codex`);
  });

  it('passes the account the session user picked, only in the credential-name shape', async () => {
    const asked = async (subscriptionAccount: unknown) => {
      const routes = jest.fn(async () => [PREFIX]);
      await make(
        ok(),
        'chatgpt',
        { ...user, subscriptionAccount },
        routes,
      )(URL, { method: 'POST', body: JSON.stringify({ model: 'gpt-5-codex' }) });
      return (routes.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    };
    expect(await asked('codex-ada@example.com.json')).toMatchObject({
      account: 'codex-ada@example.com.json',
      model: 'gpt-5-codex',
    });
    for (const bad of ['a/b', 'a b', '', 7, null, 'x'.repeat(201)]) {
      expect(await asked(bad)).not.toHaveProperty('account');
    }
  });

  it('tries the next account of the person when one is at its limit or signed out, and only then', async () => {
    const routes = async () => [PREFIX, SECOND];
    for (const failure of [
      () => new Response(`{"error":"limit for ${PREFIX}/claude-opus-4-8"}`, { status: 429 }),
      () => new Response('{"error":"unauthorized"}', { status: 401 }),
      () => new Response(`auth_unavailable: model=${PREFIX}/claude-opus-4-8`, { status: 503 }),
    ]) {
      const base = jest
        .fn()
        .mockImplementationOnce(async () => failure())
        .mockImplementation(async () => new Response('{"ok":true}'));
      const response = await make(
        base,
        'anthropic',
        user,
        routes,
      )(URL, {
        method: 'POST',
        body: JSON.stringify({ model: 'claude-opus-4-8' }),
      });
      expect(response.status).toBe(200);
      expect(base).toHaveBeenCalledTimes(2);
      expect(sentBody(base, 0).model).toBe(`${PREFIX}/claude-opus-4-8`);
      expect(sentBody(base, 1).model).toBe(`${SECOND}/claude-opus-4-8`);
    }

    // Any other error is the answer: the next account would fail the same way.
    const bad = jest.fn(async () => new Response('{"error":"invalid request"}', { status: 400 }));
    const answered = await make(
      bad,
      'anthropic',
      user,
      routes,
    )(URL, {
      method: 'POST',
      body: JSON.stringify({ model: 'claude-opus-4-8' }),
    });
    expect(answered.status).toBe(400);
    expect(bad).toHaveBeenCalledTimes(1);

    // Every account at its limit: the last answer, without a prefix in it.
    const full = jest.fn(
      async () => new Response(`limit ${SECOND}/claude-opus-4-8`, { status: 429 }),
    );
    const exhausted = await make(
      full,
      'anthropic',
      user,
      routes,
    )(URL, {
      method: 'POST',
      body: JSON.stringify({ model: 'claude-opus-4-8' }),
    });
    expect(full).toHaveBeenCalledTimes(2);
    expect(exhausted.status).toBe(429);
    expect(await exhausted.text()).toBe('limit claude-opus-4-8');
  });

  it('refuses a body it cannot read on an endpoint that only serves subscriptions, never sending it unprefixed', async () => {
    const base = ok();
    const call = make(base, 'chatgpt');
    for (const body of ['not json', '[1]', '{"messages":[]}', new Blob(['x'])]) {
      const response = await call(URL, { method: 'POST', body: body as BodyInit });
      expect(response.status).toBe(400);
      await refusalText(response);
    }
    expect(base).not.toHaveBeenCalled();
  });

  it('answers the proxy\'s "no account" errors with the one text, in both shapes, without the prefix', async () => {
    const body = JSON.stringify({ model: 'claude-opus-4-8' });
    const unknown = jest.fn(
      async () =>
        new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: `unknown provider for model ${PREFIX}/claude-opus-4-8`,
            },
          }),
          { status: 404 },
        ),
    );
    const response = await make(unknown)(URL, { method: 'POST', body });
    expect(response.status).toBe(400);
    const text = JSON.stringify(await refusalText(response));
    expect(text).not.toContain(PREFIX);

    const unavailable = jest.fn(
      async () =>
        new Response(
          `{"error":{"message":"auth_unavailable: no auth available (providers=claude, model=${PREFIX}/claude-opus-4-8; ...)"}}`,
          { status: 503 },
        ),
    );
    const second = await make(unavailable, 'chatgpt')(URL, {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-5-codex' }),
    });
    expect(second.status).toBe(400);
    expect(JSON.stringify(await refusalText(second))).not.toContain(PREFIX);
  });

  it('scrubs the prefix from any other error and keeps its status, and passes successes through', async () => {
    const failing = jest.fn(
      async () =>
        new Response(`{"error":{"message":"upstream said no to ${PREFIX}/claude-opus-4-8"}}`, {
          status: 429,
          headers: { 'retry-after': '3', 'content-length': '999' },
        }),
    );
    const response = await make(failing)(URL, {
      method: 'POST',
      body: JSON.stringify({ model: 'claude-opus-4-8' }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('3');
    expect(await response.text()).toBe(
      '{"error":{"message":"upstream said no to claude-opus-4-8"}}',
    );

    const success = new Response('data: x');
    const passthrough = jest.fn(async () => success);
    expect(
      await make(passthrough)(URL, {
        method: 'POST',
        body: JSON.stringify({ model: 'claude-opus-4-8' }),
      }),
    ).toBe(success);
  });

  it('does not touch the errors of a model of another kind', async () => {
    const failing = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('unknown provider for model x', { status: 404 }),
    );
    const response = await make(failing)(URL, {
      method: 'POST',
      body: JSON.stringify({ model: 'claude-sonnet-4-6' }),
    });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('unknown provider for model x');
  });
});

describe('accountPrefixes', () => {
  const who = {
    service: 'claude',
    uid: 'user-1',
    email: 'Ada@Example.com',
    model: 'claude-opus-5',
  };
  const answer = (value: unknown, status = 200) =>
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(value), { status }));

  beforeEach(() => {
    process.env.TENANT_SETTINGS_URL = 'http://127.0.0.1:8340/';
    process.env.TENANT_SETTINGS_API_KEY = 'settings-key';
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('asks the Settings service for the session user, signed, and reads the prefixes in order', async () => {
    const spy = answer({
      service: 'claude',
      accounts: [
        { id: 'a.json', prefix: PREFIX },
        { id: 'b.json', prefix: 'not a prefix' },
        { id: 'c.json', prefix: SECOND },
        { id: 'd.json', prefix: PREFIX },
        { id: 'e.json' },
      ],
    });
    expect(await accountPrefixes(who)).toEqual([PREFIX, SECOND]);

    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8340/v1/accounts/route?service=claude&model=claude-opus-5');
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer settings-key');
    /** The identity is the host's own format: `v1.<claims>.<HMAC>` under the identity key, audience `settings`. */
    const [version, claims, signature] = headers['x-vera-identity'].split('.');
    expect(version).toBe('v1');
    expect(signature).toBe(createHmac('sha256', KEY).update(`v1.${claims}`).digest('base64url'));
    const decoded = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    expect(decoded).toMatchObject({ uid: 'user-1', email: 'ada@example.com', aud: 'settings' });
    expect((decoded.exp as number) - (decoded.iat as number)).toBe(60);
  });

  it('carries the picked account in the query, encoded, and nothing else', async () => {
    const spy = answer({ accounts: [{ prefix: PREFIX }] });
    await accountPrefixes({ ...who, model: 'openai/gpt 5', account: 'a@b.json' });
    expect((spy.mock.calls[0] as [string])[0]).toBe(
      'http://127.0.0.1:8340/v1/accounts/route?service=claude&model=openai%2Fgpt%205&account=a%40b.json',
    );
  });

  it('cannot be asked without the address, the key or the identity key, and throws while the service is away', async () => {
    const spy = answer({ accounts: [{ prefix: PREFIX }] });
    for (const [name, value] of [
      ['TENANT_SETTINGS_URL', ''],
      ['TENANT_SETTINGS_API_KEY', ''],
      ['VERA_IDENTITY_KEY', 'short'],
    ] as const) {
      const before = process.env[name];
      process.env[name] = value;
      expect(await accountPrefixes(who)).toBeNull();
      process.env[name] = before;
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockResolvedValue(new Response('{}', { status: 403 }));
    expect(await accountPrefixes(who)).toBeNull();
    spy.mockResolvedValue(new Response('{}', { status: 503 }));
    await expect(accountPrefixes(who)).rejects.toThrow('503');
    spy.mockResolvedValue(new Response(JSON.stringify({ accounts: 'x' })));
    expect(await accountPrefixes(who)).toBeNull();
  });
});
