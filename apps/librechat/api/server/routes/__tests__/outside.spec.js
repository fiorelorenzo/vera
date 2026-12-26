/**
 * The sign-in of apps outside Vera (docs/develop/outside-doors.md), end to end over real HTTP: the head's routes as `index.js` mounts them,
 * the real authorization server, an in-memory database, the head's own JWT session and roles. Only the fetch of an app's published
 * description is replaced (`outside.fetch.spec.js` covers the real one), and each case names the rule it proves.
 */
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const passport = require('passport');
const cookieParser = require('cookie-parser');
const { MongoMemoryServer } = require('mongodb-memory-server');

/** Address → what is published there: a description, or a status to answer with. */
const mockDocuments = new Map();
const mockFetched = [];
const mockFetchOptions = [];
jest.mock('~/server/services/outside/guardedFetch', () => ({
  createGuardedFetch: (options) => {
    mockFetchOptions.push(options);
    return async (url) => {
      mockFetched.push(String(url));
      const body = mockDocuments.get(String(url));
      if (typeof body === 'number') {
        return new Response(null, { status: body, headers: { location: String(url) } });
      }
      return body
        ? new Response(JSON.stringify(body), { status: 200 })
        : new Response('', { status: 404 });
    };
  },
}));
/** Says when the authorization server's library is loaded. */
const mockLoaded = [];
jest.mock('oidc-provider', () => {
  mockLoaded.push('oidc-provider');
  return jest.requireActual('oidc-provider');
});
jest.mock('@modelcontextprotocol/server', () => {
  mockLoaded.push('@modelcontextprotocol/server');
  return jest.requireActual('@modelcontextprotocol/server');
});

const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata';
const CLAUDE_WEB = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const AGENDA = 'https://agenda-rapida.example/oauth/client.json';
const CUSTOM = 'https://custom.example/client.json';

const describeClient = (id, name, redirects, extra = {}) =>
  mockDocuments.set(id, {
    client_id: id,
    client_name: name,
    redirect_uris: redirects,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...extra,
  });
describeClient(CLAUDE_CODE, 'Claude Code', ['http://localhost/callback'], {
  application_type: 'native',
});
describeClient(CLAUDE_WEB, 'Claude', ['https://claude.ai/api/mcp/auth_callback']);
describeClient(AGENDA, 'Claude\u202E Desktop', ['https://agenda-rapida.example/back']);
describeClient(CUSTOM, 'Custom', ['com.example.app:/callback', 'https://custom.example/back'], {
  application_type: 'native',
});

const LOCAL = 'http://localhost:53999/callback';
/** The installation's address over https, served here behind the loopback one as behind a proxy. */
const PUBLIC = 'https://vera.example.test';
const DAY = 24 * 60 * 60 * 1000;

let mongo;
let server;
let origin;
let models;
let users;

const person = (email, role = 'USER') =>
  models.User.create({ email, name: email.split('@')[0], role, provider: 'local' });
const bearerOf = (user) => jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET);

function tenant({ staff = ['ada@example.com', 'bea@example.com'], maxDays = 30 } = {}) {
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['*'] },
    roles: [{ name: 'staff', members: staff, grants: ['outside.connect'] }],
    serverOwners: { 'mail-of-ada': 'ada@example.com' },
  });
  process.env.TENANT_OUTSIDE = JSON.stringify({
    maxDays,
    functions: { memory: 'read', personalConnectors: 'read' },
    connectors: [{ name: 'calendar', title: 'Calendar', max: 'write' }],
    voices: [{ id: 'nora', name: 'Nora', max: 'closed' }],
  });
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  models = require('~/db/models');

  const app = express();
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.use(require('~/server/routes/outside'));
  app.use(express.json());
  /* As `index.js` mounts it: it drops a body's keys that hold a dot. */
  app.use((req, _res, next) => {
    Object.defineProperty(req, 'query', {
      ...Object.getOwnPropertyDescriptor(req, 'query'),
      value: req.query,
      writable: true,
    });
    next();
  });
  const { createRequestSanitizer } = require('@librechat/api');
  app.use(createRequestSanitizer(require('express-mongo-sanitize')));
  app.use(express.urlencoded({ extended: false }));
  app.use(passport.initialize());
  passport.use(require('~/strategies/jwtStrategy')());
  app.use(require('~/server/middleware/guestSession').guestGate);
  app.use('/oauth/interaction', require('~/server/routes/outsideConsent'));

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  process.env.DOMAIN_SERVER = origin;
}, 120_000);

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

/** Each case calls from its own address, as far as the limits on authorizing and tokens go. */
let caller = 0;

beforeEach(async () => {
  caller += 1;
  tenant();
  /* Through the driver: the audit log refuses every delete through its model. */
  const collections = await mongoose.connection.db.collections();
  await Promise.all(
    collections
      /* The keys stay, as they do on an installation: the server already built holds them. */
      .filter((collection) => collection.collectionName !== 'tenantoutsidekeys')
      .map((collection) => collection.deleteMany({})),
  );
  users = { ada: await person('ada@example.com'), bob: await person('bob@example.com') };
});

