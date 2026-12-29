import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import { createMethods } from '~/methods';
import { createModels } from '~/models';
import { teamGrants } from './teamsHeld';

jest.setTimeout(60_000);

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let saved: string | undefined;

const id = () => new mongoose.Types.ObjectId();
const AclEntry = () => mongoose.models.AclEntry;

beforeAll(async () => {
  saved = process.env.TENANT_ACCESS;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  await methods.ensureHomeTeam();
});

afterAll(async () => {
  if (saved === undefined) {
    delete process.env.TENANT_ACCESS;
  } else {
    process.env.TENANT_ACCESS = saved;
  }
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  teamGrants.open = false;
  await AclEntry().deleteMany({});
});

const row = (resourceType: ResourceType) => ({
  principalType: PrincipalType.TEAM,
  principalModel: 'VeraTeam',
  principalId: id(),
  resourceType,
  resourceId: id(),
  permBits: 1,
});

/** Every way the access list is written through its model. */
const WRITES: Array<[string, (resourceType: ResourceType) => Promise<unknown>]> = [
  ['create', (type) => AclEntry().create(row(type))],
  ['insertMany', (type) => AclEntry().insertMany([row(type)])],
  ['the grant method', (type) => methods.grantPermission(PrincipalType.TEAM, id(), type, id(), 1)],
  [
    'an upsert',
    (type) => {
      const { principalType, resourceType, resourceId, ...rest } = row(type);
      return AclEntry().updateOne(
        { principalType, resourceType, resourceId },
        { $set: rest },
        { upsert: true },
      );
    },
  ],
  [
    'a bulk upsert',
    (type) => {
      const { permBits, ...filter } = row(type);
      return methods.bulkWriteAclEntries([
        { updateMany: { filter, update: { $set: { permBits } }, upsert: true } },
      ]);
    },
  ],
  [
    'a bulk insert',
    (type) => methods.bulkWriteAclEntries([{ insertOne: { document: row(type) } }]),
  ],
  [
    'a row turned into a team’s',
    async (type) => {
      const made = await AclEntry().create({
        ...row(type),
        principalType: PrincipalType.USER,
        principalModel: 'User',
      });
      return AclEntry().updateOne(
        { _id: made._id },
        { $set: { principalType: PrincipalType.TEAM, resourceType: type } },
      );
    },
  ],
];

const teamRows = () => AclEntry().countDocuments({ principalType: PrincipalType.TEAM });

describe('a grant to a team', () => {
  it.each(WRITES)('is refused for %s while nothing writes one yet', async (_name, write) => {
    await expect(write(ResourceType.PROJECT)).rejects.toThrow(
      'Nothing can be granted to a team yet',
    );
    await expect(write(ResourceType.SHARED_LINK)).rejects.toThrow(
      'Nothing can be granted to a team yet',
    );
    expect(await teamRows()).toBe(0);
  });

  it.each(WRITES)('is refused for %s on any other kind of record', async (_name, write) => {
    teamGrants.open = true;
    for (const type of Object.values(ResourceType)) {
      if (type !== ResourceType.PROJECT && type !== ResourceType.SHARED_LINK) {
        await expect(write(type)).rejects.toThrow(`A team cannot be granted a ${type}`);
      }
    }
    expect(await teamRows()).toBe(0);
    await write(ResourceType.PROJECT);
    await write(ResourceType.SHARED_LINK);
    expect(await teamRows()).toBe(2);
  });

  it('can always be removed', async () => {
    await AclEntry().collection.insertOne(row(ResourceType.PROJECT));
    await methods.deleteAclEntries({ principalType: PrincipalType.TEAM });
    expect(await teamRows()).toBe(0);
  });

  it('is no principal of a configuration or a capability', async () => {
    const principal = { principalType: PrincipalType.TEAM, principalId: id() };
    await expect(
      mongoose.models.Config.create({ ...principal, principalModel: 'Group' }),
    ).rejects.toThrow('principalType');
    await expect(
      mongoose.models.SystemGrant.create({ ...principal, capability: 'access:admin' }),
    ).rejects.toThrow('principalType');
  });
});

describe('the reads of the principals of an account', () => {
  const reads = async (userId: mongoose.Types.ObjectId) => {
    const seen: string[] = [];
    mongoose.set('debug', (collection: string, method: string) => {
      /* Models made at start build their indexes in the background. */
      if (method !== 'createIndex') {
        seen.push(`${collection}.${method}`);
      }
    });
    try {
      const principals = await methods.getUserPrincipals({
        userId,
        role: 'USER',
        idOnTheSource: null,
      });
      return { seen, types: principals.map((each) => each.principalType) };
    } finally {
      mongoose.set('debug', false);
    }
  };

  it('are two more where the installation has teams, and no more where it has none', async () => {
    const userId = id();
    await mongoose.models.User.collection.insertOne({ _id: userId, role: 'USER' });

    process.env.TENANT_ACCESS = JSON.stringify({ owner: 'a@example.com' });
    const off = await reads(userId);
    process.env.TENANT_ACCESS = JSON.stringify({ owner: 'a@example.com', teams: {} });
    const on = await reads(userId);

    expect(off.seen).toEqual(['users.findOne', 'groups.find']);
    expect(on.seen).toEqual([
      'users.findOne',
      'veramemberships.find',
      'verateams.find',
      'groups.find',
    ]);
    expect(off.types).toEqual(['user', 'role', 'public']);
    expect(on.types).toEqual(['user', 'team', 'role', 'public']);
  });
});
