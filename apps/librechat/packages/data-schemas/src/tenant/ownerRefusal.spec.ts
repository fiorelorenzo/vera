/**
 * TENANT-ONLY. With refusing on, the owner filter of a query can be removed by hand and nobody else's data comes out: every
 * collection that has an owner is asked here for another person's record with no owner, with that other's, and with one's own.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PERSON, SHARED, TEAM } from '../../../../config/record-owners';
import { ownerOf, OWNER_EXCEPTIONS } from './owner';
import { installationWork, leaveOpen, passOf } from './door';
import { OwnerRefusedError, resetOwnerReport, watchOwnerRefusals } from './ownerReport';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { tenantCollection } from '~/config/installationTenant';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';

/** Every collection the rule judges: one with an owner field a query can be asked by. */
const OWNED = Object.keys({ ...PERSON, ...SHARED, ...TEAM }).filter(
  (collection) =>
    ownerOf(collection) !== undefined &&
    !OWNER_EXCEPTIONS.some((one) => one.of === collection && !one.from),
);

let server: MongoMemoryServer;
let Note: mongoose.Model<{ user?: string; text?: string; tenantId?: string }>;

/* `async`, so that a native call, which is refused as it is made, rejects like a model's. */
const asAda = <T>(work: () => Promise<T>) =>
  tenantStorage.run({ tenantId: 't', userId: 'ada' }, async () => work());
const native = (collection: string) => tenantCollection(mongoose.connection.collection(collection));

/** `{ 'principal.userId': x }` is written as a nested document and asked by its path. */
function written(path: string, value: string): Record<string, unknown> {
  return path
    .split('.')
    .reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>;
}

beforeAll(async () => {
  process.env.VERA_OWNER_REFUSE = 'true';
  resetOwnerReport();
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  const schema = new mongoose.Schema({ user: String, text: String, tenantId: String });
  applyTenantIsolation(schema);
  Note = mongoose.model<{ user?: string; text?: string; tenantId?: string }>(
    'Note',
    schema,
    'messages',
  );
}, 60_000);

afterAll(async () => {
  delete process.env.VERA_OWNER_REFUSE;
  resetOwnerReport();
  await mongoose.disconnect();
  await server.stop();
});

describe('a query that names no owner', () => {
  it.each(OWNED)('gets nothing of another person out of %s', async (collection) => {
    const { field, member } = ownerOf(collection)!;
    /* A team's records are picked by their team, or by the person a row is about. */
    const by = member ?? field;
    await mongoose.connection
      .collection(collection)
      .insertMany([
        { ...written(by, 'ada'), tenantId: 't', mark: 'mine' },
        { ...written(by, 'bob'), tenantId: 't', mark: 'theirs' },
      ]);

    await asAda(async () => {
      await expect(
        (async () => native(collection).find({ mark: 'theirs' }).toArray())(),
      ).rejects.toThrow(OwnerRefusedError);
      const own = await native(collection)
        .find({ [by]: 'ada' })
        .toArray();
      expect(own.map((row) => row.mark)).toEqual(['mine']);
    });
  });

  it.each(Object.keys({ ...PERSON, ...SHARED }).filter((name) => OWNED.includes(name)))(
    "refuses another person's id in %s where it is an account",
    async (collection) => {
      const { field, holds } = ownerOf(collection)!;
      const asked = asAda(() => native(collection).findOne({ [field]: 'bob' }));
      if (holds === 'objectId' || holds === 'string') {
        await expect(asked).rejects.toThrow(OwnerRefusedError);
      } else {
        await expect(asked).resolves.toBeDefined();
      }
    },
  );

  it('refuses every way a model reads or writes, and changes nothing', async () => {
    await runAsSystem(async () => {
      await Note.deleteMany({});
      await Note.create({ user: 'bob', text: 'theirs' });
    });

    await asAda(async () => {
      for (const ask of [
        () => Note.find({}),
        () => Note.findOne({ text: 'theirs' }),
        () => Note.countDocuments({}),
        () => Note.distinct('text'),
        () => Note.aggregate([{ $match: { text: 'theirs' } }]),
        () => Note.updateMany({}, { text: 'changed' }),
        () => Note.findOneAndUpdate({ text: 'theirs' }, { text: 'changed' }),
        () => Note.deleteMany({}),
        () => Note.create({ text: 'nobody' }),
        () => Note.insertMany([{ text: 'nobody' }]),
        () => tenantSafeBulkWrite(Note, [{ deleteMany: { filter: {} } }]),
      ]) {
        await expect(ask().then((value) => value)).rejects.toThrow(OwnerRefusedError);
      }
    });

    const left = await runAsSystem(() => Note.find({}).lean());
    expect(left.map(({ user, text }) => [user, text])).toEqual([['bob', 'theirs']]);
  });

  it('says the collection, the operation and the place, and marks the request', async () => {
    const seen = { refused: false };
    const error = await watchOwnerRefusals(seen, () =>
      asAda(() => Note.find({}).then(() => undefined)),
    ).catch((caught: unknown) => caught);

    expect(seen.refused).toBe(true);
    expect(error).toMatchObject({
      collection: 'messages',
      operation: 'find',
      statusCode: 500,
      code: 'OWNER_UNNAMED',
    });
    expect((error as Error).message).toContain('find of messages at ');
  });

  it('lets through what names why, what a grant opened and what is in no tenant', async () => {
    const link = new mongoose.Types.ObjectId();
    await asAda(async () => {
      await expect(
        installationWork('erasure', () => Note.countDocuments({})),
      ).resolves.toBeDefined();
      leaveOpen(passOf('chat', { _id: link, conversationId: 'shared', user: 'bob' }));
      await expect(Note.find({ conversationId: 'shared' }).lean()).resolves.toEqual([]);
    });
    await expect(Note.countDocuments({})).resolves.toBeDefined();
  });

  it('refuses nothing once the setting is gone', async () => {
    delete process.env.VERA_OWNER_REFUSE;
    resetOwnerReport();
    await expect(asAda(() => Note.find({}).lean())).resolves.toBeDefined();
    process.env.VERA_OWNER_REFUSE = 'true';
    resetOwnerReport();
  });
});
