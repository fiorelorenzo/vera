const http = require('node:http');
const express = require('express');
const request = require('supertest');
const WebSocket = require('ws');

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
  runInTenant: (_tenantId, work) => work(),
}));

const ADA_KEY = `vm_${'a'.repeat(64)}`;
const BOB_KEY = `vm_${'b'.repeat(64)}`;
const NOBROWSER_KEY = `vm_${'c'.repeat(64)}`;
const REVOKED_KEY = `vm_${'d'.repeat(64)}`;
const ada = { id: 'user-ada', email: 'ada@example.com' };
const bob = { id: 'user-bob', email: 'bob@example.com' };
const eve = { id: 'user-eve', email: 'eve@example.com' };
const KEYS = {
  [ADA_KEY]: { machine: { id: 'ada-laptop' }, user: ada },
  [BOB_KEY]: { machine: { id: 'bob-laptop' }, user: bob },
  [NOBROWSER_KEY]: { machine: { id: 'eve-laptop' }, user: eve },
};
const mockMachines = { removed: new Set() };

jest.mock('~/server/services/machines', () => ({
  authenticateKey: jest.fn(async (key) => mockKeys()[key] ?? null),
  machineExists: jest.fn(async (machine) => !mockMachines.removed.has(machine.id)),
  hiddenSection: () => null,
}));
const mockKeys = () => KEYS;
jest.mock('~/server/services/tenantAccess', () => ({
  can: (user, capability) => capability === 'browser.use' && user.id !== 'user-eve',
}));
jest.mock('~/server/middleware/limiters/machinePairLimiters', () => {
  const pass = (_req, _res, next) => next();
  return {
    pairAddressLimiter: pass,
    pairTicketLimiter: pass,
    pollAddressLimiter: pass,
    pollTokenLimiter: pass,
  };
});

const machinesRemote = require('../machinesRemote');
const { IDENTITY_ENV } = require('../../../test/identity');

const GATE_KEY = 'gate-key-0001';
const ENV = { ...process.env };

/** The claims of a signed identity header, without checking it (the signing is `tenantIdentity`'s own spec). */
const claimsOf = (value) =>
  JSON.parse(Buffer.from(String(value).split('.')[1], 'base64url').toString());

/** What each person sees of the live service: the profiles their identity may reach. */
const PROFILES = {
  'user-ada': [
    { name: 'work', handoffProfile: 'work-reg', running: true, handoff: false },
    { name: 'idle', handoffProfile: null, running: false, handoff: false },
  ],
  'user-bob': [{ name: 'bobs', handoffProfile: 'bobs-reg', running: true, handoff: true }],
};

let live;
let broker;
let head;
let brokerSeen;
let brokerWss;
let upgradeHeaders;

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

beforeAll(async () => {
  live = http.createServer((req, res) => {
    const identity = claimsOf(req.headers['x-vera-identity'] ?? 'v1.e30.x');
    if (req.headers['x-browser-gate-key'] !== GATE_KEY || identity.aud !== 'browser-live') {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': connected\n\n');
    res.write(
      `event: state\ndata: ${JSON.stringify({ profiles: PROFILES[identity.uid] ?? [] })}\n\n`,
    );
  });
  brokerSeen = [];
  upgradeHeaders = [];
  broker = http.createServer((req, res) => {
    brokerSeen.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.url === '/made') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ profiles: [{ name: 'work-reg', port: 1, purpose: 'Daily work' }] }));
      return;
    }
    if (req.url.startsWith('/raw/work-reg/json/list')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify([
          {
            id: 'ABC123',
            title: 'Example',
            url: 'https://example.com/page',
            webSocketDebuggerUrl: 'ws://127.0.0.1:8322/raw/work-reg/devtools/page/ABC123',
            devtoolsFrontendUrl:
              '/devtools/inspector.html?ws=127.0.0.1:8322/raw/work-reg/devtools/page/ABC123',
          },
        ]),
      );
      return;
    }
    if (req.url === '/raw/work-reg/json/close/ABC123') {
      // Chrome answers a close with plain text labelled as JSON.
      res.writeHead(200, { 'content-type': 'application/json; charset=UTF-8' });
      res.end('Target is closing');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
  });
  brokerWss = new WebSocket.Server({ noServer: true });
  broker.on('upgrade', (req, socket, headBuffer) => {
    upgradeHeaders.push({ url: req.url, headers: req.headers });
    brokerWss.handleUpgrade(req, socket, headBuffer, (ws) => {
      ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
    });
  });
  const livePort = await listen(live);
  const brokerPort = await listen(broker);
  process.env.TENANT_BROWSER_LIVE_URL = `http://127.0.0.1:${livePort}`;
  process.env.TENANT_BROWSER_BROKER_URL = `http://127.0.0.1:${brokerPort}`;
  process.env.BROWSER_GATE_KEY = GATE_KEY;
  Object.assign(process.env, IDENTITY_ENV);
  process.env.DOMAIN_CLIENT = 'https://head.example.com';
  const app = express();
  app.use('/api/machines/remote', machinesRemote);
  head = http.createServer(app);
  machinesRemote.attachBrowserUpgrade(head);
  await listen(head);
});

