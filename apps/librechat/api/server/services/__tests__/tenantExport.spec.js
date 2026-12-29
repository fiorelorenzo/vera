/**
 * A person's export in the head (`tenantExport.js`, `tenantExportHead.js`): what two people's archive holds of each, asked twice, cut
 * half way and resumed, a service that fails, expiry, and the one-time address.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const yauzl = require('yauzl');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { createExports, KEPT_MS } = require('../tenantExport');
const { createStaging } = require('../tenantExportBundle');
const { EXPORTERS, TEAM } = require('../tenantExportHead');
const { createFileReader } = require('../tenantErasureFiles');
const { exportHeaders } = require('../tenantIdentity');
const { IDENTITY_ENV } = require('../../../test/identity');

const ADA = 'a'.repeat(24);
const BEA = 'b'.repeat(24);
const TARGETS = {
  services: { pages: 'http://127.0.0.1:1/export' },
  stores: {
    head: ['account', 'chats', 'creations', 'usage'],
    pages: ['pages'],
    watch: ['watches'],
  },
  withheld: ['devices', 'backups'],
};

let server;
let models;
let root;

beforeAll(async () => {
  Object.assign(process.env, IDENTITY_ENV, { VERA_IDENTITY_KEY: 'k'.repeat(48) });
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

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
  for (const [userId, name, mark] of [
    [ADA, 'Ada', 'zzada'],
    [BEA, 'Bea', 'zzbea'],
  ]) {
    await models.User.create({
      _id: userId,
      name,
      email: `${name.toLowerCase()}@example.com`,
      password: `${mark}-password-hash`,
      totpSecret: `${mark}-totp-secret`,
      personalization: { firstMinutes: 'tools', initiative: false },
    });
    await mongoose.connection.db.collection('conversations').insertOne({
      conversationId: `conv-${name}`,
      user: userId,
      title: `${mark}-chat`,
      createdAt: new Date('2026-12-01T10:00:00Z'),
    });
    await mongoose.connection.db.collection('messages').insertOne({
      conversationId: `conv-${name}`,
      messageId: `msg-${name}`,
      user: userId,
      sender: 'User',
      isCreatedByUser: true,
      text: `${mark}-said`,
      createdAt: new Date('2026-12-01T10:00:00Z'),
    });
    await mongoose.connection.db.collection('keys').insertOne({
      userId: new mongoose.Types.ObjectId(userId),
      name: `${mark}-key`,
      value: `${mark}-key-value`,
    });
    await mongoose.connection.db.collection('mcpservers').insertOne({
      serverName: `${mark}-connector`,
      author: new mongoose.Types.ObjectId(userId),
      config: {
        url: `https://mcp.example.com/s/${mark}-token-in-the-path`,
        headers: { authorization: `${mark}-header-secret` },
      },
    });
    await mongoose.connection.db.collection('personagents').insertOne({
      user: new mongoose.Types.ObjectId(userId),
      state: 'live',
      name: `${mark}-agent`,
      instructions: `${mark}-wishes`,
    });
    const uploads = path.join(root, 'uploads', userId);
    fs.mkdirSync(uploads, { recursive: true });
    fs.writeFileSync(path.join(uploads, `${name}-file__note.txt`), `${mark}-file`);
  }
});

afterEach(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  await mongoose.connection.db.dropDatabase();
});

/** A service's answer as `src/erasure/bundle.mjs` frames it, about the person the identity names. */
function answer(headers, { cut = false } = {}) {
  const claims = JSON.parse(Buffer.from(headers['x-vera-identity'].split('.')[1], 'base64url'));
  expect(claims.aud).toBe('export');
  const content = `page of ${claims.uid}`;
  const frames = [`{"f":"pages/Notes.md","n":${content.length}}\n${content}`];
  if (!cut) {
    frames.push('{"end":{"pages":{"state":"done","count":1}}}\n');
  }
  const response = Readable.from(frames.map((frame) => Buffer.from(frame)));
  response.statusCode = 200;
  return response;
}

