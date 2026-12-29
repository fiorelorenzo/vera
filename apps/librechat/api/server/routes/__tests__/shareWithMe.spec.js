/**
 * TENANT-ONLY. The chats shared with a person (`GET /api/share/with-me/chats`), against a real database and the real access rules: the
 * list shows what a grant of their own would open and nothing else, and what they opened is remembered.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { tenantStorage, createModels } = require('@librechat/data-schemas');
const {
  AccessRoleIds,
  ResourceType,
  PrincipalType,
  PrincipalModel,
  PermissionBits,
} = require('librechat-data-provider');

const mockUsers = new Map();
const mockSignIn = (req, next) => {
  const user = mockUsers.get(req.headers['x-user']);
  if (!user) {
    return null;
  }
  req.user = user;
  const context = { tenantId: user.tenantId, userId: String(user._id ?? user.id) };
  require('@librechat/data-schemas').tenantStorage.run(context, next);
  return user;
};

jest.mock('~/server/middleware/requireJwtAuth', () => (req, res, next) => {
  if (!mockSignIn(req, next)) {
    res.status(401).end();
  }
});
jest.mock('~/server/middleware/optionalJwtAuth', () => (req, _res, next) => {
  if (!mockSignIn(req, next)) {
    next();
  }
});
jest.mock('~/server/middleware/config/app', () => (req, _res, next) => {
  req.config = {};
  next();
});
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn(async () => ({})) }));
/** The real write of an opening, watched: the view does not wait for it, so a test does. */
jest.mock('~/models', () => {
  const actual = jest.requireActual('~/models');
  return {
    ...actual,
    markSharedLinkSeen: jest.fn((...args) => actual.markSharedLinkSeen(...args)),
  };
});
jest.mock('~/server/middleware/limiters', () => {
  const pass = (_req, _res, next) => next();
  return {
    createForkLimiters: () => ({ forkIpLimiter: pass, forkUserLimiter: pass }),
    createShareLimiters: () => ({ shareIpLimiter: pass, shareUserLimiter: pass }),
  };
});

const TENANT = {
  owner: 'root@example.com',
  member: { grants: [] },
  roles: [
    { name: 'sales', admin: false, members: ['ada@example.com'], grants: ['sharing'] },
    {
      name: 'support',
      admin: false,
      members: ['bea@example.com', 'cal@example.com'],
      grants: [],
    },
  ],
};

let mongoServer;
let models;
let methods;
let app;
let saved;
let people;

const tenant = (tenantId, run) => tenantStorage.run({ tenantId }, run);
const account = async (name, role, tenantId = 'alpha', extra = {}) => {
  const _id = new mongoose.Types.ObjectId();
  const record = {
    _id,
    name,
    email: `${name.toLowerCase()}@example.com`,
    role,
    tenantId,
    ...extra,
  };
  await models.User.collection.insertOne(record);
  const user = { ...record, id: _id.toString() };
  mockUsers.set(user.id, user);
  return user;
};

/** A chat of `owner`, shared as the head shares one: the link and its owner's grant. */
async function share(owner, title, closesAt) {
  return tenant(owner.tenantId, async () => {
    const conversationId = `${title}-${owner.id}`;
    await models.Conversation.create({ conversationId, user: owner.id, title, endpoint: 'openAI' });
    await models.Message.create({
      conversationId,
      user: owner.id,
      messageId: `${conversationId}-1`,
      parentMessageId: '00000000-0000-0000-0000-000000000000',
      text: `what ${title} holds`,
      isCreatedByUser: true,
    });
    const link = await methods.createSharedLink(
      owner.id,
      conversationId,
      undefined,
      undefined,
      false,
      undefined,
      closesAt ?? new Date(Date.now() + 60_000),
    );
    await grant(link, PrincipalType.USER, owner.id, AccessRoleIds.SHARED_LINK_OWNER);
    return link;
  });
}

async function grant(link, principalType, principalId, accessRoleId) {
  const role = await methods.findRoleByIdentifier(accessRoleId ?? AccessRoleIds.SHARED_LINK_VIEWER);
  await methods.grantPermission(
    principalType,
    principalId,
    ResourceType.SHARED_LINK,
    link._id,
    role.permBits,
    undefined,
    undefined,
    role._id,
  );
}