/** A browser: cookies kept per name and path, redirects followed by hand. */
function browser() {
  let jar = [];
  return async (path, options = {}) => {
    const asked = new URL(path, origin);
    const url = new URL(`${asked.pathname}${asked.search}`, origin);
    const cookie = jar
      .filter((each) => url.pathname.startsWith(each.path))
      .map((each) => each.pair)
      .join('; ');
    const response = await fetch(url, {
      redirect: 'manual',
      ...options,
      headers: {
        ...(cookie ? { cookie } : {}),
        'x-forwarded-for': `203.0.113.${caller}`,
        ...options.headers,
      },
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split('; ');
      const at = attributes.find((a) => a.toLowerCase().startsWith('path='));
      const kept = { pair, name: pair.slice(0, pair.indexOf('=')), path: at ? at.slice(5) : '/' };
      jar = jar.filter((each) => each.name !== kept.name || each.path !== kept.path);
      jar.push(kept);
    }
    return response;
  };
}

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

/** An app's authorization request, from a browser; answers where the head sent it. */
async function ask(
  visit,
  { client = CLAUDE_CODE, redirect = LOCAL, params = {}, challenge = pkce() } = {},
) {
  const query = new URLSearchParams({
    client_id: client,
    redirect_uri: redirect,
    response_type: 'code',
    code_challenge: challenge.challenge,
    code_challenge_method: 'S256',
    resource: `${process.env.DOMAIN_SERVER}/mcp`,
    scope: 'mcp offline_access',
    prompt: 'consent',
    state: 'st',
    ...params,
  });
  for (const [key, value] of [...query]) {
    if (value === '') {
      query.delete(key);
    }
  }
  const response = await visit(`/oauth/auth?${query}`);
  return { response, location: response.headers.get('location'), challenge, client, redirect };
}

const details = (visit, request, user) =>
  visit(`${request.location}/details`, {
    headers: user ? { authorization: `Bearer ${bearerOf(user)}` } : {},
  });

/** Answers as the screen does: with the person and the app's name it showed. */
const decide = async (visit, request, user, body, headers = {}) => {
  const screen = await details(visit, request, user);
  const shown = screen.ok ? await screen.json() : undefined;
  return visit(`${request.location}/decision`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearerOf(user)}`,
      'content-type': 'application/json',
      origin: process.env.DOMAIN_SERVER,
      ...headers,
    },
    body: JSON.stringify({
      person: String(user._id),
      app: shown?.app.name,
      days: 1,
      confirmed: true,
      ...body,
    }),
  });
};

const token = (body) =>
  fetch(`${origin}/oauth/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-forwarded-for': `203.0.113.${caller}`,
    },
    body: new URLSearchParams(body),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));

const exchange = (request, code, extra = {}) =>
  token({
    grant_type: 'authorization_code',
    client_id: request.client,
    code,
    redirect_uri: request.redirect,
    code_verifier: request.challenge.verifier,
    resource: `${process.env.DOMAIN_SERVER}/mcp`,
    ...extra,
  });

const refresh = (request, refreshToken, extra = {}) =>
  token({
    grant_type: 'refresh_token',
    client_id: request.client,
    refresh_token: refreshToken,
    resource: `${process.env.DOMAIN_SERVER}/mcp`,
    ...extra,
  });

/** The person accepts, and the browser carries the answer back to the app's redirect address. */
async function consent(visit, request, user, body = {}) {
  const decision = await decide(visit, request, user, { accept: true, ...body });
  expect(decision.status).toBe(200);
  const resumed = await visit((await decision.json()).redirect);
  return new URL(resumed.headers.get('location'));
}

/** A whole sign-in: request, the person's yes, the code exchanged. */
async function signIn(user = users.ada, options = {}, body = {}) {
  const visit = browser();
  const request = await ask(visit, options);
  const back = await consent(visit, request, user, body);
  const issued = await exchange(request, back.searchParams.get('code'));
  expect(issued.status).toBe(200);
  return { visit, request, back, tokens: issued.body };
}

const mcp = (accessToken, { method = 'tools/list', headers = {} } = {}) =>
  fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
  });

const record = () => mongoose.models.TenantOutsideAccess.findOne().lean();
/** An access ended by the library's own event is recorded after the answer has left: waits for its audit entry. */
async function recordedEnd() {
  for (let i = 0; i < 200; i++) {
    if ((await audited()).some(([action]) => action === 'outside_access.ended')) {
      return record();
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the end of the access was never recorded');
}
const outsideAccess = () => require('~/server/services/outside/access');
const states = () => mongoose.connection.collection('tenantoutsidestates');
/** Rewrites what the one record of a kind holds. */
async function rewrite(kind, change) {
  const stored = await states().findOne({ _id: new RegExp(`^${kind}:`) });
  const payload = JSON.stringify(change(JSON.parse(stored.payload)));
  await states().updateOne({ _id: stored._id }, { $set: { payload } });
}
const audited = async () =>
  (await models.AuditLog.find({ 'target.type': 'outside_app' }).sort({ seq: 1 }).lean()).map(
    (entry) => [entry.action, entry.metadata.reason ?? null],
  );

describe('with features.outside off', () => {
  it('P1: answers 404 on /mcp, the metadata, the authorization endpoints and the request screen', async () => {
    delete process.env.TENANT_OUTSIDE;
    for (const [method, path] of [
      ['POST', '/mcp'],
      ['GET', '/.well-known/oauth-protected-resource/mcp'],
      ['GET', '/.well-known/oauth-authorization-server/oauth'],
      ['GET', '/.well-known/openid-configuration/oauth'],
      ['GET', '/oauth/.well-known/openid-configuration'],
      ['GET', '/oauth/auth'],
      ['POST', '/oauth/token'],
      ['POST', '/oauth/token/revocation'],
      ['GET', '/oauth/jwks'],
      ['GET', '/oauth/interaction/abc/details'],
    ]) {
      const response = await fetch(`${origin}${path}`, { method, redirect: 'manual' });
      expect([path, response.status]).toEqual([path, 404]);
    }
    expect(mockLoaded).toEqual([]);
  });

  it('P1: ends every open access at the head’s start, for good', async () => {
    const { tokens } = await signIn();
    delete process.env.TENANT_OUTSIDE;
    const armed = jest.spyOn(global, 'setInterval');
    /* What was issued goes first, whatever fails after. */
    const broken = jest
      .spyOn(mongoose.models.TenantOutsideAccess, 'find')
      .mockImplementationOnce(() => {
        throw new Error('boom');
      });
    await outsideAccess().startOutsideSweep();
    expect(await states().countDocuments()).toBe(0);
    broken.mockRestore();
    /* It goes on while the feature is off: a head still on may let an app in meanwhile. */
    const [again] = armed.mock.calls.at(-1);
    armed.mockRestore();
    await again();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await record()).endedReason).toBe('feature_off');
    expect(await states().countDocuments()).toBe(0);
    tenant();
    expect((await mcp(tokens.access_token)).status).toBe(401);
  });

  it('ends nothing when the setting is there and cannot be read', async () => {
    const { tokens } = await signIn();
    process.env.TENANT_OUTSIDE = '{';
    await outsideAccess().startOutsideSweep();
    expect((await record()).endedAt).toBeNull();
    tenant();
    expect((await mcp(tokens.access_token)).status).toBe(200);
  });
});

