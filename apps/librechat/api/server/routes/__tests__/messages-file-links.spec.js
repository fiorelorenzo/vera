const mongoose = require('mongoose');
const express = require('express');
const request = require('supertest');
const { v4: uuidv4 } = require('uuid');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockDb = { methods: null };

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  countTokens: jest.fn().mockResolvedValue(10),
  applyForcedRetention: jest.fn().mockResolvedValue(undefined),
  createContentFilter: jest.fn(() => (_req, _res, next) => next()),
  createPrivateTextView: jest.fn(() => (_req, _res, next) => next()),
  isSubagentThreadWriteBlocked: jest.fn().mockResolvedValue(false),
  GenerationJobManager: { getJob: jest.fn().mockResolvedValue(null) },
  /** What the head's S3 client does with a stored link: a new signature on the same object. */
  refreshS3Url: jest.fn(async (file) => `${file.filepath.split('?')[0]}?X-Amz-Date=fresh`),
}));

jest.mock('~/models', () => {
  const methods = new Proxy(
    {},
    {
      get:
        (_target, key) =>
        (...args) =>
          mockDb.methods[key](...args),
    },
  );
  return methods;
});

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({}),
}));

jest.mock('~/server/services/Endpoints/agents/subagentThreadStore', () => ({}));

jest.mock('~/server/middleware', () => {
  const validation = jest.requireActual('~/server/middleware/messageValidation');
  return {
    ...validation,
    requireJwtAuth: (_req, _res, next) => next(),
    configMiddleware: (req, _res, next) => {
      req.config = {};
      next();
    },
  };
});

const { refreshS3Url } = require('@librechat/api');

const OWNER = 'a'.repeat(24);
const STORED = `https://files.example.test/images/${OWNER}/pic.png?X-Amz-Date=stale`;
const FRESH = `https://files.example.test/images/${OWNER}/pic.png?X-Amz-Date=fresh`;

describe('a message read gives the files in the bucket a fresh link', () => {
  let mongoServer;
  let app;
  let conversationId;
  let savedAccess;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    const { createModels, createMethods } = jest.requireActual('@librechat/data-schemas');
    createModels(mongoose);
    mockDb.methods = createMethods(mongoose);
    await mongoose.connect(mongoServer.getUri());

    const messagesRouter = require('../messages');
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = {
        id: OWNER,
        ...(req.headers['x-access-ended'] ? { accessEndedAt: new Date() } : {}),
      };
      next();
    });
    app.use('/api/messages', messagesRouter);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    savedAccess = process.env.TENANT_ACCESS;
    process.env.TENANT_ACCESS = JSON.stringify({ owner: 'owner@example.com', roles: [] });
    await mongoose.models.Message.deleteMany({});
    await mongoose.models.Conversation.deleteMany({});
    conversationId = uuidv4();
    await mockDb.methods.saveConvo(
      { userId: OWNER },
      { conversationId, endpoint: 'agents', title: 'A chat with a picture' },
    );
    await mockDb.methods.saveMessage(
      { userId: OWNER },
      {
        messageId: 'asked',
        conversationId,
        parentMessageId: '00000000-0000-0000-0000-000000000000',
        isCreatedByUser: true,
        sender: 'User',
        text: 'draw it',
        user: OWNER,
        files: [
          {
            file_id: 'f1',
            source: 's3',
            filepath: STORED,
            type: 'image/png',
            storageKey: `images/${OWNER}/pic.png`,
          },
        ],
      },
      { context: 'spec' },
    );
    await mockDb.methods.saveMessage(
      { userId: OWNER },
      {
        messageId: 'answered',
        conversationId,
        parentMessageId: 'asked',
        isCreatedByUser: false,
        sender: 'Assistant',
        text: 'here',
        user: OWNER,
        attachments: [
          {
            file_id: 'f2',
            source: 's3',
            filepath: STORED,
            type: 'image/png',
            storageKey: `images/${OWNER}/pic.png`,
          },
        ],
      },
      { context: 'spec' },
    );
  });

  afterEach(() => {
    if (savedAccess === undefined) {
      delete process.env.TENANT_ACCESS;
    } else {
      process.env.TENANT_ACCESS = savedAccess;
    }
  });

  it('on the conversation read', async () => {
    const res = await request(app).get(`/api/messages/${conversationId}`);
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.map((m) => [m.messageId, m]));
    expect(byId.asked.files[0].filepath).toBe(FRESH);
    expect(byId.answered.attachments[0].filepath).toBe(FRESH);
  });

  it('on the cursor read', async () => {
    const res = await request(app).get('/api/messages').query({ conversationId });
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.messages.map((m) => [m.messageId, m]));
    expect(byId.answered.attachments[0].filepath).toBe(FRESH);
  });

  it('on the read of one message', async () => {
    const res = await request(app).get(`/api/messages/${conversationId}/answered`);
    expect(res.status).toBe(200);
    const [message] = Array.isArray(res.body) ? res.body : [res.body];
    expect(message.attachments[0].filepath).toBe(FRESH);
  });

  it('but not for a person whose access ended', async () => {
    refreshS3Url.mockClear();
    const res = await request(app)
      .get(`/api/messages/${conversationId}`)
      .set('x-access-ended', '1');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.map((m) => [m.messageId, m]));
    expect(byId.answered.attachments[0].filepath).toBe(STORED);
    expect(byId.asked.files[0].filepath).toBe(STORED);
    expect(refreshS3Url).not.toHaveBeenCalled();
  });

  it('and keeps the stored link as it was', async () => {
    await request(app).get(`/api/messages/${conversationId}`);
    const [stored] = await mockDb.methods.getMessages({ messageId: 'answered', user: OWNER });
    expect(stored.attachments[0].filepath).toBe(STORED);
  });
});
