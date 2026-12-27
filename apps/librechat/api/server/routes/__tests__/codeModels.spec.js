const express = require('express');
const request = require('supertest');

/** The accounts' failover is `subscriptionFetch`'s own (packages/api); here it records whom it was built for and passes the call on. */
const mockSubscriptionFetch = jest.fn(
  () =>
    (...args) =>
      global.fetch(...args),
);
const mockRoutes = jest.fn(async () => []);
jest.mock('@librechat/api', () => ({
  accountPrefixes: (who) => mockRoutes(who),
  getBalanceConfig: () => mockBalance,
  getTransactionsConfig: () => ({ enabled: true }),
  ledgerTags: () => ({}),
  ownKeyFor: async () => mockOwnKey,
  /* The provider of the `gpt` model is the one a key of the person's own answered for, when they have one. */
  ownKeyRecordOf: () => (mockOwnKey ? ['client'] : []),
  getProviderConfig: () => ({
    getOptions: async () => ({ llmConfig: { apiKey: 'client-key' }, configOptions: {} }),
  }),
  subscriptionFetch: (args) => mockSubscriptionFetch(args),
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: async () => ({}) }));
let mockBalance = { enabled: false };
const mockSpend = jest.fn(async () => {});
let mockCredits = 100;
let mockOwnKey;
jest.mock('~/models', () => ({
  spendStructuredTokens: (...args) => mockSpend(...args),
  findBalanceByUser: async () => ({ tokenCredits: mockCredits }),
}));
let mockHidden = null;
jest.mock('~/server/services/machines', () => ({ hiddenSection: () => mockHidden }));

const mockPerson = { _id: 'u1', email: 'ada@example.com', role: 'USER' };
let mockFound = mockPerson;
let mockDoors = {};
jest.mock('~/db/models', () => ({
  User: { findOne: () => ({ select: () => ({ lean: async () => mockFound }) }) },
  Machine: {
    findOne: ({ id }) => ({
      select: () => ({ lean: async () => (id === 'laptop' ? { doors: mockDoors } : null) }),
    }),
  },
}));

const mockMayPick = jest.fn(async (_user, ref) => !ref.includes('opus'));
jest.mock('~/server/services/tenantModel', () => ({
  mayPick: (...args) => mockMayPick(...args),
  speaksAnthropic: jest.requireActual('~/server/services/tenantModel').speaksAnthropic,
  /** The shapes the render gives: a Claude or ChatGPT plan is a custom endpoint named by its provider's id. */
  resolveRef: (ref) => {
    const [providerId, modelId] = ref.split('/');
    const service = { 'claude-plan': 'claude', 'chatgpt-plan': 'codex' }[providerId];
    return {
      ref,
      modelId,
      providerId,
      service,
      providerKind: service ? 'subscription' : 'openai',
      endpoint: service ? providerId : 'openAI',
    };
  },
}));

const router = require('../codeModels');
const { logger } = require('@librechat/data-schemas');
const mockLog = jest.spyOn(logger, 'info');

const TOKEN = `vr_${'a'.repeat(64)}`;
let run;
let upstream;
const calls = [];

beforeEach(() => {
  process.env.TENANT_CODE_URL = 'http://code';
  process.env.TENANT_SUBSCRIPTION_PROXY_URL = 'http://proxy';
  process.env.SUBSCRIPTION_PROXY_API_KEY = 'proxy-key';
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
    'claude-plan': { sonnet: { providerId: 'claude-plan' }, opus: { providerId: 'claude-plan' } },
    'chatgpt-plan': { codex: { providerId: 'chatgpt-plan' } },
    openAI: { gpt: { providerId: 'client' } },
  });
  run = { key: 'lin:c', machine: 'laptop', person: 'Ada@example.com', project: 'app', pays: null };
  mockBalance = { enabled: false };
  mockCredits = 100;
  mockOwnKey = undefined;
  mockHidden = null;
  mockDoors = {};
  router.options.recheckMs = 5000;
  upstream = () =>
    new Response('data: hello\n\n', { headers: { 'content-type': 'text/event-stream' } });
  mockFound = mockPerson;
  calls.length = 0;
  jest.clearAllMocks();
  global.fetch = jest.fn(async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (url === 'http://code/run-token') {
      return run ? Response.json(run) : Response.json({}, { status: 401 });
    }
    return url.startsWith('http://code/') ? Response.json({}) : upstream();
  });
});

const app = express().use('/models', router);
const ask = (model, path = '/models/anthropic/v1/messages', token = TOKEN) =>
  request(app).post(path).set('x-api-key', token).send({ model, stream: true });
const toModel = () => calls.filter((call) => !call.url.startsWith('http://code/'));

