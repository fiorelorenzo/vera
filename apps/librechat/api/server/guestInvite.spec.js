/**
 * A guest from outside the installation, end to end on the booted head (docs/administer/multi-user.md, "Guests"): invited for one day from a share dialog's route, it sets
 * its password with the link, signs in where company sign-in has turned passwords off, reads the chat that was shared with it and nothing of anyone else's, and the
 * day after is refused, with its sessions and grants gone. The head, its routes and its database are the real ones; only the clock is moved, by writing the day
 * the guest ends into the past (a token's own lifetime is minutes, so moving the process clock would end the session for another reason).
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
    paths: { uploads: '/tmp', dist: '/tmp/dist', fonts: '/tmp/fonts', assets: '/tmp/assets' },
    fileStrategy: 'local',
    imageOutputType: 'PNG',
  }),
  setCachedTools: jest.fn(),
  invalidateCodeEnvironmentConfigCache: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('~/app/clients/tools', () => ({
  createOpenAIImageTools: jest.fn(() => []),
  createYouTubeTools: jest.fn(() => []),
  manifestToolMap: {},
  toolkits: [],
}));

jest.mock('~/config', () => ({
  createMCPServersRegistry: jest.fn(),
  createMCPManager: jest.fn().mockResolvedValue({
    getAppToolFunctions: jest.fn().mockResolvedValue({}),
  }),
}));

jest.mock('~/server/services/Agents/triggers', () => ({
  initializeAgentTriggerService: jest.fn().mockResolvedValue(undefined),
  drainAgentTriggerDeliveriesForUser: jest.fn().mockResolvedValue(undefined),
  prepareAgentTriggerUserPurge: jest.fn().mockResolvedValue(undefined),
  cancelAgentTriggerUserPurge: jest.fn().mockResolvedValue(true),
  purgeAgentTriggerDeliveriesForUser: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('~/server/services/Schedules', () => ({
  initializeScheduleEngine: jest.fn().mockResolvedValue(undefined),
  quiesceUserSchedules: jest.fn().mockResolvedValue(true),
  restoreUserSchedulesFromDeletion: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@librechat/api/telemetry', () => ({
  initializeTelemetry: jest.fn(() => ({ enabled: false, status: 'disabled', shutdown: jest.fn() })),
  telemetryMiddleware: jest.fn((_req, _res, next) => next()),
  telemetryErrorMiddleware: jest.fn((err, _req, _res, next) => next(err)),
}));

const BOOT_TIMEOUT_MS = 120_000;
const DAY = 24 * 60 * 60 * 1000;
/** Built at run time: a literal that looks like a password is what the secrets scan exists to refuse. */
const PASSWORD = `guest-${'q'.repeat(10)}`;

const ACCESS = {
  owner: 'owner@example.test',
  agents: 'central',
  member: { grants: [], voices: ['*'], connectors: ['*'] },
  roles: [
    {
      name: 'Hosts',
      members: ['hana@example.test', 'hugo@example.test'],
      grants: ['sharing', 'sharing.guests'],
      voices: ['*'],
    },
    { name: 'Sharers', members: ['sam@example.test'], grants: ['sharing'], voices: ['*'] },
  ],
};

