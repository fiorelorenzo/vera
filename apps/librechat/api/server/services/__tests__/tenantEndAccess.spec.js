const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { createEndAccess, tellAccessEnded } = require('../tenantEndAccess');
const { IDENTITY_ENV, coreVerify } = require('../../../test/identity');
const { createInvites } = require('../tenantInvites');
const { markAddress, isEndedAddress } = require('../endedAddresses');
const live = require('../liveConnections');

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
  let tellEnded;
  let clock;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    models = createModels(mongoose);

    if (!models.User.schema.path('accessEndedAt')) {
      throw new Error(
        'The User schema of @librechat/data-schemas has no accessEndedAt: its dist was built before LOR-1465. Run `npm run build` in packages/data-schemas.',
      );
    }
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
      [
        models.User,
        models.Session,
        models.Passkey,
        models.Token,
        mongoose.models.TenantInvited,
        mongoose.models.TenantAccessEnded,
      ]
        .filter(Boolean)
        .map((m) => m.deleteMany({})),
    );
    clock = Date.now();
    revokeMachines = jest.fn(async () => 2);
    tellEnded = jest.fn(async () => undefined);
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
      tellEnded,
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
    await models.User.collection.updateOne(
      { _id: sue._id },
      { $set: { extraRoles: ['sales'], extraRolesFor: 'USER' } },
    );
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
    expect((await models.User.findById(sue._id).lean()).extraRoles).toBeUndefined();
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

  it('stops what a host service runs for them, and names the step when it could not', async () => {
    const sue = await person('sue@example.com');
    const stopRunning = jest
      .fn()
      .mockRejectedValueOnce(new Error('no answer'))
      .mockResolvedValue(undefined);
    const ending = createEndAccess({
      User: models.User,
      Session: models.Session,
      Passkey: models.Passkey,
      methods: { updateUser: methods.updateUser, awaitAuthUserDocEviction: async () => undefined },
      revokeMachines: async () => 0,
      forgetInvites: async () => undefined,
      stopRunning,
    });
    const end = () => ending.end({ actor: actor('pat@example.com'), email: 'sue@example.com' });

    expect((await end()).failures).toEqual(['running']);
    expect((await end()).failures).toEqual([]);
    expect(stopRunning).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: String(sue._id), email: 'sue@example.com' }),
    );
  });

  it('says it with the identity only erasing signs, to the services the render names and no other', async () => {
    const env = { ...process.env, ...IDENTITY_ENV };
    const send = jest.fn(async () => ({ ok: true, status: 200 }));
    const sue = { userId: 'a'.repeat(24), email: 'sue@example.com' };
    await tellAccessEnded(sue, env, send);
    await tellAccessEnded(sue, { ...env, TENANT_ERASURE: JSON.stringify({ services: {} }) }, send);
    expect(send).not.toHaveBeenCalled();

    const url = 'http://127.0.0.1:8330/erase/access-ended';
    const told = { ...env, TENANT_ERASURE: JSON.stringify({ accessEnded: [url] }) };
    await tellAccessEnded(sue, told, send);
    const [[asked, { method, headers }]] = send.mock.calls;
    expect([asked, method]).toEqual([url, 'POST']);
    expect(coreVerify(headers['x-vera-identity'], { aud: 'erasure' }).ok).toBe(true);

    send.mockResolvedValueOnce({ ok: false, status: 503 });
    await expect(tellAccessEnded(sue, told, send)).rejects.toThrow('503');
  });

  it('tells a person once that their access ended, and nobody who never had an account', async () => {
    await person('sue@example.com');
    const end = (email) => endAccess.end({ actor: actor('pat@example.com'), email });
    await end('sue@example.com');
    await end('sue@example.com');
    await end('sam@example.com');
    expect(tellEnded.mock.calls).toEqual([['sue@example.com']]);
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
    expect(await endAccess.end({ actor: manager, email: 'nobody@example.com' })).toMatchObject({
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

  it('ends a person who holds no role any more but still has an account and a session', async () => {
    const gone = await person('gone@example.com');
    const done = await endAccess.end({
      actor: actor('pat@example.com'),
      email: 'gone@example.com',
    });
    expect(done).toMatchObject({ ok: true, userId: String(gone._id) });
    expect((await models.User.findById(gone._id).lean()).accessEndedAt).toBeInstanceOf(Date);
  });

  it('marks a listed address that has no account, so a first company sign-in is refused, and an invite lifts it', async () => {
    const ending = createEndAccess({
      User: models.User,
      Session: models.Session,
      Passkey: models.Passkey,
      methods: { updateUser: methods.updateUser, awaitAuthUserDocEviction: async () => undefined },
      revokeMachines,
      forgetInvites: async () => undefined,
      markAddress,
    });
    const done = await ending.end({ actor: actor('pat@example.com'), email: 'sue@example.com' });
    expect(done).toMatchObject({ ok: true, userId: null, failures: [] });
    expect(await isEndedAddress('Sue@Example.com')).toBe(true);
    process.env.ALLOW_EMAIL_LOGIN = 'false';
    const invites = createInvites({
      Token: models.Token,
      User: models.User,
      createUser: (data) => models.User.create(data),
      roleExists: async () => false,
      deleteAllUserSessions: async () => undefined,
    });
    expect(
      (
        await invites.mint({
          actor: actor('pat@example.com'),
          email: 'sue@example.com',
          kind: 'invite',
        })
      ).ok,
    ).toBe(true);
    expect(await isEndedAddress('sue@example.com')).toBe(false);
  });

  it('runs every step after the mark even when one throws, and names the ones that failed', async () => {
    const sue = await person('sue@example.com');
    const calls = [];
    const note = (name) => async () => {
      calls.push(name);
    };
    const failing = createEndAccess({
      User: models.User,
      Session: {
        deleteMany: async () => {
          throw new Error('boom');
        },
      },
      Passkey: models.Passkey,
      methods: { updateUser: methods.updateUser, awaitAuthUserDocEviction: async () => undefined },
      revokeMachines: async () => {
        calls.push('machines');
        return 1;
      },
      forgetInvites: note('invites'),
      closeConnections: note('connections'),
      abortGenerations: note('generations'),
      forgetPushState: note('push'),
      pauseSchedules: async () => {
        throw new Error('no schedules');
      },
      deleteApiKeys: note('apiKeys'),
      deleteToolLists: note('toolLists'),
    });
    const done = await failing.end({ actor: actor('pat@example.com'), email: 'sue@example.com' });
    expect(done.ok).toBe(true);
    expect(done.failures.sort()).toEqual(['retire', 'schedules']);
    expect(calls).toEqual([
      'machines',
      'connections',
      'generations',
      'push',
      'apiKeys',
      'toolLists',
      'invites',
    ]);
    expect((await models.User.findById(sue._id).lean()).accessEndedAt).toBeInstanceOf(Date);
  });

  it('leaves the grants on their projects, which say what was shared when they are erased', async () => {
    const sue = await person('sue@example.com');
    const projectId = new mongoose.Types.ObjectId();
    await mongoose.models.ChatProject.collection.insertOne({
      _id: projectId,
      user: String(sue._id),
    });
    await mongoose.models.AclEntry.collection.insertOne({
      resourceType: 'project',
      resourceId: projectId,
      principalType: 'role',
      principalId: 'USER',
    });

    await endAccess.end({ actor: actor('pat@example.com'), email: 'sue@example.com' });

    expect(
      await mongoose.models.AclEntry.collection.countDocuments({ resourceId: projectId }),
    ).toBe(1);
  });

  it('deletes the chats the person shared, and names the step when it fails so asking again repeats it', async () => {
    const sue = await person('sue@example.com');
    const deleteSharedLinks = jest
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue({ deletedCount: 2 });
    const ending = createEndAccess({
      User: models.User,
      Session: models.Session,
      Passkey: models.Passkey,
      methods: { updateUser: methods.updateUser, awaitAuthUserDocEviction: async () => undefined },
      revokeMachines: async () => 0,
      forgetInvites: async () => undefined,
      deleteSharedLinks,
    });

    const first = await ending.end({ actor: actor('pat@example.com'), email: 'sue@example.com' });
    expect(first.failures).toEqual(['sharedLinks']);
    const again = await ending.end({ actor: actor('pat@example.com'), email: 'sue@example.com' });
    expect(again.failures).toEqual([]);
    expect(deleteSharedLinks).toHaveBeenCalledTimes(2);
    expect(String(deleteSharedLinks.mock.calls[1][0])).toBe(String(sue._id));
  });

  it('closes the connections the person holds open, once', () => {
    const closed = jest.fn();
    const other = jest.fn();
    live.watch('u1', closed);
    const unwatch = live.watch('u2', other);
    unwatch();
    expect(live.closeUser('u1')).toBe(1);
    expect(live.closeUser('u1')).toBe(0);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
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