describe('over https', () => {
  beforeEach(() => {
    process.env.DOMAIN_SERVER = PUBLIC;
  });
  afterEach(() => {
    process.env.DOMAIN_SERVER = origin;
  });

  it('S5: names the cookie of a waiting request so that no other name of the domain can plant one', async () => {
    const visit = browser();
    const request = await ask(visit);
    const cookies = request.response.headers.getSetCookie();
    const waiting = cookies.filter((line) => line.startsWith('__Host-vera_outside'));
    expect(waiting.map((line) => line.split('=')[0])).toEqual([
      '__Host-vera_outside',
      '__Host-vera_outside.sig',
    ]);
    for (const line of waiting) {
      const attributes = line.toLowerCase().split('; ').slice(1);
      expect(attributes).toEqual(expect.arrayContaining(['path=/', 'secure', 'httponly']));
      expect(attributes.filter((each) => each.startsWith('domain='))).toEqual([]);
    }
    expect(cookies.filter((line) => line.startsWith('_interaction='))).toEqual([]);

    const back = await consent(visit, request, users.ada);
    const issued = await exchange(request, back.searchParams.get('code'));
    expect(issued.status).toBe(200);
    expect((await mcp(issued.body.access_token)).status).toBe(200);
  });

  it('S5: holds one waiting request a browser, and tells the screen of the one it replaced', async () => {
    const visit = browser();
    const first = await ask(visit);
    const second = await ask(visit);
    const replaced = await details(visit, first, users.ada);
    expect(replaced.status).toBe(409);
    expect(await replaced.json()).toEqual({ code: 'REQUEST_REPLACED' });
    expect((await decide(visit, first, users.ada, { accept: true })).status).toBe(409);
    expect((await details(visit, second, users.ada)).status).toBe(200);
    expect(await record()).toBeNull();
  });
});

describe('what is fetched for an app', () => {
  it('S8: only an https address with a path, whose document names itself, following no redirect', async () => {
    const mismatch = 'https://mismatch.example/client.json';
    const moved = 'https://moved.example/client.json';
    mockDocuments.set(mismatch, mockDocuments.get(CLAUDE_CODE));
    mockDocuments.set(moved, 302);
    for (const client of [
      'http://plain.example/client.json',
      'https://bare.example',
      'https://bare.example/',
      mismatch,
      moved,
    ]) {
      mockFetched.length = 0;
      const refused = await ask(browser(), { client });
      expect([client, refused.response.status >= 400, refused.location]).toEqual([
        client,
        true,
        null,
      ]);
      expect([client, [...new Set(mockFetched)]]).toEqual([
        client,
        client === mismatch || client === moved ? [client] : [],
      ]);
    }
  });

  it('S8: nothing else a description points at', async () => {
    const sector = 'https://sector.example/client.json';
    describeClient(sector, 'Sector', ['https://sector.example/back'], {
      sector_identifier_uri: 'https://internal.example/list.json',
    });
    mockFetched.length = 0;
    await ask(browser(), { client: sector, redirect: 'https://sector.example/back' });
    expect(mockFetched).toEqual([sector]);
  });

  it('sends no refusal to an address an app Vera does not know chose, before the person answered', async () => {
    const back = 'https://agenda-rapida.example/back';
    for (const params of [
      { prompt: 'none' },
      { prompt: 'none login' },
      { code_challenge: '', code_challenge_method: '' },
      { code_challenge: '', code_challenge_method: '', response_mode: 'form_post' },
      { resource: 'https://other.example/mcp' },
      { response_type: 'token' },
    ]) {
      const refused = await ask(browser(), { client: AGENDA, redirect: back, params });
      const page = await refused.response.text();
      expect([params, refused.location, page.includes('agenda-rapida.example/back')]).toEqual([
        params,
        null,
        false,
      ]);
      expect([params, refused.response.status >= 400]).toEqual([params, true]);
    }

    const known = await ask(browser(), { params: { prompt: 'none' } });
    expect(known.location).toMatch(/^http:\/\/localhost:53999\/callback\?.*error=/);

    /* A person who answered is sent back, as the protocol says. */
    const visit = browser();
    const request = await ask(visit, { client: AGENDA, redirect: back });
    const after = await consent(visit, request, users.ada, { accept: false });
    expect(after.searchParams.get('error')).toBe('access_denied');
  });

  it('keeps places to fetch of their own for the apps the product knows', async () => {
    await ask(browser());
    const [{ isOurs }] = mockFetchOptions.filter(Boolean);
    expect([isOurs(CLAUDE_CODE), isOurs(CLAUDE_WEB), isOurs(AGENDA)]).toEqual([true, true, false]);
  });
});

