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

function loadDispatch() {
  jest.resetModules();
  jest.doMock('@librechat/data-schemas', () => ({
    logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
  }));
  return require('../TenantDispatchClient');
}

const json = (status, body, headers = {}) => ({
  ok: status < 400,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => body,
});
const toolResult = (value) => ({ result: { content: [{ text: JSON.stringify(value) }] } });

describe('TenantDispatchClient: every call carries its own user', () => {
  let calls;
  beforeEach(() => {
    process.env = {
      ...originalEnv,
      DISPATCH_API_KEY: 'bearer',
      DISPATCH_HEAD_URL: 'http://dispatch.test/head',
      ASSISTANT_IDENTITY_KEY: KEY,
    };
    calls = [];
    global.fetch = jest.fn(async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ headers: init.headers, body });
      if (body.method === 'initialize') {
        return json(200, { result: {} }, { 'mcp-session-id': 'sess-1' });
      }
      return json(200, toolResult([]));
    });
  });
  afterEach(() => {
    global.fetch = realFetch;
    process.env = originalEnv;
  });

  it("sends A's identity for A and B's for B on the one shared session, aud dispatch", async () => {
    const { listRuns, runOutput } = loadDispatch();
    await listRuns(ada);
    await runOutput(bob, 'LOR-1');
    const tools = calls.filter((c) => c.body.method === 'tools/call');
    expect(tools).toHaveLength(2);
    expect(claimsOf(tools[0].headers['x-assistant-identity'])).toMatchObject({
      uid: 'user-ada',
      email: 'ada@example.com',
      aud: 'dispatch',
    });
    expect(claimsOf(tools[1].headers['x-assistant-identity'])).toMatchObject({
      uid: 'user-bob',
      aud: 'dispatch',
    });
    expect(calls.filter((c) => c.body.method === 'initialize')).toHaveLength(1);
    expect(tools[1].headers['mcp-session-id']).toBe('sess-1');
    expect(calls.every((c) => c.headers['x-assistant-identity'])).toBe(true);
  });

  it('fails closed: no key, or a session with no email, sends nothing', async () => {
    const { listRuns } = loadDispatch();
    await expect(listRuns(undefined)).rejects.toMatchObject({ unidentified: true });
    await expect(listRuns({ id: 'user-x' })).rejects.toMatchObject({ unidentified: true });
    delete process.env.ASSISTANT_IDENTITY_KEY;
    await expect(listRuns(ada)).rejects.toMatchObject({ unidentified: true });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('retries once with a fresh session when the server forgot it, identity on both requests', async () => {
    const { listRuns } = loadDispatch();
    let first = true;
    global.fetch = jest.fn(async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ headers: init.headers, body });
      if (body.method === 'initialize') {
        return json(200, { result: {} }, { 'mcp-session-id': 'sess-x' });
      }
      if (first) {
        first = false;
        return json(404, {});
      }
      return json(200, toolResult([{ identifier: 'LOR-1' }]));
    });
    await expect(listRuns(ada)).resolves.toEqual([{ identifier: 'LOR-1' }]);
    expect(calls.every((c) => c.headers['x-assistant-identity'])).toBe(true);
    expect(calls.filter((c) => c.body.method === 'initialize')).toHaveLength(2);
  });

  it("asks a profile's handoff surface as the person with the dispatch bearer, naming the machine (LOR-946)", async () => {
    const { machineHandoff } = loadDispatch();
    const seen = [];
    global.fetch = jest.fn(async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push({ url, headers: init.headers, body });
      if (body.method === 'initialize') {
        return json(200, { result: {} }, { 'mcp-session-id': 'sess-9' });
      }
      return json(200, toolResult({ granted: true, deadline: '2026-11-22T12:00:00Z' }));
    });
    await expect(
      machineHandoff(ada, {
        profile: 'work-reg',
        machine: 'ada-laptop',
        name: 'request_handoff',
        args: { reason: 'Sign in', page: 'https://example.com/login' },
      }),
    ).resolves.toEqual({ granted: true, deadline: '2026-11-22T12:00:00Z' });
    const tool = seen.find((c) => c.body.method === 'tools/call');
    expect(tool.url).toBe('http://dispatch.test/handoff/work-reg');
    expect(tool.headers.authorization).toBe('Bearer bearer');
    expect(tool.headers['x-assistant-machine']).toBe('ada-laptop');
    expect(tool.headers['mcp-session-id']).toBe('sess-9');
    expect(claimsOf(tool.headers['x-assistant-identity'])).toMatchObject({
      uid: 'user-ada',
      email: 'ada@example.com',
      aud: 'dispatch',
    });
    expect(tool.body.params).toEqual({
      name: 'request_handoff',
      arguments: { reason: 'Sign in', page: 'https://example.com/login' },
    });
    expect(seen.find((c) => c.body.method === 'initialize').url).toBe('http://dispatch.test/head');
  });

  it("passes a tool error of the handoff surface on as one in words, and never sends the machine header to the head's own surface", async () => {
    const { machineHandoff, listRuns } = loadDispatch();
    global.fetch = jest.fn(async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, headers: init.headers, body });
      if (body.method === 'initialize') {
        return json(200, { result: {} }, { 'mcp-session-id': 'sess-2' });
      }
      return body.params?.name === 'request_handoff'
        ? json(200, { result: { isError: true, content: [{ text: 'reason is required' }] } })
        : json(200, toolResult([]));
    });
    await expect(
      machineHandoff(ada, {
        profile: 'work-reg',
        machine: 'ada-laptop',
        name: 'request_handoff',
        args: {},
      }),
    ).rejects.toMatchObject({ toolError: true, message: 'reason is required' });
    await listRuns(ada);
    const lists = calls.filter((c) => c.body.params?.name === 'head_list_runs');
    expect(lists).toHaveLength(1);
    expect(lists[0].headers['x-assistant-machine']).toBeUndefined();
  });
});

describe('TenantEscalationClient: every call carries its own user', () => {
  let sent;
  beforeEach(() => {
    process.env = {
      ...originalEnv,
      BROWSER_GATE_KEY: 'gate-key',
      BROWSER_GATE_URL: 'http://esc.test/browser-gate',
      ASSISTANT_IDENTITY_KEY: KEY,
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
    const { resolveGate, gateLink } = require('../TenantEscalationClient');
    await resolveGate(ada, {
      identifier: 'LOR-1',
      gateId: 'g1',
      optionIndex: 0,
      idempotencyKey: 'k',
    });
    await gateLink(bob, { identifier: 'LOR-2', gateId: 'g2' });
    expect(sent[0].url).toBe('http://esc.test/head/gate');
    expect(sent[0].headers['x-browser-gate-key']).toBe('gate-key');
    expect(claimsOf(sent[0].headers['x-assistant-identity'])).toMatchObject({
      uid: 'user-ada',
      aud: 'escalation',
    });
    expect(sent[1].url).toBe('http://esc.test/head/gate/link');
    expect(claimsOf(sent[1].headers['x-assistant-identity'])).toMatchObject({
      uid: 'user-bob',
      aud: 'escalation',
    });
  });

  it('fails closed and sends nothing for an unsignable user', async () => {
    const { resolveGate } = require('../TenantEscalationClient');
    await expect(resolveGate(null, { identifier: 'a', gateId: 'b' })).rejects.toMatchObject({
      unidentified: true,
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
