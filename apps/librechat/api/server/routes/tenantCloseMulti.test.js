/**
 * LOR-637: the close requests name the user, `seen` is for the caller's own conversation, and
 * `handled` takes the user from the subscription its endpoint matches.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const pushDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-close-multi-'));
process.env.TENANT_PUSH_DIR = pushDir;

const mockGetConvo = jest.fn();
jest.mock('~/models', () => ({ getConvo: (...a) => mockGetConvo(...a) }));
jest.mock('@librechat/api', () => ({
  GenerationJobManager: { getJob: jest.fn(async () => null) },
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    const id = req.get('x-test-user-id');
    if (!id) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    req.user = { id };
    next();
  },
}));

const app = express();
app.use(express.json());
app.use('/api/tenant', require('./tenant'));

const closeDir = path.join(pushDir, 'close-requests');
const adaPhone = 'https://push.example/ada-phone-aaaa';
const bobPhone = 'https://push.example/bob-phone-bbbb';
const legacy = 'https://push.example/legacy-cccc';
const requests = () =>
  fs.existsSync(closeDir)
    ? fs
        .readdirSync(closeDir)
        .filter((n) => n.endsWith('.json'))
        .sort()
        .map((n) => JSON.parse(fs.readFileSync(path.join(closeDir, n), 'utf8')))
    : [];
const originalEnv = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...originalEnv, TENANT_PUSH_DIR: pushDir };
  fs.rmSync(closeDir, { recursive: true, force: true });
  const keys = { p256dh: 'x', auth: 'y' };
  fs.writeFileSync(
    path.join(pushDir, 'subscriptions.json'),
    JSON.stringify([
      { endpoint: adaPhone, keys, deviceId: 'ada-device', userId: 'user-ada' },
      { endpoint: bobPhone, keys, deviceId: 'bob-device', userId: 'user-bob' },
      { endpoint: legacy, keys, deviceId: 'old-device-1' },
    ]),
  );
  mockGetConvo.mockImplementation(async (userId, id) =>
    userId === 'user-ada' && id === 'conv-ada' ? { conversationId: id } : null,
  );
});
afterAll(() => {
  process.env = originalEnv;
  fs.rmSync(pushDir, { recursive: true, force: true });
});

describe('seen', () => {
  it("writes the caller's id for the caller's own conversation", async () => {
    const res = await request(app)
      .post('/api/tenant/notifications/seen')
      .set('x-test-user-id', 'user-ada')
      .send({ conversationId: 'conv-ada' });
    expect(res.status).toBe(204);
    expect(requests()).toEqual([
      expect.objectContaining({ conversationId: 'conv-ada', userId: 'user-ada' }),
    ]);
  });

  it("refuses another user's conversation as not found and writes nothing", async () => {
    const res = await request(app)
      .post('/api/tenant/notifications/seen')
      .set('x-test-user-id', 'user-bob')
      .send({ conversationId: 'conv-ada' });
    expect(res.status).toBe(404);
    expect(requests()).toEqual([]);
  });
});

describe('handled', () => {
  it('writes the user of the subscription the endpoint matches, whatever the body says', async () => {
    await request(app)
      .post('/api/tenant/notifications/handled')
      .send({ endpoint: adaPhone, tag: 'chat-1', userId: 'user-bob' });
    await request(app)
      .post('/api/tenant/notifications/handled')
      .send({ endpoint: bobPhone, tag: 'chat-2' });
    const [first, second] = requests();
    expect(first).toMatchObject({ tags: ['chat-1'], userId: 'user-ada', exceptEndpoint: adaPhone });
    expect(second).toMatchObject({ tags: ['chat-2'], userId: 'user-bob' });
  });

  it('an entry with no user writes none (the host reads it as the owner or the ledger)', async () => {
    await request(app)
      .post('/api/tenant/notifications/handled')
      .send({ endpoint: legacy, tag: 'chat-3' });
    expect(requests()[0]).not.toHaveProperty('userId');
  });
});
