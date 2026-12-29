/**
 * Erasing a person in the head (`tenantErasure.js`, `tenantErasureHead.js`): the job (order, resume after a crash or a failed part,
 * one job a person), the identity only it signs, and the head's own records with two people, one of whom keeps everything.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods, tenantStorage } = require('@librechat/data-schemas');
const { createErasures, erasingAddresses, isErasingAddress } = require('../tenantErasure');
const records = require('../tenantErasureRecords');
const { createFileEraser } = require('../tenantErasureFiles');
const { SWEEP, createHeadEraser } = require('../tenantErasureHead');
const { signIdentity, erasureHeaders, erasedIdOf, fillIdentity } = require('../tenantIdentity');
const { IDENTITY_ENV, coreVerify } = require('../../../test/identity');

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
  byAddress: ['account', 'delegated-work', 'projects', 'roster', 'records'],
};

let server;
let models;

beforeAll(async () => {
  Object.assign(process.env, IDENTITY_ENV, { VERA_IDENTITY_KEY: KEY });
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  models = createModels(mongoose);
  createMethods(mongoose);
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
  delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
  delete process.env.VERA_IDENTITY_KEY;
});

afterEach(async () => {
  await mongoose.connection.db.dropDatabase();
});

describe('the erasure identity', () => {
  const claims = (value) => JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());

  it('is signed only by its own function: no audience asked of signIdentity or a header placeholder gives it', () => {
    const user = { id: ADA, email: 'ada@example.com' };
    expect(signIdentity(user, { aud: 'erasure' })).toBeNull();
    expect(fillIdentity('x={{VERA_IDENTITY:erasure}}', user)).toBe('x=');

    const headers = erasureHeaders({ userId: ADA, email: 'Ada@example.com' });
    expect(claims(headers['x-vera-identity'])).toMatchObject({
      uid: ADA,
      email: 'ada@example.com',
      aud: 'erasure',
    });
    expect(erasureHeaders({ userId: '', email: 'ada@example.com' })).toBeNull();
  });

  it('is accepted by the services’ verifier, which derives the same opaque id', async () => {
    const root = path.resolve(__dirname, '../../../../../..');
    const { opaqueIdOf } = await import(path.join(root, 'src/erasure/forget.mjs'));
    const headers = erasureHeaders({ userId: ADA, email: 'ada@example.com' });
    expect(coreVerify(headers['x-vera-identity'], { aud: 'erasure' }).ok).toBe(true);
    expect(erasedIdOf(ADA, KEY)).toBe(opaqueIdOf(ADA, KEY));
  });
});

describe('the erasure job', () => {
  let clock;
  let asked;
  let answers;
  let lockOut;
  let eraseHead;
  let targets;
  let released;
  let told;
  let revoke;

  const done = (ids) => Object.fromEntries(ids.map((id) => [id, { state: 'done', count: 1 }]));

  function erasures() {
    return createErasures({
      targets: () => targets,
      records,
      lockOut,
      eraseHead,
      revoke,
      holdAddress: async () => asked.push('hold'),
      releaseAddress: async (email) => released.push(email),
      languageOf: async () => 'it',
      tellErased: async (person) => told.push(person),
      opaqueOf: (userId) => `erased-${userId.slice(0, 12)}`,
      sign: ({ userId }) => ({ 'x-vera-identity': userId }),
      now: () => clock,
      fetchFn: async (url, { method }) => {
        const [base, over] = url.split(/\/done$/);
        const name = Object.keys(targets.services).find((key) => targets.services[key] === base);
        if (over !== undefined || method !== 'POST') {
          asked.push(`${name} ${over === undefined ? method : 'done'}`);
          return { ok: true, json: async () => ({ ok: true }) };
        }
        asked.push(name);
        const answer = (await answers[name]?.shift()) ?? done(targets.stores[name]);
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
    released = [];
    told = [];
    targets = TARGETS;
    lockOut = jest.fn(async () => {
      asked.push('lockout');
    });
    eraseHead = jest.fn(async () => {
      asked.push('head');
      return done(TARGETS.stores.head);
    });
  });

  const ask = (jobs, userId = ADA) =>
    jobs.request({ userId, email: 'Ada@example.com', by: 'member', requestedBy: OWNER });
  const state = (view, id) => view.stores.find((store) => store.id === id).state;
  const SERVICES_DONE = ['code done', 'projects done', 'settings done'];

  it('locks the person out, asks each service with Settings last, then the head, and keeps no trace of who it was', async () => {
    const jobs = erasures();
    const { ref } = await ask(jobs);
    const view = await jobs.run(ref);

    expect(asked).toEqual([
      'hold',
      'lockout',
      'code',
      'projects',
      'settings',
      'head',
      ...SERVICES_DONE,
    ]);
    expect(released).toEqual(['ada@example.com']);
    /* Told once it is over, in the language they had, and the record keeps neither. */
    expect(told).toEqual([{ email: 'ada@example.com', language: 'it' }]);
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
    expect(asked).toEqual(['projects', 'head', ...SERVICES_DONE]);
    expect((await jobs.get(ref)).state).toBe('done');
  });

  it('is taken up where it stopped when the head dies in the middle, once the dead run’s lease lapses', async () => {
    const jobs = erasures();
    const { ref } = await ask(jobs);
    /** What a head that was stopped while Settings applied leaves behind: the lease too. */
    await mongoose.connection
      .collection('tenanterasurelocks')
      .insertOne({ _id: 'erasure', holder: 'the dead one', until: new Date(clock + 120_000) });
    await mongoose.models.TenantErasure.updateOne(
      { ref },
      {
        $set: {
          state: 'running',
          locked: true,
          'stores.$[done].state': 'done',
        },
      },
      { arrayFilters: [{ 'done.by': { $in: ['code', 'projects'] } }] },
    );

    await jobs.tick();
    expect(asked).toEqual([]);

    clock += 121_000;
    await jobs.tick();
    expect(asked).toEqual(['settings', 'head', 'settings done']);
    expect((await jobs.get(ref)).state).toBe('done');
  });

  it('still counts the devices the lockout cut off when the head’s part runs later, after a restart', async () => {
    lockOut = jest.fn(async () => ({ devices: 2 }));
    answers.projects = [new Error('connection refused')];
    const jobs = erasures();
    const { ref } = await ask(jobs);
    await jobs.run(ref);

    clock += 31_000;
    await erasures().tick();
    expect(eraseHead).toHaveBeenCalledWith(expect.objectContaining({ devices: 2 }));
  });

  it('counts the devices the lockout cut off once, however often the head’s part is run again', async () => {
    targets = { ...TARGETS, stores: { ...TARGETS.stores, head: ['account', 'devices'] } };
    lockOut = jest.fn(async () => ({ devices: 2 }));
    let left = 1;
    eraseHead = jest.fn(async ({ devices }) => ({
      account: { state: left-- > 0 ? 'failed' : 'done' },
      devices: { state: 'done', count: devices },
    }));
    const jobs = erasures();
    const { ref } = await ask(jobs);
    await jobs.run(ref);

    clock += 31_000;
    await erasures().tick();
    expect(eraseHead).toHaveBeenCalledTimes(2);
    const { stores } = await jobs.get(ref);
    expect(stores.find((store) => store.id === 'devices').count).toBe(2);
  });

  it('hands the head the tally of a run that was cut, and clears it once its results are written', async () => {
    targets = { ...TARGETS, stores: { head: ['shared-projects', 'account'] } };
    const seen = [];
    let cut = true;
    eraseHead = jest.fn(async ({ tally, keepTally }) => {
      seen.push({ ...tally });
      tally.shared = ['p1'];
      await keepTally();
      if (cut) {
        cut = false;
        throw new Error('head stopped');
      }
      return {
        'shared-projects': { state: 'done', passedOn: tally.shared.length },
        account: { state: seen.length > 2 ? 'done' : 'failed' },
      };
    });
    const jobs = erasures();
    const { ref } = await ask(jobs);
    await jobs.run(ref);
    for (let run = 0; run < 2; run++) {
      clock += 3_600_000;
      await erasures().tick();
    }

    expect(seen).toEqual([{}, { shared: ['p1'] }, {}]);
  });

  it('revokes connector sign-ins before any service is asked, which leaves nothing to cancel', async () => {
    revoke = jest.fn(async (_userId, { keep }) => {
      asked.push('revoke');
      await keep(['crm']);
    });
    const jobs = erasures();
    const { ref } = await ask(jobs);
    await jobs.run(ref);
    expect(asked.indexOf('revoke')).toBeGreaterThan(asked.indexOf('lockout'));
    expect(asked.indexOf('revoke')).toBeLessThan(asked.indexOf('code'));
    expect(eraseHead).toHaveBeenCalledWith(expect.objectContaining({ unrevoked: ['crm'] }));
    expect((await jobs.get(ref)).cancellable).toBeUndefined();
    revoke = undefined;
  });

  it('can no longer be cancelled once a service was sent the request, though its answer never came', async () => {
    let seen;
    answers.projects = [Object.assign(new Error('reset'), { cause: { code: 'ECONNRESET' } })];
    const jobs = erasures();
    const { ref } = await ask(jobs);
    /** Read while the first service is being asked: a head that dies now must find it written. */
    answers.code = [
      {
        /** Run when the answer is awaited, which is while the service is being asked. */
        then: (resolve, reject) =>
          mongoose.models.TenantErasure.findOne({ ref })
            .lean()
            .then((job) => {
              seen = job.touched;
              resolve(done(['delegated-work']));
            }, reject),
      },
    ];
    const view = await jobs.run(ref);
    expect(seen).toBe(true);
    expect(view.cancellable).toBeUndefined();
    expect(await jobs.cancel(ref, OWNER)).toMatchObject({ ok: false, code: 'too_late' });
  });

  it('is cancelled only by who may take this one back', async () => {
    answers.code = answers.projects = answers.settings = [];
    lockOut = jest.fn(async () => {
      throw new Error('sessions');
    });
    const jobs = erasures();
    const { ref } = await ask(jobs);
    await jobs.run(ref);
    expect(await jobs.cancel(ref, OWNER, (job) => job.by === 'self')).toEqual({
      ok: false,
      status: 403,
      code: 'forbidden',
    });
    expect((await jobs.cancel(ref, OWNER, (job) => job.by === 'member')).ok).toBe(true);
  });

  it('holds every address it matches, and gives them back early only once the account is erased, then names nobody by them', async () => {
    await records.rememberAddress(ADA, 'old@example.com');
    let account = 'failed';
    eraseHead = jest.fn(async () => ({
      account: { state: account },
      chats: { state: 'failed', detail: 'search_off' },
    }));
    const jobs = erasures();
    const { ref } = await ask(jobs);
    await jobs.run(ref);
    expect([...(await erasingAddresses())].sort()).toEqual(['ada@example.com', 'old@example.com']);
    expect(await jobs.release(ref)).toMatchObject({ ok: false, code: 'too_early' });

    account = 'done';
    clock += 31_000;
    await jobs.tick();
    expect((await jobs.get(ref)).releasable).toBe(true);
    asked = [];
    expect((await jobs.release(ref)).erasure).toMatchObject({ released: true });
    expect(asked).toEqual(['settings done', 'code done']);
    expect(released).toEqual(['ada@example.com']);
    /* The address may be somebody else's now: nothing was mailed to it. */
    expect(told).toEqual([]);
    expect([...(await erasingAddresses())]).toEqual([]);

    await jobs.retry(ref);
    const [last] = eraseHead.mock.calls.at(-1);
    expect(last.userId).toBe(ADA);
    expect(last.addresses).toEqual([]);
    expect(last.email).not.toContain('ada');
  });

  it.each([
    ['the Settings service, which holds their connected accounts and entries', 'settings'],
    ['the projects service, which alone says which projects others wrote in', 'projects'],
  ])(
    'keeps the address and the account while %s has not answered, however long',
    async (_, service) => {
      answers = { [service]: Array.from({ length: 4 }, () => new Error('down')) };
      const jobs = erasures();
      const { ref } = await ask(jobs);
      await jobs.run(ref);
      clock += 3 * 3_600_000;
      await jobs.tick();

      expect((await jobs.get(ref)).releasable).toBeUndefined();
      expect(await jobs.release(ref)).toMatchObject({ ok: false, code: 'too_early' });
      expect(eraseHead).not.toHaveBeenCalled();
      expect(released).toEqual([]);
      expect([...(await erasingAddresses())]).toContain('ada@example.com');
    },
  );

  it('leaves a switched-off part waiting where the Settings configuration does not load', async () => {
    const noConfig = { state: 'failed', detail: 'no_config' };
    answers = { settings: [{ roster: noConfig, records: noConfig }] };
    const jobs = erasures();
    const { ref } = await ask(jobs);
    expect(state(await jobs.run(ref), 'watches')).toBe('pending');
    expect(state(await jobs.retry(ref), 'watches')).toBe('nothing');
  });

  it('leaves a switched-off part waiting, never nothing there, until the Settings service has looked', async () => {
    answers = { settings: [new Error('down')] };
    const jobs = erasures();
    const { ref } = await ask(jobs);
    expect(state(await jobs.run(ref), 'watches')).toBe('pending');
    expect(state(await jobs.retry(ref), 'watches')).toBe('nothing');
  });

  it('erases nothing while the person cannot be locked out', async () => {
    lockOut = jest.fn(async () => {
      throw new Error('sessions');
    });
    const jobs = erasures();
    const { ref } = await ask(jobs);
    const view = await jobs.run(ref);

    expect(asked).toEqual(['hold']);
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
    expect(asked.slice(0, 2)).toEqual(['settings', 'head']);
    expect(state(view, 'watches')).toBe('nothing');
    expect(view.state).toBe('done');
  });
});