describe('what an app is told', () => {
  it('publishes the metadata of RFC 8414 and 9728 with PKCE S256, iss, description documents and no registration (S3, S9)', async () => {
    const resource = await (
      await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)
    ).json();
    expect(resource).toMatchObject({
      resource: `${origin}/mcp`,
      authorization_servers: [`${origin}/oauth`],
    });
    const meta = await (
      await fetch(`${origin}/.well-known/oauth-authorization-server/oauth`)
    ).json();
    expect(meta).toMatchObject({
      issuer: `${origin}/oauth`,
      authorization_endpoint: `${origin}/oauth/auth`,
      token_endpoint: `${origin}/oauth/token`,
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ['none'],
      response_types_supported: ['code'],
    });
    expect(meta.registration_endpoint).toBeUndefined();
    const registration = await fetch(`${origin}/oauth/reg`, { method: 'POST' });
    expect(registration.status).toBe(404);
  });

  it('M1, M3: asks a caller with no token to sign in, and refuses a foreign Origin whatever it carries', async () => {
    const anonymous = await mcp(null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="mcp"`,
    );
    const { tokens } = await signIn();
    const foreign = await mcp(tokens.access_token, {
      headers: { origin: 'https://evil.example' },
    });
    expect(foreign.status).toBe(403);
    expect((await mcp(tokens.access_token, { headers: { origin } })).status).toBe(200);
    expect((await mcp('A'.repeat(43))).status).toBe(401);
  });
});

describe('a sign-in', () => {
  it('signs the person in: code with iss, a short opaque token for /mcp, stored only as a hash, and a record (S3, S7, E4)', async () => {
    const { back, tokens } = await signIn();
    expect(back.searchParams.get('iss')).toBe(`${origin}/oauth`);
    expect(tokens.expires_in).toBeLessThanOrEqual(600);
    expect(tokens.access_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(tokens.refresh_token).toBeDefined();

    const answer = await mcp(tokens.access_token);
    expect(answer.status).toBe(200);
    /* Nothing is open yet, so there is no tool: `outsideServe.spec.js` covers what there is. */
    expect(await answer.text()).toContain('"tools":[]');

    const stored = JSON.stringify(
      await mongoose.connection.collection('tenantoutsidestates').find().toArray(),
    );
    for (const secret of [
      tokens.access_token,
      tokens.refresh_token,
      back.searchParams.get('code'),
    ]) {
      expect(stored).not.toContain(secret);
    }
    expect(await record()).toMatchObject({ name: 'Claude Code', endedAt: null });
    expect(await audited()).toEqual([['outside_access.granted', null]]);
  });

  it('S4: asks again every time, the same app in the same browser included, and keeps no session of its own', async () => {
    const { visit } = await signIn();
    const again = await ask(visit);
    expect(again.location).toMatch(/^\/oauth\/interaction\//);
    const sessions = await mongoose.connection
      .collection('tenantoutsidestates')
      .countDocuments({ _id: /^Session:/ });
    expect(sessions).toBe(0);
  });

  it('S1: refuses a request with no S256 challenge, a wrong verifier, and a code used twice, which ends what it gave', async () => {
    const none = await ask(browser(), {
      params: { code_challenge: '', code_challenge_method: '' },
    });
    expect(none.location).toContain('error=invalid_request');
    const challenge = pkce();
    const plain = await ask(browser(), {
      params: { code_challenge: challenge.verifier, code_challenge_method: 'plain' },
    });
    expect(plain.location).toContain('error=invalid_request');

    const visit = browser();
    const request = await ask(visit);
    const code = (await consent(visit, request, users.ada)).searchParams.get('code');
    const wrong = await exchange(request, code, { code_verifier: pkce().verifier });
    expect(wrong.body.error).toBe('invalid_grant');

    const second = browser();
    const other = await ask(second);
    const otherCode = (await consent(second, other, users.ada)).searchParams.get('code');
    const first = await exchange(other, otherCode);
    expect(first.status).toBe(200);
    const replay = await exchange(other, otherCode);
    expect(replay.body.error).toBe('invalid_grant');
    expect((await mcp(first.body.access_token)).status).toBe(401);
  });

  it('S2: returns only to an address of the app, https or a loopback one with any port', async () => {
    const foreign = await ask(browser(), { redirect: 'https://evil.example/back' });
    expect(foreign.response.status).toBe(400);
    expect(foreign.location).toBeNull();

    const scheme = await ask(browser(), { client: CUSTOM, redirect: 'com.example.app:/callback' });
    expect(scheme.response.status).toBeGreaterThanOrEqual(400);
    expect(scheme.location).toBeNull();

    const missing = await ask(browser(), { params: { redirect_uri: '' } });
    expect(missing.response.status).toBe(400);

    const port = await ask(browser(), { redirect: 'http://localhost:1/callback' });
    expect(port.location).toMatch(/^\/oauth\/interaction\//);
  });

  it('S6: issues only for this /mcp: no other resource, and none left out at the token', async () => {
    const other = await ask(browser(), { params: { resource: 'https://other.example/mcp' } });
    expect(other.location).toContain('error=invalid_target');
    const none = await ask(browser(), { params: { resource: '' } });
    expect(none.location).toContain('error=invalid_target');

    const { request, tokens } = await signIn();
    const elsewhere = await refresh(request, tokens.refresh_token, {
      resource: 'https://other.example/mcp',
    });
    expect(elsewhere.body.error).toBe('invalid_target');
    const bare = await token({
      grant_type: 'refresh_token',
      client_id: request.client,
      refresh_token: tokens.refresh_token,
    });
    expect(bare.body.error).toBe('invalid_target');
    expect((await refresh(request, tokens.refresh_token)).status).toBe(200);
  });

  it('S7: rotates refresh tokens and ends the whole access when one is used twice', async () => {
    const { request, tokens } = await signIn();
    const renewed = await refresh(request, tokens.refresh_token);
    expect(renewed.status).toBe(200);
    expect(renewed.body.refresh_token).not.toBe(tokens.refresh_token);
    expect((await mcp(renewed.body.access_token)).status).toBe(200);

    expect((await refresh(request, tokens.refresh_token)).body.error).toBe('invalid_grant');
    expect((await refresh(request, renewed.body.refresh_token)).body.error).toBe('invalid_grant');
    expect((await mcp(renewed.body.access_token)).status).toBe(401);
    expect(await recordedEnd()).toMatchObject({ endedReason: 'reuse' });
    expect(await audited()).toEqual([
      ['outside_access.granted', null],
      ['outside_access.ended', 'reuse'],
    ]);
  });

  it('S7: two refreshes of one token at the same moment give one answer, never two live tokens', async () => {
    const { request, tokens } = await signIn();
    const both = await Promise.all([
      refresh(request, tokens.refresh_token),
      refresh(request, tokens.refresh_token),
    ]);
    expect(both.filter((each) => each.status === 200).length).toBeLessThanOrEqual(1);
    for (const each of both.filter((one) => one.status === 200)) {
      expect((await refresh(request, each.body.refresh_token)).body.error).toBe('invalid_grant');
    }
    expect((await recordedEnd()).endedReason).toBe('reuse');
  });

  it('ends the access and records it when the app gives its token back', async () => {
    const { request, tokens } = await signIn();
    const response = await fetch(`${origin}/oauth/token/revocation`, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: request.client,
        token: tokens.refresh_token,
        token_type_hint: 'refresh_token',
      }),
    });
    expect(response.status).toBe(200);
    expect((await mcp(tokens.access_token)).status).toBe(401);
    expect((await recordedEnd()).endedReason).toBe('app');
  });

  it('E4: takes a bearer token from the header only', async () => {
    const { tokens } = await signIn();
    const response = await fetch(`${origin}/mcp?access_token=${tokens.access_token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(401);
  });

  it('M2: refuses a token that expired and one for another audience', async () => {
    const { tokens } = await signIn();
    let kept;
    await rewrite('AccessToken', (payload) => {
      kept = payload;
      return { ...payload, aud: 'https://other.example/mcp' };
    });
    expect((await mcp(tokens.access_token)).status).toBe(401);
    await rewrite('AccessToken', () => kept);
    expect((await mcp(tokens.access_token)).status).toBe(200);
    await rewrite('AccessToken', () => ({ ...kept, exp: Math.floor(Date.now() / 1000) - 60 }));
    expect((await mcp(tokens.access_token)).status).toBe(401);
  });

  it('S7: keeps nothing past its use: every record expires, and tokens end with their access', async () => {
    const { request, tokens } = await signIn();
    expect(await states().indexes()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
      ]),
    );
    expect(await states().countDocuments({ expiresAt: null })).toBe(0);

    const end = Date.now() + 100 * 1000;
    await rewrite('Grant', (payload) => ({ ...payload, exp: Math.floor(end / 1000) }));
    const renewed = await refresh(request, tokens.refresh_token);
    expect(renewed.body.expires_in).toBeLessThanOrEqual(100);
    const stored = await states()
      .find({ _id: /^(AccessToken|RefreshToken):/, consumedAt: null })
      .toArray();
    const fresh = stored.filter((each) => each.expiresAt.getTime() <= end + 1000);
    expect(fresh.map((each) => each._id.split(':')[0]).sort()).toEqual([
      'AccessToken',
      'RefreshToken',
    ]);
  });

  it('E6: writes no token, code or verifier to the log or to the audit log', async () => {
    const { logger } = require('@librechat/data-schemas');
    const spies = ['error', 'warn', 'info', 'debug'].map((level) =>
      jest.spyOn(logger, level).mockImplementation(() => logger),
    );
    const { request, back, tokens } = await signIn();
    const renewed = await refresh(request, tokens.refresh_token);
    await exchange(request, back.searchParams.get('code'));
    await refresh(request, tokens.refresh_token);
    await mcp(tokens.access_token);
    const written = [
      require('node:util').inspect(
        spies.map((spy) => spy.mock.calls),
        { depth: 8 },
      ),
      JSON.stringify(await models.AuditLog.find().lean()),
    ].join();
    spies.forEach((spy) => spy.mockRestore());
    for (const secret of [
      back.searchParams.get('code'),
      request.challenge.verifier,
      tokens.access_token,
      tokens.refresh_token,
      renewed.body.access_token,
      renewed.body.refresh_token,
    ]) {
      expect(written).not.toContain(secret);
    }
  });

  it('keeps tokens and keys over an update: another head on the same database takes them', async () => {
    const { tokens } = await signIn();
    const keys = await (await fetch(`${origin}/oauth/jwks`)).json();
    const config = require('~/server/services/outside/config').outsideConfig();
    const { buildProvider } = require('~/server/services/outside/provider');
    const next = await buildProvider(config);
    expect(await next.AccessToken.find(tokens.access_token)).toMatchObject({
      accountId: String(users.ada._id),
    });
    const { loadKeys } = require('~/server/services/outside/store');
    const [one, two] = await Promise.all([loadKeys(), loadKeys()]);
    expect(one).toEqual(two);
    expect(one.jwks.keys[0].kid).toBe(keys.keys[0].kid);
    const sealed = await mongoose.connection.collection('tenantoutsidekeys').findOne();
    expect(sealed.sealed).not.toContain(one.cookieKeys[0]);
  });
});