describe('the models of a Vera Code run', () => {
  it('streams a plan model through the proxy on the person, never passing the run token on', async () => {
    const res = await ask('sonnet');
    expect([res.status, res.text]).toEqual([200, 'data: hello\n\n']);
    expect(mockSubscriptionFetch.mock.calls[0][0]).toMatchObject({
      endpoint: 'claude-plan',
      user: { id: 'u1', email: 'ada@example.com', role: 'USER' },
    });
    expect(mockSubscriptionFetch.mock.calls[0][0].routes).toBeUndefined();
    expect((await ask('codex', '/models/openai/v1/responses')).status).toBe(200);
    expect((await ask('codex')).status).toBe(403);
    expect((await ask('sonnet', '/models/openai/v1/responses')).status).toBe(403);
    expect(toModel()).toMatchObject([
      { url: 'http://proxy/v1/messages', headers: { 'x-api-key': 'proxy-key' } },
      { url: 'http://proxy/v1/responses', headers: { authorization: 'Bearer proxy-key' } },
    ]);
    expect(JSON.stringify(toModel())).not.toContain(TOKEN);
  });

  it('spends the project account, that one alone, and only the project provider', async () => {
    run.pays = { provider: 'claude-plan', account: 'team.json' };
    await ask('sonnet');
    expect(mockMayPick).toHaveBeenCalledWith(expect.anything(), 'claude-plan/sonnet#team.json');
    const { user, routes } = mockSubscriptionFetch.mock.calls[0][0];
    expect(user.subscriptionAccount).toBe('team.json');
    await routes({ account: 'team.json' });
    expect(mockRoutes).toHaveBeenCalledWith({ account: 'team.json', only: true });
    expect((await ask('gpt', '/models/openai/v1/responses')).status).toBe(403);
  });

  it('writes what a streamed answer used in the ledger', async () => {
    const events = [
      {
        type: 'message_start',
        message: { usage: { input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 1 } },
      },
      { type: 'message_delta', usage: { output_tokens: 42 } },
    ];
    upstream = () =>
      new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    await ask('sonnet');
    expect(mockSpend).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'u1', model: 'sonnet', context: 'code' }),
      { promptTokens: { input: 7, write: 0, read: 3 }, completionTokens: 42 },
    );
  });

  it('passes on only what omp sends, with no tool or stored content of the provider', async () => {
    await request(app)
      .post('/models/openai/v1/responses')
      .set('x-api-key', TOKEN)
      .send({
        model: 'gpt',
        input: 'hi',
        previous_response_id: 'resp_1',
        mcp_servers: [{}],
        tools: [{ type: 'function', name: 'read' }, { type: 'mcp' }, { type: 'web_search' }],
      });
    expect(toModel()[0].body).toEqual({
      model: 'gpt',
      input: 'hi',
      store: false,
      tools: [{ type: 'function', name: 'read' }],
    });
    const stored = await request(app)
      .post('/models/openai/v1/responses')
      .set('x-api-key', TOKEN)
      .send({ model: 'gpt', input: [{ content: [{ type: 'input_file', file_id: 'f' }] }] });
    expect(stored.body.code).toBe('STORED_CONTENT_NOT_ALLOWED');
  });

  it('looks for stored content in content blocks, never in the arguments of a tool call', async () => {
    const send = (messages) =>
      request(app)
        .post('/models/anthropic/v1/messages')
        .set('x-api-key', TOKEN)
        .send({ model: 'sonnet', messages });
    const call = { type: 'tool_use', id: 't', name: 'drive_read', input: { file_id: 'abc' } };
    expect((await send([{ role: 'assistant', content: [call] }])).status).toBe(200);
    const file = { type: 'document', source: { type: 'file', file_id: 'file_1' } };
    const nested = { type: 'tool_result', tool_use_id: 't', content: [file] };
    for (const content of [[file], [nested]]) {
      expect((await send([{ role: 'user', content }])).body.code).toBe(
        'STORED_CONTENT_NOT_ALLOWED',
      );
    }
  });

  it('counts a stream cut before the provider said what it used', async () => {
    const delta = { type: 'response.output_text.delta', delta: 'x'.repeat(400) };
    upstream = () =>
      new Response(`data: ${JSON.stringify(delta)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    await ask('codex', '/models/openai/v1/responses');
    const [, { promptTokens, completionTokens }] = mockSpend.mock.calls[0];
    expect(completionTokens).toBe(100);
    expect(promptTokens.input).toBeGreaterThan(0);
  });

  it('holds nothing for a client that left while its grants were asked, and logs its fields', async () => {
    const server = app.listen(0);
    const http = require('node:http');
    let release;
    mockMayPick.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(true))),
    );
    const call = http.request(
      `http://127.0.0.1:${server.address().port}/models/anthropic/v1/messages`,
      {
        method: 'POST',
        headers: { 'x-api-key': TOKEN, 'content-type': 'application/json' },
      },
    );
    call.on('error', () => {});
    call.end(JSON.stringify({ model: 'sonnet' }));
    while (!release) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const closed = new Promise((resolve) => server.once('connection', resolve));
    call.destroy();
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 50))]);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(toModel()).toEqual([]);
    expect(mockLog).toHaveBeenCalledWith(
      expect.stringMatching(
        /run=lin:c person=ada@example.com project=app model="claude-plan\/sonnet" .*outcome=cut/,
      ),
    );
    server.close();
  });

  it('stops no call the person’s own key pays at the allowance, and keeps the provider’s words about it here', async () => {
    mockBalance = { enabled: true };
    mockCredits = 0;
    mockOwnKey = 'sk-own-123';
    upstream = () =>
      Response.json({ error: { message: 'Incorrect API key sk-own-123' } }, { status: 401 });
    const res = await ask('gpt', '/models/openai/v1/responses');
    expect([res.status, res.body]).toEqual([401, { code: 'OWN_KEY_REFUSED' }]);
    expect(toModel()).toHaveLength(1);
  });

  it('refuses a person whose allowance is spent or who no longer sees the machines', async () => {
    mockBalance = { enabled: true };
    mockCredits = 0;
    expect((await ask('sonnet')).body.code).toBe('ALLOWANCE_SPENT');
    mockHidden = 'connections';
    expect((await ask('sonnet')).body.code).toBe('SECTION_NOT_GRANTED');
    mockHidden = null;
    mockDoors = { models: false };
    expect((await ask('sonnet')).body).toEqual({ code: 'NOT_RECEIVED', needs: 'models' });
    expect(toModel()).toEqual([]);
  });

  it('holds a run to a few open calls, and cuts a stream whose claim ended', async () => {
    router.options.recheckMs = 20;
    upstream = () =>
      new Response(
        new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('data: a\n\n')) }),
        {
          headers: { 'content-type': 'text/event-stream' },
        },
      );
    const server = app.listen(0);
    const url = `http://127.0.0.1:${server.address().port}/models/anthropic/v1/messages`;
    const real = require('node:http');
    const start = () =>
      new Promise((resolve) => {
        const req = real.request(
          url,
          { method: 'POST', headers: { 'x-api-key': TOKEN, 'content-type': 'application/json' } },
          (res) => {
            const closed = new Promise((end) => res.on('close', end));
            res.resume();
            resolve({ status: res.statusCode, closed });
          },
        );
        req.end(JSON.stringify({ model: 'sonnet' }));
      });
    const held = await Promise.all(Array.from({ length: 8 }, start));
    expect(held.map((call) => call.status)).toEqual(Array(8).fill(200));
    expect((await start()).status).toBe(429);
    run = null;
    await Promise.all(held.map((call) => call.closed));
    server.close();
  });

  it('calls an API-key provider with the installation key', async () => {
    const res = await ask('gpt', '/models/openai/v1/responses');
    expect(res.status).toBe(200);
    expect(toModel()).toMatchObject([
      {
        url: 'https://api.openai.com/v1/responses',
        headers: { authorization: 'Bearer client-key' },
      },
    ]);
  });

  it('refuses a token that is of no run, a model the person was not given, and a run no longer allowed', async () => {
    expect((await ask('opus')).body.code).toBe('MODEL_NOT_ALLOWED');
    expect((await ask('sonnet', undefined, 'sk-real-looking')).status).toBe(401);
    run.machine = 'gone';
    expect((await ask('sonnet')).body.code).toBe('MACHINE_NOT_ALLOWED');
    run.machine = 'laptop';
    mockFound = { ...mockPerson, accessEndedAt: new Date() };
    expect((await ask('sonnet')).body.code).toBe('PERSON_NOT_ALLOWED');
    run = null;
    expect((await ask('sonnet')).status).toBe(401);
    expect(toModel()).toEqual([]);
  });

  it('answers a limit with its reset and parks the run, but leaves a short one to the client', async () => {
    const limit = (headers) => () => new Response('{}', { status: 429, headers });
    upstream = limit({ 'retry-after': '3600' });
    const res = await ask('sonnet');
    expect([res.status, res.headers['retry-after']]).toEqual([429, '3600']);
    const parked = calls.find((call) => call.url === 'http://code/run-token/limit').body;
    expect(parked).toMatchObject({ token: TOKEN, model: 'sonnet' });
    expect(res.body.error.resets_at).toBe(Math.ceil(parked.resetAt / 1000));

    calls.length = 0;
    upstream = limit({ 'retry-after': '20' });
    expect((await ask('sonnet')).status).toBe(429);
    expect(calls.some((call) => call.url.endsWith('/limit'))).toBe(false);
    upstream = limit({});
    expect((await ask('sonnet')).headers['retry-after']).toBe('60');
    expect(calls.some((call) => call.url.endsWith('/limit'))).toBe(false);
  });
});
