/**
 * The apps a person let in, listed and closed (docs/develop/outside-doors.md, "Who is in"), over real HTTP: the head's routes, the real
 * authorization server's tokens and an in-memory database.
 */
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const passport = require('passport');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { IDENTITY_ENV } = require('../../../test/identity');

const CLAUDE = 'https://claude.ai/oauth/claude-code-client-metadata';
const OTHER = 'https://agenda.example/oauth/client.json';

let mongo;
let server;
let origin;
let models;
let users;

const person = (email, role = 'USER') =>
  models.User.create({ email, name: email.split('@')[0], role, provider: 'local' });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  models = require('~/db/models');

  const app = express();
  app.set('trust proxy', 1);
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
  app.use(passport.initialize());
  passport.use(require('~/strategies/jwtStrategy')());
  app.use(require('~/server/middleware/guestSession').guestGate);
  app.use('/api/tenant/outside/apps', require('~/server/routes/outsideApps'));
  server = await new Promise((resolve) => {
    const made = http.createServer(app).listen(0, '127.0.0.1', () => resolve(made));
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, { DOMAIN_SERVER: origin, ...IDENTITY_ENV });
}, 120_000);

afterAll(async () => {
  await new Promise((done) => server.close(done));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['*'] },
    roles: [
      {
        name: 'staff',
        members: ['ada@example.com', 'bea@example.com'],
        grants: ['outside.connect'],
      },
    ],
  });
  process.env.TENANT_OUTSIDE = JSON.stringify({ maxDays: 30, functions: {} });
  const collections = await mongoose.connection.db.collections();
  await Promise.all(
    collections
      .filter((collection) => collection.collectionName !== 'tenantoutsidekeys')
      .map((collection) => collection.deleteMany({})),
  );
  users = { ada: await person('ada@example.com'), bea: await person('bea@example.com') };
});

/** An access given and a token of it, as the sign-in makes them. */
async function connect(user, clientId = CLAUDE, name = 'Claude Code') {
  const { outsideConfig } = require('~/server/services/outside/config');
  const { providerFor } = require('~/server/services/outside/provider');
  const access = require('~/server/services/outside/access');
  const config = outsideConfig();
  const provider = await providerFor(config);
  const accountId = String(user._id);
  const grant = new provider.Grant({ accountId, clientId });
  grant.addResourceScope(config.resource, 'mcp');
  const grantId = await grant.save();
  await access.give({
    user: { id: accountId, email: user.email },
    grantId,
    clientId,
    name,
    days: 7,
  });
  const token = new provider.AccessToken({
    accountId,
    grantId,
    client: { clientId },
    scope: 'mcp',
  });
  token.resourceServer = new provider.ResourceServer(config.resource, {
    scope: 'mcp',
    audience: config.resource,
    accessTokenFormat: 'opaque',
  });
  return { token: await token.save(), grantId };
}

const session = (user) =>
  jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET, { expiresIn: '1m' });

const apps = (user, method = 'GET', id = '') =>
  fetch(`${origin}/api/tenant/outside/apps${id && `/${id}`}`, {
    method,
    headers: { authorization: `Bearer ${session(user)}` },
  });

const mcp = ({ token }) =>
  fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }).then((response) => response.status);

const listed = async (user) => (await (await apps(user)).json()).apps;

describe('who is in', () => {
  it('lists the person’s own apps with who publishes them, their end and last call, and nobody else’s', async () => {
    const claude = await connect(users.ada);
    await connect(users.ada, OTHER, 'Agenda');
    await connect(users.bea);
    await require('~/server/services/outside/calls').recordCall({
      userId: String(users.ada._id),
      grantId: claude.grantId,
      clientId: CLAUDE,
      tool: 'recall',
      function: 'memory',
      outcome: 'ok',
    });

    const shown = await listed(users.ada);
    expect(shown.map(({ name, publisher, known }) => [name, publisher, known]).sort()).toEqual([
      ['Agenda', 'agenda.example', false],
      ['Claude Code', 'claude.ai', true],
    ]);
    const first = shown.find((app) => app.id === claude.grantId);
    expect(first.lastUsedAt).not.toBeNull();
    expect(first.endedAt).toBeNull();
    expect(shown.find((app) => app.id !== claude.grantId).lastUsedAt).toBeNull();
  });

  it('D5: closing one refuses its next call and leaves the others, and it is listed as closed', async () => {
    const claude = await connect(users.ada);
    const agenda = await connect(users.ada, OTHER, 'Agenda');
    expect(await mcp(claude)).toBe(200);

    expect((await apps(users.ada, 'DELETE', claude.grantId)).status).toBe(200);
    expect(await mcp(claude)).toBe(401);
    expect(await mcp(agenda)).toBe(200);
    const ended = (await listed(users.ada)).find((app) => app.id === claude.grantId);
    expect(ended.endedReason).toBe('closed');
    expect((await apps(users.ada, 'DELETE', claude.grantId)).status).toBe(404);
  });

  it('closes nobody else’s access, and says the same of one that is not there', async () => {
    const bea = await connect(users.bea);
    expect((await apps(users.ada, 'DELETE', bea.grantId)).status).toBe(404);
    expect((await apps(users.ada, 'DELETE', 'nothing')).status).toBe(404);
    expect(await mcp(bea)).toBe(200);
  });

  it('closes all of one person’s at once, at the next call of each', async () => {
    const mine = [await connect(users.ada), await connect(users.ada, OTHER, 'Agenda')];
    const bea = await connect(users.bea);

    expect(await (await apps(users.ada, 'DELETE')).json()).toEqual({ closed: 2 });
    expect(await Promise.all(mine.map(mcp))).toEqual([401, 401]);
    expect(await mcp(bea)).toBe(200);
    expect(await (await apps(users.ada, 'DELETE')).json()).toEqual({ closed: 0 });
  });

  it('lets a person whose role may no longer let apps in still see and close, never a guest, and nothing with the feature off', async () => {
    await connect(users.ada);
    process.env.TENANT_ACCESS = JSON.stringify({
      owner: 'owner@example.com',
      member: { grants: [], voices: ['*'], connectors: ['*'] },
      roles: [],
    });
    expect((await apps(users.ada)).status).toBe(200);
    expect((await apps(users.ada, 'DELETE')).status).toBe(200);

    const guest = await person('guest@example.com', 'GUEST');
    expect((await apps(guest)).status).toBe(403);
    delete process.env.TENANT_OUTSIDE;
    expect((await apps(users.ada)).status).toBe(404);
  });
});