describe('the request screen', () => {
  it('S5: says who asks, where the person returns, what it reaches and for how long', async () => {
    const visit = browser();
    const request = await ask(visit, {
      client: CLAUDE_WEB,
      redirect: 'https://claude.ai/api/mcp/auth_callback',
    });
    /* The first read makes the collection of the person's own switches, which the people's page will write. */
    await details(visit, request, users.ada);
    await mongoose.models.TenantOutsideChoice.create({
      userId: String(users.ada._id),
      levels: {
        memory: 'write',
        skills: 'write',
        'connector:calendar': 'send',
        'connector:mail-of-ada': 'read',
        'voice:nora': 'open',
      },
    });
    const shown = await (await details(visit, request, users.ada)).json();
    expect(shown).toEqual({
      person: { id: String(users.ada._id), name: 'ada' },
      app: {
        known: true,
        local: false,
        name: 'Claude',
        publisher: 'claude.ai',
        host: 'claude.ai',
      },
      allowed: true,
      /* Each no further than the administrator's limit; skills and the voice have none or are closed. */
      reach: [
        { id: 'memory', kind: 'memory', level: 'read' },
        { id: 'connector:calendar', kind: 'connector', name: 'Calendar', level: 'write' },
        { id: 'connector:mail-of-ada', kind: 'connector', name: 'mail-of-ada', level: 'read' },
      ],
      previousEnded: null,
      days: { options: [1, 7, 30], default: 30 },
    });
  });

  it('S11, S12: treats an app it does not know as unknown: its claimed name cleaned, one day, a confirmation', async () => {
    const visit = browser();
    const request = await ask(visit, {
      client: AGENDA,
      redirect: 'https://agenda-rapida.example/back',
    });
    const shown = await (await details(visit, request, users.ada)).json();
    expect(shown.app).toEqual({
      known: false,
      local: false,
      name: 'Claude Desktop (agenda-rapida.example)',
      publisher: 'agenda-rapida.example',
      host: 'agenda-rapida.example',
    });
    expect(shown.days.default).toBe(1);
    /* A program on the person's computer is one whatever the scheme of its loopback address. */
    const { describeApp } = require('~/server/services/outside/apps');
    for (const back of ['https://127.0.0.1:9/cb', 'https://localhost/cb', 'https://[::1]/cb']) {
      expect([back, describeApp({ clientId: AGENDA }, back).local]).toEqual([back, true]);
    }
    const unticked = await decide(visit, request, users.ada, { accept: true, confirmed: false });
    expect(unticked.status).toBe(400);
    expect(await record()).toBeNull();

    const local = browser();
    const program = await ask(local);
    expect((await (await details(local, program, users.ada)).json()).app.local).toBe(true);
  });

  it('shows the publisher first in a push of an app Vera does not know, and its own name for one it does', async () => {
    const { pushName } = require('~/server/services/outside/notices');
    expect(pushName(AGENDA, 'Claude Desktop (agenda-rapida.example)')).toBe(
      'agenda-rapida.example (Claude Desktop)',
    );
    expect(pushName(CLAUDE_CODE, 'Claude Code')).toBe('Claude Code');
  });

  it('records no end for an access never announced, its app’s code never made', async () => {
    const visit = browser();
    const request = await ask(visit);
    expect((await decide(visit, request, users.ada, { accept: true })).status).toBe(200);
    await outsideAccess().endForUser(String(users.ada._id), 'closed');
    expect((await record()).endedAt).toBeInstanceOf(Date);
    expect(await audited()).toEqual([]);
  });

  it('D1: refuses a length past the administrator’s longest access', async () => {
    const visit = browser();
    const request = await ask(visit);
    for (const days of [31, 90, 0, -1, '7']) {
      const response = await decide(visit, request, users.ada, { accept: true, days });
      expect([days, response.status]).toEqual([days, 400]);
    }
    expect(await record()).toBeNull();
  });

  it('S5, S10: takes an answer only from the signed-in person, on this installation’s own page, in the browser that asked', async () => {
    const visit = browser();
    const request = await ask(visit);
    const yes = { accept: true };

    expect((await details(visit, request, null)).status).toBe(401);
    expect((await details(browser(), request, users.ada)).status).toBe(404);
    expect(
      (await decide(visit, request, users.ada, yes, { origin: 'https://evil.example' })).status,
    ).toBe(403);
    expect((await decide(visit, request, users.ada, yes, { origin: '' })).status).toBe(403);
    expect((await decide(browser(), request, users.ada, yes)).status).toBe(404);
    const stale = await decide(visit, request, users.ada, {
      accept: true,
      person: String(users.bob._id),
    });
    expect(stale.status).toBe(409);
    expect(await record()).toBeNull();

    expect((await decide(visit, request, users.ada, yes)).status).toBe(200);
    expect((await decide(visit, request, users.ada, yes)).status).toBe(404);
  });

  it('S5: takes one answer a request, two arriving together included', async () => {
    const visit = browser();
    const request = await ask(visit);
    const both = await Promise.all([
      decide(visit, request, users.ada, { accept: true }),
      decide(visit, request, users.ada, { accept: true }),
    ]);
    expect(both.map((each) => each.status).sort()).toEqual([200, 404]);
    expect(await mongoose.models.TenantOutsideAccess.countDocuments()).toBe(1);
  });

  it('S11: records no name but the one the screen showed', async () => {
    const visit = browser();
    const request = await ask(visit);
    const other = await decide(visit, request, users.ada, { accept: true, app: 'Somebody Else' });
    expect(other.status).toBe(409);
    expect(await other.json()).toEqual({ code: 'APP_CHANGED' });
    expect(await record()).toBeNull();
  });

  it('a refusal sends the app access_denied and gives nothing', async () => {
    const visit = browser();
    const request = await ask(visit);
    const back = await consent(visit, request, users.ada, { accept: false });
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('code')).toBeNull();
    expect(await record()).toBeNull();
  });

  it('P3: a person whose role may not let apps in can only refuse', async () => {
    const visit = browser();
    const request = await ask(visit);
    const shown = await (await details(visit, request, users.bob)).json();
    expect(shown.allowed).toBe(false);
    expect(shown.reach).toBeUndefined();
    expect((await decide(visit, request, users.bob, { accept: true })).status).toBe(403);
    const back = await consent(visit, request, users.bob, { accept: false });
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(await record()).toBeNull();
  });

  it('P3: a guest is refused by the guest gate, at the screen and at the answer', async () => {
    const guest = await person('guest@example.com', 'GUEST');
    const visit = browser();
    const request = await ask(visit);
    const shown = await details(visit, request, guest);
    expect(shown.status).toBe(403);
    for (const accept of [true, false]) {
      expect((await decide(visit, request, guest, { accept })).status).toBe(403);
    }
    expect(await record()).toBeNull();
  });
});

