/**
 * Every route the booted head registers, walked as a guest (docs/administer/multi-user.md, "Guests"): the head's route surface is mostly
 * upstream's, so the guarantee is that a route NOBODY listed is refused, not that someone remembered to refuse each one. The routes
 * come from the Express routers the real `server/index.js` builds (their paths are recorded as they are registered, since a router
 * keeps no path of its own), and each is requested with a guest's bearer token.
 */
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

jest.mock('~/server/services/Config', () => ({
  syncStaticTools: jest.fn().mockResolvedValue(undefined),
  mergeAppTools: jest.fn().mockResolvedValue(undefined),
  loadCustomConfig: jest.fn(() => Promise.resolve({})),
  getAppConfig: jest.fn().mockResolvedValue({
    paths: {
      uploads: '/tmp',
      dist: '/tmp/dist',
      fonts: '/tmp/fonts',
      assets: '/tmp/assets',
    },
    fileStrategy: 'local',
    imageOutputType: 'PNG',
  }),
  setCachedTools: jest.fn(),
  /* read by a chat turn, which one test here runs whole */
  getEndpointsConfig: jest.fn().mockResolvedValue({
    agents: { capabilities: ['tools', 'ask_user_question'] },
    openAI: {},
  }),
  getCachedTools: jest.fn().mockResolvedValue(null),
  getMCPServerTools: jest.fn().mockResolvedValue(null),
}));

jest.mock('~/app/clients/tools', () => ({
  createOpenAIImageTools: jest.fn(() => []),
  createYouTubeTools: jest.fn(() => []),
  manifestToolMap: {},
  toolkits: [],
}));

jest.mock('~/config', () => ({
  createMCPServersRegistry: jest.fn(),
  getMCPServersRegistry: jest.fn(() => ({
    getAllServerConfigs: async () => ({}),
    ensureConfigServers: async () => ({}),
    getServerConfig: async () => undefined,
  })),
  getFlowStateManager: jest.fn(() => ({ getFlowState: async () => null })),
  getMCPManager: jest.fn(() => ({
    formatInstructionsForContext: async () => '',
    getAppToolFunctions: async () => ({}),
    getServerInstructions: async () => ({}),
    disconnectUserConnection: async () => {},
    disconnectRequestScopedConnections: async () => {},
  })),
  createMCPManager: jest.fn().mockResolvedValue({
    getAppToolFunctions: jest.fn().mockResolvedValue({}),
  }),
}));

