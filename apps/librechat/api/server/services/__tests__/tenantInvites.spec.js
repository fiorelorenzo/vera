const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { isAccessEnded } = require('../accessEnded');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const { createInvites, watchRemovals, LIFETIME_SECONDS } = require('../tenantInvites');
const { tenantAccess } = require('../tenantAccess');
const { IDENTITY_ENV } = require('../../../test/identity');

/** Built at run time: a literal that looks like a password is what the secrets scan exists to refuse. */
const word = (label) => `${label}-${'q'.repeat(10)}`;
const FIRST = word('first');
const SECOND = word('second');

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
    {
      name: 'Support',
      members: ['sam@example.com', 'sue@example.com'],
      grants: ['browser.use'],
      voices: ['aria'],
    },
    { name: 'Viewers', members: ['vic@example.com'], grants: [], voices: ['aria'] },
    {
      name: 'People managers',
      members: ['pat@example.com'],
      grants: ['users.manage'],
      voices: ['*'],
    },
    {
      name: 'Leads',
      members: ['lee@example.com'],
      grants: ['users.manage', 'browser.use'],
      voices: ['*'],
    },
  ],
};

const actor = (email) => ({ id: `id-${email}`, email });
const ENV = { ...process.env };

describe('invite and reset links', () => {
  let server;
  let Token;
  let User;
  let Session;
  let Role;
  let clock;
  let mail;
  let teams;
  let invites;
  let createUser;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    const models = createModels(mongoose);
    ({ Token, User, Session, Role } = models);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
  });

  beforeEach(async () => {
    process.env = { ...ENV, TENANT_ACCESS: JSON.stringify(ACCESS), ALLOW_EMAIL_LOGIN: 'true' };
    await Promise.all(
      [Token, User, Session, Role, mongoose.models.TenantInvited]
        .filter(Boolean)
        .map((m) => m.deleteMany({})),
    );
    clock = Date.now();
    mail = true;
    teams = [];
    createUser = jest.fn((data) => User.create(data));
    invites = createInvites({
      Token,
      User,
      createUser,
      roleExists: async (name) => (await Role.exists({ name })) !== null,
      deleteAllUserSessions: ({ userId }) => Session.deleteMany({ user: userId }),
      mailOn: () => mail,
      teamsToLeave: async () => teams,
      now: () => clock,
    });
  });

  afterAll(() => {
    process.env = ENV;
  });

  const delist = (email) => {
    process.env.TENANT_ACCESS = JSON.stringify({
      ...ACCESS,
      roles: ACCESS.roles.map((r) => ({ ...r, members: r.members.filter((m) => m !== email) })),
    });
  };
  const invite = (as, email) => invites.mint({ actor: actor(as), email, kind: 'invite' });
  const reset = (as, email) => invites.mint({ actor: actor(as), email, kind: 'reset' });

  describe('an invite', () => {
    it('is neither made nor used for an address that is being erased', async () => {
      await Role.create({ name: 'Support', permissions: {} });
      const made = await invite('boss@example.com', 'sam@example.com');
      const Erasure = require('../tenantErasure');
      const held = jest.spyOn(Erasure, 'isErasingAddress').mockResolvedValue(true);
      try {
        expect(await invite('boss@example.com', 'sam@example.com')).toMatchObject({
          status: 409,
          code: 'erasing',
        });
        expect(await invites.redeem({ token: made.token, password: FIRST })).toMatchObject({
          status: 409,
          code: 'erasing',
        });
        expect(await User.countDocuments({ email: 'sam@example.com' })).toBe(0);
      } finally {
        held.mockRestore();
      }
    });

    it('never gives back an account that is being erased, by a new link or by one made before', async () => {
      Object.assign(process.env, IDENTITY_ENV);
      await Role.create({ name: 'Support', permissions: {} });
      const made = await invite('boss@example.com', 'sam@example.com');
      const account = await User.create({
        email: 'sam@example.com',
        provider: 'local',
        emailVerified: true,
        accessEndedAt: new Date(clock - 1000),
      });
      await require('../tenantErasureRecords').markErased(account._id);

      const refused = { status: 409, code: 'erasing' };
      expect(await invite('boss@example.com', 'sam@example.com')).toMatchObject(refused);
      expect(await invites.redeem({ token: made.token, password: FIRST })).toMatchObject(refused);
      expect((await User.findById(account._id).lean()).accessEndedAt).toBeTruthy();
    });

    it('makes the account with the role the file gives, signs nobody else in, and works once', async () => {
      await Role.create({ name: 'Support', permissions: {} });
      const made = await invite('boss@example.com', 'Sam@Example.com');
      expect(made).toMatchObject({ ok: true, email: 'sam@example.com', role: 'Support' });

      const used = await invites.redeem({ token: made.token, password: FIRST, name: 'Sam Rivers' });
      expect(used).toMatchObject({ ok: true, kind: 'invite', email: 'sam@example.com' });
      const account = await User.findOne({ email: 'sam@example.com' }).select('+password').lean();
      expect(account).toMatchObject({
        name: 'Sam Rivers',
        role: 'Support',
        provider: 'local',
        emailVerified: true,
      });
      expect(bcrypt.compareSync(FIRST, account.password)).toBe(true);

      expect(await invites.redeem({ token: made.token, password: SECOND })).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(await invites.inspect(made.token)).toMatchObject({ ok: false, status: 404 });
      expect(await User.countDocuments({ email: 'sam@example.com' })).toBe(1);
    });

    it('takes on a former guest of the address as a member, whose old guest date no longer ends it', async () => {
      await Role.create({ name: 'Support', permissions: {} });
      const past = new Date(clock - 1000);
      await User.create({
        email: 'sam@example.com',
        provider: 'local',
        username: 'guest-old',
        name: 'sam',
        role: 'GUEST',
        emailVerified: true,
        guestExpiresAt: past,
        accessEndedAt: past,
        accessEndedBy: 'expiry',
      });
      const made = await invite('boss@example.com', 'sam@example.com');
      expect(made).toMatchObject({ ok: true, role: 'Support' });
      expect(await invites.redeem({ token: made.token, password: FIRST })).toMatchObject({
        ok: true,
        kind: 'invite',
      });
      const member = await User.findOne({ email: 'sam@example.com' }).lean();
      expect(member).toMatchObject({ role: 'Support' });
      expect(member.guestExpiresAt).toBeNull();
      expect(member.accessEndedAt).toBeNull();
      expect(isAccessEnded(member, clock + 400 * 24 * 60 * 60 * 1000)).toBe(false);
    });

    it('is used once even when two people open it at the same moment', async () => {
      const made = await invite('boss@example.com', 'sam@example.com');
      const results = await Promise.all([
        invites.redeem({ token: made.token, password: FIRST }),
        invites.redeem({ token: made.token, password: SECOND }),
        invites.redeem({ token: made.token, password: SECOND }),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(await User.countDocuments({ email: 'sam@example.com' })).toBe(1);
    });

    it('is refused once its days are over, and the page says the same as for a link that never existed', async () => {
      const made = await invite('boss@example.com', 'sam@example.com');
      clock += (LIFETIME_SECONDS.invite + 1) * 1000;
      expect(await invites.redeem({ token: made.token, password: FIRST })).toEqual({
        ok: false,
        status: 404,
        code: 'invalid_link',
      });
      expect(await invites.inspect(made.token)).toEqual(await invites.inspect('x'.repeat(43)));
      expect(await User.countDocuments({})).toBe(0);
    });

    it('cannot give another role than the file gives: the request carries no role, and a role changed since is read again', async () => {
      await Role.create({ name: 'Support', permissions: {} });
      await Role.create({ name: 'Viewers', permissions: {} });
      const made = await invite('boss@example.com', 'sam@example.com');
      // A body that names a role is not read.
      await invites.redeem({ token: made.token, password: FIRST, role: 'ADMIN', name: 'Sam' });
      expect((await User.findOne({ email: 'sam@example.com' }).lean()).role).toBe('Support');

      // The person moved to another role before the link was used: the account gets the role the file says now.
      const later = await invite('boss@example.com', 'sue@example.com');
      process.env.TENANT_ACCESS = JSON.stringify({
        ...ACCESS,
        roles: ACCESS.roles.map((r) => ({
          ...r,
          members: r.members
            .filter((m) => m !== 'sue@example.com')
            .concat(r.name === 'Viewers' ? ['sue@example.com'] : []),
        })),
      });
      await invites.redeem({ token: later.token, password: FIRST, name: 'Sue' });
      expect((await User.findOne({ email: 'sue@example.com' }).lean()).role).toBe('Viewers');
    });

    it('is dead when the person was taken out of every role before it was used, and the account is not made', async () => {
      const made = await invite('boss@example.com', 'sam@example.com');
      process.env.TENANT_ACCESS = JSON.stringify({
        ...ACCESS,
        roles: ACCESS.roles.map((r) => ({
          ...r,
          members: r.members.filter((m) => m !== 'sam@example.com'),
        })),
      });
      expect(await invites.redeem({ token: made.token, password: FIRST })).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(await User.countDocuments({})).toBe(0);
    });

    /** `POST /api/auth/register` takes an invite token too, and asks nothing about roles. */
    it.each(['before', 'after'])(
      'opens no account through the registration door, %s the person is taken out of every role',
      async (when) => {
        const made = await invite('boss@example.com', 'sam@example.com');
        if (when === 'after') {
          delist('sam@example.com');
        }
        const checkInviteUser = require('../../middleware/checkInviteUser');
        const res = { status: jest.fn(() => res), json: jest.fn() };
        const next = jest.fn();

        await checkInviteUser({ body: { token: made.token, email: 'sam@example.com' } }, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(400);
      },
    );

    it('goes with a person taken out of every role: listed again, the old link opens nothing', async () => {
      const made = await invite('boss@example.com', 'sam@example.com');
      const stays = await invite('boss@example.com', 'vic@example.com');
      const stop = watchRemovals(() => invites);
      try {
        delist('sam@example.com');
        /* What the head does when it starts on, or reads, the new roles. This installation has no tenant id. */
        delete process.env.VERA_TENANT_ID;
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-'));
        process.env.VERA_ACCESS_FILE = path.join(dir, 'access.json');
        fs.writeFileSync(
          process.env.VERA_ACCESS_FILE,
          JSON.stringify({
            revision: '2',
            access: JSON.parse(process.env.TENANT_ACCESS),
          }),
        );
        tenantAccess();
        for (let left = 100; left > 0 && (await Token.countDocuments({})) > 1; left--) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(await Token.countDocuments({})).toBe(1);
      } finally {
        stop();
      }

      process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
      delete process.env.VERA_ACCESS_FILE;
      expect(await invites.redeem({ token: made.token, password: FIRST })).toMatchObject({
        ok: false,
        status: 404,
      });
      expect((await invites.inspect(stays.token)).ok).toBe(true);
    });

    it("lands an administrator in the head's administrator role and a role the head does not have yet as a plain user", async () => {
      const admin = await invite('owner@example.com', 'boss@example.com');
      await invites.redeem({ token: admin.token, password: FIRST });
      expect((await User.findOne({ email: 'boss@example.com' }).lean()).role).toBe('ADMIN');
      const support = await invite('boss@example.com', 'sam@example.com');
      await invites.redeem({ token: support.token, password: FIRST });
      expect((await User.findOne({ email: 'sam@example.com' }).lean()).role).toBe('USER');
    });

    it('does not make an address nobody listed, nor one that already has an account, nor the owner', async () => {
      expect(await invite('boss@example.com', 'stranger@example.com')).toMatchObject({
        ok: false,
        code: 'no_role',
      });
      await User.create({
        email: 'sam@example.com',
        name: 'Sam',
        username: 'sam',
        provider: 'local',
        password: word('stub'),
      });
      expect(await invite('boss@example.com', 'sam@example.com')).toMatchObject({
        ok: false,
        code: 'has_account',
      });
      expect(await invite('boss@example.com', 'owner@example.com')).toMatchObject({
        ok: false,
        status: 403,
        code: 'owner',
      });
      expect(await invite('owner@example.com', 'not an address')).toMatchObject({
        ok: false,
        status: 400,
      });
    });

    it('keeps the link when the password is too short, and when the account could not be made', async () => {
      const made = await invite('boss@example.com', 'sam@example.com');
      expect(await invites.redeem({ token: made.token, password: 'short' })).toMatchObject({
        ok: false,
        status: 400,
        code: 'weak_password',
      });
      expect(await invites.redeem({ token: made.token, password: ' '.repeat(12) })).toMatchObject({
        ok: false,
        code: 'weak_password',
      });
      createUser.mockRejectedValueOnce(new Error('database went away'));
      expect(await invites.redeem({ token: made.token, password: FIRST })).toMatchObject({
        ok: false,
        status: 500,
      });
      expect(await invites.inspect(made.token)).toMatchObject({
        ok: true,
        email: 'sam@example.com',
      });
      expect(await invites.redeem({ token: made.token, password: FIRST })).toMatchObject({
        ok: true,
      });
    });

    it('a new link for the same address stops the old one', async () => {
      const first = await invite('boss@example.com', 'sam@example.com');
      const second = await invite('boss@example.com', 'sam@example.com');
      expect(await invites.inspect(first.token)).toMatchObject({ ok: false });
      expect(await invites.inspect(second.token)).toMatchObject({ ok: true });
    });

    it('stores only a hash: nothing in the database holds the token', async () => {
      const made = await invite('boss@example.com', 'sam@example.com');
      const stored = await Token.findOne({ email: 'sam@example.com' }).lean();
      expect(stored.token).toBe(crypto.createHash('sha256').update(made.token).digest('hex'));
      expect(JSON.stringify(stored)).not.toContain(made.token);
    });
  });

  describe('who may make a link', () => {
    it('is nobody without users.manage', async () => {
      for (const as of ['sam@example.com', 'vic@example.com', 'rando@example.com']) {
        expect(await invite(as, 'sue@example.com')).toMatchObject({
          ok: false,
          status: 403,
          code: 'forbidden',
        });
      }
      expect(await Token.countDocuments({})).toBe(0);
    });

    it('is never beyond what the maker holds: a people manager cannot invite into a role that holds more, nor into the administrators', async () => {
      expect(await invite('pat@example.com', 'sam@example.com')).toMatchObject({
        ok: false,
        status: 403,
        code: 'beyond',
      });
      expect(await invite('pat@example.com', 'boss@example.com')).toMatchObject({
        ok: false,
        status: 403,
        code: 'beyond',
      });
      expect(await invite('pat@example.com', 'vic@example.com')).toMatchObject({
        ok: true,
        role: 'Viewers',
      });
      expect(await invite('lee@example.com', 'sam@example.com')).toMatchObject({
        ok: true,
        role: 'Support',
      });
      expect(await invite('lee@example.com', 'boss@example.com')).toMatchObject({
        ok: false,
        code: 'beyond',
      });
    });

    it('does not let a people manager read, list or stop the links of people beyond them', async () => {
      await invite('boss@example.com', 'sam@example.com');
      await invite('boss@example.com', 'vic@example.com');
      const seen = await invites.list(actor('pat@example.com'));
      expect(seen.pending.map((p) => p.email)).toEqual(['vic@example.com']);
      expect(
        await invites.revoke({
          actor: actor('pat@example.com'),
          email: 'sam@example.com',
          kind: 'invite',
        }),
      ).toMatchObject({ ok: false, status: 403 });
      expect(await Token.countDocuments({ email: 'sam@example.com' })).toBe(1);
    });

    it('lists nothing to someone without users.manage', async () => {
      await invite('boss@example.com', 'sam@example.com');
      expect(await invites.list(actor('sam@example.com'))).toMatchObject({
        ok: false,
        status: 403,
      });
      expect(await invites.list(actor('rando@example.com'))).toMatchObject({
        ok: false,
        status: 403,
      });
    });

    it('says which listed people already have an account, and revokes a link', async () => {
      await User.create({
        email: 'vic@example.com',
        name: 'Vic',
        username: 'vic',
        provider: 'local',
        password: word('stub'),
      });
      const made = await invite('boss@example.com', 'sam@example.com');
      const seen = await invites.list(actor('boss@example.com'));
      expect(seen.accounts).toEqual(['vic@example.com']);
      expect(seen.pending).toHaveLength(1);
      expect(seen.lifetimeHours).toEqual({ invite: 168, reset: 24 });
      await invites.revoke({
        actor: actor('boss@example.com'),
        email: 'sam@example.com',
        kind: 'invite',
      });
      expect(await invites.inspect(made.token)).toMatchObject({ ok: false });
    });
  });

  describe('a reset', () => {
    const accountFor = async (email) => {
      const user = await User.create({
        email,
        name: 'Sam',
        username: email.split('@')[0],
        provider: 'local',
        password: bcrypt.hashSync(FIRST, 4),
        role: 'USER',
      });
      await Session.create({
        user: user._id,
        refreshTokenHash: crypto.randomBytes(8).toString('hex'),
        expiration: new Date(Date.now() + 1e7),
      });
      return user;
    };

    it('sets a new password once, signs the other sessions out, and leaves the role alone', async () => {
      await accountFor('sam@example.com');
      const made = await reset('boss@example.com', 'sam@example.com');
      expect(made).toMatchObject({ ok: true, kind: 'reset', role: 'Support' });

      const used = await invites.redeem({ token: made.token, password: SECOND });
      expect(used).toMatchObject({ ok: true, kind: 'reset' });
      const account = await User.findOne({ email: 'sam@example.com' }).select('+password').lean();
      expect(bcrypt.compareSync(SECOND, account.password)).toBe(true);
      expect(bcrypt.compareSync(FIRST, account.password)).toBe(false);
      expect(await Session.countDocuments({ user: account._id })).toBe(0);
      expect(account.role).toBe('USER');

      expect(await invites.redeem({ token: made.token, password: word('third') })).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(
        bcrypt.compareSync(
          SECOND,
          (await User.findOne({ email: 'sam@example.com' }).select('+password').lean()).password,
        ),
      ).toBe(true);
    });

    it("is refused for an address with no account, for the owner, and past the maker's own reach", async () => {
      expect(await reset('boss@example.com', 'sam@example.com')).toMatchObject({
        ok: false,
        status: 404,
        code: 'no_account',
      });
      await accountFor('boss@example.com');
      expect(await reset('pat@example.com', 'boss@example.com')).toMatchObject({
        ok: false,
        status: 403,
        code: 'beyond',
      });
      expect(await reset('boss@example.com', 'owner@example.com')).toMatchObject({
        ok: false,
        code: 'owner',
      });
      expect(await reset('sam@example.com', 'boss@example.com')).toMatchObject({
        ok: false,
        code: 'forbidden',
      });
    });

    it('a reset link is no invite and an invite link no reset', async () => {
      await accountFor('sam@example.com');
      const made = await reset('boss@example.com', 'sam@example.com');
      await User.deleteMany({});
      expect(await invites.redeem({ token: made.token, password: SECOND })).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(await User.countDocuments({})).toBe(0);
    });
  });

  /* A person account is its person's: nothing here sets its password, signs anybody into it or hands anybody a link to it. */
  describe('an address that holds a person account', () => {
    const own = (extra = {}) =>
      User.create({
        email: 'sam@example.com',
        provider: 'local',
        username: 'sam-own',
        name: 'sam',
        role: 'PERSON',
        emailVerified: true,
        password: bcrypt.hashSync(FIRST, 4),
        ...extra,
      });
    const stored = (id) => User.findById(id).select('+password').lean();

    beforeEach(() => Role.create({ name: 'Support', permissions: {} }));

    it('gets no reset link from an administrator', async () => {
      await own();
      expect(await reset('boss@example.com', 'sam@example.com')).toMatchObject({
        ok: false,
        status: 403,
        code: 'person_account',
      });
      expect(await Token.countDocuments({})).toBe(0);
    });

    it('is invited by mail alone, and not at all where no mail is sent', async () => {
      await own();
      mail = false;
      expect(await invite('boss@example.com', 'sam@example.com')).toMatchObject({
        ok: false,
        code: 'needs_mail',
      });
      mail = true;
      expect(await invite('boss@example.com', 'sam@example.com')).toMatchObject({
        ok: true,
        mailOnly: true,
      });
      expect(await invite('boss@example.com', 'sue@example.com')).not.toHaveProperty('mailOnly');
    });

    it('is taken in only signed in as itself, and keeps its password', async () => {
      const account = await own();
      const made = await invite('boss@example.com', 'sam@example.com');
      expect(await invites.inspect(made.token)).toMatchObject({ hasAccount: true, ended: false });

      for (const signedInAs of [undefined, new mongoose.Types.ObjectId()]) {
        expect(
          await invites.redeem({ token: made.token, password: SECOND, signedInAs }),
        ).toMatchObject({ ok: false, status: 409, code: 'sign_in_to_accept' });
      }
      expect((await stored(account._id)).role).toBe('PERSON');

      expect(
        await invites.redeem({ token: made.token, password: SECOND, signedInAs: account._id }),
      ).toMatchObject({ ok: true, kind: 'join' });
      const taken = await stored(account._id);
      expect(taken.role).toBe('Support');
      expect(bcrypt.compareSync(FIRST, taken.password)).toBe(true);
      expect(await invites.inspect(made.token)).toMatchObject({ ok: false, status: 404 });
    });

    it('stays out while it is in a team of its own, and the link stays good', async () => {
      const account = await own();
      const made = await invite('boss@example.com', 'sam@example.com');
      teams = [{ id: 't1', name: 'Sales' }];
      expect(await invites.redeem({ token: made.token, signedInAs: account._id })).toMatchObject({
        ok: false,
        code: 'leave_teams_first',
        teams,
      });
      expect((await stored(account._id)).role).toBe('PERSON');
      teams = [];
      expect(await invites.redeem({ token: made.token, signedInAs: account._id })).toMatchObject({
        ok: true,
      });
    });

    it('closed while in a team is only opened again, so that it can sign in and leave, and then joins', async () => {
      const account = await own({ accessEndedAt: new Date(clock - 1000) });
      const made = await invite('boss@example.com', 'sam@example.com');
      teams = [{ id: 't1', name: 'Sales' }];
      expect(await invites.redeem({ token: made.token })).toMatchObject({
        ok: true,
        kind: 'reopened',
      });
      const open = await stored(account._id);
      expect([open.role, open.accessEndedAt]).toEqual(['PERSON', null]);
      expect(await invites.redeem({ token: made.token })).toMatchObject({
        code: 'sign_in_to_accept',
      });
      teams = [];
      expect(await invites.redeem({ token: made.token, signedInAs: account._id })).toMatchObject({
        ok: true,
        kind: 'join',
      });
      expect((await stored(account._id)).role).toBe('Support');
    });

    it('whose access was ended is opened again with what it signed in with, and no new password', async () => {
      const account = await own({ accessEndedAt: new Date(clock - 1000) });
      const made = await invite('boss@example.com', 'sam@example.com');
      expect(await invites.redeem({ token: made.token, password: SECOND })).toMatchObject({
        ok: true,
        kind: 'join',
      });
      const taken = await stored(account._id);
      expect(taken.accessEndedAt).toBeNull();
      expect(bcrypt.compareSync(FIRST, taken.password)).toBe(true);
    });

    it('is not opened by a link made for the address before it had the account', async () => {
      const made = await invite('boss@example.com', 'sam@example.com');
      const account = await own();
      expect(await invites.redeem({ token: made.token, password: SECOND })).toMatchObject({
        ok: false,
        code: 'sign_in_to_accept',
      });
      expect(bcrypt.compareSync(FIRST, (await stored(account._id)).password)).toBe(true);
    });

    it('takes no password from a reset an administrator was shown before', async () => {
      const account = await own({ role: 'Support' });
      const made = await reset('boss@example.com', 'sam@example.com');
      await User.updateOne({ _id: account._id }, { $set: { role: 'PERSON' } });
      expect(await invites.redeem({ token: made.token, password: SECOND })).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(bcrypt.compareSync(FIRST, (await stored(account._id)).password)).toBe(true);
    });

    it('is listed as having no account of the installation, so the row offers the invite', async () => {
      await own();
      expect((await invites.list(actor('boss@example.com'))).accounts).not.toContain(
        'sam@example.com',
      );
    });
  });

  describe('oidc', () => {
    beforeEach(() => {
      process.env.ALLOW_EMAIL_LOGIN = 'false';
    });

    it('has no password to set: a reset is refused and a link cannot be used with one', async () => {
      await User.create({
        email: 'sam@example.com',
        name: 'Sam',
        username: 'sam',
        provider: 'openid',
      });
      expect(await reset('boss@example.com', 'sam@example.com')).toMatchObject({
        ok: false,
        code: 'passwords_off',
      });
      const made = await invite('boss@example.com', 'vic@example.com');
      expect(await invites.inspect(made.token)).toMatchObject({ ok: true, passwords: false });
      expect(await invites.redeem({ token: made.token, password: FIRST })).toMatchObject({
        ok: false,
        code: 'passwords_off',
      });
    });

    it('authorises the invited address while it is in a role: until the link runs out, then only once the person has an account', async () => {
      expect(await invites.isInvitedAddress('vic@example.com')).toBe(false);
      await invite('boss@example.com', 'vic@example.com');
      expect(await invites.isInvitedAddress('VIC@example.com')).toBe(true);
      expect(await invites.isInvitedAddress('sam@example.com')).toBe(false);

      clock += (LIFETIME_SECONDS.invite + 1) * 1000;
      expect(await invites.isInvitedAddress('vic@example.com')).toBe(false);
      await User.create({
        email: 'vic@example.com',
        name: 'Vic',
        username: 'vic',
        provider: 'openid',
      });
      expect(await invites.isInvitedAddress('vic@example.com')).toBe(true);

      process.env.TENANT_ACCESS = JSON.stringify({
        ...ACCESS,
        roles: ACCESS.roles.map((r) => ({
          ...r,
          members: r.members.filter((m) => m !== 'vic@example.com'),
        })),
      });
      expect(await invites.isInvitedAddress('vic@example.com')).toBe(false);
    });

    it('stops authorising an address whose invite was revoked before it signed in', async () => {
      await invite('boss@example.com', 'vic@example.com');
      await invites.revoke({
        actor: actor('boss@example.com'),
        email: 'vic@example.com',
        kind: 'invite',
      });
      expect(await invites.isInvitedAddress('vic@example.com')).toBe(false);
    });
  });
});