function make({ fetchFn = async (_url, { headers }) => answer(headers), ...deps } = {}) {
  const files = createFileReader({
    folders: { images: path.join(root, 'images'), uploads: path.join(root, 'uploads') },
    env: {},
  });
  return createExports({
    targets: () => TARGETS,
    dir: path.join(root, 'exports'),
    exporters: EXPORTERS,
    contextOf: (person) => ({
      userId: person.userId,
      ids: [person.userId, new mongoose.Types.ObjectId(person.userId)],
      db: mongoose.connection.db,
      models: (name) => mongoose.models[name].collection.collectionName,
      files: { list: () => files.list(person.userId) },
    }),
    accountOf: async (userId) => {
      const user = await models.User.findById(userId).lean();
      return user ? { email: user.email, language: 'it' } : null;
    },
    addressesOf: async (_userId, email) => [email],
    sign: exportHeaders,
    /** A test's temporary folder is small, and nothing shares it. */
    reserve: 0,
    fetchFn,
    ...deps,
  });
}

/** The archive's entries, `{ name: content }`. */
const unzipped = (file) =>
  new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (error, zip) => {
      if (error) {
        return reject(error);
      }
      const entries = {};
      zip.on('entry', (entry) => {
        zip.openReadStream(entry, (failed, stream) => {
          if (failed) {
            return reject(failed);
          }
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('end', () => {
            entries[entry.fileName] = Buffer.concat(chunks).toString('utf8');
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve(entries));
      zip.readEntry();
    });
  });

async function prepared(exports_, userId = ADA) {
  const asked = await exports_.request(userId);
  await exports_.run(asked.ref);
  const ticket = await exports_.ticket(userId);
  const archive = await exports_.open(ticket);
  return { asked, ticket, archive, entries: await unzipped(archive.file) };
}

describe('a person’s export', () => {
  it('holds everything of theirs, nothing of anybody else, and no secret', async () => {
    /* The chat of an agent's trial is no chat of theirs. */
    await mongoose.models.PersonAgent.collection.updateOne(
      { user: new mongoose.Types.ObjectId(ADA), state: 'draft' },
      { $set: { trial: 'trial-chat', name: 'zz', connectors: [] } },
      { upsert: true },
    );
    await mongoose.models.Conversation.collection.insertOne({
      user: ADA,
      conversationId: 'trial-chat',
      title: 'zz-on-trial',
      createdAt: new Date(),
    });
    const { entries } = await prepared(make());
    const names = Object.keys(entries);
    const all = Object.values(entries).join('\n');

    expect(names[0]).toBe('index.html');
    expect(entries['index.html']).toContain('I tuoi dati in Vera');
    for (const said of ['zzada-chat', 'zzada-said', 'zzada-key', 'zzada-file', `page of ${ADA}`]) {
      expect(all).toContain(said);
    }
    expect(names.find((name) => name.endsWith('.md') && name.startsWith('chats/'))).toBeDefined();
    expect(JSON.parse(entries['account/profile.json']).personalization).toMatchObject({
      firstMinutes: 'tools',
      initiative: false,
    });
    expect(entries['made/connectors.json']).toContain('https://mcp.example.com');
    expect(entries['made/own agents.json']).toContain('zzada-wishes');
    expect(all).not.toContain('zz-on-trial');
    expect(all).not.toMatch(/zzbea|Bea|bbbbbbbbbbbbbbbbbbbbbbbb/);
    expect(all).not.toMatch(/password-hash|totp-secret|key-value|header-secret|token-in-the-path/);
  });

  it('is one however often it is asked, and survives a run cut half way', async () => {
    let now = Date.now();
    let cut = true;
    const exports_ = make({
      now: () => now,
      fetchFn: async (_url, { headers }) => answer(headers, { cut }),
    });
    const first = await exports_.request(ADA);
    expect(await exports_.request(ADA)).toEqual(first);
    await exports_.run(first.ref);
    expect(await exports_.view(ADA)).toMatchObject({ state: 'queued' });
    expect(await exports_.ticket(ADA)).toBeNull();

    /** A head that stopped while preparing: the job says preparing and its lease is still held. */
    await mongoose.models.TenantExport.updateOne({ ref: first.ref }, { state: 'preparing' });
    await mongoose.connection
      .collection('tenantexportlocks')
      .insertOne({ _id: 'export', holder: 'gone', until: new Date(now + 60_000) });
    cut = false;
    await exports_.tick();
    expect(await exports_.view(ADA)).toMatchObject({ state: 'preparing' });
    now += 10 * 60_000;
    await exports_.tick();
    expect(await exports_.view(ADA)).toMatchObject({ state: 'ready', skipped: 0 });
    expect(await exports_.request(ADA)).toEqual(first);
    expect(fs.readdirSync(path.join(root, 'exports'))).toEqual([`${first.ref}.zip`]);
  });

  it('goes on from where a service’s answer stood when it was cut', async () => {
    let now = Date.now();
    const asked = [];
    const exports_ = make({
      now: () => now,
      fetchFn: async (_url, { headers }) => {
        const from = headers['x-vera-export-resume'];
        asked.push(from && JSON.parse(Buffer.from(from, 'base64url')));
        const frames = from
          ? ['{"a":"pages/long.md","n":3}\ndef', '{"end":{"pages":{"state":"done","count":1}}}\n']
          : [
              '{"part":"pages"}\n{"f":"pages/long.md","n":3}\nabc',
              '{"at":{"store":"pages","from":3}}\n{"a":"pages/long.md","n":3}\nxx',
            ];
        const response = Readable.from(frames.map((frame) => Buffer.from(frame)));
        response.statusCode = 200;
        return response;
      },
    });
    const { ref } = await exports_.request(ADA);
    await exports_.run(ref);
    now += 10 * 60_000;
    await exports_.tick();
    expect(asked).toEqual([undefined, { store: 'pages', from: 3 }]);
    const entries = await unzipped(path.join(root, 'exports', `${ref}.zip`));
    expect(entries['pages/long.md']).toBe('abcdef');
  });

  it('gives up at once on what is too large to hold', async () => {
    const exports_ = make({
      fetchFn: async () => {
        const response = Readable.from([
          Buffer.from(
            '{"end":{"pages":{"state":"failed","detail":"pages.md is too large to hold"}}}\n',
          ),
        ]);
        response.statusCode = 200;
        return response;
      },
    });
    const { ref } = await exports_.request(ADA);
    await exports_.run(ref);
    expect(await exports_.view(ADA)).toMatchObject({
      state: 'failed',
      failure: { part: 'pages', code: 'large' },
    });
  });

  it('writes an installation as a folder a person and the team’s, and one ended person alone', async () => {
    const everybody = [
      { userId: ADA, email: 'ada@example.com' },
      { userId: BEA, email: 'bea@example.com' },
    ];
    const exports_ = make({
      accountOf: async () => ({ email: 'ada@example.com' }),
      accountsOf: async (subject) =>
        everybody.filter((each) => !subject || each.userId === subject),
      teamExporter: TEAM,
      teamContext: () => ({
        db: mongoose.connection.db,
        models: (name) => mongoose.models[name]?.collection.collectionName ?? name,
      }),
    });
    await mongoose.connection.collection('verateams').insertOne({ name: 'the research team' });
    const whole = await exports_.request('installation:t', { requestedBy: ADA });
    await exports_.run(whole.ref);
    expect(await exports_.view('installation:t')).toMatchObject({ state: 'ready' });
    const entries = await unzipped(path.join(root, 'exports', `${whole.ref}.zip`));
    const names = Object.keys(entries);
    expect(names).toContain('people/ada@example.com/account/profile.json');
    expect(names).toContain('people/bea@example.com/pages/Notes.md');
    expect(entries['people/bea@example.com/pages/Notes.md']).toBe(`page of ${BEA}`);
    expect(entries['team/teams/teams.json']).toContain('the research team');
    for (const [name, content] of Object.entries(entries)) {
      if (name.startsWith('people/ada@example.com/')) {
        expect(content).not.toContain('bea-');
      }
    }

    /** Narrowed to one person it is another export, which replaces the one waiting. */
    const one = await exports_.request('installation:t', { requestedBy: ADA, subject: BEA });
    expect(one.ref).not.toBe(whole.ref);
    await exports_.run(one.ref);
    const narrowed = Object.keys(await unzipped(path.join(root, 'exports', `${one.ref}.zip`)));
    expect(
      narrowed.filter(
        (name) => name !== 'index.html' && !name.startsWith('people/bea@example.com/'),
      ),
    ).toEqual([]);

    /** Erasing somebody takes with it every export that holds them. */
    expect(await exports_.erase(BEA)).toBe(1);
    expect(await exports_.view('installation:t')).toEqual({ state: 'none' });
  });

  it('keeps what a person made for themselves out of the team’s folder', async () => {
    const [own, shared, team] = [0, 1, 2].map(() => new mongoose.Types.ObjectId());
    const [adas, beas] = [ADA, BEA].map((id) => new mongoose.Types.ObjectId(id));
    const insert = (name, rows) => mongoose.connection.collection(name).insertMany(rows);
    await insert('agents', [
      { _id: own, author: adas, name: 'zz ada private agent' },
      { _id: shared, author: beas, name: 'zz everybody agent' },
      { _id: team, author: beas, name: 'zz team agent', teamId: 'x' },
    ]);
    await insert('chatprojects', [
      { user: ADA, name: 'zz ada private project', instructions: 'mine' },
      { user: BEA, name: 'zz bea private project' },
      { user: BEA, name: 'zz team project', teamId: 'x' },
    ]);
    await insert('aclentries', [
      { resourceType: 'agent', resourceId: shared, principalType: 'public', permBits: 1 },
      { resourceType: 'agent', resourceId: own, principalType: 'user', permBits: 15 },
    ]);
    const exports_ = make({
      targets: () => ({
        ...TARGETS,
        stores: { ...TARGETS.stores, head: [...TARGETS.stores.head, 'shared-projects'] },
      }),
      accountsOf: async () => [
        { userId: ADA, email: 'ada@example.com' },
        { userId: BEA, email: 'bea@example.com' },
      ],
      teamExporter: TEAM,
      teamContext: () => ({
        db: mongoose.connection.db,
        models: (name) => mongoose.models[name].collection.collectionName,
      }),
    });
    const { ref } = await exports_.request('installation:t', { requestedBy: ADA });
    await exports_.run(ref);
    const entries = await unzipped(path.join(root, 'exports', `${ref}.zip`));
    const under = (prefix) =>
      Object.entries(entries)
        .filter(([name]) => name.startsWith(prefix))
        .map(([, content]) => content)
        .join('\n');
    expect(under('team/')).toContain('zz everybody agent');
    expect(under('team/')).toContain('zz team agent');
    expect(under('team/')).toContain('zz team project');
    expect(under('people/bea@example.com/')).not.toContain('zz team project');
    expect(under('team/')).not.toContain('private');
    expect(under('people/ada@example.com/')).toContain('zz ada private agent');
    expect(under('people/ada@example.com/')).toContain('zz ada private project');
    expect(under('people/bea@example.com/')).toContain('zz bea private project');

    /** One asked again once it waits is made anew: what waits may be days old. */
    expect((await exports_.request('installation:t', { requestedBy: ADA })).ref).not.toBe(ref);
  });

  it('gives a start the other one’s scope never, when two come at once', async () => {
    const exports_ = make();
    const both = () =>
      Promise.all([
        exports_.request('installation:t', { requestedBy: ADA }),
        exports_.request('installation:t', { requestedBy: ADA, subject: BEA }),
      ]);
    const check = async () => {
      const [whole, one] = await both();
      expect([whole.ok, one.ok].filter(Boolean)).toHaveLength(1);
      const job = await mongoose.models.TenantExport.findOne({ userId: 'installation:t' }).lean();
      expect((whole.ok ? whole : one).ref).toBe(job.ref);
      expect(job.subject).toBe(whole.ok ? undefined : BEA);
    };
    await check();
    /** And over one that waits. */
    await mongoose.models.TenantExport.updateOne(
      { userId: 'installation:t' },
      { state: 'ready', expiresAt: new Date(Date.now() + 1000) },
    );
    await check();
  });

  it('goes on with an installation’s where it was cut, and refuses another meanwhile', async () => {
    let now = Date.now();
    let cut = true;
    const asked = [];
    const exports_ = make({
      now: () => now,
      accountsOf: async () => [
        { userId: ADA, email: 'ada@example.com' },
        { userId: BEA, email: 'bea@example.com', role: 'PERSON' },
      ],
      teamExporter: async () => {},
      teamContext: () => ({}),
      fetchFn: async (_url, { headers }) => {
        const { uid, address } = JSON.parse(
          Buffer.from(headers['x-vera-identity'].split('.')[1], 'base64url'),
        );
        asked.push({ uid, outside: address !== undefined, team: 'x-vera-export-team' in headers });
        return answer(headers, { cut: cut && uid === BEA });
      },
    });
    const { ref } = await exports_.request('installation:t', { requestedBy: ADA });
    await exports_.run(ref);
    expect(await exports_.view('installation:t')).toMatchObject({ state: 'queued' });
    expect(
      await exports_.request('installation:t', { requestedBy: ADA, subject: BEA }),
    ).toMatchObject({ ok: false, code: 'another_running' });
    cut = false;
    asked.length = 0;
    now += 10 * 60_000;
    await exports_.tick();
    expect(await exports_.view('installation:t')).toMatchObject({ state: 'ready' });
    /** Ada's part was through: it is not asked again, and Bea is asked as who she is. */
    expect(asked.filter((each) => !each.team)).toEqual([{ uid: BEA, outside: true, team: false }]);
    const entries = await unzipped(path.join(root, 'exports', `${ref}.zip`));
    expect(entries['people/ada@example.com/pages/Notes.md']).toBe(`page of ${ADA}`);
    expect(entries['people/bea@example.com/pages/Notes.md']).toBe(`page of ${BEA}`);
  });

  it('is removed when its days are over, and only then another may be asked', async () => {
    let now = Date.now();
    const exports_ = make({ now: () => now });
    const { ticket, archive, asked } = await prepared(exports_);
    expect(archive.name).toMatch(/^vera-data-\d{4}-\d{2}-\d{2}\.zip$/);
    expect(await exports_.open('another')).toBeNull();

    now += KEPT_MS + 1;
    expect(await exports_.open(ticket)).toBeNull();
    await exports_.tick();
    expect(await exports_.view(ADA)).toMatchObject({ state: 'expired' });
    expect(fs.readdirSync(path.join(root, 'exports'))).toEqual([]);
    const again = await exports_.request(ADA);
    expect(again.ok).toBe(true);
    expect(again.ref).not.toBe(asked.ref);
  });

  it('fails after its attempts, refuses another for an hour, and names what did not fit', async () => {
    let now = Date.now();
    const failing = make({
      now: () => now,
      fetchFn: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    const { ref } = await failing.request(ADA);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await failing.tick();
      now += 60 * 60_000;
    }
    now -= 60 * 60_000;
    /** It says which part stopped it and how, and may be asked again at once. */
    expect(await failing.view(ADA)).toMatchObject({
      state: 'failed',
      failure: { part: 'pages', code: 'cut' },
    });
    expect((await failing.request(ADA)).ref).not.toBe(ref);

    const small = make({ limit: 20 });
    const { entries } = await prepared(small, BEA);
    expect(Object.keys(entries)).toContain('index.html');
    expect((await small.view(BEA)).skipped).toBeGreaterThan(0);
  });

  it('goes with the person when they are erased, and leaves another’s', async () => {
    const exports_ = make();
    await prepared(exports_, ADA);
    await prepared(exports_, BEA);
    expect(await exports_.count(ADA)).toBe(1);
    expect(await exports_.erase(ADA)).toBe(1);
    expect(await exports_.count(ADA)).toBe(0);
    expect(await exports_.view(BEA)).toMatchObject({ state: 'ready' });
    expect(fs.readdirSync(path.join(root, 'exports'))).toHaveLength(1);
  });
});

describe('the staging of an export', () => {
  it('holds so many files and names the rest, each name its own', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-staging-'));
    const staging = createStaging(dir, { limit: 1000, most: 3 });
    for (const name of ['a.txt', 'a.txt', 'a.txt', 'b.txt', 'c.txt']) {
      await staging.file(name, 'x');
    }
    expect(staging.files.map((file) => file.name)).toEqual(['a.txt', 'a (2).txt', 'a (3).txt']);
    expect(staging.skipped.map((file) => file.name)).toEqual(['b.txt', 'c.txt']);
    expect(staging.skippedCount()).toBe(2);
    /** A file already there still grows once the number of files is reached. */
    await staging.append('b.txt', Readable.from([Buffer.from('y')]));
    await staging.append('a.txt', Readable.from([Buffer.from('y')]));
    expect(staging.files.map((file) => file.size)).toEqual([1, 1, 2]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('cuts a long name before its extension, and keeps two of them apart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-staging-'));
    const staging = createStaging(dir, { limit: 1000 });
    const long = 'p'.repeat(200);
    for (const name of [`${long}.jpeg`, `${long}.jpeg`, `folder/${long}`, `${long}. `]) {
      await staging.file(name, 'x');
    }
    const stem = 'p'.repeat(115);
    expect(staging.files.map((file) => file.name)).toEqual([
      `${stem}.jpeg`,
      `${stem} (2).jpeg`,
      `folder/${'p'.repeat(120)}`,
      'p'.repeat(120),
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
