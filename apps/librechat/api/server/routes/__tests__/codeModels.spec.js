const express = require('express');
const request = require('supertest');

/** The accounts' failover is `subscriptionFetch`'s own (packages/api); here it records whom it was built for and passes the call on. */
const mockSubscriptionFetch = jest.fn(
  () =>
    (...args) =>
      global.fetch(...args),
);
jest.mock('@librechat/api', () => ({
  getProviderConfig: () => ({
    getOptions: async () => ({ llmConfig: { apiKey: 'client-key' }, configOptions: {} }),
  }),
  subscriptionFetch: (args) => mockSubscriptionFetch(args),
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: async () => ({}) }));
jest.mock('~/models', () => ({}));

const mockPerson = { _id: 'u1', email: 'ada@example.com', role: 'USER' };
let mockFound = mockPerson;
jest.mock('~/db/models', () => ({
  User: { findOne: () => ({ select: () => ({ lean: async () => mockFound }) }) },
  Machine: { exists: async ({ id }) => (id === 'laptop' ? { _id: 'm' } : null) },
}));

const mockMayPick = jest.fn(async (_user, ref) => !ref.includes('opus'));
jest.mock('~/server/services/tenantModel', () => ({
  mayPick: (...args) => mockMayPick(...args),
  resolveRef: (ref) => {
    const [providerId, modelId] = ref.split('/');
    const plan = providerId === 'plan';
    return {
      ref,
      modelId,
      providerId,
      providerKind: plan ? 'subscription' : 'openai',
      endpoint: plan ? 'anthropic' : 'openAI',
    };
  },
}));

const router = require('../codeModels');

const TOKEN = `vr_${'a'.repeat(64)}`;
let run;
let upstream;
const calls = [];

beforeEach(() => {
  process.env.TENANT_CODE_URL = 'http://code';
  process.env.TENANT_SUBSCRIPTION_PROXY_URL = 'http://proxy';
  process.env.SUBSCRIPTION_PROXY_API_KEY = 'proxy-key';
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
    anthropic: { sonnet: { providerId: 'plan' }, opus: { providerId: 'plan' } },
    openAI: { gpt: { providerId: 'client' } },
  });
  run = { machine: 'laptop', person: 'Ada@example.com', project: 'app', pays: null };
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
    expect(mockSubscriptionFetch).toHaveBeenCalledWith({
      endpoint: 'anthropic',
      user: { id: 'u1', email: 'ada@example.com', role: 'USER' },
    });
    expect(toModel()).toMatchObject([
      { url: 'http://proxy/v1/messages', headers: { 'x-api-key': 'proxy-key' } },
    ]);
    expect(JSON.stringify(toModel())).not.toContain(TOKEN);
  });

  it('spends the project account and only the project provider', async () => {
    run.pays = { provider: 'plan', account: 'team.json' };
    await ask('sonnet');
    expect(mockMayPick).toHaveBeenCalledWith(expect.anything(), 'plan/sonnet#team.json');
    expect(mockSubscriptionFetch.mock.calls[0][0].user.subscriptionAccount).toBe('team.json');
    expect((await ask('gpt', '/models/openai/v1/responses')).status).toBe(403);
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
    expect(parked.token).toBe(TOKEN);
    expect(res.body.error.resets_at).toBe(Math.ceil(parked.resetAt / 1000));

    calls.length = 0;
    upstream = limit({ 'retry-after': '20' });
    expect((await ask('sonnet')).status).toBe(429);
    expect(calls.some((call) => call.url.endsWith('/limit'))).toBe(false);
  });
});
