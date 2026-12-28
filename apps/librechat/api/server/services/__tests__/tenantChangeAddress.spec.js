const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { createChangeAddress } = require('../tenantChangeAddress');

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
    { name: 'Support', members: ['sue@example.com', 'sid@example.com'], grants: [], voices: ['*'] },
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

describe('changing a person’s address', () => {
  let server;
  let models;
  let methods;
  let askSettings;
  let forgetInvites;
  let changeAddress;
  let updates;
  let devices;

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
    process.env = { ...ENV, TENANT_ACCESS: JSON.stringify(ACCESS) };
    await models.User.deleteMany({});
    updates = [];
    // The Settings service: it judges (dry run) and then changes. A test replaces `askSettings` to make it refuse.
    askSettings = jest.fn(async ({ dryRun }) => ({
      ok: true,
      data: dryRun
        ? { dryRun: true, unchanged: false, userIds: [] }
        : { unchanged: false, userIds: [], job: { id: 'job-1' } },
    }));
    forgetInvites = jest.fn(async () => undefined);
    changeAddress = createChangeAddress({
      User: models.User,
      methods: {
        updateUser: (id, update, expected, options) => {
          updates.push(update.email);
          return methods.updateUser(id, update, expected, options);
        },
      },
      askSettings: (...args) => askSettings(...args),
      forgetInvites,
      renamePushState: (userId, email) => devices.push([userId, email]),
    });
    devices = [];
    await mongoose.models.TenantAddressChange.deleteMany({});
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
  const emailOf = async (user) => (await models.User.findById(user._id).lean()).email;

  it('neither takes an address from, nor gives one to, a person while that address is being erased', async () => {
    const sue = await person('sue@example.com');
    const jobs = mongoose.connection.collection('tenanterasures');
    for (const erasing of ['sue@example.com', 'susan@example.org']) {
      await jobs.insertOne({ ref: erasing, state: 'running', email: erasing });
      const refused = await changeAddress.change({
        actor: actor('pat@example.com'),
        email: 'sue@example.com',
        newEmail: 'susan@example.org',
      });
      expect(refused).toMatchObject({ ok: false, status: 409, code: 'erasing' });
      await jobs.deleteMany({});
    }
    expect(askSettings).not.toHaveBeenCalled();
    expect(await emailOf(sue)).toBe('sue@example.com');
  });

  it('moves no address of a person account and hands it no role', async () => {
    const sue = await person('sue@example.com', { role: 'PERSON' });
    const other = await person('susan@example.org', { role: 'PERSON' });
    for (const [email, newEmail, confirmAccount] of [
      ['sue@example.com', 'sue@example.net'],
      ['sid@example.com', 'susan@example.org', String(other._id)],
    ]) {
      expect(
        await changeAddress.change({
          actor: actor('boss@example.com'),
          email,
          newEmail,
          confirmAccount,
        }),
      ).toMatchObject({ ok: false, status: 403, code: 'person_account' });
    }
    expect(await emailOf(sue)).toBe('sue@example.com');
    expect(updates).toEqual([]);
  });

  it('renames the account before the file moves, so the roles the apply syncs find it by its new address', async () => {
    const sue = await person('sue@example.com');
    let accountAtTheChange;
    askSettings.mockImplementation(async ({ dryRun }) => {
      if (!dryRun) {
        accountAtTheChange = await emailOf(sue);
      }
      return { ok: true, data: { unchanged: false, userIds: [], job: { id: 'job-1' } } };
    });

    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'Sue@Example.com',
      newEmail: 'Susan@Example.org',
    });

    expect(done).toMatchObject({
      ok: true,
      email: 'susan@example.org',
      from: 'sue@example.com',
      renamed: true,
      userId: String(sue._id),
    });
    expect(accountAtTheChange).toBe('susan@example.org');
    expect(await emailOf(sue)).toBe('susan@example.org');
    expect(
      askSettings.mock.calls.map(([call]) => [call.dryRun === true, call.email, call.newEmail]),
    ).toEqual([
      [true, 'sue@example.com', 'susan@example.org'],
      [false, 'sue@example.com', 'susan@example.org'],
    ]);
    expect(forgetInvites).toHaveBeenCalledWith('sue@example.com');
    // Their devices are recorded under the new address too.
    expect(devices).toEqual([[String(sue._id), 'susan@example.org']]);
  });

  it('refuses an address another account already holds, and touches neither the account nor the file', async () => {
    const sue = await person('sue@example.com');
    await person('sid@example.com');

    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'sid@example.com',
    });

    expect(done).toEqual({ ok: false, status: 409, code: 'taken' });
    expect(askSettings).not.toHaveBeenCalled();
    expect(await emailOf(sue)).toBe('sue@example.com');
  });

  it('gives the account its old address back when the file then refuses', async () => {
    const sue = await person('sue@example.com');
    askSettings.mockImplementation(async ({ dryRun }) =>
      dryRun
        ? { ok: true, data: { dryRun: true, unchanged: false, userIds: [] } }
        : { ok: false, status: 409, code: 'taken' },
    );

    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });

    expect(done).toEqual({ ok: false, status: 409, code: 'taken' });
    expect(updates).toEqual(['susan@example.org', 'sue@example.com']);
    expect(await emailOf(sue)).toBe('sue@example.com');
    expect(forgetInvites).not.toHaveBeenCalled();
  });

  it('does not rename anything when the file says no at the first look', async () => {
    const sue = await person('sue@example.com');
    askSettings.mockResolvedValue({ ok: false, status: 409, code: 'not_listed' });
    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });
    expect(done).toEqual({ ok: false, status: 409, code: 'not_listed' });
    expect(updates).toEqual([]);
    expect(await emailOf(sue)).toBe('sue@example.com');
  });

  it('needs no rename when the provider already gave the account the new address and the file ties it to the person: only the file was left', async () => {
    const sue = await person('susan@example.org');
    askSettings.mockImplementation(async ({ dryRun }) => ({
      ok: true,
      data: { dryRun, unchanged: false, userIds: [String(sue._id)] },
    }));
    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });
    expect(done).toMatchObject({ ok: true, renamed: false, userId: String(sue._id) });
    expect(updates).toEqual([]);
    expect(askSettings).toHaveBeenCalledTimes(2);
  });

  it('refuses an address held by an account the file does not tie to the person', async () => {
    await person('susan@example.org');
    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });
    expect(done).toMatchObject({
      ok: false,
      status: 409,
      code: 'taken',
      account: { name: 'susan' },
    });
    expect(done.account.id).toBeTruthy();
    expect(askSettings).toHaveBeenCalledTimes(1);
  });

  it('lets the administrator confirm that very account, and no other, once shown whose it is', async () => {
    const susan = await person('susan@example.org');
    await person('someone@example.org');
    const ask = (confirmAccount) =>
      changeAddress.change({
        actor: actor('pat@example.com'),
        email: 'sue@example.com',
        newEmail: 'susan@example.org',
        confirmAccount,
      });
    expect((await ask(undefined)).code).toBe('taken');
    expect((await ask('000000000000000000000001')).code).toBe('taken');
    const done = await ask(String(susan._id));
    expect(done).toMatchObject({ ok: true, renamed: false, userId: String(susan._id) });
    expect(updates).toEqual([]);
  });

  it('never hands a role to an account whose access ended, confirmed or not', async () => {
    const gone = await person('susan@example.org', { accessEndedAt: new Date() });
    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
      confirmAccount: String(gone._id),
    });
    expect(done).toEqual({ ok: false, status: 409, code: 'ended' });
    expect(askSettings).toHaveBeenCalledTimes(1);
  });

  it('tells the Settings service what it can stand behind: an unvouched move is judged for what the person owns, and a refusal stops it', async () => {
    const susan = await person('susan@example.org');
    const request = {
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
      confirmAccount: String(susan._id),
    };
    const flags = () =>
      askSettings.mock.calls.map(([call]) => [call.dryRun === true, call.vouched === true]);
    // A confirmed account nothing ties to the person: the first look is a read, the judgement and the change are unvouched.
    expect((await changeAddress.change(request)).ok).toBe(true);
    expect(flags()).toEqual([
      [true, true],
      [true, false],
      [false, false],
    ]);

    askSettings.mockReset();
    askSettings.mockImplementation(async ({ dryRun, vouched }) =>
      dryRun && !vouched
        ? { ok: false, status: 403, code: 'forbidden' }
        : { ok: true, data: { dryRun, unchanged: false, userIds: [] } },
    );
    expect(await changeAddress.change(request)).toEqual({
      ok: false,
      status: 403,
      code: 'forbidden',
    });
    expect(flags().every(([dry]) => dry)).toBe(true);
  });

  it('judges a person with no account, onto an address nobody holds, as unvouched, so what they own takes more than users.manage', async () => {
    askSettings.mockImplementation(async ({ dryRun, vouched }) =>
      dryRun && !vouched
        ? { ok: false, status: 403, code: 'forbidden' }
        : { ok: true, data: { dryRun, unchanged: false, userIds: [] } },
    );
    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });
    expect(done).toEqual({ ok: false, status: 403, code: 'forbidden' });
    expect(askSettings.mock.calls.every(([call]) => call.dryRun === true)).toBe(true);
    expect(updates).toEqual([]);
  });

  it('vouches for a renamed account, a tied one and a resumed one', async () => {
    const vouchedOf = () => askSettings.mock.calls.map(([call]) => call.vouched === true);
    const request = {
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    };
    await person('sue@example.com');
    await changeAddress.change(request);
    expect(vouchedOf().at(-1)).toBe(true);

    await models.User.deleteMany({});
    askSettings.mockClear();
    const tied = await person('susan@example.org');
    askSettings.mockImplementation(async ({ dryRun }) => ({
      ok: true,
      data: { dryRun, unchanged: false, userIds: [String(tied._id)] },
    }));
    await changeAddress.change(request);
    expect(vouchedOf().at(-1)).toBe(true);

    await models.User.deleteMany({});
    askSettings.mockClear();
    const resumed = await person('susan@example.org');
    askSettings.mockImplementation(async ({ dryRun }) => ({
      ok: true,
      data: { dryRun, unchanged: false, userIds: [] },
    }));
    await mongoose.models.TenantAddressChange.create({
      userId: String(resumed._id),
      from: 'sue@example.com',
      to: 'susan@example.org',
    });
    await changeAddress.change(request);
    expect(vouchedOf().at(-1)).toBe(true);
  });

  it('gives an account an earlier attempt moved its old address back when a retry is refused for good', async () => {
    const sue = await person('susan@example.org');
    await mongoose.models.TenantAddressChange.create({
      userId: String(sue._id),
      from: 'sue@example.com',
      to: 'susan@example.org',
    });
    askSettings.mockImplementation(async ({ dryRun }) =>
      dryRun
        ? { ok: true, data: { dryRun: true, unchanged: false, userIds: [] } }
        : { ok: false, status: 409, code: 'conflict' },
    );
    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });
    expect(done).toEqual({ ok: false, status: 409, code: 'conflict' });
    expect(await emailOf(sue)).toBe('sue@example.com');
    expect(await mongoose.models.TenantAddressChange.countDocuments({})).toBe(0);
  });

  it('does not honour a pending rename older than a day', async () => {
    const sue = await person('susan@example.org');
    await mongoose.models.TenantAddressChange.collection.insertOne({
      userId: String(sue._id),
      from: 'sue@example.com',
      to: 'susan@example.org',
      at: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });
    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });
    expect(done).toMatchObject({
      ok: false,
      status: 409,
      code: 'taken',
      account: { name: 'susan' },
    });
  });

  it.each([
    ['not moved', { unchanged: false }],
    ['moved', { unchanged: true }],
  ])(
    'finishes a rename an earlier attempt began when asked again with the file %s',
    async (_label, state) => {
      const sue = await person('sue@example.com');
      let attempt = 0;
      askSettings.mockImplementation(async ({ dryRun }) => {
        if (dryRun) {
          return {
            ok: true,
            data: { dryRun: true, userIds: [], ...(attempt === 0 ? { unchanged: false } : state) },
          };
        }
        return attempt === 0
          ? { ok: false, status: 502, code: 'settings_unreachable' }
          : { ok: true, data: { unchanged: state.unchanged, userIds: [] } };
      });
      const request = {
        actor: actor('pat@example.com'),
        email: 'sue@example.com',
        newEmail: 'susan@example.org',
      };
      expect((await changeAddress.change(request)).ok).toBe(false);
      expect(await emailOf(sue)).toBe('susan@example.org');
      expect(await mongoose.models.TenantAddressChange.countDocuments({})).toBe(1);
      attempt = 1;
      const again = await changeAddress.change(request);
      expect(again).toMatchObject({ ok: true, renamed: false, userId: String(sue._id) });
      expect(updates).toEqual(['susan@example.org']);
      expect(await mongoose.models.TenantAddressChange.countDocuments({})).toBe(0);
    },
  );

  it('does not let a pending rename of another address, or of another person, through', async () => {
    const stranger = await person('susan@example.org');
    await mongoose.models.TenantAddressChange.create({
      userId: String(stranger._id),
      from: 'someone-else@example.com',
      to: 'susan@example.org',
    });
    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });
    expect(done).toMatchObject({ ok: false, status: 409, code: 'taken' });
  });

  it.each([
    ['the service cannot be reached', { ok: false, status: 502, code: 'settings_unreachable' }],
    [
      'the service fails after it may have committed',
      { ok: false, status: 500, code: 'settings_failed' },
    ],
    ['the service answers without a code', { ok: false, status: 409 }],
  ])(
    'leaves the account on the new address when %s, so asking again settles it',
    async (_label, answer) => {
      const sue = await person('sue@example.com');
      askSettings.mockImplementation(async ({ dryRun }) =>
        dryRun ? { ok: true, data: { dryRun: true, unchanged: false, userIds: [] } } : answer,
      );
      const done = await changeAddress.change({
        actor: actor('pat@example.com'),
        email: 'sue@example.com',
        newEmail: 'susan@example.org',
      });
      expect(done.ok).toBe(false);
      expect(updates).toEqual(['susan@example.org']);
      expect(await emailOf(sue)).toBe('susan@example.org');
    },
  );

  it('on a repeat, renames the account only when the file ties that very account to the person', async () => {
    const stranger = await person('sue@example.com');
    askSettings.mockImplementation(async ({ dryRun }) => ({
      ok: true,
      data: { dryRun, unchanged: true, userIds: ['another-account-id'] },
    }));
    const refused = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });
    expect(refused).toMatchObject({ ok: true, renamed: false });
    expect(await emailOf(stranger)).toBe('sue@example.com');

    askSettings.mockImplementation(async ({ dryRun }) => ({
      ok: true,
      data: { dryRun, unchanged: true, userIds: [String(stranger._id)] },
    }));
    const finished = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
    });
    expect(finished).toMatchObject({ ok: true, renamed: true });
    expect(await emailOf(stranger)).toBe('susan@example.org');
  });

  it('with mail, leaves the owner’s address to the owner and mails a new address to be confirmed', async () => {
    const verifyAddress = jest.fn(async () => undefined);
    const mailed = createChangeAddress({
      User: models.User,
      methods,
      askSettings: (...args) => askSettings(...args),
      forgetInvites,
      mailsLinks: () => true,
      verifyAddress,
    });
    await person('owner@example.com');
    const ask = (who) =>
      mailed.change({ actor: actor(who), email: 'owner@example.com', newEmail: 'x@example.org' });

    /* Whoever held it could ask for a password link there and sign in as the owner. */
    expect(await ask('boss@example.com')).toEqual({ ok: false, status: 403, code: 'owner_only' });
    expect(verifyAddress).not.toHaveBeenCalled();
    expect(await ask('owner@example.com')).toMatchObject({ ok: true });
    expect(verifyAddress).toHaveBeenCalledWith('x@example.org');
  });

  it('keeps the owner’s address for an administrator, and anyone else’s for someone who holds as much', async () => {
    await person('owner@example.com');
    await person('boss@example.com');
    await person('sue@example.com');
    const ask = (who, email) =>
      changeAddress.change({ actor: actor(who), email, newEmail: 'x@example.org' });

    expect(await ask('pat@example.com', 'owner@example.com')).toEqual({
      ok: false,
      status: 403,
      code: 'owner',
    });
    expect(await ask('pat@example.com', 'boss@example.com')).toEqual({
      ok: false,
      status: 403,
      code: 'beyond',
    });
    expect(await ask('sid@example.com', 'sue@example.com')).toEqual({
      ok: false,
      status: 403,
      code: 'forbidden',
    });
    // The head audits nothing itself: each of its refusals is put to the Settings service as a dry run, which refuses and records it, and nothing else is asked.
    expect(askSettings).toHaveBeenCalledTimes(3);
    expect(askSettings.mock.calls.every(([call]) => call.dryRun === true)).toBe(true);
    expect(await ask('boss@example.com', 'owner@example.com')).toMatchObject({ ok: true });
  });

  it('refuses a bad address and the same address, and answers 404 when the installation has no tenant file', async () => {
    const ask = (email, newEmail) =>
      changeAddress.change({ actor: actor('pat@example.com'), email, newEmail });
    expect(await ask('sue@example.com', 'not an address')).toEqual({
      ok: false,
      status: 400,
      code: 'bad_email',
    });
    expect(await ask('sue@example.com', 'SUE@example.com')).toEqual({
      ok: false,
      status: 422,
      code: 'same_address',
    });
    delete process.env.TENANT_ACCESS;
    expect(await ask('sue@example.com', 'susan@example.org')).toEqual({
      ok: false,
      status: 404,
      code: 'not_found',
    });
  });

  it('judges a dry run as the change would and writes nothing: no rename, no record, no change asked of the file', async () => {
    const sue = await person('sue@example.com');
    const done = await changeAddress.change({
      actor: actor('pat@example.com'),
      email: 'sue@example.com',
      newEmail: 'susan@example.org',
      dryRun: true,
    });
    expect(done).toMatchObject({ ok: true, dryRun: true, renamed: true, userId: String(sue._id) });
    expect(await emailOf(sue)).toBe('sue@example.com');
    expect(updates).toEqual([]);
    expect(await mongoose.models.TenantAddressChange.countDocuments({})).toBe(0);
    expect(askSettings.mock.calls.every(([call]) => call.dryRun === true)).toBe(true);
    expect(forgetInvites).not.toHaveBeenCalled();
  });

  it('refuses in a dry run what the change would: the Settings service’s refusal, an account that needs confirming, an ended one', async () => {
    const sue = await person('sue@example.com');
    askSettings.mockResolvedValueOnce({ ok: false, status: 409, code: 'sync_account' });
    const ask = (extra = {}) =>
      changeAddress.change({
        actor: actor('pat@example.com'),
        email: 'sue@example.com',
        newEmail: 'susan@example.org',
        dryRun: true,
        ...extra,
      });
    expect(await ask()).toEqual({ ok: false, status: 409, code: 'sync_account' });
    await models.User.deleteOne({ _id: sue._id });
    const other = await person('susan@example.org', { name: 'Susan' });
    expect(await ask()).toMatchObject({
      ok: false,
      status: 409,
      code: 'taken',
      account: { id: String(other._id) },
    });
    expect(await ask({ confirmAccount: String(other._id) })).toMatchObject({
      ok: true,
      dryRun: true,
    });
    await models.User.updateOne({ _id: other._id }, { accessEndedAt: new Date() });
    expect(await ask({ confirmAccount: String(other._id) })).toEqual({
      ok: false,
      status: 409,
      code: 'ended',
    });
    expect(updates).toEqual([]);
  });
});