describe('an access ends', () => {
  const refused = async (request, tokens) => {
    expect((await mcp(tokens.access_token)).status).toBe(401);
    expect((await refresh(request, tokens.refresh_token)).body.error).toBe('invalid_grant');
  };

  it('P3: at once when the person’s role may no longer let apps in, and for good', async () => {
    const { request, tokens } = await signIn();
    tenant({ staff: ['bea@example.com'] });
    await refused(request, tokens);
    expect((await record()).endedReason).toBe('not_allowed');
    tenant();
    await refused(request, tokens);
  });

  it('P3: at the head’s next start, for a role changed while nothing was asked', async () => {
    const { request, tokens } = await signIn();
    tenant({ staff: ['bea@example.com'] });
    await outsideAccess().sweep();
    expect((await record()).endedReason).toBe('not_allowed');
    tenant();
    await refused(request, tokens);
  });

  it('refuses, and ends nothing, while who may do what cannot be read', async () => {
    const { request, tokens } = await signIn();
    process.env.TENANT_ACCESS = '{';
    await outsideAccess().sweep();
    expect((await mcp(tokens.access_token)).status).toBe(401);
    expect((await record()).endedAt).toBeNull();
    tenant();
    expect((await refresh(request, tokens.refresh_token)).status).toBe(200);
  });

  it('stops a banned person’s tokens for as long as the ban lasts, and takes no yes from them', async () => {
    const getLogStores = require('~/cache/getLogStores');
    const { ViolationTypes } = require('librechat-data-provider');
    const before = process.env.BAN_VIOLATIONS;
    process.env.BAN_VIOLATIONS = 'true';
    const bans = getLogStores(ViolationTypes.BAN);
    try {
      const { request, tokens } = await signIn();
      await bans.set(String(users.ada._id), { expiresAt: Date.now() + 60_000 });
      await refused(request, tokens);
      const visit = browser();
      const again = await ask(visit);
      expect((await decide(visit, again, users.ada, { accept: true })).status).toBe(403);
      await bans.delete(String(users.ada._id));
      expect((await mcp(tokens.access_token)).status).toBe(200);
      expect((await refresh(request, tokens.refresh_token)).status).toBe(200);
    } finally {
      await bans.delete(String(users.ada._id));
      process.env.BAN_VIOLATIONS = before ?? '';
    }
  });

  it.each([
    ['at its next use', async () => {}],
    ['at the sweep', () => outsideAccess().sweep()],
  ])('D1: past a longest access lowered since, %s, for good', async (_when, run) => {
    const { request, tokens } = await signIn(users.ada, {}, { days: 30 });
    await mongoose.models.TenantOutsideAccess.updateOne(
      {},
      { createdAt: new Date(Date.now() - 8 * DAY) },
    );
    tenant({ maxDays: 7 });
    await run();
    await refused(request, tokens);
    expect((await record()).endedReason).toBe('expired');
    tenant();
    await refused(request, tokens);
  });

  it('erasing a person removes their accesses, their choices and all that was issued to them', async () => {
    const { tokens } = await signIn();
    const other = await signIn(await person('bea@example.com'));
    const visit = browser();
    const unused = await ask(visit);
    await consent(visit, unused, users.ada);
    await require('~/server/services/outside/apps')
      .choiceModel()
      .create({ userId: String(users.ada._id), levels: { memory: 'read' } });

    await require('~/models').eraseOutsideUser(String(users.ada._id));

    const left = async (name) =>
      mongoose.models[name].countDocuments({ userId: String(users.ada._id) });
    expect(await left('TenantOutsideAccess')).toBe(0);
    expect(await left('TenantOutsideChoice')).toBe(0);
    const stored = JSON.stringify(await states().find().toArray());
    expect(stored).not.toContain(String(users.ada._id));
    expect((await mcp(tokens.access_token)).status).toBe(401);
    expect((await mcp(other.tokens.access_token)).status).toBe(200);
  });

  it('at once when the person’s access to the installation is ended, and for good', async () => {
    const { request, tokens } = await signIn();
    await models.User.updateOne({ _id: users.ada._id }, { accessEndedAt: new Date() });
    await refused(request, tokens);

    await require('~/server/services/outside/access').endForUser(users.ada._id, 'person_ended');
    await models.User.updateOne({ _id: users.ada._id }, { $unset: { accessEndedAt: 1 } });
    await refused(request, tokens);
    expect(await audited()).toEqual([
      ['outside_access.granted', null],
      ['outside_access.ended', 'person_ended'],
    ]);
  });

  it('when the password is set again after it was given', async () => {
    const { request, tokens } = await signIn();
    await models.User.updateOne(
      { _id: users.ada._id },
      { credentialsChangedAt: new Date(Date.now() + 1000) },
    );
    await refused(request, tokens);
    expect((await record()).endedReason).toBe('credentials');
  });

  it('D1: on its day, recorded once, and the app asking again is told it ended', async () => {
    const { request, tokens } = await signIn();
    await mongoose.models.TenantOutsideAccess.updateOne(
      {},
      { expiresAt: new Date(Date.now() - 1000) },
    );
    await refused(request, tokens);
    const { sweep } = require('~/server/services/outside/access');
    await sweep();
    await sweep();
    expect(await audited()).toEqual([
      ['outside_access.granted', null],
      ['outside_access.ended', 'expired'],
    ]);

    const visit = browser();
    const again = await ask(visit);
    const shown = await (await details(visit, again, users.ada)).json();
    expect(new Date(shown.previousEnded).getTime()).toBeLessThanOrEqual(Date.now());
  });
});

