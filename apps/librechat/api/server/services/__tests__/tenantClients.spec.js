const { IDENTITY_ENV } = require('../../../test/identity');
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const KEY = 'k'.repeat(64);
const ada = { id: 'user-ada', email: 'ada@example.com' };
const bob = { id: 'user-bob', email: 'bob@example.com' };

/** The identity claims a header carries: `v1.<claims>.<mac>`. */
const claimsOf = (value) => JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());

const originalEnv = { ...process.env };
const realFetch = global.fetch;

const json = (status, body, headers = {}) => ({
  ok: status < 400,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => body,
});

describe('TenantEscalationClient: every call carries its own user', () => {
  let sent;
  beforeEach(() => {
    process.env = {
      ...originalEnv,
      BROWSER_GATE_KEY: 'gate-key',
      BROWSER_GATE_URL: 'http://esc.test/browser-gate',
      ...IDENTITY_ENV,
    };
    sent = [];
    global.fetch = jest.fn(async (url, init) => {
      sent.push({ url, headers: init.headers });
      return json(200, { ok: true });
    });
    jest.resetModules();
    jest.doMock('@librechat/data-schemas', () => ({
      logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
    }));
  });
  afterEach(() => {
    global.fetch = realFetch;
    process.env = originalEnv;
  });

  it('signs aud escalation per user next to the key', async () => {
    const { answerAsk, cancelSecret } = require('../TenantEscalationClient');
    await answerAsk(ada, { gateId: 'g1', optionIndex: 0, idempotencyKey: 'k' });
    await cancelSecret(bob, { gateId: 'g2' });
    expect(sent[0].url).toBe('http://esc.test/head/ask/gate');
    expect(sent[0].headers['x-browser-gate-key']).toBe('gate-key');
    expect(claimsOf(sent[0].headers['x-vera-identity'])).toMatchObject({
      uid: 'user-ada',
      aud: 'escalation',
    });
    expect(sent[1].url).toBe('http://esc.test/head/ask/secret/cancel');
    expect(claimsOf(sent[1].headers['x-vera-identity'])).toMatchObject({
      uid: 'user-bob',
      aud: 'escalation',
    });
  });

  it("asks the service to take control as the person and for a machine's handoff as the machine's person, and reads the answer as the tool's own", async () => {
    const { requestHandoff, machineHandoff } = require('../TenantEscalationClient');
    global.fetch = jest.fn(async (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return json(200, { ok: true, granted: true, deadline: '2026-11-22T12:00:00Z' });
    });
    await expect(
      requestHandoff(ada, {
        profile: 'work-reg',
        conversationId: undefined,
        page: 'https://a.test/',
      }),
    ).resolves.toEqual({ granted: true, deadline: '2026-11-22T12:00:00Z' });
    await expect(
      machineHandoff(bob, {
        profile: 'work-reg',
        machine: 'bob-laptop',
        name: 'request_handoff',
        args: { reason: 'Sign in' },
      }),
    ).resolves.toEqual({ granted: true, deadline: '2026-11-22T12:00:00Z' });
    expect(sent[0].url).toBe('http://esc.test/head/handoff/request');
    expect(sent[0].body).toEqual({ profile: 'work-reg', page: 'https://a.test/' });
    expect(sent[0].headers['x-browser-gate-key']).toBe('gate-key');
    expect(claimsOf(sent[0].headers['x-vera-identity'])).toMatchObject({
      uid: 'user-ada',
      aud: 'escalation',
    });
    expect(sent[1].url).toBe('http://esc.test/head/handoff/machine');
    expect(sent[1].body).toEqual({
      profile: 'work-reg',
      machine: 'bob-laptop',
      name: 'request_handoff',
      args: { reason: 'Sign in' },
    });
    expect(claimsOf(sent[1].headers['x-vera-identity'])).toMatchObject({
      uid: 'user-bob',
      aud: 'escalation',
    });
  });

  it('passes a refusal in words on as one, and a service that did not answer as a plain failure', async () => {
    const { machineHandoff, requestHandoff } = require('../TenantEscalationClient');
    global.fetch = jest.fn(async () =>
      json(409, { ok: false, code: 'refused', reason: 'reason is required' }),
    );
    await expect(
      machineHandoff(ada, {
        profile: 'work-reg',
        machine: 'ada-laptop',
        name: 'request_handoff',
        args: {},
      }),
    ).rejects.toMatchObject({ toolError: true, message: 'reason is required' });
    global.fetch = jest.fn(async () => json(502, { ok: false, code: 'broker' }));
    await expect(requestHandoff(ada, { profile: 'work-reg' })).rejects.not.toHaveProperty(
      'toolError',
    );
  });

  it('fails closed and sends nothing for an unsignable user', async () => {
    const { answerAsk } = require('../TenantEscalationClient');
    await expect(answerAsk(null, { gateId: 'b' })).rejects.toMatchObject({
      unidentified: true,
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
