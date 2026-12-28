import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  OwnAgentDoorError,
  closeOwnAgents,
  writingOwnAgents,
  OWN_AGENT_PREFIX,
} from './ownAgentDoor';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { installationWork } from './door';
import { createModels } from '~/models';

let mongo: MongoMemoryServer;
const AUTHOR = String(new mongoose.Types.ObjectId());
const OTHER = String(new mongoose.Types.ObjectId());
const OWN = `${OWN_AGENT_PREFIX}${new mongoose.Types.ObjectId()}`;

const Agent = () => mongoose.models.Agent;
const as = <T>(userId: string | undefined, work: () => PromiseLike<T>): Promise<T> =>
  tenantStorage.run({ userId }, async () => await work());

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await installationWork('erasure', () => Agent().deleteMany({}));
  const agent = { provider: 'p', model: 'm', author: AUTHOR };
  await writingOwnAgents(AUTHOR, () => Agent().create({ ...agent, id: OWN, name: 'own' }));
  await Agent().create({ ...agent, id: 'agent_shared', name: 'shared' });
});

const names = async (query: () => PromiseLike<unknown>) =>
  ((await query()) as { name: string }[]).map((agent) => agent.name).sort();

const stored = () => installationWork('maintenance', () => Agent().findOne({ id: OWN }).lean());

describe('a read', () => {
  const reads = {
    find: () => Agent().find({}).lean(),
    aggregate: () => Agent().aggregate([{ $match: {} }]),
  };

  test.each(Object.entries(reads))(
    'finds an own agent for its author alone (%s)',
    async (_n, read) => {
      expect(await names(() => as(AUTHOR, read))).toEqual(['own', 'shared']);
      expect(await names(() => as(OTHER, read))).toEqual(['shared']);
      expect(await names(() => as(undefined, read))).toEqual(['shared']);
    },
  );

  test('by its id, its count and its values is closed to another', async () => {
    expect(await as(OTHER, () => Agent().findOne({ id: OWN }))).toBeNull();
    expect(await as(OTHER, () => Agent().countDocuments({}))).toBe(1);
    expect(await as(OTHER, () => Agent().distinct('name'))).toEqual(['shared']);
    expect(await as(AUTHOR, () => Agent().findOne({ id: OWN }))).not.toBeNull();
  });

  test('keeps the conditions of the query it narrows', async () => {
    const filter = { $and: [{ name: 'own' }], $or: [{ id: OWN }, { id: 'agent_shared' }] };
    expect(await names(() => as(AUTHOR, () => Agent().find(filter).lean()))).toEqual(['own']);
    expect(await names(() => as(OTHER, () => Agent().find(filter).lean()))).toEqual([]);
    expect(filter.$and).toHaveLength(1);
  });

  test('of the installation’s erasure, export or maintenance sees it, other work does not', async () => {
    for (const reason of ['erasure', 'export', 'maintenance'] as const) {
      expect(await installationWork(reason, () => Agent().findOne({ id: OWN }))).not.toBeNull();
    }
    expect(await installationWork('grant-check', () => Agent().findOne({ id: OWN }))).toBeNull();
    expect(await installationWork('admin-usage', () => Agent().findOne({ id: OWN }))).toBeNull();
  });

  test('of a request closed to them finds none, its author’s and across tenants included', async () => {
    await as(AUTHOR, async () => {
      closeOwnAgents();
      expect(await Agent().findOne({ id: OWN })).toBeNull();
      expect(await runAsSystem(async () => await Agent().findOne({ id: OWN }))).toBeNull();
    });
  });
});

describe('a write', () => {
  const update = { $set: { name: 'rewritten' } };
  const writes = {
    updateOne: () => Agent().updateOne({ id: OWN }, update),
    updateMany: () => Agent().updateMany({}, update),
    findOneAndUpdate: () => Agent().findOneAndUpdate({ id: OWN }, update),
    deleteOne: () => Agent().deleteOne({ id: OWN }),
    deleteMany: () => Agent().deleteMany({}),
    findOneAndDelete: () => Agent().findOneAndDelete({ id: OWN }),
  };

  test.each(Object.entries(writes))(
    'by %s reaches no own agent outside the writer, its author’s included',
    async (_name, write) => {
      await as(AUTHOR, write);
      await as(OTHER, write);
      expect(await stored()).toMatchObject({ name: 'own' });
    },
  );

  test('by the writer reaches the writer’s own alone', async () => {
    await writingOwnAgents(OTHER, () => Agent().updateOne({ id: OWN }, update));
    expect(await stored()).toMatchObject({ name: 'own' });
    await writingOwnAgents(AUTHOR, () => Agent().updateOne({ id: OWN }, update));
    expect(await stored()).toMatchObject({ name: 'rewritten' });
  });

  test('that stores a new document or a read one is refused outside the writer', async () => {
    const fresh = {
      id: `${OWN_AGENT_PREFIX}${new mongoose.Types.ObjectId()}`,
      provider: 'p',
      model: 'm',
      author: AUTHOR,
    };
    await expect(as(AUTHOR, () => Agent().create(fresh))).rejects.toThrow(OwnAgentDoorError);
    await expect(as(AUTHOR, () => Agent().insertMany([fresh]))).rejects.toThrow(OwnAgentDoorError);
    await expect(writingOwnAgents(OTHER, () => Agent().create(fresh))).rejects.toThrow(
      OwnAgentDoorError,
    );
    const document = await as(AUTHOR, () => Agent().findOne({ id: OWN }));
    document.name = 'rewritten';
    await expect(as(AUTHOR, () => document.save())).rejects.toThrow(OwnAgentDoorError);
    expect(await stored()).toMatchObject({ name: 'own' });
  });
});