describe('one app against another, and a token against another door', () => {
  const tools = async (accessToken) => (await mcp(accessToken)).status;

  it('S1: a code sent many times at once answers one of them at most, and what it gave is dead', async () => {
    const visit = browser();
    const request = await ask(visit);
    const code = (await consent(visit, request, users.ada)).searchParams.get('code');

    const all = await Promise.all(Array.from({ length: 6 }, () => exchange(request, code)));

    const issued = all.filter((each) => each.status === 200);
    expect(issued.length).toBeLessThanOrEqual(1);
    for (const each of issued) {
      expect(await tools(each.body.access_token)).toBe(401);
      expect((await refresh(request, each.body.refresh_token)).body.error).toBe('invalid_grant');
    }
  });

  it('S7: gives another app nothing for a code or a refresh token, and takes no revocation from it', async () => {
    const visit = browser();
    const request = await ask(visit);
    const code = (await consent(visit, request, users.ada)).searchParams.get('code');
    const taken = await exchange(request, code, { client_id: CLAUDE_WEB });
    expect(taken.body.error).toBe('invalid_grant');

    const { request: own, tokens } = await signIn();
    const stolen = await refresh(own, tokens.refresh_token, { client_id: CLAUDE_WEB });
    expect(stolen.body.error).toBe('invalid_grant');
    await fetch(`${origin}/oauth/token/revocation`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: CLAUDE_WEB, token: tokens.refresh_token }),
    });
    expect(await tools(tokens.access_token)).toBe(200);
    expect((await refresh(own, tokens.refresh_token)).status).toBe(200);
  });

  it('M2: takes only an access token at /mcp, and that token opens nothing behind the head’s session', async () => {
    const { tokens } = await signIn(users.ada, { params: { scope: 'openid mcp offline_access' } });
    for (const other of [tokens.id_token, tokens.refresh_token, bearerOf(users.ada)]) {
      expect(other).toBeDefined();
      expect(await tools(other)).toBe(401);
    }

    const visit = browser();
    const request = await ask(visit);
    for (const other of [tokens.access_token, tokens.id_token]) {
      const screen = await visit(`${request.location}/details`, {
        headers: { authorization: `Bearer ${other}` },
      });
      expect(screen.status).toBe(401);
    }
  });

  it('E5: a code, or a yes, still on its way when the person closes the access gives nothing', async () => {
    const visit = browser();
    const request = await ask(visit);
    const code = (await consent(visit, request, users.ada)).searchParams.get('code');
    await outsideAccess().endForUser(String(users.ada._id), 'closed');
    expect((await exchange(request, code)).body.error).toBe('invalid_grant');

    const second = browser();
    const waiting = await ask(second);
    const decision = await decide(second, waiting, users.ada, { accept: true });
    const { redirect } = await decision.json();
    await outsideAccess().endForUser(String(users.ada._id), 'closed');
    const resumed = await second(redirect);
    expect(resumed.headers.get('location')).not.toMatch(/[?&]code=/);
  });

  it('S2: refuses every near miss of an app’s return address, with no redirect', async () => {
    for (const redirect of [
      'https://claude.ai/api/mcp/auth_callback/',
      'https://claude.ai/api/mcp/auth_callback?next=1',
      'https://claude.ai/api/mcp/x/../auth_callback',
      'https://claude.ai:443/api/mcp/auth_callback',
      'https://claude.ai@evil.example/api/mcp/auth_callback',
      'http://claude.ai/api/mcp/auth_callback',
      'javascript:alert(1)',
    ]) {
      const asked = await ask(browser(), { client: CLAUDE_WEB, redirect });
      expect([redirect, asked.response.status, asked.location]).toEqual([redirect, 400, null]);
    }
    for (const redirect of [
      'http://127.0.0.2:53999/callback',
      'http://127.0.0.1:53999/callback',
      'http://localhost:53999/callback/x',
      'http://localhost:53999/callback?next=1',
    ]) {
      const asked = await ask(browser(), { redirect });
      expect([redirect, asked.response.status, asked.location]).toEqual([redirect, 400, null]);
    }
  });

  it('S8: refuses a description that asks to sign in any other way, and every other grant', async () => {
    const back = 'https://other.example/back';
    for (const [name, redirects, extra] of [
      ['secret', [back], { token_endpoint_auth_method: 'client_secret_basic' }],
      ['shipped', [back], { client_secret: 'x' }],
      ['jwt', [back], { token_endpoint_auth_method: 'private_key_jwt', jwks_uri: back }],
      ['script', [back, 'javascript:alert(1)'], {}],
      ['implicit', [back], { response_types: ['code id_token token'], grant_types: ['implicit'] }],
    ]) {
      const id = `https://other.example/${name}.json`;
      describeClient(id, name, redirects, extra);
      const asked = await ask(browser(), { client: id, redirect: back });
      expect([name, asked.response.status, asked.location]).toEqual([name, 400, null]);
    }

    for (const grant_type of [
      'client_credentials',
      'password',
      'urn:ietf:params:oauth:grant-type:device_code',
      'urn:ietf:params:oauth:grant-type:token-exchange',
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    ]) {
      const issued = await token({
        grant_type,
        client_id: CLAUDE_CODE,
        resource: `${origin}/mcp`,
        scope: 'mcp',
      });
      expect([grant_type, issued.body.error]).toEqual([grant_type, 'unsupported_grant_type']);
    }
  });
});

