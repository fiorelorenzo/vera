/**
 * TENANT-ONLY. Two tenants in one database, with isolation strict: neither reads, counts, searches or erases the other's, a
 * query with no tenant is refused, every collection is judged (`config/tenant-stamp.js`) and has one kind of owner
 * (`config/record-owners.js`), and stamping the records of before twice changes nothing the second time.
 */
process.env.TENANT_ISOLATION_STRICT = 'true';
process.env.VERA_TENANT_ID = 'alpha';

const { readFileSync, readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  createModels,
  createMethods,
  tenantStorage,
  runAsSystem,
  tenantCollection,
  installationTenantId,
  digestTenant,
  createSlackDispatchStorage,
  createSlackWorkspaceStorage,
  INSTALLATION_REASONS,
} = require('@librechat/data-schemas');
const {
  SCOPED,
  OUTSIDE,
  REMADE,
  KEPT,
  stampTenant,
  unstampedCounts,
} = require('../../../../config/tenant-stamp');
const { PERSON, SHARED, TEAM, INSTALLATION } = require('../../../../config/record-owners');
const { SYSTEM, NATIVE, DEFINES } = require('../../../../config/system-calls');

const FORK = resolve(__dirname, '../../../..');
const MARK = Symbol.for('librechat:tenantIsolation');
/* The tenant wall alone is judged here: the work names no person, as the installation's own. */
const inTenant = (tenantId, work) =>
  tenantStorage.run({ tenantId, installation: 'timed-job' }, work);

/** Every source file under `dir`, tests, fixtures and built output aside. */
function sources(dir) {
  const skip =
    /node_modules|^dist$|__tests__|__mocks__|^test$|[.-](spec|test|fixture|helper)\.[cm]?[jt]s$|\.d\.ts$|^harness\.ts$/;
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (skip.test(entry.name)) {
      return [];
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return sources(path);
    }
    return /\.[cm]?[jt]s$/.test(entry.name) ? [path] : [];
  });
}

const HEAD = ['api', 'packages/api/src', 'packages/data-schemas/src'].map((dir) => join(FORK, dir));

let server;
let models;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  createMethods(mongoose, {});
  require('~/server/services/tenantGuests').guestModel();
  models = Object.values(mongoose.models);
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await mongoose.connection.db.dropDatabase();
});

