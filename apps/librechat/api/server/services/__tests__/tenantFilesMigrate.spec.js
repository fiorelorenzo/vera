const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const { migrateFiles } = require('../tenantFilesMigrate');

const USER = new mongoose.Types.ObjectId();

describe('moving local files into the bucket', () => {
  let server;
  let File;
  let Message;
  let root;
  let directories;
  const bucket = new Map();

  const store = async ({ userId, basePath, fileName, buffer }) => {
    const storageKey = `${basePath}/${userId}/${fileName}`;
    bucket.set(storageKey, buffer);
    return { filepath: `https://files.example.com/${storageKey}?signature=x`, storageKey };
  };
  const sizeOf = async (key) => bucket.get(key).length;
  const targetOf = (file) => (file.filename === 'stays.txt' ? 'local' : 's3');
  const run = (over = {}) =>
    migrateFiles({ File, Message, directories, store, sizeOf, targetOf, ...over });

  async function localFile(n, { basePath = 'uploads', filename = `f${n}.txt`, ...over } = {}) {
    const name = `id${n}__${filename}`;
    const filepath = `/${basePath}/${USER}/${name}`;
    fs.mkdirSync(path.join(directories[basePath], String(USER)), { recursive: true });
    fs.writeFileSync(path.join(directories[basePath], String(USER), name), `content ${n}`);
    await File.create({
      user: USER,
      file_id: `id${n}`,
      filename,
      filepath,
      bytes: 9,
      type: basePath === 'images' ? 'image/png' : 'text/plain',
      source: 'local',
      ...over,
    });
    return filepath;
  }

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    ({ File, Message } = createModels(mongoose));
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
  });

  beforeEach(async () => {
    await File.deleteMany({});
    await Message.deleteMany({});
    bucket.clear();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'files-migrate-'));
    directories = { images: path.join(root, 'images'), uploads: path.join(root, 'uploads') };
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('moves every local file, rewrites the record and the paths messages carry, and leaves the disk alone', async () => {
    const image = await localFile(0, { basePath: 'images', filename: 'chart.png' });
    for (let n = 1; n < 50; n += 1) {
      await localFile(n);
    }
    await Message.create({
      messageId: 'm1',
      conversationId: 'c1',
      user: String(USER),
      isCreatedByUser: false,
      files: [{ file_id: 'id1', filepath: `/uploads/${USER}/id1__f1.txt` }],
      attachments: [{ file_id: 'id0', filepath: image, toolCallId: 't1' }],
    });

    expect(await run({ dryRun: true })).toMatchObject({ moved: 50, failed: [] });
    expect(bucket.size).toBe(0);

    expect(await run()).toEqual({ moved: 50, kept: 0, failed: [] });
    expect(bucket.size).toBe(50);
    expect(await File.countDocuments({ source: 's3', storageKey: { $exists: true } })).toBe(50);
    const message = await Message.findOne({ messageId: 'm1' }).lean();
    const key = `images/${USER}/id0__chart.png`;
    expect(message.attachments[0]).toMatchObject({
      source: 's3',
      storageKey: key,
      toolCallId: 't1',
    });
    expect(message.attachments[0].filepath).toContain(key);
    expect(message.files[0].source).toBe('s3');
    expect(fs.existsSync(path.join(root, 'images', String(USER), 'id0__chart.png'))).toBe(true);
    expect(await run()).toEqual({ moved: 0, kept: 0, failed: [] });
  });

  it('keeps what the tenant keeps on the host and every avatar', async () => {
    await localFile(1, { filename: 'stays.txt' });
    await localFile(2, { basePath: 'images', filename: 'me.png', context: 'avatar' });
    expect(await run()).toEqual({ moved: 0, kept: 2, failed: [] });
    expect(bucket.size).toBe(0);
  });

  it('leaves a record as it was when the bucket holds another size, and finishes it on the next run', async () => {
    const filepath = await localFile(1);
    const short = await run({ sizeOf: async () => 3 });
    expect(short.failed).toMatchObject([{ file_id: 'id1', filepath }]);
    expect(await File.findOne({ file_id: 'id1' }).lean()).toMatchObject({
      source: 'local',
      filepath,
    });
    expect(await run()).toMatchObject({ moved: 1, failed: [] });
  });
});