const listFor = async (user) =>
  (await request(app).get('/api/share/with-me/chats').set('x-user', user.id).expect(200)).body
    .chats;
const titles = async (user) => (await listFor(user)).map((chat) => chat.title);
const view = (user, link) =>
  request(app).get(`/api/share/${link.shareId}`).set('x-user', user.id).expect(200);
/** Opens the copy and lets the opening be written down. */
const open = async (user, link) => {
  await view(user, link);
  const { markSharedLinkSeen } = require('~/models');
  await Promise.all(markSharedLinkSeen.mock.results.map((result) => result.value));
};

beforeAll(async () => {
  saved = process.env.TENANT_ACCESS;
  process.env.TENANT_ACCESS = JSON.stringify(TENANT);
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  models = createModels(mongoose);
  methods = require('~/models');
  app = express();
  app.use(express.json());
  app.use('/api/share', require('../share'));
});

afterAll(async () => {
  if (saved === undefined) {
    delete process.env.TENANT_ACCESS;
  } else {
    process.env.TENANT_ACCESS = saved;
  }
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  mockUsers.clear();
  await methods.seedDefaultRoles();
  people = {
    ada: await account('Ada', 'sales'),
    bea: await account('Bea', 'support'),
    cal: await account('Cal', 'support'),
    dan: await account('Dan', 'USER'),
  };
});