afterAll(async () => {
  process.env = ENV;
  brokerWss.close();
  for (const server of [live, broker, head]) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

beforeEach(() => {
  brokerSeen.length = 0;
  upgradeHeaders.length = 0;
  mockMachines.removed.clear();
  machinesRemote.options.recheckMs = 30_000;
});

const BASE = '/api/machines/remote/browser';
const get = (path, key) => {
  const call = request(head).get(`${BASE}${path}`);
  return key ? call.set('Authorization', `Bearer ${key}`) : call;
};
const headPort = () => head.address().port;
const openSocket = (path, key) =>
  new WebSocket(`ws://127.0.0.1:${headPort()}${BASE}${path}`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
  });
const outcome = (ws) =>
  new Promise((resolve) => {
    ws.on('open', () => resolve({ open: true }));
    ws.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode }));
    ws.on('error', () => {});
  });

describe('GET /api/machines/remote/browser', () => {
  it('is refused without a key and with a revoked one', async () => {
    const none = await get('');
    expect(none.status).toBe(401);
    expect(none.body.code).toBe('MACHINE_KEY_REQUIRED');
    const revoked = await get('', REVOKED_KEY);
    expect(revoked.status).toBe(401);
    expect(revoked.body.code).toBe('MACHINE_KEY_INVALID');
  });

  it('refuses a person without browser.use', async () => {
    const res = await get('', NOBROWSER_KEY);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('BROWSER_NOT_GRANTED');
  });

  it("lists only the machine's person's profiles, by the host's name, with purpose and state", async () => {
    const res = await get('', ADA_KEY);
    expect(res.status).toBe(200);
    expect(res.body.profiles).toEqual([
      { name: 'work-reg', purpose: 'Daily work', state: 'running' },
      { name: 'idle', purpose: '', state: 'off' },
    ]);
    const other = await get('', BOB_KEY);
    expect(other.body.profiles).toEqual([{ name: 'bobs-reg', purpose: '', state: 'handoff' }]);
  });
});

