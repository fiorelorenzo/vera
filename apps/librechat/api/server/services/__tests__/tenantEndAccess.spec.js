const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { createEndAccess } = require('../tenantEndAccess');
const { createInvites } = require('../tenantInvites');

const ACCESS = {
  owner: 'owner@example.com',
  agents: 'central',
  member: { grants: [], voices: ['*'], connectors: ['*'] },
  roles: [
    {
      name: 'Administrators',
      admin: true,
      members: ['boss@example.com'],
      grants: [],
      voices: ['*'],
    },
    { name: 'Support', members: ['sam@example.com', 'sue@example.com'], grants: [], voices: ['*'] },
    {
      name: 'People managers',
      members: ['pat@example.com'],
      grants: ['users.manage'],
      voices: ['*'],
    },
  ],
};

const actor = (email) => ({ id: `id-${email}`, email });
const ENV = { ...process.env };

describe('ending a person’s access', () => {
  let server;
  let models;
  let methods;
  let endAccess;
  let revokeMachines;
  let clock;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    models = createModels(mongoose);
    methods = createMethods(mongoose, { getCache: () => ({ get: async () => undefined }) });
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
    process.env = ENV;
  });

  beforeEach(async () => {
    process.env = { ...ENV, TENANT_ACCESS: JSON.stringify(ACCESS), ALLOW_EMAIL_LOGIN: 'true' };
    await Promise.all(
      [models.User, models.Session, models.Passkey, models.Token, mongoose.models.TenantInvited]
        .filter(Boolean)
        .map((m) => m.deleteMany({})),
    );
    clock = Date.now();
    revokeMachines = jest.fn(async () => 2);
    endAccess = createEndAccess({
      User: models.User,
      Session: models.Session,
      Passkey: models.Passkey,
      methods: {
        updateUser: (id, update, expected, options) =>
          methods.updateUser(id, update, expected, options),
        awaitAuthUserDocEviction: async () => undefined,
      },
      revokeMachines,
      forgetInvites: async () => undefined,
      now: () => clock,
    });
  });

  const person = (email, extra = {}) =>
    models.User.create({
      email,
      name: email.split('@')[0],
      username: email.split('@')[0],
      provider: 'local',
      emailVerified: true,
      role: 'USER',
      ...extra,
    });

  it('marks the account, re-dates the credential cutoff, ends sessions and passkeys and the machines', async () => {
    const sue = await person('sue@example.com');
    const session = (user, hash) =>
      models.Session.create({
        user: user._id,
        refreshTokenHash: hash,
        expiration: new Date(clock + 1e9),
      });
    await session(sue, 'sue-refresh-1');
    await session(sue, 'sue-refresh-2');
    await models.Passkey.create({
      user: sue._id,
      credentialId: 'cred-1',
      publicKey: Buffer.from('AAAA'),
      counter: 0,
      name: 'phone',
    });
    const other = await person('sam@example.com');
    await session(other, 'sam-refresh-1');

    const done = await endAccess.end({ actor: actor('pat@example.com'), email: 'Sue@Example.com' });

    expect(done).toMatchObject({
      ok: true,
      email: 'sue@example.com',
      userId: String(sue._id),
      machines: 2,
    });
    expect(revokeMachines).toHaveBeenCalledWith(sue._id);
    const after = await models.User.findById(sue._id).lean();
    expect(after.accessEndedAt).toBeInstanceOf(Date);
    expect(after.accessEndedBy).toBe('id-pat@example.com');
    expect(after.credentialsChangedAt.getTime()).toBeGreaterThanOrEqual(
      after.accessEndedAt.getTime(),
    );
    expect(await models.Session.countDocuments({ user: sue._id })).toBe(0);
    expect(await models.Passkey.countDocuments({ user: sue._id })).toBe(0);
    expect(await models.Session.countDocuments({ user: other._id })).toBe(1);
    expect((await models.User.findById(other._id).lean()).accessEndedAt ?? null).toBeNull();
  });

  it('keeps the first time and the first administrator when it runs again after a failure', async () => {
    const sue = await person('sue@example.com');
    await endAccess.end({ actor: actor('pat@example.com'), email: 'sue@example.com' });
    const first = await models.User.findById(sue._id).lean();
    clock += 60_000;
    const again = await endAccess.end({
      actor: actor('boss@example.com'),
      email: 'sue@example.com',
    });
    expect(again.ok).toBe(true);
    const second = await models.User.findById(sue._id).lean();
    expect(second.accessEndedAt).toEqual(first.accessEndedAt);
    expect(second.accessEndedBy).toBe('id-pat@example.com');
    expect(second.credentialsChangedAt.getTime()).toBeGreaterThan(
      first.credentialsChangedAt.getTime(),
    );
  });

  it('refuses the owner, oneself, an address no role lists, and anyone who may not manage them', async () => {
    await person('owner@example.com');
    await person('boss@example.com');
    await person('sue@example.com');
    await person('stranger@example.com');
    const manager = actor('pat@example.com');
    expect(await endAccess.end({ actor: manager, email: 'owner@example.com' })).toMatchObject({
      ok: false,
      status: 403,
      code: 'owner',
    });
    expect(await endAccess.end({ actor: manager, email: 'boss@example.com' })).toMatchObject({
      ok: false,
      status: 403,
      code: 'beyond',
    });
    expect(
      await endAccess.end({ actor: actor('boss@example.com'), email: 'boss@example.com' }),
    ).toMatchObject({ ok: false, status: 403, code: 'self' });
    expect(await endAccess.end({ actor: manager, email: 'stranger@example.com' })).toMatchObject({
      ok: false,
      status: 409,
      code: 'not_listed',
    });
    expect(
      await endAccess.end({ actor: actor('sam@example.com'), email: 'sue@example.com' }),
    ).toMatchObject({ ok: false, status: 403, code: 'forbidden' });
    expect(await models.User.countDocuments({ accessEndedAt: { $ne: null } })).toBe(0);
    expect(revokeMachines).not.toHaveBeenCalled();
  });

  it('drops the pending link and the company sign-in authorisation of the address', async () => {
    process.env.ALLOW_EMAIL_LOGIN = 'false';
    const invites = createInvites({
      Token: models.Token,
      User: models.User,
      createUser: (data) => models.User.create(data),
      roleExists: async () => false,
      deleteAllUserSessions: ({ userId }) => models.Session.deleteMany({ user: userId }),
      now: () => clock,
    });
    const made = await invites.mint({
      actor: actor('boss@example.com'),
      email: 'sue@example.com',
      kind: 'invite',
    });
    expect(made.ok).toBe(true);
    expect(await invites.isInvitedAddress('sue@example.com')).toBe(true);
    const ending = createEndAccess({
      User: models.User,
      Session: models.Session,
      Passkey: models.Passkey,
      methods: { updateUser: methods.updateUser, awaitAuthUserDocEviction: async () => undefined },
      revokeMachines,
      forgetInvites: invites.forget,
    });

    expect(
      (await ending.end({ actor: actor('pat@example.com'), email: 'sue@example.com' })).ok,
    ).toBe(true);

    expect(await invites.inspect(made.token)).toMatchObject({ ok: false, status: 404 });
    expect(await invites.isInvitedAddress('sue@example.com')).toBe(false);
  });

  describe('adding the person again', () => {
    let invites;
    beforeEach(() => {
      invites = createInvites({
        Token: models.Token,
        User: models.User,
        createUser: (data) => models.User.create(data),
        roleExists: async () => false,
        deleteAllUserSessions: ({ userId }) => models.Session.deleteMany({ user: userId }),
        now: () => clock,
      });
    });
    const NEW_PASSWORD = `fresh-${'w'.repeat(10)}`;

    it('makes an invite for an ended account, which has the same account and id back once the link is used', async () => {
      const sue = await person('sue@example.com');
      await endAccess.end({ actor: actor('pat@example.com'), email: 'sue@example.com' });
      expect(
        await invites.mint({
          actor: actor('pat@example.com'),
          email: 'sue@example.com',
          kind: 'reset',
        }),
      ).toMatchObject({ ok: false, code: 'no_account' });

      const made = await invites.mint({
        actor: actor('pat@example.com'),
        email: 'sue@example.com',
        kind: 'invite',
      });
      expect(made).toMatchObject({ ok: true, kind: 'invite' });
      expect(await invites.inspect(made.token)).toMatchObject({ ok: true, kind: 'invite' });
      expect((await models.User.findById(sue._id).lean()).accessEndedAt).toBeInstanceOf(Date);

      const used = await invites.redeem({ token: made.token, password: NEW_PASSWORD });

      expect(used).toMatchObject({ ok: true, kind: 'invite', email: 'sue@example.com' });
      expect(String(used.userId)).toBe(String(sue._id));
      const back = await models.User.findById(sue._id).lean();
      expect(back.accessEndedAt ?? null).toBeNull();
      expect(back.accessEndedBy ?? null).toBeNull();
      expect(await models.User.countDocuments({ email: 'sue@example.com' })).toBe(1);
    });

    it('lifts the end when the invite is made under company sign-in, which has no password to set', async () => {
      process.env.ALLOW_EMAIL_LOGIN = 'false';
      const sue = await person('sue@example.com', { provider: 'openid' });
      await endAccess.end({ actor: actor('pat@example.com'), email: 'sue@example.com' });
      const made = await invites.mint({
        actor: actor('pat@example.com'),
        email: 'sue@example.com',
        kind: 'invite',
      });
      expect(made.ok).toBe(true);
      expect((await models.User.findById(sue._id).lean()).accessEndedAt ?? null).toBeNull();
    });

    it('does not offer a reset or a first link to an account that was never ended', async () => {
      await person('sam@example.com');
      expect(
        await invites.mint({
          actor: actor('pat@example.com'),
          email: 'sam@example.com',
          kind: 'invite',
        }),
      ).toMatchObject({ ok: false, code: 'has_account' });
    });

    it('lists no ended account as one that has signed in, so the row offers an invite again', async () => {
      await person('sue@example.com');
      await person('sam@example.com');
      await endAccess.end({ actor: actor('pat@example.com'), email: 'sue@example.com' });
      const state = await invites.list(actor('pat@example.com'));
      expect(state.accounts).toEqual(['sam@example.com']);
    });
  });
});
