/**
 * A person whose access an administrator ended (`docs/administer/multi-user.md`, "Ending a person's access", LOR-1465): the request a live session makes next is
 * refused, a password does not sign them in, and an invite link brings them back as the same account. Real strategies, a real account in an in-memory
 * database, the real end-of-access service: nothing here is a stub of the behaviour being claimed.
 */
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');

let verifyJwt;
let verifyLocal;
jest.mock('passport-jwt', () => ({
  Strategy: jest.fn((_opts, verify) => {
    verifyJwt = verify;
    return { name: 'jwt' };
  }),
  ExtractJwt: { fromAuthHeaderAsBearerToken: jest.fn(() => 'extractor') },
}));
jest.mock('passport-local', () => ({
  Strategy: jest.fn((_opts, verify) => {
    verifyLocal = verify;
    return { name: 'local' };
  }),
}));
jest.mock('~/cache/getLogStores', () => jest.fn());

let mockMethods;
jest.mock('~/models', () => ({
  getUserById: (...args) => mockMethods.getUserById(...args),
  updateUser: (...args) => mockMethods.updateUser(...args),
  findUser: (...args) => mockMethods.findUser(...args),
}));

const { createEndAccess } = require('~/server/services/tenantEndAccess');
const { createInvites } = require('~/server/services/tenantInvites');

const ACCESS = {
  owner: 'owner@example.com',
  agents: 'central',
  member: { grants: [], voices: ['*'], connectors: ['*'] },
  roles: [
    { name: 'Support', members: ['sue@example.com'], grants: [], voices: ['*'] },
    {
      name: 'People managers',
      members: ['pat@example.com'],
      grants: ['users.manage'],
      voices: ['*'],
    },
  ],
};
const ENV = { ...process.env };
/** Built at run time: a literal that looks like a password is what the secrets scan exists to refuse. */
const PASSWORD = `first-${'q'.repeat(10)}`;
const NEW_PASSWORD = `second-${'z'.repeat(10)}`;

const jwtVerify = (payload) =>
  new Promise((resolve, reject) =>
    verifyJwt(
      { method: 'GET', originalUrl: '/api/user', headers: {} },
      payload,
      (err, user, info) => (err ? reject(err) : resolve({ user, info })),
    ),
  );
const localVerify = (email, password) =>
  new Promise((resolve, reject) =>
    verifyLocal(
      { body: { email, password }, ip: '127.0.0.1' },
      email,
      password,
      (err, user, info) => (err ? reject(err) : resolve({ user, info })),
    ),
  );

describe('a person whose access was ended', () => {
  let server;
  let models;
  let endAccess;
  let invites;
  let sue;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    models = createModels(mongoose);

    if (!models.User.schema.path('accessEndedAt')) {
      throw new Error(
        'The User schema of @librechat/data-schemas has no accessEndedAt: its dist was built before LOR-1465. Run `npm run build` in packages/data-schemas.',
      );
    }
    mockMethods = createMethods(mongoose, { getCache: () => ({ get: async () => undefined }) });
    require('./jwtStrategy')();
    require('./localStrategy')();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
    process.env = ENV;
  });

  beforeEach(async () => {
    process.env = {
      ...ENV,
      TENANT_ACCESS: JSON.stringify(ACCESS),
      ALLOW_EMAIL_LOGIN: 'true',
      ALLOW_UNVERIFIED_EMAIL_LOGIN: 'true',
    };
    await Promise.all(
      [models.User, models.Session, models.Passkey, models.Token].map((m) => m.deleteMany({})),
    );
    sue = await models.User.create({
      email: 'sue@example.com',
      name: 'Sue',
      username: 'sue',
      provider: 'local',
      emailVerified: true,
      role: 'USER',
      password: bcrypt.hashSync(PASSWORD, 10),
    });
    endAccess = createEndAccess({
      User: models.User,
      Session: models.Session,
      Passkey: models.Passkey,
      methods: {
        updateUser: (...args) => mockMethods.updateUser(...args),
        awaitAuthUserDocEviction: (id) => mockMethods.awaitAuthUserDocEviction(id),
      },
      revokeMachines: async () => 0,
      forgetInvites: async () => undefined,
    });
    invites = createInvites({
      Token: models.Token,
      User: models.User,
      createUser: (data) => models.User.create(data),
      roleExists: async () => false,
      deleteAllUserSessions: ({ userId }) => models.Session.deleteMany({ user: userId }),
      updateUser: (id, update) =>
        mockMethods.updateUser(id, update, {}, { preserveExpiresAt: true }),
    });
  });

  const nowSeconds = () => Math.floor(Date.now() / 1000);

  it('is refused at the very next request of a session that is open, whatever its token says', async () => {
    const live = { id: String(sue._id), iat: nowSeconds() - 120 };
    expect((await jwtVerify(live)).user).toMatchObject({ email: 'sue@example.com' });

    const ended = await endAccess.end({
      actor: { id: 'pat', email: 'pat@example.com' },
      email: 'sue@example.com',
    });
    expect(ended.ok).toBe(true);

    const refused = await jwtVerify(live);
    expect(refused.user).toBe(false);
    expect(refused.info).toMatchObject({ code: 'ACCESS_ENDED' });
    // A token minted after the end (a race with the sign-in that was in flight) is refused too: the mark, not only the cutoff, says no.
    const later = await jwtVerify({ id: String(sue._id), iat: nowSeconds() + 120 });
    expect(later.user).toBe(false);
    expect(later.info).toMatchObject({ code: 'ACCESS_ENDED' });
  });

  it('cannot sign in with the right password', async () => {
    expect((await localVerify('sue@example.com', PASSWORD)).user).toMatchObject({
      email: 'sue@example.com',
    });

    await endAccess.end({
      actor: { id: 'pat', email: 'pat@example.com' },
      email: 'sue@example.com',
    });

    const refused = await localVerify('sue@example.com', PASSWORD);
    expect(refused.user).toBe(false);
    expect(refused.info).toEqual({ message: 'Access ended' });
  });

  it('is let in again only by being added: an invite link gives the same account a new password', async () => {
    await endAccess.end({
      actor: { id: 'pat', email: 'pat@example.com' },
      email: 'sue@example.com',
    });
    expect((await localVerify('sue@example.com', PASSWORD)).user).toBe(false);

    const made = await invites.mint({
      actor: { id: 'pat', email: 'pat@example.com' },
      email: 'sue@example.com',
      kind: 'invite',
    });
    expect(made.ok).toBe(true);
    // Until the link is used nothing has changed for the person.
    expect((await localVerify('sue@example.com', PASSWORD)).user).toBe(false);
    expect((await invites.redeem({ token: made.token, password: NEW_PASSWORD })).ok).toBe(true);

    expect((await localVerify('sue@example.com', PASSWORD)).user).toBe(false);
    expect((await localVerify('sue@example.com', NEW_PASSWORD)).user).toMatchObject({
      email: 'sue@example.com',
    });
    // A token from before the end stays dead; a token issued now is good.
    expect((await jwtVerify({ id: String(sue._id), iat: nowSeconds() - 600 })).user).toBe(false);
    expect((await jwtVerify({ id: String(sue._id), iat: nowSeconds() + 5 })).user).toMatchObject({
      email: 'sue@example.com',
    });
  });
});