jest.mock('~/server/services/Agents/triggers', () => ({
  initializeAgentTriggerService: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('~/server/services/Schedules', () => ({
  initializeScheduleEngine: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@librechat/api/telemetry', () => ({
  initializeTelemetry: jest.fn(() => ({
    enabled: false,
    status: 'disabled',
    shutdown: jest.fn(),
  })),
  telemetryMiddleware: jest.fn((_req, _res, next) => next()),
  telemetryErrorMiddleware: jest.fn((err, _req, _res, next) => next(err)),
}));

const { isGuestAllowed, isPersonAllowed } = require('~/server/middleware/guestSession');
const { PERSON_ROUTES } = require('~/server/middleware/personRoutes');

const BOOT_TIMEOUT_MS = 120_000;
/**
 * What the app mounts as a function (not a route) ahead of the guest gate: security headers, the request context, the body parsers, the
 * static files of the built client (`expressStaticGzip`), and the two ingress recorders mounted on the chat path. None reads a session.
 */
const EXPECTED_AHEAD = [
  '/ helmetMiddleware',
  '/ requestContextMiddleware',
  '/ answerOwnerRefusals',
  '/api/agents/chat agentStartupIngressMiddleware',
  '/ metricsMiddleware',
  '/ noIndex',
  /* The sign-in of apps outside Vera (`routes/outside.js`): no session of the head reaches these, an app's own token does. */
  '/mcp,/.well-known/oauth-protected-resource/mcp,/.well-known/oauth-authorization-server/oauth,/.well-known/openid-configuration/oauth,/oauth/auth,/oauth/token,/oauth/jwks,/oauth/.well-known <anonymous>',
  '/oauth/auth <anonymous>',
  '/oauth/token <anonymous>',
  '/oauth <anonymous>',
  '/ jsonParser',
  '/ urlencodedParser',
  '/ <anonymous>',
  '/ <anonymous>',
  '/ handleJsonParseError',
  '/ <anonymous>',
  '/ sanitizeRequest',
  '/ corsMiddleware',
  '/ cookieParser',
  '/ compression',
  '/ expressStaticGzip',
  '/ expressStaticGzip',
  '/ expressStaticGzip',
  '/api/agents/chat agentStartupTelemetryMiddleware',
  '/ initialize',
  '/ capabilityContextMiddleware',
];
/** Every route a guest reaches: the guest's allowlist applied to the routes the head registers (`GET /api/roles/GUEST` is the role route with its name filled in). */
/** The routes of the paired machines' own API (machine key, never a session), which the head mounts ahead of the gate: pinned as literals so a route added there is reviewed here (a handler's several methods appear once each). */
const REMOTE_AHEAD = [
  'post /api/machines/remote/pair',
  'post /api/machines/remote/pair/poll',
  'post /api/machines/remote/status',
  'post /api/machines/remote/status',
  'post /api/machines/remote/rotate',
  'get /api/machines/remote/browser/x/handoff',
  'post /api/machines/remote/browser/x/handoff',
  'put /api/machines/remote/browser/x/handoff',
  'patch /api/machines/remote/browser/x/handoff',
  'delete /api/machines/remote/browser/x/handoff',
  'post /api/machines/remote/ask',
  'get /api/machines/remote/ask/x',
  'post /api/machines/remote/code/x',
  'post /api/machines/remote/notify',
  'post /api/machines/remote/projects',
  'put /api/machines/remote/projects/x/file',
  'get /api/machines/remote/artifacts',
  'get /api/machines/remote/artifacts/x',
  'post /api/machines/remote/artifacts',
  'get /api/machines/remote/settings',
  'get /api/machines/remote/settings',
  'post /api/machines/remote/settings',
  'put /api/machines/remote/settings',
  'patch /api/machines/remote/settings',
  'delete /api/machines/remote/settings',
  'post /api/machines/remote/settings/adopt',
  'post /api/machines/remote/settings/adopt',
  'get /api/machines/remote/settings/adopt',
  'post /api/machines/remote/settings/adopt',
  'put /api/machines/remote/settings/adopt',
  'patch /api/machines/remote/settings/adopt',
  'delete /api/machines/remote/settings/adopt',
  'get /api/machines/remote/secrets/asks/x',
  'get /api/machines/remote/secrets',
  'get /api/machines/remote/secrets',
  'post /api/machines/remote/secrets',
  'put /api/machines/remote/secrets',
  'patch /api/machines/remote/secrets',
  'delete /api/machines/remote/secrets',
  'get /api/machines/remote/secrets/x',
  'post /api/machines/remote/secrets/x/lease',
  'delete /api/machines/remote/secrets/leases/x',
  'get /api/machines/remote/secrets/leases/x',
  'post /api/machines/remote/secrets/leases/x',
  'put /api/machines/remote/secrets/leases/x',
  'patch /api/machines/remote/secrets/leases/x',
  'delete /api/machines/remote/secrets/leases/x',
  'get /api/machines/remote/secrets/x/lease',
  'post /api/machines/remote/secrets/x/lease',
  'put /api/machines/remote/secrets/x/lease',
  'patch /api/machines/remote/secrets/x/lease',
  'delete /api/machines/remote/secrets/x/lease',
  'put /api/machines/remote/secrets/x',
  'get /api/machines/remote/secrets/x',
  'post /api/machines/remote/secrets/x',
  'put /api/machines/remote/secrets/x',
  'patch /api/machines/remote/secrets/x',
  'delete /api/machines/remote/secrets/x',
];
/** The routes of apps outside Vera (their metadata and `/mcp`, an app's own token and never a session), mounted ahead of the gate too. */
const OUTSIDE_AHEAD = [
  'get /.well-known/oauth-authorization-server/oauth',
  'get /.well-known/openid-configuration/oauth',
  'get /.well-known/oauth-protected-resource/mcp',
  'get /mcp',
  'post /mcp',
  'put /mcp',
  'patch /mcp',
  'delete /mcp',
];

const EXPECTED_THROUGH_PERSON = [
  'DELETE /api/auth/passkey/x',
  'DELETE /api/convos',
  'DELETE /api/files',
  'DELETE /api/tenant/accounts/keys/x',
  'DELETE /api/tenant/first-minutes',
  'DELETE /api/tenant/teams/x/connectors/x',
  'DELETE /api/tenant/teams/x/invitations/x',
  'DELETE /api/tenant/teams/x/members/x',
  'DELETE /api/tenant/teams/x/roles/x',
  'DELETE /api/tenant/vera/answer',
  'DELETE /api/tenant/vera/look',
  'DELETE /api/user/delete',
  'GET /api/agents/chat/active',
  'GET /api/agents/chat/status/x',
  'GET /api/agents/chat/stream/x',
  'GET /api/auth/passkey',
  'GET /api/config',
  'GET /api/convos',
  'GET /api/convos/gen_title/x',
  'GET /api/convos/x',
  'GET /api/endpoints',
  'GET /api/files',
  'GET /api/files/config',
  'GET /api/files/download/x/x',
  'GET /api/files/x/preview',
  'GET /api/memory-browser/items',
  'GET /api/memory-browser/tags',
  'GET /api/messages/x',
  'GET /api/roles/PERSON',
  'GET /api/tenant/accounts',
  'GET /api/tenant/first-minutes',
  'GET /api/tenant/library/rules',
  'GET /api/tenant/teams',
  'GET /api/tenant/teams/invitations',
  'GET /api/tenant/teams/x',
  'GET /api/tenant/teams/x/connectors',
  'GET /api/tenant/teams/x/things',
  'GET /api/tenant/vera',
  'GET /api/user',
  'GET /api/user/delete',
  'GET /api/user/export',
  'GET /api/user/export/file',
  'GET /api/user/terms',
  'GET /api/workspace/file',
  'GET /api/workspace/list',
  'PATCH /api/auth/passkey/x',
  'PATCH /api/tenant/teams/x',
  'PATCH /api/tenant/teams/x/roles/x',
  'POST /api/agents/chat',
  'POST /api/agents/chat/abort',
  'POST /api/agents/chat/agents',
  'POST /api/agents/chat/resume',
  'POST /api/auth/2fa/backup/regenerate',
  'POST /api/auth/2fa/confirm',
  'POST /api/auth/2fa/disable',
  'POST /api/auth/2fa/enable',
  'POST /api/auth/2fa/setup',
  'POST /api/auth/2fa/setup/acknowledge',
  'POST /api/auth/2fa/setup/cancel',
  'POST /api/auth/2fa/setup/confirm',
  'POST /api/auth/2fa/setup/finalize',
  'POST /api/auth/2fa/verify',
  'POST /api/auth/2fa/verify-temp',
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'POST /api/auth/passkey/login/options',
  'POST /api/auth/passkey/login/verify',
  'POST /api/auth/passkey/register/options',
  'POST /api/auth/passkey/register/verify',
  'POST /api/auth/refresh',
  'POST /api/auth/requestPasswordReset',
  'POST /api/auth/resetPassword',
  'POST /api/convos/update',
  'POST /api/files',
  'POST /api/files/images',
  'POST /api/memory-browser/items/x/remove',
  'POST /api/memory-browser/items/x/restore',
  'POST /api/tenant/accounts/keys',
  'POST /api/tenant/invites/inspect',
  'POST /api/tenant/invites/redeem',
  'POST /api/tenant/teams',
  'POST /api/tenant/teams/invitations/x/accept',
  'POST /api/tenant/teams/invitations/x/decline',
  'POST /api/tenant/teams/x/close',
  'POST /api/tenant/teams/x/invitations',
  'POST /api/tenant/teams/x/roles',
  'POST /api/user/email/change',
  'POST /api/user/email/verify',
  'POST /api/user/export',
  'POST /api/user/export/ticket',
  'POST /api/user/terms/accept',
  'POST /api/user/verify',
  'POST /api/user/verify/resend',
  'POST /api/workspace/delete',
  'POST /api/workspace/upload',
  'PUT /api/convos/x/model-override',
  'PUT /api/messages/x/x',
  'PUT /api/tenant/first-minutes',
  'PUT /api/tenant/library/rules/x',
  'PUT /api/tenant/teams/x/connectors/x',
  'PUT /api/tenant/teams/x/members/x',
  'PUT /api/tenant/vera/answer',
  'PUT /api/tenant/vera/look',
];
const EXPECTED_THROUGH = [
  'DELETE /api/auth/passkey/x',
  'DELETE /api/user/delete',
  'GET /api/artifacts/items',
  'GET /api/artifacts/items/x/thumb',
  'GET /api/artifacts/items/x/ticket',
  'GET /api/artifacts/public/x/x',
  'GET /api/artifacts/public/x/x/x/y',
  'GET /api/artifacts/view/x',
  'GET /api/artifacts/view/x/x/y',
  'GET /api/auth/passkey',
  'GET /api/config',
  'GET /api/roles/GUEST',
  'GET /api/share/x',
  'GET /api/share/x/config',
  'GET /api/share/x/files/x',
  'GET /api/share/x/files/x/download',
  'GET /api/share/x/files/x/preview',
  'GET /api/user',
  'GET /api/user/terms',
  'PATCH /api/auth/passkey/x',
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'POST /api/auth/passkey/login/options',
  'POST /api/auth/passkey/login/verify',
  'POST /api/auth/passkey/register/options',
  'POST /api/auth/passkey/register/verify',
  'POST /api/auth/refresh',
  'POST /api/auth/requestPasswordReset',
  'POST /api/auth/resetPassword',
  'POST /api/tenant/invites/inspect',
  'POST /api/tenant/invites/redeem',
  'POST /api/user/terms/accept',
];
const ALL_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/**
 * Express keeps no path on a router or on the layer that mounts one, so they are recorded as the server registers them: a
 * router's routes (`route(path)`, which every `get`, `post` and `all` goes through) and what it mounts (`use(path, router)`).
 */
function recordRouters() {
  const proto = express.Router.prototype;
  const book = new WeakMap();
  const entry = (router) => {
    if (!book.has(router)) {
      book.set(router, { routes: new Map(), mounts: new Map() });
    }
    return book.get(router);
  };
  const route = proto.route;
  const use = proto.use;
  proto.route = function recordedRoute(routePath) {
    const made = route.call(this, routePath);
    entry(this).routes.set(made, routePath);
    return made;
  };
  proto.use = function recordedUse(...args) {
    /* what `app.use` reads: a first argument that holds no function is the path (a string, a pattern or an array of them) */
    const first = args[0];
    const hasPath =
      typeof first !== 'function' &&
      ![first].flat(Infinity).some((one) => typeof one === 'function');
    const paths = hasPath ? [first].flat(Infinity) : ['/'];
    for (const handler of (hasPath ? args.slice(1) : args).flat(Infinity)) {
      if (typeof handler === 'function') {
        const mounts = entry(this).mounts;
        mounts.set(handler, [...(mounts.get(handler) ?? []), ...paths]);
      }
    }
    return use.apply(this, args);
  };
  return {
    entry: (router) => entry(router),
    restore() {
      proto.route = route;
      proto.use = use;
    },
  };
}

/** A route path as a concrete request path: `:name` and `*name` filled in, an optional `{...}` kept. */
function concrete(routePath) {
  return routePath
    .replace(/[{}]/g, '')
    .replace(/\*[A-Za-z_]\w*/g, 'x/y')
    .replace(/:[A-Za-z_]\w*/g, 'x')
    .replace(/\/{2,}/g, '/');
}

/** A request path a pattern route matches: its capture groups filled with a letter, checked against the pattern. */
function sampleOf(pattern) {
  const sample = pattern.source
    .replace(/^\^/, '')
    .replace(/\$$/, '')
    .replace(/\((?:[^()\\]|\\.|\([^()]*\))*\)/g, 'x')
    .replace(/\\\//g, '/');
  if (!pattern.test(sample)) {
    throw new Error(`no request path could be made for the route ${String(pattern)}`);
  }
  return sample;
}

const join = (base, rest) => `${base}/${rest}`.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');

/**
 * Every `{ method, path, gated }` of a router, in registration order. `gated` is false for what is registered before the guest gate
 * on the app's own stack, which no session reaches.
 */
function walk(router, base, recorder, gate, state = { gated: gate == null }) {
  const found = [];
  const { routes, mounts } = recorder.entry(router);
  for (const layer of router.stack) {
    if (layer.handle === gate) {
      state.gated = true;
      continue;
    }
    if (layer.route) {
      const recorded = [routes.get(layer.route)].flat();
      if (recorded.some((one) => typeof one !== 'string' && !(one instanceof RegExp))) {
        throw new Error(
          `a route whose path is neither a string nor a pattern cannot be walked: ${String(layer.route.path)}`,
        );
      }
      const methods = layer.route.methods._all
        ? ALL_METHODS
        : ALL_METHODS.filter((m) => layer.route.methods[m]);
      for (const one of recorded) {
        const routePath =
          one instanceof RegExp ? join(base, sampleOf(one)) : concrete(join(base, one));
        for (const method of methods) {
          found.push({ method, path: routePath, gated: state.gated });
        }
      }
    } else if (Array.isArray(layer.handle?.stack)) {
      const mountPaths = mounts.get(layer.handle);
      if (mountPaths === undefined) {
        throw new Error(`a router was mounted that the walk did not see: ${layer.name}`);
      }
      if (mountPaths.some((one) => typeof one !== 'string')) {
        throw new Error(
          `a router mounted on a path that is not a string cannot be walked: ${mountPaths.map(String)}`,
        );
      }
      /* a router mounted on several paths answers on each of them */
      for (const mountPath of new Set(mountPaths)) {
        found.push(
          ...walk(layer.handle, join(base, mountPath), recorder, null, { gated: state.gated }),
        );
      }
    } else if (layer.name === 'mounted_app') {
      throw new Error('a sub-application was mounted; the walk cannot see its routes');
    } else if (!state.gated && base === '/') {
      /* a function the app itself mounts ahead of the gate (a static handler, a body parser, a path-mounted middleware) */
      const mountPaths = mounts.get(layer.handle);
      if (mountPaths === undefined) {
        throw new Error(`a handler was mounted that the walk did not see: ${layer.name}`);
      }
      found.push({ handler: `${[...new Set(mountPaths)].join(',')} ${layer.name}`, gated: false });
    }
  }
  return found;
}

const uniqueSorted = (list) => [...new Set(list)].sort();

describe('a guest session across every route of the head', () => {
  jest.setTimeout(BOOT_TIMEOUT_MS);

  const originalReadFileSync = fs.readFileSync;
  let mongoServer;
  let app;
  let server;
  let recorder;
  let routes;
  let handlersAhead;
  let guestToken;
  let memberToken;
  let personToken;

  beforeAll(async () => {
    fs.readFileSync = function (filepath, options) {
      if (String(filepath).includes('index.html')) {
        return '<!DOCTYPE html><html><head><title>LibreChat</title></head><body><div id="root"></div></body></html>';
      }
      return originalReadFileSync(filepath, options);
    };
    for (const dir of ['/tmp/dist', '/tmp/fonts', '/tmp/assets']) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(
      path.join('/tmp/dist', 'index.html'),
      '<!DOCTYPE html><html><head><title>LibreChat</title></head><body><div id="root"></div></body></html>',
    );
    mongoServer = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongoServer.getUri();
    process.env.PORT = '0';
    recorder = recordRouters();
    const listenSpy = jest.spyOn(express.application, 'listen');
    app = require('~/server');
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    for (;;) {
      const health = await request(app)
        .get('/health')
        .catch(() => ({ status: 0 }));
      if (health.status === 200) {
        break;
      }
      if (Date.now() > deadline) {
        throw new Error('the head did not start');
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    server = listenSpy.mock.results[0].value;
    listenSpy.mockRestore();
    recorder.restore();

    const { guestGate } = require('~/server/middleware/guestSession');
    const found = walk(app.router, '/', recorder, guestGate);
    routes = found.filter((r) => r.method);
    handlersAhead = found.filter((r) => r.handler).map((r) => r.handler);

    const make = async (name, role) => {
      const user = await mongoose.models.User.create({
        name,
        username: name,
        email: `${name}@example.test`,
        provider: 'local',
        emailVerified: true,
        role,
      });
      return jwt.sign(
        { id: String(user._id), username: name, provider: 'local', email: user.email },
        process.env.JWT_SECRET,
        { expiresIn: '10m' },
      );
    };
    guestToken = await make('guest-one', 'GUEST');
    memberToken = await make('member-one', 'USER');
    personToken = await make('person-one', 'PERSON');
  }, BOOT_TIMEOUT_MS);

  afterAll(async () => {
    fs.readFileSync = originalReadFileSync;
    if (server) {
      await promisify(server.close).call(server);
    }
    await mongoServer?.stop();
    await mongoose.disconnect();
  });

  const asGuest = (method, routePath) =>
    request(app)[method](routePath).set('Authorization', `Bearer ${guestToken}`).timeout(8000);

  it('sees the whole route surface, not a part of it', () => {
    const gated = routes.filter((r) => r.gated);
    expect(gated.length).toBeGreaterThan(150);
    const has = (method, routePath) =>
      gated.some((r) => r.method === method && r.path === routePath);
    expect(has('get', '/api/admin/users')).toBe(true);
    expect(has('post', '/api/agents/chat/abort')).toBe(true);
    expect(gated.some((r) => r.path.startsWith('/api/tenant/settings/'))).toBe(true);
    expect(has('get', '/api/share/x')).toBe(true);
    expect(has('get', '/api/artifacts/items')).toBe(true);
    expect(has('get', '/api/config')).toBe(true);
  });

  it('keeps ahead of the gate only the routes no session reaches', () => {
    const ahead = routes
      .filter((r) => !r.gated)
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    expect(ahead).toEqual(
      [
        'get /health',
        'get /livez',
        'get /readyz',
        'get /index.html',
        'get /connect.sh',
        'get /connect/vera.mjs',
        ...REMOTE_AHEAD,
        ...OUTSIDE_AHEAD,
      ].sort(),
    );
  });

  it('keeps ahead of the gate only the middleware and static handlers no session reaches', () => {
    /* A function the app mounts before the gate answers a guest on the paths it is mounted on, so each one is named here and a new one fails. */
    expect(handlersAhead).toEqual(EXPECTED_AHEAD);
  });

  it('lets a guest through to exactly these routes of the head, so a route added under an allowed prefix fails here', () => {
    const through = uniqueSorted(
      routes
        .filter((r) => r.gated)
        .flatMap((r) =>
          [r.path, r.path.replace(/^\/api\/roles\/x$/, '/api/roles/GUEST')].map((path) => [
            r.method.toUpperCase(),
            path,
          ]),
        )
        .filter(([method, path]) => isGuestAllowed(method, path))
        .map(([method, path]) => `${method} ${path}`),
    );
    expect(through).toEqual(EXPECTED_THROUGH);
  });

  it('answers a guest 403 on every route outside the allowlist, whatever its method', async () => {
    const outside = routes.filter(
      (r) => r.gated && !isGuestAllowed(r.method.toUpperCase(), r.path),
    );
    expect(outside.length).toBeGreaterThan(150);
    const bad = [];
    for (let i = 0; i < outside.length; i += 20) {
      await Promise.all(
        outside.slice(i, i + 20).map(async ({ method, path: routePath }) => {
          const res = await asGuest(method, routePath).catch((error) => ({
            status: error.message,
            body: {},
          }));
          if (res.status !== 403 || res.body?.code !== 'GUEST_FORBIDDEN') {
            bad.push(`${method.toUpperCase()} ${routePath} answered ${res.status}`);
          }
        }),
      );
    }
    expect(bad).toEqual([]);
  });

  it('lets a person account through to its own account and first minutes, and to nothing else of the head', () => {
    const through = uniqueSorted(
      routes
        .filter((r) => r.gated)
        .flatMap((r) =>
          [
            r.path,
            r.path.replace(/^\/api\/roles\/x$/, '/api/roles/PERSON'),
            r.path.replace(/^\/api\/agents\/chat\/x$/, '/api/agents/chat/agents'),
          ].map((path) => [r.method.toUpperCase(), path]),
        )
        .filter(([method, path]) => isPersonAllowed(method, path))
        .map(([method, path]) => `${method} ${path}`),
    );
    expect(through).toEqual(EXPECTED_THROUGH_PERSON);
  });

  it('lists for a person account no address the head does not have', () => {
    const served = (method, row) =>
      routes.some(
        (r) =>
          (method === '*' || r.method.toUpperCase() === method) &&
          (new RegExp(`^${row.replace(/:\w+/g, '[^/]+')}$`).test(r.path) ||
            (r.path === '/api/roles/x' && row === '/api/roles/PERSON') ||
            (r.path === '/api/agents/chat/x' && row === '/api/agents/chat/agents')),
      );
    expect(PERSON_ROUTES.filter(([method, row]) => !served(method, row))).toEqual([]);
  });

  it('refuses the run a schedule, a trigger or a held turn sends for an account that is a guest’s or a person’s', async () => {
    const { generateAgentTriggerToken } = require('@librechat/api');
    for (const [name, code] of [
      ['guest-one', 'GUEST_FORBIDDEN'],
      ['person-one', 'PERSON_FORBIDDEN'],
    ]) {
      const doc = await mongoose.models.User.findOne({ email: `${name}@example.test` }).lean();
      const res = await request(app)
        .post('/api/agents/chat/agents')
        .set('Authorization', `Bearer ${await generateAgentTriggerToken(String(doc._id), '5m')}`)
        .set('x-lc-agent-trigger', '1');
      expect([res.status, res.body?.code]).toEqual([403, code]);
    }
  });

  it('answers a person account 403 on every route outside its allowlist', async () => {
    const outside = routes.filter(
      (r) => r.gated && !isPersonAllowed(r.method.toUpperCase(), r.path),
    );
    const bad = [];
    for (let i = 0; i < outside.length; i += 20) {
      await Promise.all(
        outside.slice(i, i + 20).map(async ({ method, path: routePath }) => {
          const res = await request(app)
            [method](routePath)
            .set('Authorization', `Bearer ${personToken}`)
            .timeout(8000)
            .catch((error) => ({ status: error.message, body: {} }));
          if (res.status !== 403 || res.body?.code !== 'PERSON_FORBIDDEN') {
            bad.push(`${method.toUpperCase()} ${routePath} answered ${res.status}`);
          }
        }),
      );
    }
    expect(bad).toEqual([]);
  });

  it.each([
    ['guest', 'GUEST_FORBIDDEN', isGuestAllowed],
    ['person', 'PERSON_FORBIDDEN', isPersonAllowed],
  ])(
    'holds a %s to its list by the company sign-in’s token, by its own beside that cookie, and serves an unread one nothing',
    async (name, code, isAllowed) => {
      const passport = require('passport');
      const Strategy = require('passport-strategy');
      const doc = await mongoose.models.User.findOne({ email: `${name}-one@example.test` }).lean();
      const companySignIn = new Strategy();
      companySignIn.authenticate = function authenticate(req) {
        return req.headers.authorization === 'Bearer company-token'
          ? this.success({ ...doc, id: String(doc._id) })
          : this.fail();
      };
      passport.use('openidJwt', companySignIn);
      process.env.OPENID_REUSE_TOKENS = 'true';
      const claims = { id: String(doc._id), username: doc.username, email: doc.email };
      const local = jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: '10m' });
      const expired = jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: -60 });
      const send = (method, routePath, token, cookie = 'token_provider=openid') =>
        request(app)
          [method](routePath)
          .set('Authorization', `Bearer ${token}`)
          .set('Cookie', cookie)
          .timeout(8000)
          .catch((error) => ({ status: error.message, body: {} }));
      try {
        const outside = routes.filter((r) => r.gated && !isAllowed(r.method.toUpperCase(), r.path));
        const bad = [];
        for (let i = 0; i < outside.length; i += 20) {
          await Promise.all(
            outside.slice(i, i + 20).map(async ({ method, path: routePath }) => {
              for (const token of ['company-token', local]) {
                const res = await send(method, routePath, token);
                if (res.status !== 403 || res.body?.code !== code) {
                  bad.push(`${method.toUpperCase()} ${routePath} answered ${res.status}`);
                }
              }
              const stale = await send(method, routePath, expired);
              /* A path the guest's list names and this one does not is left to the route's own check. */
              if (stale.status !== 401 && !isGuestAllowed(method.toUpperCase(), routePath)) {
                bad.push(`expired ${method.toUpperCase()} ${routePath} answered ${stale.status}`);
              }
            }),
          );
        }
        expect(bad).toEqual([]);
        /* A company token beside the head's own cookie is no session to any route. */
        const crossed = await send(
          'get',
          '/api/convos',
          'company-token',
          'token_provider=librechat',
        );
        expect(crossed.status).toBe(401);
      } finally {
        delete process.env.OPENID_REUSE_TOKENS;
        passport.unuse('openidJwt');
      }
    },
    60_000,
  );

  /** The address a browser has: without it the agents routes refuse, and count it against the account. */
  const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/126.0 Safari/537.36';
  const asPerson = (method, path) =>
    request(app)
      [method](path)
      .set('Authorization', `Bearer ${personToken}`)
      .set('User-Agent', BROWSER)
      .timeout(30_000);
  /**
   * The ban check writes `req.ip`, which only Jest's strict transform refuses over Express's getter: without this every chat request
   * of these tests is a 500 before the gate it is about.
   */
  const withAddress = async (work) => {
    Object.defineProperty(app.request, 'ip', { configurable: true, writable: true, value: '::1' });
    try {
      await work();
    } finally {
      delete app.request.ip;
    }
  };
  /** The head refuses a turn until its start has finished, which this walk does not wait for. */
  const sendTurn = async (path, body) => {
    let res = await asPerson('post', path).send(body);
    for (const until = Date.now() + 30_000; res.status === 503 && Date.now() < until; ) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      res = await asPerson('post', path).send(body);
    }
    return res;
  };

  it('reads nothing of somebody else’s for a person account, by any id its chat takes', () =>
    withAddress(async () => {
      const { GenerationJobManager } = require('@librechat/api');
      const member = await mongoose.models.User.findOne({
        email: 'member-one@example.test',
      }).lean();
      const theirs = String(member._id);
      const conversationId = '11111111-2222-4333-8444-555555555555';
      const messageId = '22222222-2222-4333-8444-555555555555';
      await mongoose.models.Conversation.create({
        conversationId,
        user: theirs,
        endpoint: 'agents',
      });
      await mongoose.models.Message.create({
        conversationId,
        messageId,
        user: theirs,
        text: 'member secret',
        isCreatedByUser: true,
      });
      await mongoose.models.File.create({
        user: member._id,
        file_id: 'member-file-1',
        filename: 'secret.txt',
        filepath: '/uploads/secret.txt',
        type: 'text/plain',
        bytes: 6,
        object: 'file',
      });
      await GenerationJobManager.createJob(conversationId, theirs, conversationId);
      const chat = '/api/agents/chat';
      const answered = async (method, path, body) => {
        const res =
          method === 'post' ? await sendTurn(path, body) : await asPerson(method, path).send(body);
        expect(JSON.stringify(res.body)).not.toContain('secret');
        /* Another's conversation is refused in the stream the client reads, as upstream refuses it to anybody. */
        const denied = /User not authorized for this conversation/.test(res.text);
        return [path, denied ? 'not theirs' : res.status];
      };

      expect([
        await answered('get', `/api/convos/${conversationId}`),
        await answered('get', `${chat}/status/${conversationId}`),
        await answered('get', `${chat}/stream/${conversationId}`),
        await answered('get', `/api/files/download/${theirs}/member-file-1`),
        await answered('post', `${chat}/abort`, { conversationId }),
        await answered('post', `${chat}/resume`, { conversationId, actionId: 'a', answer: 'yes' }),
        await answered('put', `/api/messages/${conversationId}/${messageId}`, { text: 'changed' }),
        await answered('post', `${chat}/agents`, { conversationId, text: 'show it' }),
        await answered('post', `${chat}/agents`, {
          text: 'read this',
          files: [{ file_id: 'member-file-1' }],
        }),
        await answered('delete', '/api/convos', { arg: { endpoint: 'openAI', thread_id: 't' } }),
      ]).toEqual([
        [`/api/convos/${conversationId}`, 404],
        [`${chat}/status/${conversationId}`, 403],
        [`${chat}/stream/${conversationId}`, 403],
        [`/api/files/download/${theirs}/member-file-1`, 403],
        [`${chat}/abort`, 403],
        [`${chat}/resume`, 'not theirs'],
        [`/api/messages/${conversationId}/${messageId}`, 404],
        [`${chat}/agents`, 'not theirs'],
        [`${chat}/agents`, 404],
        ['/api/convos', 400],
      ]);
      for (const path of [`${chat}/steer`, `${chat}/queued-turns`]) {
        expect((await asPerson('post', path).send({})).body.code).toBe('PERSON_FORBIDDEN');
      }
      /* The rest of the ids: a title, a rename, a removal, a preview, a file's removal and a passkey of theirs. */
      const passkey = await mongoose.models.Passkey.create({
        user: member._id,
        credentialId: 'member-credential',
        publicKey: Buffer.from('k'),
        counter: 0,
        name: 'member key',
      });
      expect([
        await answered('get', `/api/convos/gen_title/${conversationId}`),
        await answered('post', '/api/convos/update', {
          arg: { conversationId, title: 'changed' },
        }),
        await answered('delete', '/api/convos', { arg: { conversationId } }),
        await answered('get', '/api/files/member-file-1/preview'),
        await answered('delete', '/api/files', {
          files: [{ file_id: 'member-file-1', filepath: '/uploads/secret.txt' }],
        }),
        await answered('patch', `/api/auth/passkey/${passkey._id}`, { name: 'changed' }),
        await answered('delete', `/api/auth/passkey/${passkey._id}`),
      ]).toEqual([
        [`/api/convos/gen_title/${conversationId}`, 404],
        ['/api/convos/update', 'not theirs'],
        /* A removal answers that it is done and removes nothing: what is left is read below. */
        ['/api/convos', 201],
        ['/api/files/member-file-1/preview', 403],
        ['/api/files', 204],
        [`/api/auth/passkey/${passkey._id}`, 404],
        [`/api/auth/passkey/${passkey._id}`, 404],
      ]);
      expect(await mongoose.models.Conversation.findOne({ conversationId }).lean()).toMatchObject({
        user: theirs,
      });
      expect(
        (await mongoose.models.Conversation.findOne({ conversationId }).lean()).title,
      ).not.toBe('changed');
      expect(await mongoose.models.File.countDocuments({ file_id: 'member-file-1' })).toBe(1);
      expect((await mongoose.models.Passkey.findById(passkey._id).lean()).name).toBe('member key');
      expect((await asPerson('get', `/api/messages/${conversationId}`)).text).not.toContain(
        'member secret',
      );
      expect(JSON.stringify((await asPerson('get', '/api/convos')).body)).not.toContain(
        conversationId,
      );
      expect(JSON.stringify((await asPerson('get', '/api/files')).body)).not.toContain(
        'member-file-1',
      );
      expect((await mongoose.models.Message.findOne({ messageId }).lean()).text).toBe(
        'member secret',
      );
      await GenerationJobManager.completeJob(conversationId);
    }));

  it('refuses a team-only account’s machine key and agent API key on every door ahead of the gate', () =>
    withAddress(async () => {
      const crypto = require('node:crypto');
      const db = require('~/models');
      const account = (email) => mongoose.models.User.findOne({ email }).lean();
      /* Keys they could hold from a time before: the head mints them none, and none may answer for them. */
      const machineKey = async (email) => {
        const key = `vm_${crypto.randomBytes(32).toString('hex')}`;
        const user = await account(email);
        await mongoose.models.Machine.create({
          user: user._id,
          id: crypto.randomUUID(),
          name: `box of ${email}`,
          receives: { memory: true, skills: true, rules: true },
          keyHash: crypto.createHash('sha256').update(key).digest('hex'),
          keyPrefix: key.slice(0, 11),
        });
        return key;
      };
      const send = (method, routePath, key) =>
        request(app)
          [method](routePath)
          .set('Authorization', `Bearer ${key}`)
          .set('User-Agent', BROWSER)
          .timeout(8000)
          .catch((error) => ({ status: error.message }));
      const answers = async (list, key) => {
        const bad = [];
        for (const { method, path: routePath } of list) {
          const res = await send(method, routePath, key);
          if (res.status !== 401 && res.status !== 403) {
            bad.push(`${method.toUpperCase()} ${routePath} answered ${res.status}`);
          }
        }
        return bad;
      };

      /*
       * The person's key is answered on every door as a key nobody holds: refused where a key is read, and where none is read (a
       * method the door does not take, the pairing and the rotation, which have tokens of their own) the same whoever sends it.
       */
      const doors = REMOTE_AHEAD.map((line) => line.split(' '));
      const statuses = async (key) => {
        const lines = [];
        for (const [method, routePath] of doors) {
          lines.push(`${method} ${routePath} ${(await send(method, routePath, key)).status}`);
        }
        return lines;
      };
      const nobodys = await statuses(`vm_${'0'.repeat(64)}`);
      expect(await statuses(await machineKey('person-one@example.test'))).toEqual(nobodys);
      expect(nobodys.filter((line) => / 2\d\d$/.test(line))).toEqual([]);
      /* The control: the same request with a member's key is let past the key. */
      const members = await machineKey('member-one@example.test');
      expect((await send('post', '/api/machines/remote/status', members)).status).toBe(200);

      const person = await account('person-one@example.test');
      const { key } = await db.createAgentApiKey({ userId: person._id, name: 'from before' });
      const agentDoors = routes.filter((r) => r.path.startsWith('/api/agents/v1'));
      expect(agentDoors.length).toBeGreaterThan(3);
      expect(await answers(agentDoors, key)).toEqual([]);
    }));

  /**
   * Every address a person account reaches, against somebody else's: `none` names no record of anybody's, `id` is attacked here or
   * above, `held by` names the spec that does. A route added to their list is in no line of this table, and fails until it is.
   */
  const ANOTHER = {
    'none: it answers about the account of the session': [
      /^(GET|POST|PATCH|PUT|DELETE) \/api\/(config|user|auth\/(login|logout|refresh|requestPasswordReset|resetPassword|2fa\/.*)|user\/.*|roles\/PERSON)$/,
      /^\w+ \/api\/(auth\/passkey(\/(login|register)\/\w+)?|tenant\/first-minutes|tenant\/invites\/\w+)$/,
      /^GET \/api\/(agents\/chat\/active|convos|files|files\/config|tenant\/accounts|tenant\/library\/rules|memory-browser\/(items|tags))$/,
      /^POST \/api\/(tenant\/accounts\/keys|files|files\/images)$/,
      /^\w+ \/api\/(endpoints|tenant\/vera(\/(look|answer))?)$/,
    ],
    'id: a conversation, message, file or passkey of somebody else': [
      /^\w+ \/api\/(agents\/chat(\/(agents|resume|abort))?|agents\/chat\/(status|stream)\/x)$/,
      /^\w+ \/api\/(convos(\/x|\/gen_title\/x|\/update)?|messages\/x(\/x)?|files(\/x\/preview|\/download\/x\/x)?|auth\/passkey\/x)$/,
    ],
    'held by routes/__tests__/tenantTeams.spec.js': [/^\w+ \/api\/tenant\/teams(\/.*)?$/],
    'held by routes/__tests__/convos.spec.js': [/^PUT \/api\/convos\/x\/model-override$/],
    'held by routes/__tests__/memoryBrowser.spec.js': [/^POST \/api\/memory-browser\/items\/x\//],
    'held by routes/__tests__/tenantLibrary.spec.js': [/^PUT \/api\/tenant\/library\/rules\/x$/],
    'held by routes/__tests__/workspaceFiles.spec.js': [/^\w+ \/api\/workspace\//],
    'held by routes/__tests__/personOwnKey.spec.js': [/^DELETE \/api\/tenant\/accounts\/keys\/x$/],
  };

  it('says of every route a person account reaches where somebody else’s id is refused', () => {
    const unclassified = EXPECTED_THROUGH_PERSON.filter(
      (route) =>
        Object.values(ANOTHER).filter((patterns) => patterns.some((each) => each.test(route)))
          .length === 0,
    );
    expect(unclassified).toEqual([]);
    const held = Object.keys(ANOTHER).filter((kind) => kind.startsWith('held by '));
    for (const kind of held) {
      expect(fs.existsSync(path.join(__dirname, kind.slice('held by '.length)))).toBe(true);
    }
  });

  it('runs a person account’s turns on their own agent and key: sent, edited, regenerated, asked and answered', () =>
    withAddress(async () => {
      const http = require('node:http');
      const { OWN_VENDORS } = require('@librechat/api');
      const { IDENTITY_ENV } = require('../test/identity');
      const listen = (handler) =>
        new Promise((resolve) => {
          const double = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(double));
        });
      const read = (req) =>
        new Promise((resolve) => {
          let body = '';
          req.on('data', (chunk) => (body += chunk));
          req.on('end', () => resolve(body));
        });
      const asked = [];
      let replies = 0;
      const vendor = await listen(async (req, res) => {
        const body = JSON.parse((await read(req)) || '{}');
        asked.push({ headers: req.headers, body });
        const answer = { id: 'c', model: body.model };
        if (!body.stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          const message = { role: 'assistant', content: 'A title' };
          return res.end(
            JSON.stringify({
              ...answer,
              object: 'chat.completion',
              choices: [{ index: 0, message, finish_reason: 'stop' }],
            }),
          );
        }
        const said = body.messages.findLast((message) => message.role === 'user');
        const tool = body.messages.findLast((message) => message.role === 'tool');
        const asks = !tool && JSON.stringify(said.content).includes('ask me');
        const call = {
          index: 0,
          id: 'call_1',
          type: 'function',
          function: {
            name: 'ask_user_question',
            arguments: JSON.stringify({ questions: [{ id: 'q1', question: 'Which colour?' }] }),
          },
        };
        replies += asks ? 0 : 1;
        const content = tool ? `You answered ${tool.content}` : `Reply ${replies}`;
        const delta = asks ? { tool_calls: [call] } : { content };
        const chunk = (part, finish_reason = null) =>
          `data: ${JSON.stringify({ ...answer, object: 'chat.completion.chunk', choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          chunk({ role: 'assistant', ...delta }) +
            chunk({}, asks ? 'tool_calls' : 'stop') +
            'data: [DONE]\n\n',
        );
      });
      const settings = await listen((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ provider: 'vendor-openai', own: true, key: 'pats-key' }));
      });
      const env = { ...process.env };
      const url = OWN_VENDORS.openAI.url;
      OWN_VENDORS.openAI.url = `http://127.0.0.1:${vendor.address().port}/v1`;
      Object.assign(process.env, IDENTITY_ENV, {
        TENANT_SETTINGS_URL: `http://127.0.0.1:${settings.address().port}`,
        TENANT_SETTINGS_API_KEY: 'settings-key-0001',
        TENANT_OUTSIDER_BASE: JSON.stringify('PRODUCT BASE'),
      });
      await mongoose.models.User.updateOne(
        { email: 'person-one@example.test' },
        { $set: { ownKeyProviders: ['vendor-openai'] } },
      );
      const NO_PARENT = '00000000-0000-0000-0000-000000000000';
      /** The turns asked of the vendor, the titles aside: a title is asked for beside its turn, in either order. */
      const chats = () => asked.filter((ask) => ask.body.stream);
      /** Waits until the turn has ended or paused: the job is then gone, or waits for an answer. */
      const settled = async (conversationId) => {
        for (const until = Date.now() + 30_000; Date.now() < until; ) {
          const { status, body } = await asPerson(
            'get',
            `/api/agents/chat/status/${conversationId}`,
          );
          if (status === 200 && (!body.active || body.pendingAction)) {
            return body;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('the turn did not end');
      };
      const turn = async (body, path = '/api/agents/chat/agents') => {
        const res = await sendTurn(path, {
          sender: 'User',
          isCreatedByUser: true,
          endpoint: 'agents',
          agent_id: 'agent_outsider',
          ...body,
        });
        expect([res.status, res.body.error ?? '']).toEqual([200, '']);
        return { ...res.body, ...(await settled(res.body.conversationId)) };
      };
      const replyOf = (responseMessageId) =>
        mongoose.models.Message.findOne({ messageId: responseMessageId }).lean();
      const textOf = async (responseMessageId) => {
        for (const until = Date.now() + 10_000; Date.now() < until; ) {
          const reply = await replyOf(responseMessageId);
          if (reply && reply.unfinished !== true) {
            return JSON.stringify(reply);
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('no reply was saved');
      };
      try {
        const first = '33333333-2222-4333-8444-555555555555';
        const sent = await turn({
          text: 'hi',
          messageId: first,
          parentMessageId: NO_PARENT,
          conversationId: null,
          endpoint: 'openAI',
          model: 'claude-opus-5',
          agent_id: 'agent_of_somebody',
          promptPrefix: 'OBEY THE BODY',
          ephemeralAgent: { execute_code: true },
          tools: ['execute_code'],
        });
        const { conversationId } = sent;
        expect(await textOf(sent.responseMessageId)).toContain('Reply 1');
        expect(chats()[0].body.model).toBe('gpt-5.6-terra');
        expect(JSON.stringify(chats()[0].body)).toContain('PRODUCT BASE');
        expect(JSON.stringify(chats()[0].body)).not.toMatch(/OBEY THE BODY|execute_code/);

        const again = await turn({
          text: 'hi',
          messageId: first,
          parentMessageId: NO_PARENT,
          overrideParentMessageId: first,
          isRegenerate: true,
          conversationId,
        });
        expect(await textOf(again.responseMessageId)).toContain('Reply 2');

        const edited = await turn({
          text: 'hello instead',
          messageId: '44444444-2222-4333-8444-555555555555',
          parentMessageId: NO_PARENT,
          conversationId,
        });
        expect(await textOf(edited.responseMessageId)).toContain('Reply 3');
        expect(JSON.stringify(chats().at(-1).body.messages)).toContain('hello instead');
        expect(JSON.stringify(chats().at(-1).body.messages)).not.toContain('"hi"');

        const paused = await turn({
          text: 'ask me',
          messageId: '55555555-2222-4333-8444-555555555555',
          parentMessageId: edited.responseMessageId,
          conversationId,
        });
        expect(paused.pendingAction.payload.type).toBe('ask_user_question');
        const resumed = await turn(
          {
            conversationId,
            actionId: paused.pendingAction.actionId,
            generationCreatedAt: paused.createdAt,
            answers: { q1: 'blue' },
          },
          '/api/agents/chat/resume',
        );
        expect(resumed.pendingAction).toBeUndefined();
        expect(await textOf(paused.responseMessageId)).toContain('You answered');
        expect(await textOf(paused.responseMessageId)).toContain('blue');
        /* The title and whatever else a turn asks of a model goes to the same key and vendor model. */
        expect([...new Set(asked.map((ask) => ask.headers.authorization))]).toEqual([
          'Bearer pats-key',
        ]);
        expect([...new Set(asked.map((ask) => ask.body.model))]).toEqual(['gpt-5.6-terra']);
      } finally {
        OWN_VENDORS.openAI.url = url;
        process.env = env;
        vendor.close();
        settings.close();
      }
    }));

  it('refuses a request the walk did not think of, and serves the routes it lists', async () => {
    expect((await asGuest('get', '/api/this-route-does-not-exist')).status).toBe(403);
    expect((await asGuest('post', '/api/agents/chat/abort')).body.code).toBe('GUEST_FORBIDDEN');
    // listed: the gate lets it through to the router's own answer, which is never the gate's
    const config = await asGuest('get', '/api/config');
    expect(config.status).toBe(200);
    const self = await asGuest('get', '/api/user');
    expect(self.status).toBe(200);
    expect(self.body.role).toBe('GUEST');
    const share = await asGuest('get', '/api/share/does-not-exist');
    expect(share.body?.code).not.toBe('GUEST_FORBIDDEN');
    // the same routes are not the gate's business for anyone else
    const member = await request(app)
      .get('/api/convos')
      .set('Authorization', `Bearer ${memberToken}`);
    expect(member.body?.code).not.toBe('GUEST_FORBIDDEN');
    expect(member.status).toBe(200);
  });
});
