/**
 * The sign-in of apps outside Vera (docs/outside-doors.md), end to end over real HTTP: the head's routes as `index.js` mounts them,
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

const mockDocuments = new Map();
jest.mock('~/server/services/outside/guardedFetch', () => ({
  createGuardedFetch: () => async (url) => {
    const body = mockDocuments.get(String(url));
    return body
      ? new Response(JSON.stringify(body), { status: 200 })
      : new Response('', { status: 404 });
  },
}));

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
  app.use(cookieParser());
  app.use(require('~/server/routes/outside'));
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(passport.initialize());
  passport.use(require('~/strategies/jwtStrategy')());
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

beforeEach(async () => {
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

/** A browser: cookies kept per path, redirects followed by hand. */
function browser() {
  const jar = [];
  return async (path, options = {}) => {
    const url = new URL(path, origin);
    const cookie = jar
      .filter((each) => url.pathname.startsWith(each.path))
      .map((each) => each.pair)
      .join('; ');
    const response = await fetch(url, {
      redirect: 'manual',
      ...options,
      headers: { ...(cookie ? { cookie } : {}), ...options.headers },
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split('; ');
      const at = attributes.find((a) => a.toLowerCase().startsWith('path='));
      jar.push({ pair, path: at ? at.slice(5) : '/' });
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
    resource: `${origin}/mcp`,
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

const decide = (visit, request, user, body, headers = {}) =>
  visit(`${request.location}/decision`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearerOf(user)}`,
      'content-type': 'application/json',
      origin,
      ...headers,
    },
    body: JSON.stringify({ person: String(user._id), days: 1, confirmed: true, ...body }),
  });

const token = (body) =>
  fetch(`${origin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));

const exchange = (request, code, extra = {}) =>
  token({
    grant_type: 'authorization_code',
    client_id: request.client,
    code,
    redirect_uri: request.redirect,
    code_verifier: request.challenge.verifier,
    resource: `${origin}/mcp`,
    ...extra,
  });

const refresh = (request, refreshToken, extra = {}) =>
  token({
    grant_type: 'refresh_token',
    client_id: request.client,
    refresh_token: refreshToken,
    resource: `${origin}/mcp`,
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

const mcp = (accessToken, { method = 'tools/call', headers = {} } = {}) =>
  fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { name: 'whoami', arguments: {} },
    }),
  });

const record = () => mongoose.models.TenantOutsideAccess.findOne().lean();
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
    expect(await answer.text()).toContain('Signed in as ada.');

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
    const plain = await ask(browser(), {
      params: { code_challenge: '', code_challenge_method: '' },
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
    expect(await record()).toMatchObject({ endedReason: 'reuse' });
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
    expect((await record()).endedReason).toBe('reuse');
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
    for (let i = 0; i < 50 && (await record()).endedAt == null; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect((await record()).endedReason).toBe('app');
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
      name: 'Claude Desktop',
      publisher: 'agenda-rapida.example',
      host: 'agenda-rapida.example',
    });
    expect(shown.days.default).toBe(1);
    const unticked = await decide(visit, request, users.ada, { accept: true, confirmed: false });
    expect(unticked.status).toBe(400);
    expect(await record()).toBeNull();

    const local = browser();
    const program = await ask(local);
    expect((await (await details(local, program, users.ada)).json()).app.local).toBe(true);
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

  it('a refusal sends the app access_denied and gives nothing', async () => {
    const visit = browser();
    const request = await ask(visit);
    const back = await consent(visit, request, users.ada, { accept: false });
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('code')).toBeNull();
    expect(await record()).toBeNull();
  });

  it('P3: a person whose role may not let apps in, and a guest, can only refuse', async () => {
    const guest = await person('guest@example.com', 'GUEST');
    for (const user of [users.bob, guest]) {
      const visit = browser();
      const request = await ask(visit);
      const shown = await (await details(visit, request, user)).json();
      expect(shown.allowed).toBe(false);
      expect(shown.reach).toBeUndefined();
      expect((await decide(visit, request, user, { accept: true })).status).toBe(403);
      const back = await consent(visit, request, user, { accept: false });
      expect(back.searchParams.get('error')).toBe('access_denied');
    }
    expect(await record()).toBeNull();
  });
});

describe('an access ends', () => {
  const refused = async (request, tokens) => {
    expect((await mcp(tokens.access_token)).status).toBe(401);
    expect((await refresh(request, tokens.refresh_token)).body.error).toBe('invalid_grant');
  };

  it('P3: at once when the person’s role may no longer let apps in', async () => {
    const { request, tokens } = await signIn();
    tenant({ staff: ['bea@example.com'] });
    await refused(request, tokens);
    /* Refused, not ended: a role given back gives the access back, as it gives back what the person does in Vera. */
    expect((await record()).endedAt).toBeNull();
    tenant();
    expect((await mcp(tokens.access_token)).status).toBe(200);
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
