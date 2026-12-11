const fs = require('fs');
const os = require('os');
const path = require('path');
const { FRAME_ID, MAX_FRAME_BYTES, readFrame } = require('../browserFrames');

const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const ID = '0123456789abcdef0123456789abcdef';
const OTHER = 'fedcba9876543210fedcba9876543210';

describe('readFrame', () => {
  let root;
  let dir;
  const previous = { dir: process.env.BROWSER_FRAME_DIR, ttl: process.env.BROWSER_FRAME_TTL_MS };

  const put = (name, body, mode = 0o600) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body, { mode });
    fs.chmodSync(file, mode);
    return file;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-frames-spec-'));
    dir = path.join(root, 'frames');
    fs.mkdirSync(dir, { mode: 0o700 });
    process.env.BROWSER_FRAME_DIR = dir;
    delete process.env.BROWSER_FRAME_TTL_MS;
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (previous.dir === undefined) {
      delete process.env.BROWSER_FRAME_DIR;
    } else {
      process.env.BROWSER_FRAME_DIR = previous.dir;
    }
    if (previous.ttl === undefined) {
      delete process.env.BROWSER_FRAME_TTL_MS;
    } else {
      process.env.BROWSER_FRAME_TTL_MS = previous.ttl;
    }
  });

  it('reads a JPEG and a PNG the shim wrote, with the type taken from the bytes and the moment it goes', async () => {
    const file = put(`${ID}.jpg`, JPEG);
    const jpeg = await readFrame(ID);
    expect(jpeg.contentType).toBe('image/jpeg');
    expect(jpeg.buffer.equals(JPEG)).toBe(true);
    expect(jpeg.expiresAt).toBe(Math.floor(fs.statSync(file).mtimeMs + 15 * 60 * 1000));

    put(`${OTHER}.png`, PNG);
    const png = await readFrame(OTHER);
    expect(png.contentType).toBe('image/png');
  });

  it.each([
    ['a path', '../../etc/passwd'],
    ['a path with an encoded dot', '%2e%2e%2fsecret'],
    ['upper case hex', ID.toUpperCase()],
    ['31 characters', ID.slice(1)],
    ['33 characters', `${ID}0`],
    ['the id and a suffix', `${ID}.jpg`],
    ['the id and a slash', `${ID}/`],
    ['a name with a dot', 'a'.repeat(32).replace(/^./, '.')],
    ['a null byte', `${ID.slice(0, 31)}\u0000`],
    ['an empty string', ''],
    ['a number', 12345],
    ['an object', { toString: () => ID }],
    ['an array', [ID]],
    ['nothing', undefined],
  ])('answers null for %s and never reads outside the directory', async (_label, id) => {
    put(`${ID}.jpg`, JPEG);
    fs.writeFileSync(path.join(root, 'secret.jpg'), JPEG);
    expect(await readFrame(id)).toBeNull();
    expect(typeof id === 'string' && FRAME_ID.test(id)).toBe(false);
  });

  it('answers null for a frame that does not exist', async () => {
    expect(await readFrame(ID)).toBeNull();
  });

  it('refuses a file whose bytes are not a JPEG or a PNG, whatever its name says', async () => {
    put(`${ID}.jpg`, Buffer.from('<html><script>alert(1)</script></html>'));
    put(`${OTHER}.png`, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'));
    expect(await readFrame(ID)).toBeNull();
    expect(await readFrame(OTHER)).toBeNull();
  });

  it('refuses a name whose extension disagrees with its bytes', async () => {
    put(`${ID}.jpg`, PNG);
    put(`${OTHER}.png`, JPEG);
    expect(await readFrame(ID)).toBeNull();
    expect(await readFrame(OTHER)).toBeNull();
  });

  it('refuses an empty file and one over the size the shim keeps', async () => {
    put(`${ID}.jpg`, Buffer.alloc(0));
    put(`${OTHER}.jpg`, Buffer.concat([JPEG, Buffer.alloc(MAX_FRAME_BYTES)]));
    expect(await readFrame(ID)).toBeNull();
    expect(await readFrame(OTHER)).toBeNull();
  });

  it('refuses an expired frame and removes it', async () => {
    const file = put(`${ID}.jpg`, JPEG);
    const old = new Date(Date.now() - 16 * 60 * 1000);
    fs.utimesSync(file, old, old);
    expect(await readFrame(ID)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('keeps a frame that is almost expired', async () => {
    const file = put(`${ID}.jpg`, JPEG);
    const recent = new Date(Date.now() - 14 * 60 * 1000);
    fs.utimesSync(file, recent, recent);
    expect(await readFrame(ID)).not.toBeNull();
  });

  it('refuses a file anyone but its owner could read, or a symlink, or a directory in its place', async () => {
    put(`${ID}.jpg`, JPEG, 0o644);
    expect(await readFrame(ID)).toBeNull();

    fs.writeFileSync(path.join(root, 'elsewhere.jpg'), JPEG, { mode: 0o600 });
    fs.symlinkSync(path.join(root, 'elsewhere.jpg'), path.join(dir, `${OTHER}.jpg`));
    expect(await readFrame(OTHER)).toBeNull();

    const third = '00000000000000000000000000000001';
    fs.mkdirSync(path.join(dir, `${third}.jpg`), { mode: 0o700 });
    expect(await readFrame(third)).toBeNull();
  });

  it('refuses everything when the directory is open to others, is a symlink, or is a file', async () => {
    put(`${ID}.jpg`, JPEG);
    fs.chmodSync(dir, 0o755);
    expect(await readFrame(ID)).toBeNull();
    fs.chmodSync(dir, 0o700);
    expect(await readFrame(ID)).not.toBeNull();

    const link = path.join(root, 'link');
    fs.symlinkSync(dir, link);
    process.env.BROWSER_FRAME_DIR = link;
    expect(await readFrame(ID)).toBeNull();

    const plain = path.join(root, 'plain');
    fs.writeFileSync(plain, 'x');
    process.env.BROWSER_FRAME_DIR = plain;
    expect(await readFrame(ID)).toBeNull();

    process.env.BROWSER_FRAME_DIR = path.join(root, 'missing');
    expect(await readFrame(ID)).toBeNull();
  });
});