describe('what an app remembered', () => {
  let gate;
  const asked = [];
  let held;
  let status;

  beforeAll(async () => {
    gate = await new Promise((resolve) => {
      const made = http
        .createServer((req, res) => {
          const chunks = [];
          req.on('data', (chunk) => chunks.push(chunk));
          req.on('end', () => {
            const url = new URL(req.url, 'http://gate.invalid');
            const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
            asked.push({ path: url.pathname, auth: req.headers.authorization, body });
            const tags = url.searchParams.getAll('tag');
            const answer = body
              ? { saved: 0, removed: 2 }
              : { counts: Object.fromEntries(tags.map((tag) => [tag, held(tag)])) };
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(answer));
          });
        })
        .listen(0, '127.0.0.1', () => resolve(made));
    });
    process.env.TENANT_MEMORY_GATE_URL = `http://127.0.0.1:${gate.address().port}`;
    process.env.MEMORY_GATE_KEY = 'gate-key';
  });
  afterAll(async () => {
    delete process.env.TENANT_MEMORY_GATE_URL;
    delete process.env.MEMORY_GATE_KEY;
    await new Promise((done) => gate.close(done));
  });
  beforeEach(() => {
    asked.length = 0;
    status = 200;
    process.env.TENANT_ACCESS = JSON.stringify({
      owner: 'owner@example.com',
      member: { grants: [], voices: ['*'], connectors: ['*'] },
      roles: [{ name: 'staff', members: ['ada@example.com'], grants: ['outside.connect'] }],
      memoryServer: { name: 'memory', identity: 'vera-owner' },
    });
  });

  const forget = (user, id, body) =>
    fetch(`${origin}/api/tenant/outside/apps/${id}/memories`, {
      method: 'POST',
      headers: { authorization: `Bearer ${session(user)}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('counts by each access’s own tag, so another app of the same name is untouched', async () => {
    const first = await connect(users.ada);
    const second = await connect(users.ada);
    const { accessTag } = require('~/server/services/outside/functions');
    held = (tag) => ({ saved: tag === accessTag(first.grantId) ? 3 : 0, removed: 0 });
    const shown = await listed(users.ada);
    expect(Object.fromEntries(shown.map((each) => [each.id, each.memories]))).toEqual({
      [first.grantId]: { saved: 3, removed: 0 },
      [second.grantId]: undefined,
    });
    expect(accessTag(first.grantId)).not.toBe(accessTag(second.grantId));

    const answer = await forget(users.ada, first.grantId, { remove: true });
    expect(await answer.json()).toEqual({ saved: 0, removed: 2 });
    expect(asked.at(-1)).toMatchObject({
      path: `/remembered/vera-owner-${users.ada._id}`,
      auth: 'Bearer gate-key',
      body: { tag: accessTag(first.grantId), action: 'remove' },
    });
  });

  it('asks about more than fifty accesses a few at a time, and says when the memory is paused', async () => {
    const access = require('~/server/services/outside/access');
    for (let n = 0; n < 60; n += 1) {
      await access.give({
        user: { id: String(users.ada._id), email: users.ada.email },
        grantId: `grant-${n}`,
        clientId: CLAUDE,
        name: 'Claude Code',
        days: 1,
      });
    }
    held = () => ({ saved: 1, removed: 0 });
    expect((await listed(users.ada)).filter((each) => each.memories?.saved === 1)).toHaveLength(60);
    expect(asked).toHaveLength(2);

    status = 423;
    expect((await listed(users.ada))[0].memories).toEqual({ paused: true });
    expect((await forget(users.ada, 'grant-0', { remove: true })).status).toBe(423);
    status = 202;
    expect((await forget(users.ada, 'grant-0', { remove: true })).status).toBe(202);
  });

  it('is nobody else’s to remove, and needs to be said which way', async () => {
    const claude = await connect(users.ada);
    held = () => ({ saved: 1, removed: 0 });
    asked.length = 0;
    expect((await forget(users.bea, claude.grantId, { remove: true })).status).toBe(404);
    expect((await forget(users.ada, claude.grantId, {})).status).toBe(400);
    expect(asked).toEqual([]);
  });
});
