import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import { createMethods } from '~/methods';
import { createModels } from '~/models';
import { writingTeamGrant } from './teamsHeld';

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
  await AclEntry().deleteMany({});
});

interface Grant {
  principalId: mongoose.Types.ObjectId;
  resourceType: ResourceType;
  resourceId: mongoose.Types.ObjectId;
}
const grantOf = (resourceType: ResourceType): Grant => ({
  principalId: id(),
  resourceType,
  resourceId: id(),
});
const row = (grant: Grant) => ({
  ...grant,
  principalType: PrincipalType.TEAM,
  principalModel: 'VeraTeam',
  permBits: 1,
});

/** Every way the access list is written through its model. */
const WRITES: Array<[string, (grant: Grant) => Promise<unknown>]> = [
  ['create', (grant) => AclEntry().create(row(grant))],
  ['insertMany', (grant) => AclEntry().insertMany([row(grant)])],
  [
    'the grant method',
    ({ principalId, resourceType, resourceId }) =>
      methods.grantPermission(PrincipalType.TEAM, principalId, resourceType, resourceId, 1),
  ],
  [
    'an upsert',
    async (grant) => {
      const { principalType, principalId, resourceType, resourceId, ...rest } = row(grant);
      return AclEntry().updateOne(
        { principalType, principalId, resourceType, resourceId },
        { $set: rest },
        { upsert: true },
      );
    },
  ],
  [
    'a bulk upsert',
    (grant) => {
      const { permBits, ...filter } = row(grant);
      return methods.bulkWriteAclEntries([
        { updateMany: { filter, update: { $set: { permBits } }, upsert: true } },
      ]);
    },
  ],
  [
    'a bulk insert',
    (grant) => methods.bulkWriteAclEntries([{ insertOne: { document: row(grant) } }]),
  ],
  [
    'a row turned into a team’s',
    async (grant) => {
      const made = await AclEntry().create({
        ...row(grant),
        principalType: PrincipalType.USER,
        principalModel: 'User',
      });
      return AclEntry().updateOne({ _id: made._id }, { $set: row(grant) });
    },
  ],
];

const teamRows = () => AclEntry().countDocuments({ principalType: PrincipalType.TEAM });
/** As the one writer does it: for this grant and no other. */
const written = (grant: Grant, write: () => Promise<unknown>) =>
  writingTeamGrant(
    {
      teamId: String(grant.principalId),
      resourceType: grant.resourceType,
      resourceId: String(grant.resourceId),
    },
    write,
  );
const REFUSED = 'A grant to a team is written by its one writer alone';
const KINDS = [ResourceType.PROJECT, ResourceType.SHARED_LINK];

describe('a grant to a team', () => {
  it.each(WRITES)('is refused for %s outside its one writer', async (_name, write) => {
    for (const type of KINDS) {
      await expect(write(grantOf(type))).rejects.toThrow(REFUSED);
    }
    expect(await teamRows()).toBe(0);
  });

  it.each(WRITES)('is written by %s only as the grant the writer named', async (_name, write) => {
    for (const type of KINDS) {
      const grant = grantOf(type);
      for (const other of [
        { ...grant, principalId: id() },
        { ...grant, resourceId: id() },
        { ...grant, resourceType: KINDS.find((kind) => kind !== type)! },
      ]) {
        await expect(written(other, () => write(grant))).rejects.toThrow(REFUSED);
      }
      expect(await teamRows()).toBe(KINDS.indexOf(type));
      await written(grant, () => write(grant));
      expect(await teamRows()).toBe(KINDS.indexOf(type) + 1);
    }
  });

  it.each(WRITES)('is refused for %s on any other kind of record', async (_name, write) => {
    for (const type of Object.values(ResourceType).filter((kind) => !KINDS.includes(kind))) {
      const grant = grantOf(type);
      await expect(written(grant, () => write(grant))).rejects.toThrow(
        `A team cannot be granted a ${type}`,
      );
    }
    expect(await teamRows()).toBe(0);
  });

  it('can always be removed', async () => {
    await AclEntry().collection.insertOne(row(grantOf(ResourceType.PROJECT)));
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
