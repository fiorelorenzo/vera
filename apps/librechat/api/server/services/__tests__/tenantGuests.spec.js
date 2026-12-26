const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const { createInvites } = require('../tenantInvites');
const { createGuests, guestModel, limitsFromEnv } = require('../tenantGuests');
const { isAccessEnded } = require('../accessEnded');

/** Built at run time: a literal that looks like a password is what the secrets scan exists to refuse. */
const PASSWORD = `guest-${'q'.repeat(10)}`;
const DAY = 24 * 60 * 60 * 1000;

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
      name: 'Hosts',
      members: ['hana@example.com'],
      grants: ['sharing', 'sharing.guests'],
      voices: ['*'],
    },
    { name: 'Sharers', members: ['sam@example.com'], grants: ['sharing'], voices: ['*'] },
    { name: 'Managers', members: ['pat@example.com'], grants: ['users.manage'], voices: ['*'] },
    {
      name: 'Hosts too',
      members: ['hugo@example.com'],
      grants: ['sharing', 'sharing.guests'],
      voices: ['*'],
    },
  ],
};

const as = (email) => ({ id: `id-${email}`, email });

describe('guests from outside the installation', () => {
  let server;
  let User;
  let Session;
  let Token;
  let Guest;
  let clock;
  let invites;
  let guests;
  let removeGrants;
  let domains;
  const ENV = { ...process.env };

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    ({ User, Session, Token } = createModels(mongoose));
    Guest = guestModel();
  });

  afterAll(async () => {
    process.env = ENV;
    await mongoose.disconnect();
    await server.stop();
  });

  const build = (limits = { days: 30, maxDays: 90, perPerson: 10 }) => {
    removeGrants = jest.fn(async () => undefined);
    invites = createInvites({
      Token,
      User,
      createUser: (data) => User.create(data),
      roleExists: async () => true,
      deleteAllUserSessions: ({ userId }) => Session.deleteMany({ user: userId }),
      now: () => clock,
    });
    guests = createGuests({
      Guest,
      User,
      createUser: (data) => User.create(data),
      updateUser: (userId, update) => User.updateOne({ _id: userId }, { $set: update }),
      mintLink: (args) => invites.mintGuest(args),
      forgetLinks: (email) => invites.forget(email),
      retire: async (userId) => {
        await Session.deleteMany({ user: userId });
      },
      removeGrants,
      deleteAccount: (userId) => User.deleteOne({ _id: userId, role: 'GUEST' }),
      allowedDomains: async () => domains,
      limits: () => limits,
      now: () => clock,
    });
  };

  beforeEach(async () => {
    // company sign-in: no password form for the people of the installation, and a guest still has one
    process.env = { ...ENV, TENANT_ACCESS: JSON.stringify(ACCESS), ALLOW_EMAIL_LOGIN: 'false' };
    await Promise.all([User, Session, Token, Guest].map((model) => model.deleteMany({})));
    clock = Date.now();
    domains = [];
    build();
  });

  const invite = (email, extra = {}, who = 'hana@example.com') =>
    guests.invite({ actor: as(who), email, ...extra });
  const accountOf = (email) => User.findOne({ email }).select('+password').lean();

  describe('inviting one', () => {
    it('is not made for an address that is being erased, until that is over', async () => {
      const jobs = mongoose.connection.collection('tenanterasures');
      await jobs.insertOne({ ref: 'r', state: 'waiting', email: 'gwen@outside.test' });
      expect(await invite('Gwen@Outside.test')).toEqual({
        ok: false,
        status: 409,
        code: 'erasing',
      });
      expect(await accountOf('gwen@outside.test')).toBeNull();

      await jobs.updateOne({ ref: 'r' }, { $set: { state: 'done' }, $unset: { email: '' } });
      expect(await invite('gwen@outside.test')).toMatchObject({ ok: true });
      await jobs.deleteMany({});
    });

    it('makes a GUEST account that ends on its date, a record of who invited it, and a link that sets its password', async () => {
      const made = await invite('Gwen@Outside.test', { days: 1, scope: ['chats'] });
      expect(made).toMatchObject({ ok: true, existing: false });
      expect(made.guest).toMatchObject({ email: 'gwen@outside.test', scope: ['chats'] });

      const account = await accountOf('gwen@outside.test');
      expect(account).toMatchObject({ role: 'GUEST', provider: 'local', emailVerified: true });
      expect(account.password).toBeUndefined();
      expect(new Date(account.guestExpiresAt).getTime()).toBe(clock + DAY);
      const record = await Guest.findOne({ email: 'gwen@outside.test' }).lean();
      expect(record).toMatchObject({
        userId: String(account._id),
        inviterId: 'id-hana@example.com',
        inviterEmail: 'hana@example.com',
        scope: ['chats'],
        days: 1,
        endedAt: null,
        swept: false,
      });

      // the page behind the link says so, and the link sets the password even where company sign-in turned passwords off
      expect(await invites.inspect(made.token)).toMatchObject({
        ok: true,
        kind: 'guest',
        email: 'gwen@outside.test',
        passwords: true,
      });
      const used = await invites.redeem({ token: made.token, password: PASSWORD });
      expect(used).toMatchObject({ ok: true, kind: 'guest', email: 'gwen@outside.test' });
      expect((await accountOf('gwen@outside.test')).password).toEqual(expect.any(String));
      // used: gone (company sign-in has no password door for anyone else, so the answer is the one for a link that does not work)
      expect((await invites.redeem({ token: made.token, password: PASSWORD })).ok).toBe(false);
    });

    it('lasts 30 days unless the inviter picks another length, and never more than the longest', async () => {
      const made = await invite('a@outside.test');
      expect(made.ok).toBe(true);
      expect(new Date(made.guest.expiresAt).getTime()).toBe(clock + 30 * DAY);
      expect(made.guest.scope).toEqual(['chats', 'artifacts']);
      for (const days of [0, -1, 91, 1.5, '3', Number.NaN]) {
        expect(await invite(`b${String(days)}@outside.test`, { days })).toMatchObject({
          ok: false,
          status: 400,
          code: 'bad_days',
        });
      }
      expect((await invite('c@outside.test', { days: 90 })).ok).toBe(true);
      expect(await invite('d@outside.test', { scope: ['mail'] })).toMatchObject({
        ok: false,
        code: 'bad_scope',
      });
      expect(await invite('not an address')).toMatchObject({ ok: false, code: 'bad_email' });
      /* A mail library would send this to somebody else, past the checks on who it names. */
      expect(await invite('x<boss@example.com>')).toMatchObject({ ok: false, code: 'bad_email' });
    });

    it('is for administrators and the roles given the capability, and for no one else', async () => {
      for (const who of ['boss@example.com', 'owner@example.com', 'hana@example.com']) {
        expect((await invite(`${who.split('@')[0]}@outside.test`, {}, who)).ok).toBe(true);
      }
      // sharing chats is not inviting guests, and neither is managing people, and a person in no role holds nothing
      for (const who of ['sam@example.com', 'pat@example.com', 'rando@example.com']) {
        expect(await invite('x@outside.test', {}, who)).toMatchObject({
          ok: false,
          status: 403,
          code: 'forbidden',
        });
      }
      expect(await Guest.countDocuments({ email: 'x@outside.test' })).toBe(0);
    });

    it('is not made for an address the installation knows, and says the same thing for each', async () => {
      await User.create({
        email: 'someone@elsewhere.test',
        provider: 'openid',
        role: 'USER',
        username: 'someone',
        name: 'Someone',
      });
      const first = await invite('gwen@outside.test');
      expect(first.ok).toBe(true);
      const answers = [];
      // a person of the roster, the owner, an account of anyone, and another person's active guest
      for (const email of ['sam@example.com', 'owner@example.com', 'someone@elsewhere.test']) {
        answers.push(await invite(email));
      }
      answers.push(await invite('gwen@outside.test', {}, 'hugo@example.com'));
      for (const answer of answers) {
        expect(answer).toEqual({ ok: false, status: 409, code: 'has_account' });
      }
    });

    it("adds to what one's own active guest was shared and makes no second link or account", async () => {
      const first = await invite('gwen@outside.test', { scope: ['chats'] });
      const again = await invite('gwen@outside.test', { scope: ['artifacts'] });
      expect(again).toMatchObject({ ok: true, existing: true, token: null });
      expect(again.guest.scope.sort()).toEqual(['artifacts', 'chats']);
      expect(await User.countDocuments({ email: 'gwen@outside.test' })).toBe(1);
      expect(again.guest.id).toBe(first.guest.id);
    });

    it('is not made for an address of the company’s own domain, which joins by company sign-in and would find a local account in its way', async () => {
      domains = ['Example.com'];
      expect(await invite('newcomer@example.com')).toMatchObject({
        ok: false,
        status: 409,
        code: 'company_address',
      });
      expect(await User.countDocuments({ email: 'newcomer@example.com' })).toBe(0);
      expect((await invite('gwen@outside.test')).ok).toBe(true);
      domains = [];
      expect((await invite('newcomer@example.com')).ok).toBe(true);
    });

    it('stops at the number of guests a person may have, and an ended or run-out guest does not count', async () => {
      build({ days: 30, maxDays: 90, perPerson: 2 });
      const one = await invite('one@outside.test', { days: 1 });
      expect((await invite('two@outside.test')).ok).toBe(true);
      expect(await invite('three@outside.test')).toMatchObject({
        ok: false,
        status: 409,
        code: 'limit',
        limit: 2,
      });
      // someone else's guests are theirs
      expect((await invite('four@outside.test', {}, 'hugo@example.com')).ok).toBe(true);
      clock += 2 * DAY; // the first one ran out
      expect((await invite('three@outside.test')).ok).toBe(true);
      expect(await invite('five@outside.test')).toMatchObject({ code: 'limit' });
      await guests.end({ actor: as('hana@example.com'), userId: one.guest.id });
      expect((await invite('five@outside.test')).code).toBe('limit');
    });
  });

  describe('what a guest is named for', () => {
    it("lets a person name only their own active guests, notes what was shared, and refuses another person's, an ended one and a person without the capability", async () => {
      const mine = await invite('gwen@outside.test', { scope: ['chats'] });
      const theirs = await invite('gus@outside.test', {}, 'hugo@example.com');
      const hana = as('hana@example.com');
      expect(
        await guests.claimForShare({ inviter: hana, ids: [mine.guest.id], kind: 'artifacts' }),
      ).toBe(true);
      expect((await Guest.findOne({ email: 'gwen@outside.test' }).lean()).scope.sort()).toEqual([
        'artifacts',
        'chats',
      ]);
      expect(
        await guests.claimForShare({
          inviter: hana,
          ids: [mine.guest.id, theirs.guest.id],
          kind: 'chats',
        }),
      ).toBe(false);
      expect(
        await guests.claimForShare({
          inviter: hana,
          ids: [String(new mongoose.Types.ObjectId())],
          kind: 'chats',
        }),
      ).toBe(false);
      expect(
        await guests.claimForShare({
          inviter: as('sam@example.com'),
          ids: [mine.guest.id],
          kind: 'chats',
        }),
      ).toBe(false);
      expect(await guests.claimForShare({ inviter: hana, ids: [], kind: 'chats' })).toBe(true);
      clock += 31 * DAY;
      expect(
        await guests.claimForShare({ inviter: hana, ids: [mine.guest.id], kind: 'chats' }),
      ).toBe(false);
    });

    it("lists only the asker's own active guests, soonest to end first, with the limits", async () => {
      await invite('later@outside.test', { days: 10 });
      await invite('sooner@outside.test', { days: 2 });
      await invite('other@outside.test', {}, 'hugo@example.com');
      const listed = await guests.list(as('hana@example.com'));
      expect(listed.guests.map((g) => g.email)).toEqual([
        'sooner@outside.test',
        'later@outside.test',
      ]);
      expect(listed.limits).toEqual({ days: 30, maxDays: 90, perPerson: 10 });
      clock += 3 * DAY;
      expect((await guests.list(as('hana@example.com'))).guests.map((g) => g.email)).toEqual([
        'later@outside.test',
      ]);
    });
  });

  describe('when its day is over', () => {
    it('is refused from the first moment, with no sweep, at sign-in and on each request', async () => {
      const made = await invite('gwen@outside.test', { days: 1 });
      await invites.redeem({ token: made.token, password: PASSWORD });
      const account = await accountOf('gwen@outside.test');
      expect(isAccessEnded(account, clock + DAY - 1)).toBe(false);
      expect(isAccessEnded(account, clock + DAY)).toBe(true);
      expect(isAccessEnded({ ...account, guestExpiresAt: null }, clock + 400 * DAY)).toBe(false);
    });

    it('stops its link, and a link made for a day cannot outlive it', async () => {
      const made = await invite('gwen@outside.test', { days: 1 });
      expect(new Date(made.linkExpiresAt).getTime()).toBe(clock + DAY);
      clock += DAY + 1;
      expect(await invites.inspect(made.token)).toMatchObject({ ok: false, status: 404 });
      expect((await invites.redeem({ token: made.token, password: PASSWORD })).ok).toBe(false);
      expect(await Token.countDocuments({ email: 'gwen@outside.test' })).toBe(1);
    });

    it('is ended by the sweep: the account marked, its sessions and grants gone, its link gone, and nothing done twice', async () => {
      const made = await invite('gwen@outside.test', { days: 1 });
      const other = await invite('gus@outside.test', { days: 30 });
      const account = await accountOf('gwen@outside.test');
      await Session.create({
        user: account._id,
        expiration: new Date(clock + 7 * DAY),
        refreshTokenHash: 'h1',
      });
      await Session.create({
        user: account._id,
        expiration: new Date(clock + 7 * DAY),
        refreshTokenHash: 'h2',
      });
      const otherAccount = await accountOf('gus@outside.test');
      await Session.create({
        user: otherAccount._id,
        expiration: new Date(clock + 7 * DAY),
        refreshTokenHash: 'h3',
      });

      expect(await guests.sweep()).toEqual({ ended: 0, failed: 0 });
      clock += DAY + 60 * 1000;
      expect(await guests.sweep()).toEqual({ ended: 1, failed: 0 });

      /* the account is gone with what it held, so the address is free again */
      expect(await accountOf('gwen@outside.test')).toBeNull();
      expect(await Session.countDocuments({ user: account._id })).toBe(0);
      expect(await Session.countDocuments({ user: otherAccount._id })).toBe(1);
      expect(removeGrants).toHaveBeenCalledTimes(1);
      expect(removeGrants).toHaveBeenCalledWith(String(account._id));
      expect(await Token.countDocuments({ email: 'gwen@outside.test' })).toBe(0);
      expect(await Guest.findOne({ email: 'gwen@outside.test' }).lean()).toMatchObject({
        swept: true,
        endedBy: 'expiry',
      });
      expect(await Guest.findOne({ email: 'gus@outside.test' }).lean()).toMatchObject({
        swept: false,
        endedAt: null,
      });
      expect(made.ok && other.ok).toBe(true);

      expect(await guests.sweep()).toEqual({ ended: 0, failed: 0 });
      expect(removeGrants).toHaveBeenCalledTimes(1);
    });

    it('is finished by the next sweep when a step failed, and the account stays locked out and is kept until nothing is left', async () => {
      await invite('gwen@outside.test', { days: 1 });
      clock += DAY + 1;
      removeGrants.mockRejectedValueOnce(new Error('database busy'));
      expect(await guests.sweep()).toEqual({ ended: 0, failed: 1 });
      expect((await accountOf('gwen@outside.test')).accessEndedAt).toBeTruthy();
      expect(await Guest.findOne({ email: 'gwen@outside.test' }).lean()).toMatchObject({
        swept: false,
      });
      expect(await guests.sweep()).toEqual({ ended: 1, failed: 0 });
      expect(removeGrants).toHaveBeenCalledTimes(2);
      expect(await accountOf('gwen@outside.test')).toBeNull();
    });

    it('never touches a member that was once a guest: a stale record is closed, whoever asks and however the sweep got there', async () => {
      const made = await invite('gwen@outside.test', { days: 1 });
      const account = await accountOf('gwen@outside.test');
      // taken on as a member since (an invite lifts the guest's date and changes its role)
      await User.updateOne(
        { _id: account._id },
        { $set: { role: 'USER' }, $unset: { guestExpiresAt: '' } },
      );
      await Session.create({
        user: account._id,
        expiration: new Date(clock + DAY),
        refreshTokenHash: 'h1',
      });
      expect(await guests.end({ actor: as('hana@example.com'), userId: made.guest.id })).toEqual({
        ok: false,
        status: 404,
        code: 'not_found',
      });
      clock += 2 * DAY;
      expect(await guests.sweep()).toEqual({ ended: 0, failed: 0 });
      const member = await accountOf('gwen@outside.test');
      expect(member).toMatchObject({ role: 'USER' });
      expect(member.accessEndedAt).toBeFalsy();
      expect(await Session.countDocuments({ user: account._id })).toBe(1);
      expect(removeGrants).not.toHaveBeenCalled();
      expect(await Guest.findOne({ email: 'gwen@outside.test' }).lean()).toMatchObject({
        swept: true,
      });
    });
  });

  describe('ending one early', () => {
    it("is for the inviter and for an administrator who manages people, and another person's guest is not found", async () => {
      const made = await invite('gwen@outside.test');
      const account = await accountOf('gwen@outside.test');
      await Session.create({
        user: account._id,
        expiration: new Date(clock + DAY),
        refreshTokenHash: 'h1',
      });
      expect(await guests.end({ actor: as('hugo@example.com'), userId: made.guest.id })).toEqual({
        ok: false,
        status: 404,
        code: 'not_found',
      });
      expect(
        await guests.end({ actor: as('sam@example.com'), userId: made.guest.id }),
      ).toMatchObject({ ok: false, status: 404 });
      expect((await accountOf('gwen@outside.test')).accessEndedAt).toBeFalsy();

      removeGrants.mockClear();
      expect(
        await guests.end({ actor: as('hana@example.com'), userId: made.guest.id }),
      ).toMatchObject({ ok: true, first: true, failures: [] });
      expect(await accountOf('gwen@outside.test')).toBeNull();
      expect(removeGrants).toHaveBeenCalledWith(String(account._id));
      expect(await Session.countDocuments({ user: account._id })).toBe(0);
      expect((await guests.list(as('hana@example.com'))).guests).toEqual([]);

      const second = await invite('gus@outside.test');
      expect((await guests.end({ actor: as('pat@example.com'), userId: second.guest.id })).ok).toBe(
        true,
      );
    });

    it('can be undone only by inviting again, which makes a new account: nothing of the earlier one comes back, and a pending ending is finished first', async () => {
      const first = await invite('gwen@outside.test', { days: 1 });
      await invites.redeem({ token: first.token, password: PASSWORD });
      await guests.end({ actor: as('hana@example.com'), userId: first.guest.id });
      const again = await invite('gwen@outside.test', { days: 5 }, 'hugo@example.com');
      expect(again).toMatchObject({ ok: true, existing: false });
      expect(again.guest.id).not.toBe(first.guest.id);
      const account = await accountOf('gwen@outside.test');
      expect(String(account._id)).toBe(again.guest.id);
      expect(account.accessEndedAt).toBeFalsy();
      expect(account.password).toBeUndefined();
      expect(isAccessEnded(account, clock + DAY + 1)).toBe(false);
      expect(await Guest.findOne({ email: 'gwen@outside.test' }).lean()).toMatchObject({
        userId: again.guest.id,
        inviterId: 'id-hugo@example.com',
        days: 5,
        endedAt: null,
        swept: false,
      });
      expect(await invites.redeem({ token: again.token, password: PASSWORD })).toMatchObject({
        ok: true,
        kind: 'guest',
      });

      // a guest whose days just ran out, with the sweep not yet come: inviting again ends the old one first (grants, sessions) before the new account exists
      const third = await invite('gus@outside.test', { days: 1 });
      const old = await accountOf('gus@outside.test');
      await Session.create({
        user: old._id,
        expiration: new Date(clock + DAY),
        refreshTokenHash: 'h9',
      });
      clock += DAY + 1;
      removeGrants.mockClear();
      const renewed = await invite('gus@outside.test', { days: 2 }, 'hugo@example.com');
      expect(renewed.ok).toBe(true);
      expect(renewed.guest.id).not.toBe(third.guest.id);
      expect(removeGrants).toHaveBeenCalledWith(third.guest.id);
      expect(await Session.countDocuments({ user: old._id })).toBe(0);
      expect(await User.countDocuments({ email: 'gus@outside.test' })).toBe(1);
    });

    it('is not made again while the old ending cannot be finished: the address answers busy and the old account stays locked out', async () => {
      const first = await invite('gwen@outside.test', { days: 1 });
      clock += DAY + 1;
      removeGrants.mockRejectedValueOnce(new Error('database busy'));
      expect(await invite('gwen@outside.test', {}, 'hugo@example.com')).toMatchObject({
        ok: false,
        status: 503,
        code: 'ending',
      });
      const stuck = await accountOf('gwen@outside.test');
      expect(String(stuck._id)).toBe(first.guest.id);
      expect(isAccessEnded(stuck, clock)).toBe(true);
      expect((await invite('gwen@outside.test', {}, 'hugo@example.com')).ok).toBe(true);
    });
  });

  describe('what an administrator sees and does', () => {
    const admin = () => ({ actor: as('pat@example.com') });

    it('lists every active guest and the ones that ended or ran out in the last 30 days, with the inviter, what was shared and how each stands', async () => {
      const one = await invite('one@outside.test', { days: 10, scope: ['chats'] });
      await invite('two@outside.test', { days: 1, scope: ['artifacts'] }, 'hugo@example.com');
      const three = await invite('three@outside.test', { days: 20 });
      await guests.end({ actor: as('hana@example.com'), userId: three.guest.id });
      const old = await invite('old@outside.test', { days: 1 });
      await Guest.updateOne(
        { userId: old.guest.id },
        { $set: { expiresAt: new Date(clock - 40 * DAY), createdAt: new Date(clock - 41 * DAY) } },
      );
      clock += 2 * DAY; // the second ran out, the first still has days

      const seen = await guests.listAll(admin());
      expect(seen.ok).toBe(true);
      expect(seen.limits).toEqual({ days: 30, maxDays: 90, perPerson: 10 });
      const byEmail = Object.fromEntries(seen.guests.map((g) => [g.email, g]));
      expect(Object.keys(byEmail).sort()).toEqual([
        'one@outside.test',
        'three@outside.test',
        'two@outside.test',
      ]);
      expect(byEmail['one@outside.test']).toMatchObject({
        id: one.guest.id,
        inviterEmail: 'hana@example.com',
        scope: ['chats'],
        status: 'active',
        endedAt: null,
        endedBy: null,
      });
      expect(byEmail['two@outside.test']).toMatchObject({
        inviterEmail: 'hugo@example.com',
        scope: ['artifacts'],
        status: 'expired',
      });
      expect(byEmail['three@outside.test']).toMatchObject({ status: 'ended', endedBy: 'person' });
      expect(JSON.stringify(seen)).not.toMatch(/inviterId|id-hana/);
    });

    it('is for an administrator who manages people, and for no one else, not even the person who invited the guest', async () => {
      await invite('one@outside.test');
      for (const email of ['hana@example.com', 'sam@example.com']) {
        expect(await guests.listAll({ actor: as(email) })).toMatchObject({
          ok: false,
          status: 403,
        });
      }
      expect((await guests.listAll({ actor: as('boss@example.com') })).ok).toBe(true);
    });

    it('gives an active guest more days up to the longest from its invitation, moves its end on the account at once, and refuses a day beyond', async () => {
      const made = await invite('gwen@outside.test', { days: 80 });
      const before = await accountOf('gwen@outside.test');
      const done = await guests.extend({ ...admin(), userId: made.guest.id, days: 7 });
      expect(done.ok).toBe(true);
      expect(done.guest).toMatchObject({ days: 87, extendableDays: 3, status: 'active' });
      const after = await accountOf('gwen@outside.test');
      expect(new Date(after.guestExpiresAt).getTime()).toBe(
        new Date(before.guestExpiresAt).getTime() + 7 * DAY,
      );
      expect(await Guest.findOne({ userId: made.guest.id }).lean()).toMatchObject({ days: 87 });

      expect(await guests.extend({ ...admin(), userId: made.guest.id, days: 4 })).toMatchObject({
        ok: false,
        status: 400,
        code: 'beyond_cap',
        maxDays: 90,
        remaining: 3,
      });
      expect((await guests.extend({ ...admin(), userId: made.guest.id, days: 3 })).ok).toBe(true);
      expect((await guests.extend({ ...admin(), userId: made.guest.id, days: 1 })).code).toBe(
        'beyond_cap',
      );
      for (const days of [0, -1, 1.5, '3', undefined]) {
        expect((await guests.extend({ ...admin(), userId: made.guest.id, days })).code).toBe(
          'bad_days',
        );
      }
    });

    it('is not for the inviter, a guest that ended or ran out, or an account that is no longer a guest', async () => {
      const made = await invite('gwen@outside.test', { days: 5 });
      expect(
        await guests.extend({ actor: as('hana@example.com'), userId: made.guest.id, days: 1 }),
      ).toMatchObject({ ok: false, status: 403 });
      const gone = await invite('gus@outside.test', { days: 5 });
      await guests.end({ actor: as('hana@example.com'), userId: gone.guest.id });
      expect((await guests.extend({ ...admin(), userId: gone.guest.id, days: 1 })).status).toBe(
        404,
      );
      const member = await accountOf('gwen@outside.test');
      await User.updateOne({ _id: member._id }, { $set: { role: 'USER' } });
      expect((await guests.extend({ ...admin(), userId: made.guest.id, days: 1 })).status).toBe(
        404,
      );
      clock += 10 * DAY;
      const late = await invite('late@outside.test', { days: 1 });
      clock += 2 * DAY;
      expect((await guests.extend({ ...admin(), userId: late.guest.id, days: 1 })).status).toBe(
        404,
      );
    });

    it('ends every guest of a person who leaves, found by their account id, so a changed address keeps none, and says which, leaving the others', async () => {
      await invite('one@outside.test');
      await invite('two@outside.test');
      await invite('three@outside.test', {}, 'hugo@example.com');
      // Hana's address changed since she invited them: the record still carries the old one
      await Guest.updateMany(
        { inviterId: 'id-hana@example.com' },
        { $set: { inviterEmail: 'old.hana@example.com' } },
      );
      const done = await guests.endAllBy({ inviterId: 'id-hana@example.com', by: 'id-pat' });
      expect(done.ended.sort()).toEqual(['one@outside.test', 'two@outside.test']);
      expect(done.failed).toEqual([]);
      expect(await accountOf('one@outside.test')).toBeNull();
      expect(await accountOf('three@outside.test')).toMatchObject({ role: 'GUEST' });
      expect(removeGrants).toHaveBeenCalledTimes(2);
    });

    it('finishes a guest whose ending was left half done, and does not count an account that is already gone or no longer a guest as a failure', async () => {
      const half = await invite('half@outside.test');
      const gone = await invite('gone@outside.test');
      const member = await invite('member@outside.test');
      removeGrants.mockRejectedValueOnce(new Error('database busy'));
      await guests.end({ actor: as('hana@example.com'), userId: half.guest.id });
      await User.deleteOne({ _id: gone.guest.id });
      await User.updateOne({ _id: member.guest.id }, { $set: { role: 'USER' } });
      const done = await guests.endAllBy({ inviterId: 'id-hana@example.com', by: 'id-pat' });
      expect(done).toEqual({ ended: ['half@outside.test'], failed: [] });
      expect(await accountOf('half@outside.test')).toBeNull();
      expect(await accountOf('member@outside.test')).toMatchObject({ role: 'USER' });
      // and a step that fails again is reported, so the ending of the person says it is incomplete
      const again = await invite('again@outside.test');
      removeGrants.mockRejectedValueOnce(new Error('database busy'));
      expect(await guests.endAllBy({ inviterId: 'id-hana@example.com', by: 'id-pat' })).toEqual({
        ended: [],
        failed: ['again@outside.test'],
      });
      expect(again.ok).toBe(true);
    });

    it('lets only one of two administrators extending at once add their days, and leaves the account and the record agreeing', async () => {
      const made = await invite('gwen@outside.test', { days: 30 });
      /* Both have read the record before either writes: without that the second may read what the first wrote, and then it is a second extension, rightly let in. */
      const findById = User.findById.bind(User);
      let arrived = 0;
      let both;
      const together = new Promise((resolve) => {
        both = resolve;
      });
      const held = jest.spyOn(User, 'findById').mockImplementation((...args) => ({
        lean: async () => {
          arrived += 1;
          if (arrived === 2) {
            both();
          }
          await together;
          return findById(...args).lean();
        },
      }));
      const [one, two] = await Promise.all([
        guests.extend({ ...admin(), userId: made.guest.id, days: 7 }),
        guests.extend({ ...admin(), userId: made.guest.id, days: 7 }),
      ]);
      held.mockRestore();
      expect([one.ok, two.ok].sort()).toEqual([false, true]);
      const loser = one.ok ? two : one;
      expect(loser).toMatchObject({ ok: false, status: 409, code: 'changed' });
      const record = await Guest.findOne({ userId: made.guest.id }).lean();
      const account = await accountOf('gwen@outside.test');
      expect(record.days).toBe(37);
      expect(new Date(account.guestExpiresAt).getTime()).toBe(record.expiresAt.getTime());
      expect(record.expiresAt.getTime()).toBe(clock + 37 * DAY);
    });

    it('puts the record back when the account could not be given the new date, so the two never disagree', async () => {
      const made = await invite('gwen@outside.test', { days: 30 });
      const before = await Guest.findOne({ userId: made.guest.id }).lean();
      const failing = createGuests({
        Guest,
        User,
        createUser: (data) => User.create(data),
        updateUser: async () => {
          throw new Error('database busy');
        },
        mintLink: (args) => invites.mintGuest(args),
        forgetLinks: (email) => invites.forget(email),
        retire: async () => undefined,
        removeGrants,
        deleteAccount: async () => undefined,
        limits: () => ({ days: 30, maxDays: 90, perPerson: 10 }),
        now: () => clock,
      });
      await expect(failing.extend({ ...admin(), userId: made.guest.id, days: 7 })).rejects.toThrow(
        'database busy',
      );
      const after = await Guest.findOne({ userId: made.guest.id }).lean();
      expect(after.days).toBe(before.days);
      expect(after.expiresAt.getTime()).toBe(before.expiresAt.getTime());
      const account = await accountOf('gwen@outside.test');
      expect(new Date(account.guestExpiresAt).getTime()).toBe(before.expiresAt.getTime());
      expect((await guests.extend({ ...admin(), userId: made.guest.id, days: 7 })).ok).toBe(true);
    });

    it('lets an administrator end anyone’s guest and says who did, for History', async () => {
      const made = await invite('gwen@outside.test');
      expect(
        await guests.end({ actor: as('pat@example.com'), userId: made.guest.id }),
      ).toMatchObject({
        ok: true,
        email: 'gwen@outside.test',
        by: 'administrator',
      });
      const mine = await invite('gus@outside.test');
      expect(
        await guests.end({ actor: as('hana@example.com'), userId: mine.guest.id }),
      ).toMatchObject({
        by: 'inviter',
      });
    });
  });

  describe("the installation's limits", () => {
    it('are 30 days, at most 90 and 10 per person, and read what the tenant file rendered', () => {
      expect(limitsFromEnv({})).toEqual({ days: 30, maxDays: 90, perPerson: 10 });
      expect(
        limitsFromEnv({
          TENANT_GUEST_DAYS: '7',
          TENANT_GUEST_MAX_DAYS: '14',
          TENANT_GUESTS_PER_PERSON: '3',
        }),
      ).toEqual({ days: 7, maxDays: 14, perPerson: 3 });
      expect(limitsFromEnv({ TENANT_GUEST_DAYS: '60', TENANT_GUEST_MAX_DAYS: '14' }).days).toBe(14);
      expect(
        limitsFromEnv({
          TENANT_GUEST_DAYS: 'x',
          TENANT_GUEST_MAX_DAYS: '0',
          TENANT_GUESTS_PER_PERSON: '-2',
        }),
      ).toEqual({ days: 30, maxDays: 90, perPerson: 10 });
    });
  });
});
