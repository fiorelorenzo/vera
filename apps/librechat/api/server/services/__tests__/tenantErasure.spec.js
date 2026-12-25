/**
 * Erasing a person in the head (`tenantErasure.js`, `tenantErasureHead.js`): the job (order, resume after a crash or a failed part,
 * one job a person), the identity only it signs, and the head's own records with two people, one of whom keeps everything.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { createErasures } = require('../tenantErasure');
const { SWEEP, createHeadEraser } = require('../tenantErasureHead');
const { signIdentity, erasureHeaders, erasedIdOf, fillIdentity } = require('../tenantIdentity');

const KEY = 'k'.repeat(48);
const ADA = 'a'.repeat(24);
const OWNER = 'f'.repeat(24);
const TARGETS = {
  services: {
    code: 'http://127.0.0.1:1/erase',
    projects: 'http://127.0.0.1:2/erase',
    settings: 'http://127.0.0.1:3/erase',
  },
  stores: {
    head: ['account', 'chats'],
    code: ['delegated-work'],
    watch: ['watches'],
    projects: ['projects'],
    settings: ['roster', 'records'],
  },
};

let server;
let models;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  models = createModels(mongoose);
  createMethods(mongoose);
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(async () => {
  await mongoose.connection.db.dropDatabase();
});

describe('the erasure identity', () => {
  const claims = (value) => JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());

  it('is signed only by its own function: no audience asked of signIdentity or a header placeholder gives it', () => {
    const user = { id: ADA, email: 'ada@example.com' };
    expect(signIdentity(user, { aud: 'erasure', key: KEY })).toBeNull();
    expect(fillIdentity('x={{VERA_IDENTITY:erasure}}', user, { key: KEY })).toBe('x=');

    const headers = erasureHeaders({ userId: ADA, email: 'Ada@example.com' }, { key: KEY });
    expect(claims(headers['x-vera-identity'])).toMatchObject({
      uid: ADA,
      email: 'ada@example.com',
      aud: 'erasure',
    });
    expect(erasureHeaders({ userId: '', email: 'ada@example.com' }, { key: KEY })).toBeNull();
  });

  it('is accepted by the services’ verifier, which derives the same opaque id', async () => {
    const root = path.resolve(__dirname, '../../../../../..');
    const { verifyIdentity } = await import(path.join(root, 'src/secrets/identity.mjs'));
    const { opaqueIdOf } = await import(path.join(root, 'src/erasure/forget.mjs'));
    const headers = erasureHeaders({ userId: ADA, email: 'ada@example.com' }, { key: KEY });
    expect(verifyIdentity(headers['x-vera-identity'], KEY, { aud: 'erasure' }).ok).toBe(true);
    expect(erasedIdOf(ADA, KEY)).toBe(opaqueIdOf(ADA, KEY));
  });
});

describe('the erasure job', () => {
  let clock;
  let asked;
  let answers;
  let lockOut;
  let eraseHead;

  const done = (ids) => Object.fromEntries(ids.map((id) => [id, { state: 'done', count: 1 }]));

  function erasures() {
    return createErasures({
      targets: () => TARGETS,
      lockOut,
      eraseHead,
      opaqueOf: (userId) => `erased-${userId.slice(0, 12)}`,
      sign: ({ userId }) => ({ 'x-vera-identity': userId }),
      now: () => clock,
      fetchFn: async (url) => {
        const name = Object.keys(TARGETS.services).find((key) => TARGETS.services[key] === url);
        asked.push(name);
        const answer = answers[name]?.shift() ?? done(TARGETS.stores[name]);
        if (answer instanceof Error) {
          throw answer;
        }
        return { ok: true, json: async () => ({ results: answer }) };
      },
    });
  }

  beforeEach(() => {
    clock = Date.parse('2026-12-01T10:00:00Z');
    asked = [];
    answers = {};
    lockOut = jest.fn(async () => asked.push('lockout'));
    eraseHead = jest.fn(async () => {
      asked.push('head');
      return done(TARGETS.stores.head);
    });
  });

  const ask = (jobs, userId = ADA) =>
    jobs.request({ userId, email: 'Ada@example.com', by: 'member', requestedBy: OWNER });
  const state = (view, id) => view.stores.find((store) => store.id === id).state;

  it('locks the person out, asks each service with Settings last, then the head, and keeps no trace of who it was', async () => {
    const jobs = erasures();
    const { ref } = await ask(jobs);
    const view = await jobs.run(ref);

    expect(asked).toEqual(['lockout', 'code', 'projects', 'settings', 'head']);
    expect(view.state).toBe('done');
    expect(state(view, 'watches')).toBe('nothing');
    expect(JSON.stringify(view)).not.toMatch(/ada@example\.com/i);
    const kept = await mongoose.models.TenantErasure.findOne({ ref }).lean();
    expect(kept.userId).toBeUndefined();
    expect(kept.email).toBeUndefined();
    expect(JSON.stringify(kept)).not.toContain('ada@example.com');
  });

  it('is one job however many times it is asked', async () => {
    const jobs = erasures();
    const first = await ask(jobs);
    const again = await ask(jobs);
    expect(again.ref).toBe(first.ref);
  });

  it('asks again only what failed, later, and leaves the head until every service answered', async () => {
    answers.projects = [new Error('connection refused')];
    const jobs = erasures();
    const { ref } = await ask(jobs);
    const view = await jobs.run(ref);

    expect(view.state).toBe('waiting');
    expect(state(view, 'projects')).toBe('failed');
    expect(eraseHead).not.toHaveBeenCalled();

    asked = [];
    await jobs.tick();
    expect(asked).toEqual([]);

    clock += 31_000;
    /** Another head, or this one after a restart. */
    await erasures().tick();
    expect(asked).toEqual(['projects', 'head']);
    expect((await jobs.get(ref)).state).toBe('done');
  });

  it('is taken up where it stopped when the head dies in the middle, once the dead run’s lease lapses', async () => {
    const jobs = erasures();
    const { ref } = await ask(jobs);
    /** What a head that was stopped while Settings applied leaves behind. */
    await mongoose.models.TenantErasure.updateOne(
      { ref },
      {
        $set: {
          state: 'running',
          locked: true,
          leaseUntil: new Date(clock + 120_000),
          'stores.$[done].state': 'done',
        },
      },
      { arrayFilters: [{ 'done.by': { $in: ['code', 'projects'] } }] },
    );

    await jobs.tick();
    expect(asked).toEqual([]);

    clock += 121_000;
    await jobs.tick();
    expect(asked).toEqual(['settings', 'head']);
    expect((await jobs.get(ref)).state).toBe('done');
  });

  it('erases nothing while the person cannot be locked out', async () => {
    lockOut = jest.fn(async () => {
      throw new Error('sessions');
    });
    const jobs = erasures();
    const { ref } = await ask(jobs);
    const view = await jobs.run(ref);

    expect(asked).toEqual([]);
    expect(eraseHead).not.toHaveBeenCalled();
    expect(view.state).toBe('waiting');
  });

  it('asks Settings again while a switched-off part still holds something', async () => {
    answers.settings = [
      {
        roster: { state: 'done' },
        records: { state: 'done' },
        watches: { state: 'failed', detail: 'off' },
      },
    ];
    const jobs = erasures();
    const { ref } = await ask(jobs);
    expect(state(await jobs.run(ref), 'watches')).toBe('failed');

    asked = [];
    const view = await jobs.retry(ref);
    expect(asked).toEqual(['settings', 'head']);
    expect(state(view, 'watches')).toBe('nothing');
    expect(view.state).toBe('done');
  });
});