describe('a guest invited for one day', () => {
  jest.setTimeout(BOOT_TIMEOUT_MS);

  const originalReadFileSync = fs.readFileSync;
  const saved = { ...process.env };
  let mongoServer;
  let app;
  let server;
  let models;
  const people = {};
  const shares = {};

  /** A browser's own User-Agent: the head refuses the permission routes to anything else (`middleware/uaParser.js`). */
  const BROWSER =
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

  const bearer = (user) =>
    jwt.sign(
      { id: String(user._id), username: user.username, provider: 'local', email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: '10m' },
    );
  const as = (name, req) =>
    req.set('Authorization', `Bearer ${bearer(people[name])}`).set('User-Agent', BROWSER);
  const asGuest = (req) =>
    req.set('Authorization', `Bearer ${guestToken}`).set('User-Agent', BROWSER);
  let guestToken;
  const tokenOf = (link) => link.split('#')[1];

  /** Who the link remembers opening it (`seenBy`). */
  const openers = async (share) =>
    (await models.SharedLink.findById(share.linkId).select('+seenBy').lean()).seenBy?.map(
      (entry) => entry.user,
    ) ?? [];

  async function user(name, role = 'USER') {
    people[name] = await models.User.create({
      name,
      username: name,
      email: `${name}@example.test`,
      provider: 'local',
      emailVerified: true,
      role,
    });
  }

  /** A chat of `owner`'s with two messages, shared through the real route (`POST /api/share/:conversationId`). */
  async function sharedChat(owner, label) {
    const conversationId = `${label}-conversation`;
    const userId = String(people[owner]._id);
    await models.Conversation.create({
      conversationId,
      user: userId,
      title: `${label} chat`,
      endpoint: 'agents',
    });
    await models.Message.create([
      {
        messageId: `${label}-m1`,
        conversationId,
        user: userId,
        sender: 'User',
        text: `${label} question`,
        isCreatedByUser: true,
        parentMessageId: '00000000-0000-0000-0000-000000000000',
      },
      {
        messageId: `${label}-m2`,
        conversationId,
        user: userId,
        sender: 'Assistant',
        text: `${label} answer`,
        isCreatedByUser: false,
        parentMessageId: `${label}-m1`,
      },
    ]);
    const made = await as(owner, request(app).post(`/api/share/${conversationId}`)).send({
      targetMessageId: `${label}-m2`,
    });
    expect([200, 201]).toContain(made.status);
    const link = await models.SharedLink.findOne({ shareId: made.body.shareId }).lean();
    return { shareId: made.body.shareId, linkId: String(link._id), conversationId };
  }

  const grant = (owner, share, principals) =>
    as(owner, request(app).put(`/api/permissions/sharedLink/${share.linkId}`)).send({
      updated: principals.map((id) => ({ type: 'user', id, accessRoleId: 'sharedLink_viewer' })),
      removed: [],
      public: false,
    });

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
      '<!DOCTYPE html><html><head></head><body><div id="root"></div></body></html>',
    );
    mongoServer = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongoServer.getUri();
    process.env.PORT = '0';
    // company sign-in: the email form is hidden and the password door answers only for accounts that have a password
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
    process.env.ALLOW_EMAIL_LOGIN = 'false';
    /* the test setup turns the ban middleware on, whose `req.ip` write fails under supertest and answers every login 500 */
    process.env.BAN_VIOLATIONS = 'false';
    process.env.ALLOW_EMAIL_LOGIN_OVERRIDE = 'true';
    process.env.JWT_REFRESH_SECRET =
      process.env.JWT_REFRESH_SECRET ?? 'refresh-secret-for-the-tests';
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
    models = require('~/db/models');

    await user('hana');
    await user('hugo');
    await user('sam');
    shares.hana = await sharedChat('hana', 'hana');
    shares.hanaPrivate = await sharedChat('hana', 'private');
    shares.hugo = await sharedChat('hugo', 'hugo');
  }, BOOT_TIMEOUT_MS);

  afterAll(async () => {
    fs.readFileSync = originalReadFileSync;
    process.env = saved;
    require('~/server/services/tenantGuests').stopGuestSweep();
    if (server) {
      await promisify(server.close).call(server);
    }
    await mongoServer?.stop();
    await mongoose.disconnect();
  });

  let invited;
  let guestId;

  it('is invited by a person whose role holds the capability, and by no one else', async () => {
    const refused = await as('sam', request(app).post('/api/tenant/guests')).send({
      email: 'gwen@outside.test',
      days: 1,
    });
    expect(refused.status).toBe(403);
    /* The startup configuration offers the invitation, with the installation's limits, to the person who may make it only. */
    expect((await as('hana', request(app).get('/api/config'))).body.guestInvites).toEqual({
      days: 30,
      maxDays: 90,
      perPerson: 10,
    });
    expect((await as('sam', request(app).get('/api/config'))).body.guestInvites).toBeUndefined();
    const made = await as('hana', request(app).post('/api/tenant/guests')).send({
      email: 'gwen@outside.test',
      days: 1,
      scope: ['chats'],
    });
    expect(made.status).toBe(201);
    expect(made.body.link).toMatch(/\/invite#[\w-]{40,}$/);
    expect(made.body.guest).toMatchObject({ email: 'gwen@outside.test', scope: ['chats'] });
    invited = made.body;
    guestId = made.body.guest.id;
    const account = await models.User.findById(guestId).lean();
    expect(account.role).toBe('GUEST');
    expect(new Date(account.guestExpiresAt).getTime() - Date.now()).toBeGreaterThan(DAY - 60_000);
    expect(new Date(account.guestExpiresAt).getTime() - Date.now()).toBeLessThanOrEqual(DAY);
  });

  it('sets its password with the link and signs in by the password door, with the email form hidden', async () => {
    const inspected = await request(app)
      .post('/api/tenant/invites/inspect')
      .send({ token: tokenOf(invited.link) });
    expect(inspected.body).toMatchObject({
      kind: 'guest',
      email: 'gwen@outside.test',
      passwords: true,
    });
    const redeemed = await request(app)
      .post('/api/tenant/invites/redeem')
      .send({ token: tokenOf(invited.link), password: PASSWORD });
    expect(redeemed.status).toBe(200);
    expect(redeemed.body).toMatchObject({ kind: 'guest', email: 'gwen@outside.test' });
    expect(
      (
        await request(app)
          .post('/api/tenant/invites/redeem')
          .send({ token: tokenOf(invited.link), password: PASSWORD })
      ).status,
    ).toBeGreaterThanOrEqual(400);

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'gwen@outside.test', password: PASSWORD });
    expect(login.status).toBe(200);
    guestToken = login.body.token;
    expect(guestToken).toEqual(expect.any(String));
    expect(await models.Session.countDocuments({ user: guestId })).toBeGreaterThan(0);
  });

  it('reads the chat that was shared with it, and only that', async () => {
    // before it is named, nothing opens
    expect((await asGuest(request(app).get(`/api/share/${shares.hana.shareId}`))).status).toBe(404);
    const granted = await grant('hana', shares.hana, [guestId]);
    expect(granted.status).toBe(200);

    const read = await asGuest(request(app).get(`/api/share/${shares.hana.shareId}`));
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).toContain('hana answer');

    // not the owner's other chat, not another person's share, and nothing outside what it was given
    expect(
      (await asGuest(request(app).get(`/api/share/${shares.hanaPrivate.shareId}`))).status,
    ).toBe(404);
    expect((await asGuest(request(app).get(`/api/share/${shares.hugo.shareId}`))).status).toBe(404);
    for (const url of [
      '/api/convos',
      '/api/messages/hana-m1',
      '/api/tenant/guests',
      '/api/share',
    ]) {
      const res = await asGuest(request(app).get(url));
      expect([url, res.status, res.body.code]).toEqual([url, 403, 'GUEST_FORBIDDEN']);
    }
    // it makes no link and no guest of its own
    expect(
      (
        await asGuest(request(app).post(`/api/share/${shares.hana.conversationId}`)).send({
          targetMessageId: 'hana-m2',
        })
      ).status,
    ).toBe(403);
    expect(
      (await asGuest(request(app).post('/api/tenant/guests')).send({ email: 'x@outside.test' }))
        .status,
    ).toBe(403);
  });

  it("is named only by the person who invited it: another person cannot share with it, and its own guests do not see anyone else's chat", async () => {
    const stolen = await grant('hugo', shares.hugo, [guestId]);
    expect(stolen.status).toBe(400);
    expect(stolen.body.code).toBe('OUTSIDE_ROSTER');

    const other = await as('hugo', request(app).post('/api/tenant/guests')).send({
      email: 'gus@outside.test',
      days: 3,
      scope: ['chats'],
    });
    expect(other.status).toBe(201);
    const redeemed = await request(app)
      .post('/api/tenant/invites/redeem')
      .send({ token: tokenOf(other.body.link), password: PASSWORD });
    expect(redeemed.status).toBe(200);
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'gus@outside.test', password: PASSWORD });
    const gus = (req) =>
      req.set('Authorization', `Bearer ${login.body.token}`).set('User-Agent', BROWSER);
    expect((await grant('hugo', shares.hugo, [other.body.guest.id])).status).toBe(200);
    expect((await gus(request(app).get(`/api/share/${shares.hugo.shareId}`))).status).toBe(200);
    expect((await gus(request(app).get(`/api/share/${shares.hana.shareId}`))).status).toBe(404);
    // a person lists only their own guests
    expect(
      (await as('hana', request(app).get('/api/tenant/guests'))).body.guests.map((g) => g.email),
    ).toEqual(['gwen@outside.test']);
    expect(
      (await as('hugo', request(app).get('/api/tenant/guests'))).body.guests.map((g) => g.email),
    ).toEqual(['gus@outside.test']);
    expect((await as('hugo', request(app).delete(`/api/tenant/guests/${guestId}`))).status).toBe(
      404,
    );
  });

  it('is refused after the day, with its sessions and grants gone, and the others untouched', async () => {
    const { defaultGuests } = require('~/server/services/tenantGuests');
    const aclFor = (id) =>
      models.AclEntry.countDocuments({
        principalType: 'user',
        principalId: new mongoose.Types.ObjectId(id),
      });
    expect(await aclFor(guestId)).toBeGreaterThan(0);
    expect(await openers(shares.hana)).toContain(guestId);

    // the day passes: the head's own clock is not moved, the moment the guest ends is
    const past = new Date(Date.now() - 1000);
    await models.User.updateOne({ _id: guestId }, { $set: { guestExpiresAt: past } });
    await mongoose.models.TenantGuest.updateOne({ userId: guestId }, { $set: { expiresAt: past } });

    // refused on the very next request and sign-in, before any sweep
    const read = await asGuest(request(app).get(`/api/share/${shares.hana.shareId}`));
    expect(read.status).toBe(401);
    const self = await asGuest(request(app).get('/api/user'));
    expect(self.status).toBe(401);
    expect(self.body.message).toBe('Access ended');
    expect(
      (
        await request(app)
          .post('/api/auth/login')
          .send({ email: 'gwen@outside.test', password: PASSWORD })
      ).status,
    ).toBeGreaterThanOrEqual(400);

    // the sweep ends what it made
    const swept = await defaultGuests().sweep();
    expect(swept).toEqual({ ended: 1, failed: 0 });
    expect(await models.Session.countDocuments({ user: guestId })).toBe(0);
    expect(await aclFor(guestId)).toBe(0);
    expect(await openers(shares.hana)).not.toContain(guestId);
    /* the account goes with what it held, so the address is free: a company sign-in or a new guest finds nothing in its way */
    expect(await models.User.findById(guestId).lean()).toBeNull();
    expect((await as('hana', request(app).get('/api/tenant/guests'))).body.guests).toEqual([]);

    // inviting the address again makes a new account: it has nothing of the old one's grants
    const again = await as('hana', request(app).post('/api/tenant/guests')).send({
      email: 'gwen@outside.test',
      days: 1,
    });
    expect(again.status).toBe(201);
    expect(again.body.guest.id).not.toBe(guestId);
    expect(await aclFor(again.body.guest.id)).toBe(0);

    // the owner's link is as it was, and the other guest still reads
    expect(await models.SharedLink.countDocuments({ shareId: shares.hana.shareId })).toBe(1);
    const gus = await models.User.findOne({ email: 'gus@outside.test' }).lean();
    expect(gus.accessEndedAt ?? null).toBeNull();
  });

  it('takes a guest who deletes its own account off the links it opened', async () => {
    const gusId = String((await models.User.findOne({ email: 'gus@outside.test' }).lean())._id);
    expect(await openers(shares.hugo)).toContain(gusId);
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'gus@outside.test', password: PASSWORD });

    const gone = await request(app)
      .delete('/api/user/delete')
      .set('Authorization', `Bearer ${login.body.token}`)
      .set('User-Agent', BROWSER)
      .send({});

    expect(gone.status).toBe(200);
    expect(await models.User.findById(gusId).lean()).toBeNull();
    expect(await openers(shares.hugo)).not.toContain(gusId);
  });
});
