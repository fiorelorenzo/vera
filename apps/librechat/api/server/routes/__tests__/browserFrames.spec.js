const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');

let mockSignedIn = true;

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = { id: 'user-1', role: 'USER' };
    next();
  },
}));

const router = require('../browserFrames');

const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);
const ID = '0123456789abcdef0123456789abcdef';

const app = express();
app.use('/api/browser-frames', router);

describe('GET /api/browser-frames/:id', () => {
  let root;
  let dir;
  const previous = process.env.BROWSER_FRAME_DIR;

  beforeEach(() => {
    mockSignedIn = true;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-frames-route-'));
    dir = path.join(root, 'frames');
    fs.mkdirSync(dir, { mode: 0o700 });
    process.env.BROWSER_FRAME_DIR = dir;
    fs.writeFileSync(path.join(dir, `${ID}.jpg`), JPEG, { mode: 0o600 });
    fs.writeFileSync(path.join(root, 'secret.jpg'), JPEG, { mode: 0o600 });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (previous === undefined) {
      delete process.env.BROWSER_FRAME_DIR;
    } else {
      process.env.BROWSER_FRAME_DIR = previous;
    }
  });

  it('serves the picture to a signed-in session, as an image only, not cacheable and not sniffable', async () => {
    const res = await request(app)
      .get(`/api/browser-frames/${ID}`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(Number(res.headers['x-frame-expires-at'])).toBeGreaterThan(Date.now());
    expect(Buffer.isBuffer(res.body) && res.body.equals(JPEG)).toBe(true);
  });

  it('is a 401 without a session, for a frame that exists and for one that does not, and tells them apart in nothing', async () => {
    mockSignedIn = false;
    const existing = await request(app).get(`/api/browser-frames/${ID}`);
    const missing = await request(app).get('/api/browser-frames/ffffffffffffffffffffffffffffffff');
    expect(existing.status).toBe(401);
    expect(missing.status).toBe(401);
    expect(existing.body).toEqual(missing.body);
    expect(existing.headers['content-type']).toMatch(/json/);
  });

  it.each([
    ['a path traversal', '..%2F..%2Fsecret'],
    ['a path traversal that reaches a real file', '..%2Fsecret'],
    ['a double-encoded traversal', '%252e%252e%252fsecret'],
    ['a traversal with a backslash', '..%5Csecret'],
    ['an absolute path', '%2Fetc%2Fpasswd'],
    ['the id with an extension', `${ID}.jpg`],
    ['the id in upper case', ID.toUpperCase()],
    ['an id that is too short', ID.slice(1)],
    ['an id that is too long', `${ID}0`],
    ['a null byte', `${ID.slice(0, 31)}%00`],
    ['an id that does not exist', 'ffffffffffffffffffffffffffffffff'],
  ])('answers the same bare 404 for %s', async (_label, id) => {
    const res = await request(app).get(`/api/browser-frames/${id}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'FRAME_NOT_FOUND' });
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('is a 404 for a body that is not an image, whatever the file is called', async () => {
    const hostile = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    fs.writeFileSync(path.join(dir, `${hostile}.jpg`), '<html><script>alert(1)</script></html>', {
      mode: 0o600,
    });
    const res = await request(app).get(`/api/browser-frames/${hostile}`);
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/json/);
  });

  it('is a 404 for an expired frame', async () => {
    const old = new Date(Date.now() - 20 * 60 * 1000);
    fs.utimesSync(path.join(dir, `${ID}.jpg`), old, old);
    const res = await request(app).get(`/api/browser-frames/${ID}`);
    expect(res.status).toBe(404);
  });

  it('registers nothing but GET: a write verb is not an endpoint', async () => {
    for (const verb of ['post', 'put', 'patch', 'delete']) {
      const res = await request(app)[verb](`/api/browser-frames/${ID}`).send({ any: 'thing' });
      expect(res.status).toBe(404);
    }
    expect(fs.existsSync(path.join(dir, `${ID}.jpg`))).toBe(true);
    const verbs = router.stack.flatMap((layer) => Object.keys(layer.route?.methods ?? {}));
    expect(verbs).toEqual(['get']);
    expect((await request(app).get('/api/browser-frames/')).status).toBe(404);
  });
});