describe('the DevTools endpoints of a profile', () => {
  it('are 404 for paths off the list, before the key is looked at', async () => {
    for (const path of [
      '/work-reg/json/protocol',
      '/work-reg/',
      '/work-reg/json/../x',
      '/work-reg/foo',
    ]) {
      expect((await get(path)).status).toBe(404);
    }
    expect(brokerSeen).toHaveLength(0);
  });

  it('refuses no key, a revoked key and a person without browser.use', async () => {
    expect((await get('/work-reg/json/list')).status).toBe(401);
    expect((await get('/work-reg/json/list', REVOKED_KEY)).status).toBe(401);
    expect((await get('/work-reg/json/list', NOBROWSER_KEY)).status).toBe(403);
    expect(brokerSeen).toHaveLength(0);
  });

  it("never reaches another person's profile, nor one that does not exist", async () => {
    expect((await get('/bobs-reg/json/list', ADA_KEY)).status).toBe(404);
    expect((await get('/work-reg/json/list', BOB_KEY)).status).toBe(404);
    expect((await get('/nothing/json/list', ADA_KEY)).status).toBe(404);
    expect(brokerSeen).toHaveLength(0);
  });

  it('proxies a JSON call with the service key, the identity and the machine, and rewrites the addresses', async () => {
    const res = await get('/work-reg/json/list?x=1', ADA_KEY);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: 'ABC123',
        title: 'Example',
        url: 'https://example.com/page',
        webSocketDebuggerUrl:
          'wss://head.example.com/api/machines/remote/browser/work-reg/devtools/page/ABC123',
        devtoolsFrontendUrl:
          'https://head.example.com/api/machines/remote/browser/work-reg/devtools/inspector.html?wss=head.example.com/api/machines/remote/browser/work-reg/devtools/page/ABC123',
      },
    ]);
    const call = brokerSeen.find((c) => c.url.startsWith('/raw/'));
    expect(call.url).toBe('/raw/work-reg/json/list?x=1');
    expect(call.headers['x-browser-gate-key']).toBe(GATE_KEY);
    expect(call.headers['x-vera-machine']).toBe('ada-laptop');
    expect(claimsOf(call.headers['x-vera-identity'])).toMatchObject({
      uid: 'user-ada',
      aud: 'browser-broker',
    });
    expect(JSON.stringify(call.headers)).not.toContain(ADA_KEY);
  });

  it('passes a plain-text answer labelled as JSON through, as Chrome gives one to a close', async () => {
    // Read as text: supertest would parse the JSON label and fail on Chrome's plain words.
    const res = await get('/work-reg/json/close/ABC123', ADA_KEY)
      .buffer(true)
      .parse((answer, done) => {
        let text = '';
        answer.on('data', (chunk) => (text += chunk));
        answer.on('end', () => done(null, text));
      });
    expect(res.status).toBe(200);
    expect(res.body).toBe('Target is closing');
  });
});

describe('the WebSocket doors', () => {
  it('are refused without a key, for another person and for a person without browser.use', async () => {
    expect(await outcome(openSocket('/work-reg/devtools/page/ABC123'))).toEqual({ status: 401 });
    expect(await outcome(openSocket('/work-reg/devtools/page/ABC123', REVOKED_KEY))).toEqual({
      status: 401,
    });
    expect(await outcome(openSocket('/work-reg/devtools/page/ABC123', BOB_KEY))).toEqual({
      status: 404,
    });
    expect(await outcome(openSocket('/work-reg/devtools/page/ABC123', NOBROWSER_KEY))).toEqual({
      status: 403,
    });
    expect(upgradeHeaders).toHaveLength(0);
  });

  it('pipe frames both ways through the broker, with its headers and without the key', async () => {
    const ws = openSocket('/work-reg/devtools/page/ABC123', ADA_KEY);
    const echoed = await new Promise((resolve, reject) => {
      ws.on('open', () => ws.send(Buffer.alloc(300_000, 7)));
      ws.on('message', (data) => resolve(data));
      ws.on('error', reject);
    });
    expect(echoed.length).toBe(300_000);
    expect(upgradeHeaders[0].url).toBe('/raw/work-reg/devtools/page/ABC123');
    expect(upgradeHeaders[0].headers['x-vera-machine']).toBe('ada-laptop');
    expect(upgradeHeaders[0].headers['x-browser-gate-key']).toBe(GATE_KEY);
    expect(upgradeHeaders[0].headers.authorization).toBeUndefined();
    ws.close();
  });

  it('end when the machine is removed', async () => {
    machinesRemote.options.recheckMs = 20;
    const ws = openSocket('/work-reg/devtools/browser/B1', ADA_KEY);
    await new Promise((resolve) => ws.on('open', resolve));
    const closed = new Promise((resolve) => ws.on('close', resolve));
    mockMachines.removed.add('ada-laptop');
    await closed;
  });
});