describe('the head’s own records', () => {
  let root;
  const audit = jest.fn(async () => 0);
  const push = jest.fn(() => 1);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'head-erase-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const eraser = () =>
    createHeadEraser({
      mongoose,
      ownerAccountId: async () => OWNER,
      /** Stands for upstream's cascade, which its own specs cover: the account and the chat projects still under its name. */
      eraseAccount: async (userId) => {
        await mongoose.models.ChatProject.collection.deleteMany({ user: userId });
        return (await models.User.deleteOne({ _id: userId })).deletedCount === 1;
      },
      revokeConnectorTokens: async () => 0,
      forgetPushState: push,
      redactAudit: audit,
      folders: { images: path.join(root, 'images'), uploads: path.join(root, 'uploads') },
    });

  it('names only models the head has', () => {
    for (const specs of Object.values(SWEEP)) {
      for (const name of Object.keys(specs)) {
        expect(mongoose.models[name]).toBeDefined();
      }
    }
  });

  /** `a.b` as the nested object a query of that path reads. */
  const nested = (field, value) => {
    const [head, ...rest] = field.split('.');
    return { [head]: rest.length ? nested(rest.join('.'), value) : value };
  };

  async function seed(userId, email) {
    const _id = new mongoose.Types.ObjectId(userId);
    await models.User.collection.insertOne({ _id, email });
    /** One record in every swept model, under each field that names an account. */
    for (const specs of Object.values(SWEEP)) {
      for (const [name, fields] of Object.entries(specs)) {
        for (const [index, field] of fields.entries()) {
          await mongoose.models[name].collection.insertOne({
            _id: new mongoose.Types.ObjectId(),
            ...nested(field, index % 2 === 0 ? userId : _id),
            owner: email,
            /** Keeps the unique indexes apart. */
            messageId: `${name}-${field}-${userId}`,
            conversationId: `${name}-${field}-${userId}`,
            identifier: `${name}-${field}-${userId}`,
            key: `${name}-${field}-${userId}`,
            tokenId: `${name}-${field}-${userId}`,
            credentialID: `${name}-${field}-${userId}`,
            refreshTokenHash: `${name}-${field}-${userId}`,
            keyHash: `${name}-${field}-${userId}`,
            resourceId: new mongoose.Types.ObjectId(),
            resourceType: 'agent',
            principalType: 'user',
          });
        }
      }
    }
    for (const dir of ['images', 'uploads']) {
      fs.mkdirSync(path.join(root, dir, userId), { recursive: true });
      fs.writeFileSync(path.join(root, dir, userId, 'picture.png'), 'x');
    }
    const mine = await mongoose.models.ChatProject.collection.insertOne({
      user: userId,
      name: 'mine',
    });
    const shared = await mongoose.models.ChatProject.collection.insertOne({
      user: userId,
      name: 'shared',
      parentProjectId: String(mine.insertedId),
      trackerLinks: [{ server: 'tracker', kind: 'project', id: '1', name: 'x' }],
    });
    await mongoose.models.AclEntry.collection.insertOne({
      resourceType: 'project',
      resourceId: shared.insertedId,
      principalType: 'role',
      principalId: 'USER',
    });
    await mongoose.connection.collection('tenantinviteds').insertOne({ email });
    await mongoose.connection
      .collection('tenantguests')
      .insertOne({ userId: `guest${email}`, inviterId: userId, inviterEmail: email });
    return { shared: shared.insertedId };
  }

  /** Every record left in the database, as text, per collection. */
  async function everything() {
    const out = {};
    for (const { name } of await mongoose.connection.db.listCollections().toArray()) {
      out[name] = (await mongoose.connection.collection(name).find().toArray()).map((doc) =>
        JSON.stringify(doc),
      );
    }
    return out;
  }

  it('erases one person’s records and files, passes their shared project to the owner, and leaves the other person’s', async () => {
    const GRACE = 'b'.repeat(24);
    const { shared } = await seed(ADA, 'ada@example.com');
    await seed(GRACE, 'nada@example.com');
    const theirs = async (userId) =>
      Object.entries(await everything()).flatMap(([name, docs]) =>
        docs.filter((doc) => doc.includes(userId)).map((doc) => `${name} ${doc}`),
      );
    const before = await theirs(GRACE);

    const results = await eraser()({
      userId: ADA,
      email: 'ada@example.com',
      opaque: 'erased-ada',
    });

    expect(await theirs(ADA)).toEqual([]);
    expect(await theirs(GRACE)).toEqual(before);
    for (const dir of ['images', 'uploads']) {
      expect(fs.existsSync(path.join(root, dir, ADA))).toBe(false);
      expect(fs.existsSync(path.join(root, dir, GRACE, 'picture.png'))).toBe(true);
    }
    const passed = await mongoose.models.ChatProject.collection.findOne({ _id: shared });
    expect(passed.user).toBe(OWNER);
    expect(passed.trackerLinks).toBeUndefined();
    expect(passed.parentProjectId).toBeUndefined();
    expect(results['shared-projects']).toEqual({ state: 'done', passedOn: 1 });
    expect(results.account.state).toBe('done');
    expect(results.chats.count).toBeGreaterThan(0);
    expect(audit).toHaveBeenLastCalledWith({
      userId: ADA,
      email: 'ada@example.com',
      opaque: 'erased-ada',
    });
    expect(push).toHaveBeenLastCalledWith(ADA);
  });

  it('erases nothing for an id that is not an account id', async () => {
    await seed(ADA, 'ada@example.com');
    const before = await everything();
    for (const userId of ['', undefined, '../..', 'a'.repeat(23), { $ne: null }]) {
      await expect(
        eraser()({ userId, email: 'ada@example.com', opaque: 'erased-ada' }),
      ).rejects.toThrow();
    }
    expect(await everything()).toEqual(before);
    expect(fs.existsSync(path.join(root, 'images', ADA))).toBe(true);
  });
});
