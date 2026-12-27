import { mkdtempSync, readFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { filterOwners, ownerGap, ownerOf } from './owner';
import { resetOwnerReport } from './ownerReport';
import type { OwnerReport } from './ownerReport';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { tenantCollection } from '~/config/installationTenant';

describe('the owners a filter names', () => {
  it('counts equality and `$in`, not a condition that leaves the owner open', () => {
    expect(filterOwners({ user: 'a' }, 'user')).toEqual(['a']);
    expect(filterOwners({ user: { $in: ['a', 'b'] } }, 'user')).toEqual(['a', 'b']);
    for (const open of [{ $ne: 'a' }, { $exists: true }, null, undefined, { $in: ['a', null] }]) {
      expect(filterOwners({ user: open }, 'user')).toBeUndefined();
    }
  });

  it('takes one branch of `$and`, and needs every branch of `$or`', () => {
    expect(filterOwners({ $and: [{ x: 1 }, { user: 'a' }] }, 'user')).toEqual(['a']);
    expect(filterOwners({ $or: [{ user: 'a' }, { isPublic: true }] }, 'user')).toBeUndefined();
    expect(filterOwners({ $or: [{ user: 'a' }, { user: 'b' }] }, 'user')).toEqual(['a', 'b']);
  });

  it("says another person's id, stored either way", () => {
    const owner = ownerOf('messages')!;
    const me = new mongoose.Types.ObjectId();
    expect(ownerGap(owner, [me], me.toString())).toBeUndefined();
    expect(ownerGap(owner, [me, 'other'], me.toString())).toBe('another');
  });
});

describe('the report', () => {
  let server: MongoMemoryServer;
  let folder: string;
  let file: string;
  let Message: mongoose.Model<{ user?: string; text?: string; tenantId?: string }>;

  const reports = (): OwnerReport[] =>
    existsSync(file)
      ? readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as OwnerReport)
      : [];
  const asPerson = <T>(userId: string, work: () => Promise<T>) =>
    tenantStorage.run({ tenantId: 't', userId }, work);

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), 'owner-'));
    file = join(folder, 'report.jsonl');
    process.env.VERA_OWNER_REPORT = file;
    resetOwnerReport();
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    const schema = new mongoose.Schema({ user: String, text: String, tenantId: String });
    applyTenantIsolation(schema);
    Message = mongoose.model<{ user?: string; text?: string; tenantId?: string }>(
      'Message',
      schema,
    );
  }, 60_000);

  afterAll(async () => {
    delete process.env.VERA_OWNER_REPORT;
    resetOwnerReport();
    await mongoose.disconnect();
    await server.stop();
    rmSync(folder, { recursive: true, force: true });
  });

  beforeEach(() => {
    rmSync(file, { force: true });
    resetOwnerReport();
  });

  it('says a query with no owner and one of another person, changes neither, and says each once', async () => {
    await asPerson('ada', () => Message.create({ user: 'ada', text: 'private words' }));
    expect(reports()).toEqual([]);

    const found = await asPerson('bob', async () => {
      const all = await Promise.all(
        [1, 2, 3].map(() => Message.find({ text: 'private words' }).lean()),
      );
      await Message.findOne({ user: 'ada' }).lean();
      await Message.findOne({ user: 'bob' }).lean();
      return all;
    });
    expect(found.map((rows) => rows.length)).toEqual([1, 1, 1]);

    expect(reports().map(({ operation, why, who }) => [operation, why, who])).toEqual([
      ['find', 'unnamed', 'person'],
      ['findOne', 'another', 'person'],
    ]);
    expect(readFileSync(file, 'utf8')).not.toContain('private words');
    expect(readFileSync(file, 'utf8')).not.toContain('ada');
  });

  it('says nothing of a named exception', async () => {
    const tokens = tenantCollection(mongoose.connection.collection('tokens'));
    await asPerson('ada', async () => {
      await tokens.findOne({ token: 'hash' });
      await tenantCollection(mongoose.connection.collection('aclentries')).find({}).toArray();
    });

    expect(reports().map(({ collection }) => collection)).toEqual(['tokens']);
  });

  it('says a record inserted with no owner, a native query and the system apart', async () => {
    await asPerson('ada', () => Message.create({ text: 'no owner' }));
    await runAsSystem(async () => {
      await Message.countDocuments({});
    });
    await asPerson('ada', async () => {
      await tenantCollection(mongoose.connection.collection('messages')).findOne({ text: 'x' });
    });

    expect(reports().map(({ operation, who }) => [operation, who])).toEqual([
      ['insert', 'person'],
      ['countDocuments', 'system'],
      ['findOne', 'person'],
    ]);
  });
});