describe('what an unfinished erasure holds back', () => {
  let asked;
  let released;
  let answer;
  const jobsFor = (targets = TARGETS) =>
    createErasures({
      targets: () => targets,
      records,
      lockOut: jest.fn(async () => ({ devices: 0 })),
      eraseHead: async () => ({
        account: { state: 'done' },
        chats: { state: 'done' },
      }),
      holdAddress: async () => undefined,
      releaseAddress: async (email) => released.push(email),
      sign: ({ userId }) => ({ 'x-vera-identity': userId }),
      fetchFn: async (url, { method }) => {
        asked.push(`${method} ${url}`);
        const results = await answer(url, method);
        return { ok: true, json: async () => ({ results }) };
      },
    });
  const all = (url) => {
    const name = Object.keys(TARGETS.services).find((key) => TARGETS.services[key] === url);
    return Object.fromEntries((TARGETS.stores[name] ?? []).map((id) => [id, { state: 'done' }]));
  };
  const down = async () => {
    throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  };
  const ask = (jobs, userId = ADA, email = 'ada@example.com') =>
    jobs.request({ userId, email, by: 'member', requestedBy: OWNER });

  beforeEach(() => {
    asked = [];
    released = [];
    answer = async (url) => all(url);
  });

  it('refuses before anything is locked where there is no Settings service to finish it', async () => {
    const { settings: _settings, ...services } = TARGETS.services;
    const jobs = jobsFor({ ...TARGETS, services });
    expect(await ask(jobs)).toEqual({ ok: false, status: 409, code: 'needs_settings' });
    expect(await mongoose.models.TenantErasure.countDocuments()).toBe(0);
    expect(await records.isErased(ADA)).toBe(false);
  });

  it('keeps the address from being given again, and the account out of background work, until it is over', async () => {
    answer = down;
    const jobs = jobsFor();
    const { ref } = await ask(jobs);
    await jobs.run(ref);
    expect([...(await erasingAddresses())]).toEqual(['ada@example.com']);
    expect(await isErasingAddress(' Ada@Example.com ')).toBe(true);
    expect(await records.isErased(ADA)).toBe(true);

    answer = async (url) => all(url);
    await jobs.retry(ref);
    expect(await isErasingAddress('ada@example.com')).toBe(false);
    expect(released).toEqual(['ada@example.com']);
    expect(await records.isErased(ADA)).toBe(true);
  });

  it('can be cancelled while nothing is erased, telling each service it asked, and not after', async () => {
    answer = down;
    const jobs = jobsFor();
    const { ref } = await ask(jobs);
    expect((await jobs.run(ref)).cancellable).toBe(true);

    asked = [];
    answer = async () => ({});
    const cancelled = await jobs.cancel(ref, OWNER);
    expect(cancelled.erasure.state).toBe('cancelled');
    expect(asked.map((call) => call.split(' ')[0])).toEqual(['DELETE', 'DELETE', 'DELETE']);
    expect(await records.isErased(ADA)).toBe(false);
    expect(released).toEqual(['ada@example.com']);

    answer = async (url) => (url === TARGETS.services.projects ? down() : all(url));
    const second = await ask(jobsFor(), 'b'.repeat(24), 'bea@example.com');
    await jobs.run(second.ref);
    expect(await jobs.cancel(second.ref, OWNER)).toEqual({
      ok: false,
      status: 409,
      code: 'too_late',
    });
  });

  it('runs one erasure at a time for the whole installation, whichever head asks', async () => {
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    let reached;
    const first = new Promise((resolve) => {
      reached = resolve;
    });
    answer = async (url) => {
      reached();
      await held;
      return all(url);
    };
    const one = jobsFor();
    const other = jobsFor();
    const ada = await ask(one);
    const bea = await ask(other, 'b'.repeat(24), 'bea@example.com');
    const running = one.run(ada.ref);
    await first;

    const waiting = await other.run(bea.ref);
    expect(waiting.stores.every((store) => store.state === 'pending')).toBe(true);
    expect(asked).toHaveLength(1);
    release();
    await running;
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

  let search;
  let revoke;
  beforeEach(() => {
    search = { erase: jest.fn(async () => 0), count: jest.fn(async () => 0) };
    revoke = jest.fn(async () => ({ failed: 0, shared: 0 }));
  });

  const eraser = (over = {}) =>
    createHeadEraser({
      mongoose,
      records,
      search,
      files: createFileEraser({
        folders: { images: path.join(root, 'images'), uploads: path.join(root, 'uploads') },
        env: {},
      }),
      exports: { erase: async () => 0, count: async () => 0 },
      decrypt: (value) => value,
      ownerAccountId: async () => OWNER,
      forgetOpenings: (userId) => createMethods(mongoose).forgetOpenings(userId),
      handOnTeams: (userId) => createMethods(mongoose).handOnTeamsOf(userId),
      handOnTeamProjects: (userId) =>
        require('~/server/services/tenantTeamSuccession').handOnProjectsOf(userId, {
          erasing: async () => new Set(),
        }),
      /** Stands for upstream's cascade, which its own specs cover: the account and the chat projects still under its name. */
      eraseAccount: async (userId) => {
        await mongoose.models.ChatProject.collection.deleteMany({ user: userId });
        return (await models.User.deleteOne({ _id: userId })).deletedCount === 1;
      },
      revokeConnectorTokens: revoke,
      forgetPushState: push,
      redactAudit: audit,
      ...over,
    });
  const person = (userId = ADA, email = 'ada@example.com') => ({
    userId,
    email,
    addresses: [email],
    opaque: 'erased-ada',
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
    /* What its instructions said before: it passes with the project, without their name; their own project's goes. */
    await mongoose.models.VeraProjectVersion.collection.insertMany([
      { projectId: shared.insertedId, user: userId, by: userId, at: new Date(), text: 'before' },
      { projectId: mine.insertedId, user: userId, by: userId, at: new Date(), text: 'mine' },
    ]);
    await mongoose.models.AclEntry.collection.insertOne({
      resourceType: 'project',
      resourceId: shared.insertedId,
      principalType: 'role',
      principalId: 'USER',
    });
    await mongoose.connection.collection('tenantinviteds').insertOne({ email });
    await mongoose.connection.collection('tenantsignindevices').insertOne({ userId, hash: userId });
    await mongoose.connection
      .collection('tenantmailsends')
      .insertOne({ to: email, kind: 'invite' });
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

  it('takes what is under their address in their tenant or written with none, and no other tenant’s', async () => {
    await seed(ADA, 'ada@example.com');
    const invited = mongoose.connection.collection('tenantinviteds');
    await invited.insertMany([
      { email: 'ada@example.com', tenantId: 'alpha' },
      { email: 'ada@example.com', tenantId: 'beta' },
    ]);
    await tenantStorage.run({ tenantId: 'alpha' }, async () => eraser()(person()));
    expect((await invited.find().toArray()).map((row) => row.tenantId)).toEqual(['beta']);
  });

  it('erases one person’s records and files, passes their shared project to the owner, and leaves the other person’s', async () => {
    const GRACE = 'b'.repeat(24);
    const { shared } = await seed(ADA, 'ada@example.com');
    await seed(GRACE, 'nada@example.com');
    const teamId = new mongoose.Types.ObjectId();
    await models.VeraTeam.collection.insertOne({ _id: teamId, kind: 'made', createdBy: ADA });
    await models.VeraMembership.collection.insertMany([
      { teamId, userId: new mongoose.Types.ObjectId(ADA), roles: ['owner'] },
      { teamId, userId: new mongoose.Types.ObjectId(GRACE), roles: ['member'] },
    ]);
    /* Named here: the seed follows `SWEEP`, so a row gone from it would not be missed. */
    const { PersonAgent } = mongoose.models;
    for (const user of [ADA, GRACE]) {
      await PersonAgent.create({ user, state: 'live', name: 'Scout', nameKey: 'scout' });
    }
    const agentsOf = (user) => PersonAgent.countDocuments({ user, name: 'Scout' });
    const theirs = async (userId) =>
      Object.entries(await everything()).flatMap(([name, docs]) =>
        docs.filter((doc) => doc.includes(userId)).map((doc) => `${name} ${doc}`),
      );
    const before = await theirs(GRACE);
    const asked = { userId: new mongoose.Types.ObjectId(GRACE) };
    await models.VeraMembership.collection.updateOne(asked, { $set: { invitedBy: ADA } });

    const results = await eraser()(person());

    expect(await theirs(ADA)).toEqual([]);
    expect([await agentsOf(ADA), await agentsOf(GRACE)]).toEqual([0, 1]);
    const mailed = await mongoose.connection.collection('tenantmailsends').find().toArray();
    expect(mailed.map((send) => send.to)).toEqual(['nada@example.com']);
    for (const dir of ['images', 'uploads']) {
      expect(fs.existsSync(path.join(root, dir, ADA))).toBe(false);
      expect(fs.existsSync(path.join(root, dir, GRACE, 'picture.png'))).toBe(true);
    }
    const left = await models.VeraMembership.collection.find({ teamId }).toArray();
    expect(left.map((row) => String(row.userId))).toEqual([GRACE]);
    /* The team they alone owned passed on before their membership went. */
    expect(left[0].roles).toEqual(['owner', 'member']);
    /* The team stays, and neither it nor who they asked in names them any more. */
    const team = await models.VeraTeam.collection.findOne({ _id: teamId });
    expect([team.createdBy, left[0].invitedBy]).toEqual([person().opaque, person().opaque]);
    await models.VeraMembership.collection.updateOne(asked, {
      $set: { roles: ['member'] },
      $unset: { invitedBy: '' },
    });
    expect(await theirs(GRACE)).toEqual(before);
    const passed = await mongoose.models.ChatProject.collection.findOne({ _id: shared });
    expect(passed.user).toBe(OWNER);
    expect(passed.trackerLinks).toBeUndefined();
    expect(passed.parentProjectId).toBeUndefined();
    const versions = await mongoose.models.VeraProjectVersion.collection
      .find({ user: { $ne: GRACE } })
      .toArray();
    expect(versions.map(({ user, by, text }) => ({ user, by, text }))).toEqual([
      { user: OWNER, by: '', text: 'before' },
    ]);
    expect(results['shared-projects']).toEqual({ state: 'done', passedOn: 1 });
    expect(results.account.state).toBe('done');
    expect(results.chats.count).toBeGreaterThan(0);
    expect(audit).toHaveBeenLastCalledWith({
      userId: ADA,
      addresses: ['ada@example.com'],
      opaque: 'erased-ada',
    });
    expect(push).toHaveBeenLastCalledWith(ADA);
  });

  it('takes when they opened a colleague’s shared chat off that link, which stays with the others’', async () => {
    await seed(ADA, 'ada@example.com');
    const GRACE = 'b'.repeat(24);
    const links = mongoose.models.SharedLink.collection;
    await links.insertOne({
      user: GRACE,
      shareId: 'theirs',
      seenBy: [
        { user: ADA, at: new Date() },
        { user: 'c'.repeat(24), at: new Date() },
      ],
    });

    const results = await eraser()(person());

    const link = await links.findOne({ shareId: 'theirs' });
    expect(link.seenBy.map((entry) => entry.user)).toEqual(['c'.repeat(24)]);
    expect(results.grants.state).toBe('done');
  });

  it('does not say the grants are done while an opening of theirs is still on a link', async () => {
    await seed(ADA, 'ada@example.com');
    await mongoose.models.SharedLink.collection.insertOne({
      user: 'b'.repeat(24),
      shareId: 'theirs',
      seenBy: [{ user: ADA, at: new Date() }],
    });

    const results = await eraser({ forgetOpenings: async () => 0 })(person());

    expect(results.grants).toMatchObject({ state: 'failed', detail: 'remaining' });
  });

  it('passes a project that was ever shared to the owner, though nobody can read it now', async () => {
    const { shared } = await seed(ADA, 'ada@example.com');
    await records.rememberShared([shared]);
    await mongoose.models.AclEntry.collection.deleteMany({ resourceId: shared });

    await eraser()(person());

    const passed = await mongoose.models.ChatProject.collection.findOne({ _id: shared });
    expect(passed?.user).toBe(OWNER);
  });

  it('runs no cascade while the search index cannot be cleared', async () => {
    await seed(ADA, 'ada@example.com');
    search.erase.mockRejectedValue(new Error('search_off'));
    await expect(eraser()(person())).rejects.toThrow('search_off');
    expect(await models.User.countDocuments({ _id: ADA })).toBe(1);
  });

  it.each([
    ['the search index', () => search.erase],
    ['the connector revocation', () => revoke],
    ['the audit log, after everything else is gone', () => audit],
  ])('counts the same when a run is cut at %s and taken up again', async (_at, step) => {
    push.mockReturnValue(0);
    const run = async (tally) => eraser()({ ...person(), tally });
    await seed(ADA, 'ada@example.com');
    const clean = await run({});
    await mongoose.connection.db.dropDatabase();

    await seed(ADA, 'ada@example.com');
    const tally = {};
    step().mockRejectedValueOnce(new Error('cut'));
    await expect(run(tally)).rejects.toThrow('cut');
    const resumed = await run(tally);
    push.mockReturnValue(1);

    expect(resumed['shared-projects']).toEqual({ state: 'done', passedOn: 1 });
    expect(resumed).toEqual(clean);
  });

  it('leaves a team’s project the same whichever write of a whole erasure fails', async () => {
    const GRACE = 'b'.repeat(24);
    const teamId = new mongoose.Types.ObjectId('1'.repeat(24));
    const projectId = new mongoose.Types.ObjectId('2'.repeat(24));
    const WATCHED = new Set([
      'chatprojects',
      'veraprojectversions',
      'aclentries',
      'verateams',
      'veramemberships',
    ]);
    const succession = require('~/server/services/tenantTeamSuccession');
    const nobodyElse = {
      erasing: async () => new Set(),
      mail: () => ({ teamHandedOn: async () => {} }),
    };
    const run = (tally) =>
      eraser({
        handOnTeams: (userId) => succession.handOnTeams(userId, nobodyElse),
        handOnTeamProjects: (userId) => succession.handOnProjectsOf(userId, nobodyElse),
      })({ ...person(), tally });

    async function arrange() {
      await mongoose.connection.db.dropDatabase();
      await seed(ADA, 'ada@example.com');
      await models.User.collection.insertOne({
        _id: new mongoose.Types.ObjectId(GRACE),
        email: 'grace@example.com',
      });
      await models.VeraTeam.collection.insertOne({ _id: teamId, kind: 'made', createdBy: ADA });
      await models.VeraMembership.collection.insertMany([
        { teamId, userId: new mongoose.Types.ObjectId(ADA), roles: ['owner'] },
        { teamId, userId: new mongoose.Types.ObjectId(GRACE), roles: ['member'] },
      ]);
      await models.ChatProject.collection.insertOne({
        _id: projectId,
        name: 'Team',
        user: ADA,
        teamId,
      });
      await models.VeraProjectVersion.collection.insertOne({
        projectId,
        user: ADA,
        by: ADA,
        text: 'before',
      });
      await models.AclEntry.collection.insertOne({
        resourceType: 'project',
        resourceId: projectId,
        principalType: 'team',
        principalId: teamId,
        permBits: 3,
      });
    }

    /* What the team has after, and whether anything still names them. */
    const state = async () => {
      const project = await models.ChatProject.collection.findOne(
        { _id: projectId },
        { projection: { _id: 0, user: 1, teamId: 1 } },
      );
      const versions = await models.VeraProjectVersion.collection.find({ projectId }).toArray();
      const members = await models.VeraMembership.collection.find({ teamId }).toArray();
      return {
        project: project && { user: project.user, team: String(project.teamId) },
        versions: versions.map(({ user, by, text }) => ({ user, by, text })),
        members: members.map(({ userId, roles }) => [String(userId), [...roles].sort()]),
        grants: await models.AclEntry.collection.countDocuments({ resourceId: projectId }),
      };
    };

    /** Runs the erasure with its `at`th write to what the team holds failing; answers how many such writes it came to. */
    async function cut(at, tally) {
      let count = 0;
      const prototype = mongoose.mongo.Collection.prototype;
      const writes = [
        'insertOne',
        'updateOne',
        'updateMany',
        'deleteOne',
        'deleteMany',
        'findOneAndUpdate',
        'findOneAndDelete',
        'bulkWrite',
      ];
      const spies = writes.map((operation) => {
        const real = prototype[operation];
        return jest.spyOn(prototype, operation).mockImplementation(function (...args) {
          if (WATCHED.has(this.collectionName) && ++count === at) {
            return Promise.reject(new Error('cut'));
          }
          return real.apply(this, args);
        });
      });
      try {
        await run(tally);
      } catch (error) {
        if (at === Infinity) {
          throw error;
        }
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
      return count;
    }

    push.mockReturnValue(0);
    await arrange();
    /* Counted from the erasure alone: what `arrange` wrote is behind it. */
    const total = await cut(Infinity, {});
    const wanted = await state();
    expect(wanted).toEqual({
      project: { user: GRACE, team: String(teamId) },
      versions: [{ user: GRACE, by: '', text: 'before' }],
      members: [[GRACE, ['member', 'owner']]],
      grants: 1,
    });
    for (let at = 1; at <= total; at++) {
      await arrange();
      const tally = {};
      await cut(at, tally);
      await run(tally);
      expect([at, await state()]).toEqual([at, wanted]);
    }
    push.mockReturnValue(1);
  }, 240_000);

  it.each([
    ['', true],
    [' and no other project of theirs', false],
  ])(
    'passes the versions on with a project%s in a run cut between the two',
    async (_with, others) => {
      const versions = () => mongoose.models.VeraProjectVersion.collection;
      const projects = mongoose.models.ChatProject.collection;
      await seed(ADA, 'ada@example.com');
      if (!others) {
        await projects.deleteMany({ user: ADA, name: 'mine' });
        await versions().deleteMany({ text: 'mine' });
      }
      /* The write that moves the projects fails once: the versions have already moved. */
      const move = projects.updateMany.bind(projects);
      const cut = jest.spyOn(projects, 'updateMany').mockImplementation(async (filter, update) => {
        if (update.$set?.user) {
          cut.mockImplementation(move);
          throw new Error('cut');
        }
        return move(filter, update);
      });
      const tally = {};
      const run = () => eraser()({ ...person(), tally });
      await expect(run()).rejects.toThrow('cut');
      expect((await run())['shared-projects']).toMatchObject({ state: 'done' });
      cut.mockRestore();

      const kept = await versions()
        .find({ text: 'before', user: { $ne: 'b'.repeat(24) } })
        .toArray();
      expect(kept.map(({ user, by }) => ({ user, by }))).toEqual([{ user: OWNER, by: '' }]);
      expect(await versions().countDocuments({ user: ADA })).toBe(0);
    },
  );

  it('removes the files under their tenant in a run taken up after the account row is gone', async () => {
    await seed(ADA, 'ada@example.com');
    await models.User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(ADA) },
      { $set: { tenantId: 'acme' } },
    );
    const held = new Set([`t/acme/uploads/${ADA}/notes.txt`]);
    /** A bucket, which lists a tenant's files only when asked under that tenant. */
    const bucket = {
      list: jest.fn(async (_userId, tenantId) =>
        tenantId === 'acme' ? [...held].map((ref) => ({ name: 'notes.txt', ref })) : [],
      ),
      remove: async (ref) => held.delete(ref),
    };
    bucket.list.mockRejectedValueOnce(new Error('storage_off'));
    const erase = eraser({ files: createFileEraser({ stores: [bucket] }) });
    const job = { ...person(), tenantId: 'acme' };

    await expect(erase(job)).rejects.toThrow('storage_off');
    expect(await models.User.collection.countDocuments()).toBe(0);
    await erase(job);

    expect([...held]).toEqual([]);
    /** The last listing is the leftover check, under the same tenant. */
    expect(bucket.list).toHaveBeenLastCalledWith(ADA, 'acme');
  });

  it('forgets the addresses they had only once nothing is left, so a run taken up again still knows them', async () => {
    await seed(ADA, 'ada@example.com');
    await records.rememberAddress(ADA, 'old@example.com');
    /** A device that stops answering as one: the stand-in says it removed a subscription each time it is asked. */
    push.mockReturnValue(0);
    search.count.mockResolvedValue(1);
    await eraser()(person());
    expect(await records.exclusiveAddresses(ADA, 'ada@example.com')).toContain('old@example.com');

    search.count.mockResolvedValue(0);
    await eraser()(person());
    expect(await records.exclusiveAddresses(ADA, 'ada@example.com')).toEqual(['ada@example.com']);
    push.mockReturnValue(1);
  });

  it('says a store is not done when something of theirs is found again, or access stays at a provider', async () => {
    await seed(ADA, 'ada@example.com');
    search.count.mockResolvedValue(2);
    revoke.mockResolvedValue({ failed: 0, shared: 1 });

    const results = await eraser()(person());

    expect(results.chats).toMatchObject({ state: 'failed', detail: 'remaining' });
    expect(results.account).toMatchObject({ state: 'kept', detail: 'shared_provider' });
  });

  it('removes their company sign-in sessions and keeps the picture of an agent that stays', async () => {
    await seed(ADA, 'ada@example.com');
    await mongoose.connection.collection('verasessions').insertMany([
      { _id: 's-ada', data: JSON.stringify({ openidTokens: {}, user: { id: ADA } }) },
      { _id: 's-bea', data: JSON.stringify({ user: { id: 'b'.repeat(24) } }) },
    ]);
    const kept = path.join(root, 'images', ADA, 'agent-face.png');
    fs.writeFileSync(kept, 'x');
    await mongoose.models.Agent.collection.insertOne({
      id: 'agent_kept',
      author: new mongoose.Types.ObjectId(ADA),
      authorName: 'Ada',
      avatar: { filepath: `/images/${ADA}/agent-face.png?manual=true` },
      support_contact: { name: 'Ada', email: 'ada@example.com' },
      versions: [{ authorName: 'Ada', support_contact: { email: 'ada@example.com' } }],
    });
    await mongoose.models.Agent.collection.insertOne({
      id: 'agent_of_another',
      author: new mongoose.Types.ObjectId('b'.repeat(24)),
      authorName: 'Bea',
    });
    /** Upstream's cascade leaves an agent others can use; this stand-in leaves every agent. */
    const results = await eraser()(person());
    /** Another person's creation is no leftover of this one. */
    expect(results.creations.state).toBe('done');

    expect(
      (await mongoose.connection.collection('verasessions').find().toArray()).map((s) => s._id),
    ).toEqual(['s-bea']);
    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(path.join(root, 'images', ADA, 'picture.png'))).toBe(false);
    const agent = await mongoose.models.Agent.collection.findOne({ id: 'agent_kept' });
    expect(JSON.stringify(agent)).not.toMatch(/ada@example\.com|"Ada"/);
  });

  it('matches no address that another account has held', async () => {
    await records.rememberAddress('b'.repeat(24), 'x@example.com');
    await records.rememberAddress(ADA, 'x@example.com');
    await records.rememberAddress(ADA, 'old@example.com');
    expect(await records.exclusiveAddresses(ADA, 'ada@example.com')).toEqual([
      'ada@example.com',
      'old@example.com',
    ]);
  });

  it('erases nothing for an id that is not an account id', async () => {
    await seed(ADA, 'ada@example.com');
    const before = await everything();
    for (const userId of ['', undefined, '../..', 'a'.repeat(23), { $ne: null }]) {
      await expect(eraser()({ ...person(), userId })).rejects.toThrow();
    }
    expect(await everything()).toEqual(before);
    expect(fs.existsSync(path.join(root, 'images', ADA))).toBe(true);
  });
});