describe('every collection is judged', () => {
  it('has each model of the head and its packages in one of the two lists', () => {
    const found = new Set();
    const named =
      /(?:\b(?:mongoose|connection|conn|db|database)\.|(?<![.\w]))model(?:<[^()]{0,200}?>)?\(\s*["']([A-Z][A-Za-z]+)["']\s*,/g;
    for (const path of HEAD.flatMap(sources)) {
      for (const [, name] of readFileSync(path, 'utf8').matchAll(named)) {
        found.add(name);
      }
    }
    expect(found).toContain('TenantOutsideState');
    const pluralize = mongoose.pluralize();
    const judged = [...SCOPED, ...Object.keys(OUTSIDE)];
    const unjudged = [...found, ...models.map((model) => model.modelName)]
      .map((name) => mongoose.models[name]?.collection.collectionName ?? pluralize(name))
      .filter((collection) => !judged.includes(collection));
    expect(unjudged).toEqual([]);
    expect(SCOPED.filter((name) => name in OUTSIDE)).toEqual([]);
  });

  it('keeps each scoped model in its tenant through the plugin, and none it judged outside', () => {
    for (const model of models) {
      const collection = model.collection.collectionName;
      if (collection === 'systemgrants') {
        continue;
      }
      expect([collection, model.schema[MARK] === true]).toEqual([
        collection,
        SCOPED.includes(collection),
      ]);
      if (SCOPED.includes(collection)) {
        expect([collection, model.schema.path('tenantId') != null]).toEqual([collection, true]);
      }
    }
  });

  it('declares no schema of the head without its tenant', () => {
    const bare = [];
    for (const path of sources(join(FORK, 'api/server/services'))) {
      const text = readFileSync(path, 'utf8');
      if (/new mongoose\.Schema\(/.test(text) && !path.endsWith('tenantScope.js')) {
        bare.push(path.slice(FORK.length + 1));
      }
    }
    /* The installation's signing keys alone (`outside/store.js`). */
    expect(bare).toEqual(['api/server/services/outside/store.js']);
  });
});

describe('every collection has one kind of owner', () => {
  /** The owner fields no schema can prove, of collections with no model or inside a `Mixed` value: read in the code that writes them. */
  const UNPROVED = {
    agent_checkpoint_deletions: 'userId',
    agent_checkpoint_stores: 'owner',
    agent_checkpoint_writes: 'lc_owner',
    agent_checkpoints: 'lc_owner',
    agent_paused_jobs: 'userId',
    channelruns: 'principal.userId',
    mcp_authorization_fence_retries: 'userId',
    mcp_last_tool_lists: 'userId',
    quickprompts: 'user',
    tenantaddresses: 'userId',
    veragithubaccounts: '_id',
    veragithubflows: 'userId',
    veraplans: 'by',
  };

  /** The head registers these models on first use: each is used once, by the cheapest call there is. */
  async function registerLazyModels() {
    const outside = (name) => require(`~/server/services/outside/${name}`);
    outside('apps').choiceModel();
    outside('asks').askModel();
    outside('calls').callModel();
    outside('programKeys').keyModel();
    outside('programKeys').runModel();
    require('~/server/services/tenantAccountMail').deviceModel();
    require('~/server/services/tenantChangeAddress').pendingStore();
    require('~/server/services/tenantMail').sendModel();
    require('~/server/services/tenantExport').defaultExports();
    createSlackWorkspaceStorage(mongoose);
    createSlackDispatchStorage(mongoose);
    process.env.SESSION_STORE = 'mongo';
    const sessions = require('@librechat/api').sessionCache('owners');
    delete process.env.SESSION_STORE;
    await inTenant('alpha', async () => {
      await outside('access').recordsOf('nobody', new Date());
      await outside('store').forgetIssued({ accountId: 'nobody' });
      await require('~/server/services/endedAddresses').isEndedAddress('nobody@example.com');
      await require('~/server/services/tenantErasure').isErasingAddress('nobody@example.com');
      await require('~/server/services/tenantInvites')
        .createInvites({ Token: mongoose.models.Token })
        .forget('nobody@example.com');
    });
    await new Promise((done, fail) => sessions.get('none', (e) => (e ? fail(e) : done())));
  }

  it('puts each judged collection in exactly one kind, and no other', () => {
    const listed = [PERSON, SHARED, TEAM, INSTALLATION].flatMap(Object.keys);
    expect(listed.sort()).toEqual([...SCOPED, ...Object.keys(OUTSIDE)].sort());
  });

  it('names as owner a field the model has', async () => {
    await registerLazyModels();
    const schemas = new Map(
      Object.values(mongoose.models).map((model) => [
        model.collection.collectionName,
        model.schema,
      ]),
    );
    const unproved = {};
    const absent = [];
    const teams = Object.entries(TEAM).filter(([, entry]) => typeof entry !== 'string');
    for (const [collection, { field }] of Object.entries({
      ...PERSON,
      ...SHARED,
      ...Object.fromEntries(teams),
    })) {
      const schema = schemas.get(collection);
      if (!schema || schema.path(field.split('.')[0])?.instance === 'Mixed') {
        unproved[collection] = field;
      } else if (!schema.path(field)) {
        absent.push(`${collection}.${field}`);
      }
    }
    expect(absent).toEqual([]);
    expect(unproved).toEqual(UNPROVED);
  }, 120_000);
});

describe('every read past the models and the tenant is judged', () => {
  const PAST = {
    'runAsSystem (SYSTEM)': [SYSTEM, /\brunAsSystem\b/g],
    'the driver (NATIVE)': [
      NATIVE,
      /(?<!tenantCollection\([^\n]*)(?:\bdb[?!]?\.collection\(|\bconnection[?!]?\.collection\(|connection[?!]?\.db\b|\.collection\.(?:find|findOne|findOneAndUpdate|aggregate|distinct|countDocuments|updateOne|updateMany|replaceOne|insertOne|insertMany|deleteOne|deleteMany|bulkWrite)\b)/g,
    ],
  };
  /** A name in a comment is no call. */
  const code = (file) =>
    readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(?<![:'"`\\])\/\/.*$/gm, '');

  it.each(Object.keys(PAST))('names why for each use of %s, and counts them', (name) => {
    const [judged, pattern] = PAST[name];
    const found = {};
    for (const file of [...HEAD, join(FORK, 'config')].flatMap(sources)) {
      const path = file.slice(FORK.length + 1);
      const uses = DEFINES.includes(path) ? 0 : (code(file).match(pattern)?.length ?? 0);
      if (uses > 0) {
        found[path] = uses;
      }
    }
    const listed = Object.fromEntries(
      Object.entries(judged).map(([path, [, count]]) => [path, count]),
    );
    /* A file or a count that differs: judge the new call, then say why in `config/system-calls.js`. */
    expect(found).toEqual(listed);
    for (const [reason] of Object.values(judged)) {
      expect(INSTALLATION_REASONS).toContain(reason);
    }
  });
});

describe('two tenants in one database', () => {
  const scopedModels = () => models.filter((model) => model.schema[MARK] === true);

  it('lets neither read, count, search, change or erase the other one', async () => {
    const checked = [];
    for (const model of scopedModels()) {
      const name = model.collection.collectionName;
      await model.collection.insertMany([
        { tenantId: 'alpha', marker: 'alpha' },
        { tenantId: 'beta', marker: 'beta' },
      ]);
      await inTenant('alpha', async () => {
        const found = await model.find({}).lean();
        expect([name, found.map((row) => row.tenantId)]).toEqual([name, ['alpha']]);
        expect([name, await model.countDocuments({})]).toEqual([name, 1]);
        expect([name, await model.distinct('tenantId')]).toEqual([name, ['alpha']]);
        const [sum] = await model.aggregate([{ $count: 'n' }]);
        expect([name, sum.n]).toEqual([name, 1]);
        expect([name, await model.findOne({ marker: 'beta' }).lean()]).toEqual([name, null]);
      });
      checked.push(name);
    }
    expect(checked.length).toBeGreaterThan(50);
    for (const model of scopedModels()) {
      await inTenant('alpha', async () => model.deleteMany({}));
      const left = await model.collection.find({}).toArray();
      expect([model.collection.collectionName, left.map((row) => row.tenantId)]).toEqual([
        model.collection.collectionName,
        ['beta'],
      ]);
    }
  }, 60_000);

  it('refuses a query with no tenant', async () => {
    const { Message, Conversation, User, TenantGuest } = mongoose.models;
    for (const model of [Message, Conversation, User, TenantGuest]) {
      await expect(model.find({}).lean()).rejects.toThrow('without tenant context');
      await expect(model.countDocuments({})).rejects.toThrow('without tenant context');
    }
    const native = tenantCollection(mongoose.connection.collection('quickprompts'));
    expect(() => native.findOne({})).toThrow('without tenant context');
  });

  it('keeps a native collection in its tenant, and lets the system see every one', async () => {
    const raw = mongoose.connection.collection('quickprompts');
    await raw.insertMany([
      { user: 'a', tenantId: 'alpha' },
      { user: 'b', tenantId: 'beta' },
    ]);
    const native = tenantCollection(raw);
    await inTenant('alpha', async () => {
      expect(await native.countDocuments({})).toBe(1);
      expect(await native.findOne({ user: 'b' })).toBeNull();
      expect((await native.deleteMany({})).deletedCount).toBe(1);
    });
    await runAsSystem(async () => {
      expect((await native.find({}).toArray()).map((row) => row.user)).toEqual(['b']);
    });
  });
});

describe('stamping the records of before', () => {
  it('gives each scoped record the tenant, leaves the rest, and changes nothing the second time', async () => {
    const db = mongoose.connection.db;
    for (const name of SCOPED) {
      await db.collection(name).insertOne({ marker: name });
    }
    await db.collection('users').insertOne({ tenantId: 'beta', marker: 'theirs' });
    await db.collection('auditlogs').insertOne({ marker: 'chain' });
    await db
      .collection('systemgrants')
      .insertOne({ principalType: 'role', principalId: 'ADMIN', capability: 'access:admin' });

    const first = await stampTenant(db, installationTenantId());
    expect(Object.keys(first.stamped).sort()).toEqual([...SCOPED].sort());
    expect(Object.values(first.stamped).every((count) => count === 1)).toBe(true);
    expect((await db.collection('users').findOne({ marker: 'theirs' })).tenantId).toBe('beta');
    expect((await db.collection('auditlogs').findOne({})).tenantId).toBeUndefined();
    expect(
      (await db.collection('systemgrants').findOne({ principalId: 'ADMIN' })).tenantId,
    ).toBeUndefined();

    expect(await stampTenant(db, 'alpha')).toEqual({ stamped: {}, refused: {}, removed: {} });
  });

  it('leaves a record a unique index refuses, and stamps the others', async () => {
    const roles = mongoose.connection.db.collection('accessroles');
    await roles.createIndex({ accessRoleId: 1, tenantId: 1 }, { unique: true });
    await roles.insertMany([
      { accessRoleId: 'viewer', tenantId: 'alpha' },
      { accessRoleId: 'viewer' },
      { accessRoleId: 'editor' },
    ]);
    const { stamped, refused } = await stampTenant(mongoose.connection.db, 'alpha');
    expect(stamped.accessroles).toBe(1);
    expect(refused).toEqual({ accessroles: 1 });
  });

  it("takes a tenantless role for the installation's only while its tenant has none of that name", async () => {
    const roles = mongoose.connection.db.collection('roles');
    await roles.insertMany([
      { name: 'ADMIN', tenantId: 'alpha' },
      { name: 'ADMIN' },
      { name: 'USER' },
    ]);
    const { stamped, refused } = await stampTenant(mongoose.connection.db, 'alpha');
    expect([stamped.roles, refused]).toEqual([1, {}]);
    expect(await roles.countDocuments({ name: 'ADMIN', tenantId: { $exists: false } })).toBe(1);
  });
});

/** An installation from before: stamped, then written by the older head, which runs on until it is replaced, then stamped. */
describe('the same record written both ways', () => {
  const user = new mongoose.Types.ObjectId();

  it('judges every unique index that holds the tenant', () => {
    const paired = models
      .filter((model) =>
        model.schema.indexes().some(([keys, options]) => options.unique && 'tenantId' in keys),
      )
      .map((model) => model.collection.name);
    expect(paired.filter((name) => !REMADE[name] && !KEPT[name])).toEqual([]);
    expect(Object.keys(REMADE).filter((name) => KEPT[name])).toEqual([]);
  });

  it("removes what Vera makes again and keeps what a person wrote, at every update, a rollback's included", async () => {
    const db = mongoose.connection.db;
    const { InitiativeCheck, Matter } = mongoose.models;
    await Promise.all([InitiativeCheck.createIndexes(), Matter.createIndexes()]);
    const { claimInitiativeCheck } = createMethods(mongoose, {});
    /** The older head claims in no tenant context: to the database, what a system call writes. */
    const older = () =>
      runAsSystem(() => claimInitiativeCheck(user, new Date(0), new Date(Date.now())));
    await older();
    await db.collection('matters').insertOne({ user, key: 'k' });

    for (let round = 0; round < 2; round++) {
      expect((await stampTenant(db, 'alpha')).removed).toEqual({});
      await older();
      await db.collection('matters').insertOne({ user, key: 'k' });
      expect(await db.collection('initiativechecks').countDocuments()).toBe(2);
      expect(await unstampedCounts(db, 'alpha')).toEqual({ initiativechecks: 1, matters: 1 });

      const settled = await stampTenant(db, 'alpha');
      expect([settled.removed, settled.refused]).toEqual([{ initiativechecks: 1 }, { matters: 1 }]);
      expect(await db.collection('initiativechecks').countDocuments({ tenantId: 'alpha' })).toBe(1);
      expect(await db.collection('matters').countDocuments()).toBe(2);
      expect(await unstampedCounts(db, 'alpha')).toEqual({ matters: 1 });
      /** A rollback then writes again beside the stamped records: the next round. */
      await db.collection('matters').deleteOne({ tenantId: null });
    }
  });

  it('keeps a category somebody made, and removes a default the head seeds', async () => {
    const categories = mongoose.connection.db.collection('agentcategories');
    await categories.createIndex({ value: 1, tenantId: 1 }, { unique: true });
    await categories.insertMany([
      { value: 'general', tenantId: 'alpha' },
      { value: 'general', custom: false },
      { value: 'mine', custom: true, tenantId: 'alpha' },
      { value: 'mine', custom: true },
    ]);
    const { removed, refused } = await stampTenant(mongoose.connection.db, 'alpha');
    expect([removed, refused]).toEqual([{ agentcategories: 1 }, { agentcategories: 1 }]);
    expect(await categories.countDocuments({ value: 'mine' })).toBe(2);
  });
});

/** What was written with a tenant inside it before the stamp, or bound to one. */
describe('a tenant held inside a record', () => {
  it("is filled for the installation's own records and left in another tenant's", async () => {
    const db = mongoose.connection.db;
    const consent = () => ({
      consents: [{ identity: { scheduleId: 's', tenantId: null } }, { server: 'bare' }],
    });
    await db.collection('schedules').insertMany([
      { id: 'mine', mcpConsent: consent() },
      { id: 'theirs', tenantId: 'beta', mcpConsent: consent() },
    ]);
    await db
      .collection('agenttriggerdeliveries')
      .insertOne({ envelope: { principal: { userId: 'u' } } });
    await stampTenant(db, 'alpha');
    const held = async (id) =>
      (await db.collection('schedules').findOne({ id })).mcpConsent.consents[0].identity.tenantId;
    expect([await held('mine'), await held('theirs')]).toEqual(['alpha', null]);
    const [, bare] = (await db.collection('schedules').findOne({ id: 'mine' })).mcpConsent.consents;
    expect(bare).toEqual({ server: 'bare' });
    const delivery = await db.collection('agenttriggerdeliveries').findOne({});
    expect(delivery.envelope.principal.tenantId).toBe('alpha');
    expect((await stampTenant(db, 'alpha')).stamped).toEqual({});
  });

  it("is no part of a digest for the installation's tenant, and is for another's", () => {
    expect([digestTenant('alpha'), digestTenant('beta'), digestTenant(undefined)]).toEqual([
      undefined,
      'beta',
      undefined,
    ]);
  });
});