describe('the chats shared with a person', () => {
  it('shows a newcomer what a role was given before they joined as already seen', async () => {
    const { ada, bea } = people;
    const link = await share(ada, 'Handbook');
    await tenant('alpha', () => grant(link, PrincipalType.ROLE, 'support'));
    const seen = async () => (await listFor(bea)).find((chat) => chat.title === 'Handbook').seen;
    expect(await seen()).toBe(false);

    const users = mongoose.connection.db.collection('users');
    const _id = new mongoose.Types.ObjectId(bea.id);
    const { createdAt } = await users.findOne({ _id });
    await users.updateOne({ _id }, { $set: { createdAt: new Date(Date.now() + 60_000) } });
    try {
      /* Joined after it was given, and after the copy was last updated. */
      expect(await seen()).toBe(true);
    } finally {
      await users.updateOne({ _id }, { $set: { createdAt } });
    }
  });

  it('lists one granted by name, with who shared it and never their address', async () => {
    const { ada, bea, cal } = people;
    const link = await share(ada, 'Quarter plan');
    await tenant('alpha', () => grant(link, PrincipalType.USER, bea.id));

    expect(await listFor(bea)).toEqual([
      {
        shareId: link.shareId,
        linkId: String(link._id),
        title: 'Quarter plan',
        sharedBy: { name: 'Ada' },
        sharedAt: expect.any(String),
        seen: false,
      },
    ]);
    expect(await listFor(cal)).toEqual([]);
  });

  it('lists one granted to a role for the people of that role, and nobody else', async () => {
    const { ada, bea, cal, dan } = people;
    const link = await share(ada, 'Support notes');
    await tenant('alpha', () => grant(link, PrincipalType.ROLE, 'support'));

    expect(await titles(bea)).toEqual(['Support notes']);
    expect(await titles(cal)).toEqual(['Support notes']);
    expect(await titles(dan)).toEqual([]);
  });

  it('never names a sharer by an address', async () => {
    const { bea } = people;
    await models.User.updateOne({ _id: people.ada._id }, { $set: { name: 'ada@example.com' } });
    const link = await share(people.ada, 'Named by address');
    await tenant('alpha', () => grant(link, PrincipalType.USER, bea.id));

    expect((await listFor(bea))[0].sharedBy).toEqual({ name: '' });
  });

  it('leaves out their own, though the role they hold is granted it', async () => {
    const { ada } = people;
    const link = await share(ada, 'Mine');
    await tenant('alpha', () => grant(link, PrincipalType.ROLE, 'sales'));

    expect(await titles(ada)).toEqual([]);
  });

  it('lists one granted to a group they are in', async () => {
    const { ada, bea, cal } = people;
    const link = await share(ada, 'For the group');
    const group = await tenant('alpha', () =>
      models.Group.create({ name: 'Readers', source: 'local', memberIds: [bea.id] }),
    );
    await tenant('alpha', () => grant(link, PrincipalType.GROUP, group._id));

    expect(await titles(bea)).toEqual(['For the group']);
    expect(await titles(cal)).toEqual([]);
  });

  it('answers nobody who is not signed in', async () => {
    const answer = await request(app).get('/api/share/with-me/chats');

    expect(answer.status).toBe(401);
  });

  it('leaves out a title the content policy would refuse to serve', async () => {
    const { ada, bea } = people;
    const refused = await share(ada, 'PRIVATE-ORCHID budget');
    const served = await share(ada, 'Public budget');
    await tenant('alpha', () => grant(refused, PrincipalType.USER, bea.id));
    await tenant('alpha', () => grant(served, PrincipalType.USER, bea.id));
    const { getAppConfig } = require('~/server/services/Config/app');
    getAppConfig.mockResolvedValueOnce({
      filters: {
        conversationTitles: {
          pii: {
            starterPatterns: [],
            customPatterns: [{ id: 'code', label: 'code name', regex: 'PRIVATE-[A-Z]+' }],
          },
        },
      },
    });

    expect(await titles(bea)).toEqual(['Public budget']);
  });

  it('leaves out a link whose retention has run out', async () => {
    const { ada, bea } = people;
    const link = await share(ada, 'Past retention');
    await tenant('alpha', () => grant(link, PrincipalType.USER, bea.id));
    await models.SharedLink.collection.updateOne(
      { shareId: link.shareId },
      { $set: { expiredAt: new Date(Date.now() - 1000) } },
    );

    expect(await titles(bea)).toEqual([]);
  });

  it('leaves out a link that has closed', async () => {
    const { ada, bea } = people;
    const link = await share(ada, 'Old news', new Date(Date.now() - 1000));
    await tenant('alpha', () => grant(link, PrincipalType.USER, bea.id));

    expect(await titles(bea)).toEqual([]);
  });

  it('leaves out a link whose owner’s access ended', async () => {
    const { ada, bea } = people;
    const link = await share(ada, 'Gone');
    await tenant('alpha', () => grant(link, PrincipalType.USER, bea.id));
    await models.User.collection.updateOne(
      { _id: ada._id },
      { $set: { accessEndedAt: new Date() } },
    );

    expect(await titles(bea)).toEqual([]);
  });

  it('leaves out a link whose owner’s role no longer holds sharing', async () => {
    const { ada, bea } = people;
    const link = await share(ada, 'Taken back');
    await tenant('alpha', () => grant(link, PrincipalType.USER, bea.id));
    /* The address is what the tenant file knows a person by: this one is listed in the role without the grant. */
    await models.User.updateOne({ _id: ada._id }, { $set: { email: 'cal@example.com' } });

    expect(await titles(bea)).toEqual([]);
  });

  it('leaves out a public link nobody granted to them', async () => {
    const { ada, bea } = people;
    const link = await share(ada, 'For anyone');
    await tenant('alpha', () =>
      models.AclEntry.create({
        principalType: PrincipalType.PUBLIC,
        principalModel: PrincipalModel.USER,
        resourceType: ResourceType.SHARED_LINK,
        resourceId: link._id,
        permBits: PermissionBits.VIEW,
      }),
    );

    expect(await titles(bea)).toEqual([]);
  });

  it('leaves out another tenant’s link, though the grant names them', async () => {
    const { bea } = people;
    const eve = await account('Eve', 'sales', 'beta', { email: 'ada@example.com' });
    const link = await share(eve, 'Elsewhere');
    await tenant('beta', () => grant(link, PrincipalType.USER, bea.id));
    await tenant('beta', () => grant(link, PrincipalType.ROLE, 'support'));

    expect(await titles(bea)).toEqual([]);
  });

  it('drops the title once the grant is revoked, while the link stays', async () => {
    const { ada, bea } = people;
    const link = await share(ada, 'Secret plan');
    await tenant('alpha', () => grant(link, PrincipalType.USER, bea.id));
    expect(await titles(bea)).toEqual(['Secret plan']);

    await models.AclEntry.collection.deleteMany({ principalId: bea._id });
    const answer = await request(app)
      .get('/api/share/with-me/chats')
      .set('x-user', bea.id)
      .expect(200);

    expect(answer.body.chats).toEqual([]);
    expect(answer.text).not.toContain('Secret plan');
    expect(await models.SharedLink.collection.countDocuments({ shareId: link.shareId })).toBe(1);
  });

  it('marks it seen when they open it, unseen again after an update, and not after a renewal', async () => {
    const { ada, bea, cal } = people;
    const link = await share(ada, 'Living copy');
    await tenant('alpha', () => grant(link, PrincipalType.ROLE, 'support'));

    await open(bea, link);
    expect((await listFor(bea))[0].seen).toBe(true);
    expect((await listFor(cal))[0].seen).toBe(false);

    await tenant('alpha', () =>
      methods.setSharedLinkEnd(ada.id, link.shareId, new Date(Date.now() + 120_000)),
    );
    expect((await listFor(bea))[0].seen).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 10));
    await tenant('alpha', () =>
      methods.updateSharedLink(ada.id, link.shareId, undefined, undefined, false),
    );
    expect((await listFor(bea))[0].seen).toBe(false);

    await open(bea, link);
    expect((await listFor(bea))[0].seen).toBe(true);
    const [stored] = await models.SharedLink.collection.find({ shareId: link.shareId }).toArray();
    expect(stored.seenBy.map((entry) => entry.user)).toEqual([bea.id]);
  });

  it('records nothing when the owner opens their own copy', async () => {
    const { ada } = people;
    const link = await share(ada, 'My own look');

    await open(ada, link);

    const [stored] = await models.SharedLink.collection.find({ shareId: link.shareId }).toArray();
    expect(stored.seenBy).toBeUndefined();
  });

  it('records nothing of a reader from another tenant', async () => {
    const { ada } = people;
    const eve = await account('Eve', 'USER', 'beta');
    const link = await share(ada, 'Across the wall');
    await tenant('alpha', () => grant(link, PrincipalType.USER, eve.id));

    await view(eve, link);

    expect(require('~/models').markSharedLinkSeen).not.toHaveBeenCalled();
  });

  it('serves the copy without waiting for the opening to be written, or when writing it fails', async () => {
    const { ada, bea } = people;
    const link = await share(ada, 'Slow database');
    await tenant('alpha', () => grant(link, PrincipalType.USER, bea.id));
    const { markSharedLinkSeen } = require('~/models');

    markSharedLinkSeen.mockReturnValueOnce(new Promise(() => {}));
    expect((await view(bea, link)).body.title).toBe('Slow database');

    markSharedLinkSeen.mockRejectedValueOnce(new Error('the database is down'));
    expect((await view(bea, link)).body.title).toBe('Slow database');
    expect(markSharedLinkSeen).toHaveBeenCalledTimes(2);
  });

  it('keeps the latest 500 openings of a link, the oldest going first', async () => {
    const { ada, bea } = people;
    const link = await share(ada, 'Read by many');
    await models.SharedLink.collection.updateOne(
      { shareId: link.shareId },
      { $set: { seenBy: Array.from({ length: 500 }, (_, n) => ({ user: `reader-${n}` })) } },
    );

    /* The write alone, with no share view around it to open the link. */
    const writing = { tenantId: 'alpha', installation: 'timed-job' };
    await tenantStorage.run(writing, () => methods.markSharedLinkSeen(link._id, bea.id));

    const [{ seenBy }] = await models.SharedLink.collection
      .find({ shareId: link.shareId })
      .toArray();
    expect(seenBy).toHaveLength(500);
    expect(seenBy[0].user).toBe('reader-1');
    expect(seenBy.at(-1).user).toBe(bea.id);
  });

  it('forgets a reader without the copy counting as updated for the others', async () => {
    const { ada, bea, cal } = people;
    const link = await share(ada, 'Forgetting');
    await tenant('alpha', () => grant(link, PrincipalType.ROLE, 'support'));
    await open(bea, link);
    await open(cal, link);

    expect(await methods.forgetOpenings(bea.id)).toBe(1);

    expect((await listFor(bea))[0].seen).toBe(false);
    expect((await listFor(cal))[0].seen).toBe(true);
  });

  it('puts the most recently shared first, an older copy granted today included', async () => {
    const { ada, bea } = people;
    const older = await share(ada, 'Older copy');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const newer = await share(ada, 'Newer copy');
    await tenant('alpha', () => grant(newer, PrincipalType.USER, bea.id));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await tenant('alpha', () => grant(older, PrincipalType.USER, bea.id));

    expect(await titles(bea)).toEqual(['Older copy', 'Newer copy']);
  });
});