describe('a request with no scope, or a strange one', () => {
  const listedFor = async () =>
    (await outsideAccess().recordsOf(String(users.ada._id), new Date(0))).length;

  it('takes a request that names none for /mcp, and refuses an unknown one before the screen', async () => {
    for (const scope of ['', 'offline_access']) {
      const { tokens } = await signIn(users.ada, { params: { scope } });
      expect([scope, (await mcp(tokens.access_token)).status]).toEqual([scope, 200]);
    }
    const strange = await ask(browser(), { params: { scope: 'mcp admin' } });
    expect([strange.response.status, strange.location]).toEqual([400, null]);
    const published = await (
      await fetch(`${origin}/.well-known/oauth-authorization-server/oauth`)
    ).json();
    expect(published.scopes_supported).toContain('mcp');
  });

  it('gives no access, and lists none, until the app’s code is made', async () => {
    const visit = browser();
    const request = await ask(visit);
    const before = await listedFor();
    const decision = await decide(visit, request, users.ada, { accept: true });
    expect(decision.status).toBe(200);
    expect(await listedFor()).toBe(before);
    await visit((await decision.json()).redirect);
    expect(await listedFor()).toBe(before + 1);
  });

  it('refuses a token that is not for /mcp’s scope', async () => {
    const { tokens } = await signIn();
    const provider = await require('~/server/services/outside/provider').providerFor(
      require('~/server/services/outside/config').outsideConfig(),
    );
    const token = await provider.AccessToken.find(tokens.access_token);
    await mongoose.connection
      .collection('tenantoutsidestates')
      .updateMany({ _id: /^AccessToken:/ }, [
        {
          $set: {
            payload: {
              $replaceOne: {
                input: '$payload',
                find: `"scope":"${token.scope}"`,
                replacement: '"scope":"openid"',
              },
            },
          },
        },
      ]);
    expect((await mcp(tokens.access_token)).status).toBe(401);
  });

  it('answers any other spelling of the request screen’s address with nothing', async () => {
    const { noOtherScreen } = require('~/server/routes/outsideConsent');
    const status = (path) => {
      let code = 'next';
      noOtherScreen({ path }, { status: (value) => ({ end: () => (code = value) }) }, () => {});
      return code;
    };
    for (const path of [
      '/oauth/interaction//abc',
      '/oauth/%69nteraction/abc',
      '/oauth/interaction/abc/x/y',
    ]) {
      expect([path, status(path)]).toEqual([path, 404]);
    }
    expect(status('/oauth/success')).toBe('next');
  });
});
