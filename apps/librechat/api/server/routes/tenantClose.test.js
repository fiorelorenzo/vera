/**
 * LOR-600: the head's half of "clear a notification from every device once it is handled on one".
 * The routes cannot send a push (the VAPID key is on the host), so what they do is leave a request
 * file in `close-requests/` for the host's sender. These tests read those files.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const pushDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-close-'));
process.env.TENANT_PUSH_DIR = pushDir;

jest.mock('~/models', () => ({ getConvo: async (_userId, id) => ({ conversationId: id }) }));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (req.get('authorization') !== 'Bearer good-jwt') {
      return res.status(401).json({ error: 'unauthorized' });
    }
    req.user = { id: 'user-1' };
    next();
  },
}));

const app = express();
app.use(express.json());
app.use('/api/tenant', require('./tenant'));

const closeDir = path.join(pushDir, 'close-requests');
const phone = 'https://push.example/phone-endpoint-aaaa';
const desktop = 'https://push.example/desktop-endpoint-bbbb';

const requests = () =>
  fs.existsSync(closeDir)
    ? fs
        .readdirSync(closeDir)
        .filter((n) => n.endsWith('.json'))
        .sort()
        .map((n) => JSON.parse(fs.readFileSync(path.join(closeDir, n), 'utf8')))
    : [];

beforeEach(() => {
  fs.rmSync(closeDir, { recursive: true, force: true });
  fs.writeFileSync(
    path.join(pushDir, 'subscriptions.json'),
    JSON.stringify([
      {
        endpoint: phone,
        keys: { p256dh: 'x', auth: 'y' },
        deviceId: 'phone-device',
        kind: 'mobile',
      },
      {
        endpoint: desktop,
        keys: { p256dh: 'x', auth: 'y' },
        deviceId: 'desktop-device',
        kind: 'desktop',
      },
    ]),
  );
});

afterAll(() => {
  fs.rmSync(pushDir, { recursive: true, force: true });
});

describe('POST /api/tenant/notifications/handled (the service worker, credentialed by its endpoint)', () => {
  it('writes one request for the host: the tag, the conversation, the device to leave out, and the time', async () => {
    const before = Date.now();
    const res = await request(app)
      .post('/api/tenant/notifications/handled')
      .send({ endpoint: phone, tag: 'chat-conv-1', conversationId: 'conv-1' });

    expect(res.status).toBe(204);
    const [written, ...rest] = requests();
    expect(rest).toEqual([]);
    expect(written).toMatchObject({
      tags: ['chat-conv-1'],
      conversationId: 'conv-1',
      exceptEndpoint: phone,
    });
    expect(written.at).toBeGreaterThanOrEqual(before);
  });

  it('rejects an endpoint that is not a stored subscription, and writes nothing', async () => {
    const res = await request(app)
      .post('/api/tenant/notifications/handled')
      .send({ endpoint: 'https://push.example/someone-else', tag: 'chat-conv-1' });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'unknown subscription' });
    expect(requests()).toEqual([]);
  });

  it('rejects a missing, empty or oversized endpoint the same way', async () => {
    for (const endpoint of [undefined, '', 'x'.repeat(5000), 42, { a: 1 }]) {
      const res = await request(app)
        .post('/api/tenant/notifications/handled')
        .send({ endpoint, tag: 'chat-conv-1' });
      expect(res.status).toBe(403);
    }
    expect(requests()).toEqual([]);
  });

  it('rejects a tag that is not a tag, before looking at the endpoint', async () => {
    for (const tag of [undefined, '', 'has space', '../etc', 'x'.repeat(200), 7]) {
      const res = await request(app)
        .post('/api/tenant/notifications/handled')
        .send({ endpoint: phone, tag });
      expect(res.status).toBe(400);
    }
    expect(requests()).toEqual([]);
  });

  it('drops an invalid conversation id but keeps the tag', async () => {
    await request(app)
      .post('/api/tenant/notifications/handled')
      .send({ endpoint: phone, tag: 'run-LOR-9', conversationId: 'not valid!' })
      .expect(204);
    const [written] = requests();
    expect(written.tags).toEqual(['run-LOR-9']);
    expect(written.conversationId).toBeUndefined();
  });

  it("accepts a gate's tag and writes nothing: its decision link only closes when it is answered", async () => {
    await request(app)
      .post('/api/tenant/notifications/handled')
      .send({ endpoint: phone, tag: 'gate-g1' })
      .expect(204);
    expect(requests()).toEqual([]);
  });

  it('limits one device, and an unknown flood on a bucket of its own so a real click still gets through', async () => {
    for (let i = 0; i < 20; i += 1) {
      await request(app)
        .post('/api/tenant/notifications/handled')
        .send({ endpoint: desktop, tag: `chat-c${i}` })
        .expect(204);
    }
    await request(app)
      .post('/api/tenant/notifications/handled')
      .send({ endpoint: desktop, tag: 'chat-over' })
      .expect(429);

    /** The bucket is shared with the rejections above, so count what it let through. */
    const statuses = [];
    for (let i = 0; i < 40; i += 1) {
      const res = await request(app)
        .post('/api/tenant/notifications/handled')
        .send({ endpoint: `https://push.example/guess-${i}`, tag: 'chat-x' });
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 403).length).toBeGreaterThanOrEqual(15);
    expect(statuses.filter((s) => s === 403).length).toBeLessThanOrEqual(30);
    expect(statuses.at(-1)).toBe(429);
    expect(new Set(statuses)).toEqual(new Set([403, 429]));

    await request(app)
      .post('/api/tenant/notifications/handled')
      .send({ endpoint: phone, tag: 'chat-real' })
      .expect(204);
  });
});

