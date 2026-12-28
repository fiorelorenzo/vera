import { mkdtempSync, readFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { filterOwners, ownerGap, ownerOf } from './owner';
import { resetOwnerReport } from './ownerReport';
import type { OwnerReport } from './ownerReport';
import { installationWork, leaveOpen, openParent, passOf, runAsPerson } from './door';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { tenantCollection } from '~/config/installationTenant';
import { attachRequestContext, CONTEXT_FREE_EVENT } from '~/config/requestLogContext';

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
    /* What is reported and lets the query run is the subject here; refusing has its own spec. */
    delete process.env.VERA_OWNER_REFUSE;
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

  it('says an upsert that would insert a record with no owner', async () => {
    await asPerson('ada', async () => {
      await Message.updateOne(
        { user: 'ada', text: 'u1' },
        { $set: { text: 'u1' } },
        { upsert: true },
      );
      await Message.updateOne({ text: 'u2' }, { $setOnInsert: { user: 'ada' } }, { upsert: true });
      await Message.updateOne({ text: 'u3' }, { $set: { text: 'u3' } }, { upsert: true });
    });

    expect(reports().map(({ operation }) => operation)).toEqual([
      'updateOne',
      'updateOne',
      'updateOne upsert',
    ]);
  });

  it('logs a line with nothing of the request on it', () => {
    const line = tenantStorage.run(
      { tenantId: 't', userId: 'ada', requestId: 'r-1', requestPath: '/api/chats/c-9' },
      () =>
        attachRequestContext({
          level: 'warn',
          message: 'would refuse',
          event_name: CONTEXT_FREE_EVENT,
        }),
    );
    expect(Object.keys(line).sort()).toEqual(['event_name', 'level', 'message']);
  });

  it('says nothing of a named exception', async () => {
    const tokens = tenantCollection(mongoose.connection.collection('tokens'));
    await asPerson('ada', async () => {
      await tokens.findOne({ token: 'hash' });
      await tenantCollection(mongoose.connection.collection('aclentries')).find({}).toArray();
    });

    expect(reports().map(({ collection }) => collection)).toEqual(['tokens']);
  });

  it('says nothing of the installation naming itself, nor of a record its grant opened', async () => {
    const link = new mongoose.Types.ObjectId();
    await asPerson('bob', async () => {
      await installationWork('erasure', () => Message.countDocuments({ text: 'x' }));
      await runAsSystem(async () => {
        await Message.countDocuments({});
      });
      leaveOpen(passOf('chat', { _id: link, conversationId: 'shared', user: 'ada' }));
      await Message.find({ conversationId: 'shared' });
      await Message.find({ conversationId: 'another of ada' });
      /* It was opened to be read. */
      await Message.deleteMany({ conversationId: 'shared' });
      /* What the installation does for one person is judged as theirs. */
      await installationWork('export', () =>
        runAsPerson('ada', () => Message.findOne({ user: 'somebody else' })),
      );
    });

    expect(reports().map(({ operation, why }) => [operation, why])).toEqual([
      ['find', 'unnamed'],
      ['deleteMany', 'unnamed'],
      ['findOne', 'another'],
    ]);
  });

  it('opens the group a prompt read by its id belongs to, and no other', async () => {
    const groups = tenantCollection(mongoose.connection.collection('promptgroups'));
    await asPerson('ada', async () => {
      leaveOpen(passOf('promptGroup', { _id: 'p1', prompt: { _id: 'p1' } }));
      openParent('prompts', 'p1', 'g1');
      await groups.findOne({ _id: 'g1' as unknown as mongoose.mongo.ObjectId });
      await groups.findOne({ _id: 'g2' as unknown as mongoose.mongo.ObjectId });
    });

    expect(reports()).toHaveLength(1);
  });

  it("says a team's record read with neither its team nor the person it is about", async () => {
    const teams = tenantCollection(mongoose.connection.collection('veramemberships'));
    await asPerson('ada', async () => {
      await teams.findOne({ teamId: 't1' });
      await teams.findOne({ userId: 'ada' });
      await teams.findOne({ roles: 'owner' });
      await teams.findOne({ userId: 'bob' });
    });

    expect(reports().map(({ why }) => why)).toEqual(['unnamed', 'another']);
  });

  it('says a record inserted with no owner and a native query apart', async () => {
    await asPerson('ada', () => Message.create({ text: 'no owner' }));
    await asPerson('ada', async () => {
      await tenantCollection(mongoose.connection.collection('messages')).findOne({ text: 'x' });
    });

    expect(reports().map(({ operation, who }) => [operation, who])).toEqual([
      ['insert', 'person'],
      ['findOne', 'person'],
    ]);
  });
});