describe('POST /api/tenant/notifications/seen (the page, with its JWT)', () => {
  it('needs the page to be signed in', async () => {
    const res = await request(app)
      .post('/api/tenant/notifications/seen')
      .send({ conversationId: 'conv-1' });
    expect(res.status).toBe(401);
    expect(requests()).toEqual([]);
  });

  it('writes a request for the conversation, with no device left out', async () => {
    const res = await request(app)
      .post('/api/tenant/notifications/seen')
      .set('Authorization', 'Bearer good-jwt')
      .send({ conversationId: 'conv-1' });

    expect(res.status).toBe(204);
    const [written] = requests();
    expect(written).toMatchObject({ conversationId: 'conv-1' });
    expect(written.exceptEndpoint).toBeUndefined();
    expect(written.tags).toBeUndefined();
  });

  it('refuses a conversation id that is not an id', async () => {
    for (const conversationId of [undefined, '', 'has space', '../x', 'x'.repeat(200), 3]) {
      const res = await request(app)
        .post('/api/tenant/notifications/seen')
        .set('Authorization', 'Bearer good-jwt')
        .send({ conversationId });
      expect(res.status).toBe(400);
    }
    expect(requests()).toEqual([]);
  });

  it('answers 503, and writes nothing, once the queue the host drains is full', async () => {
    fs.mkdirSync(closeDir, { recursive: true });
    for (let i = 0; i < 100; i += 1) {
      fs.writeFileSync(path.join(closeDir, `${String(i).padStart(3, '0')}.json`), '{}');
    }
    const res = await request(app)
      .post('/api/tenant/notifications/seen')
      .set('Authorization', 'Bearer good-jwt')
      .send({ conversationId: 'conv-1' });
    expect(res.status).toBe(503);
    expect(fs.readdirSync(closeDir)).toHaveLength(100);

    const handled = await request(app)
      .post('/api/tenant/notifications/handled')
      .send({ endpoint: phone, tag: 'chat-conv-1' });
    expect(handled.status).toBe(503);
  });

  it('does not count orphan .tmp files (a crash between write and rename) towards the limit', async () => {
    fs.mkdirSync(closeDir, { recursive: true });
    for (let i = 0; i < 150; i += 1) {
      fs.writeFileSync(path.join(closeDir, `${i}-orphan.json.tmp`), '{}');
    }
    await request(app)
      .post('/api/tenant/notifications/seen')
      .set('Authorization', 'Bearer good-jwt')
      .send({ conversationId: 'conv-1' })
      .expect(204);
    expect(requests()).toHaveLength(1);
  });
});

describe('POST /api/tenant/presence on a fresh install', () => {
  it('creates the push directory instead of answering 500', async () => {
    fs.rmSync(pushDir, { recursive: true, force: true });
    const res = await request(app)
      .post('/api/tenant/presence')
      .set('authorization', 'Bearer good-jwt')
      .send({ deviceId: 'device-12345678', kind: 'desktop', active: true });
    expect(res.status).toBe(204);
    expect(fs.existsSync(path.join(pushDir, 'presence.json'))).toBe(true);
  });
});
