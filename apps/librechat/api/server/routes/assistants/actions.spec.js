const express = require('express');
const request = require('supertest');

const mockOpenAI = {
  beta: { assistants: { retrieve: jest.fn(), update: jest.fn() } },
};

jest.mock('~/server/controllers/assistants/helpers', () => ({
  getOpenAIClient: jest.fn(async () => ({ openai: mockOpenAI })),
}));
jest.mock('~/server/services/ActionService', () => ({
  legacyDomainEncode: jest.fn(() => 'legacy'),
  encryptMetadata: jest.fn(async (metadata) => metadata),
  decryptMetadata: jest.fn(async (metadata) => metadata),
  domainParser: jest.fn(async () => 'example'),
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: jest.fn(async () => false),
}));
jest.mock('~/models', () => ({
  getAssistant: jest.fn(),
  getActions: jest.fn(async () => []),
  updateAction: jest.fn(async (_query, data) => data),
  updateAssistantDoc: jest.fn(async (_query, data) => data),
  deleteAction: jest.fn(async () => ({})),
}));

const db = require('~/models');
const router = require('./actions');

const OWNER = 'owner-account';
const ASSISTANT = 'asst_private';

/** The assistant is `OWNER`'s: its record and its author say so. */
const ownedByOwner = () => {
  db.getAssistant.mockImplementation(async ({ user }) =>
    user === undefined || user === OWNER
      ? { user: OWNER, actions: ['example.com_action_one'] }
      : null,
  );
  mockOpenAI.beta.assistants.retrieve.mockResolvedValue({
    metadata: { author: OWNER },
    tools: [],
  });
  mockOpenAI.beta.assistants.update.mockResolvedValue({ id: ASSISTANT });
};

const appFor = (userId) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: userId, role: 'USER' };
    req.config = { endpoints: { assistants: { privateAssistants: true } } };
    next();
  });
  app.use('/', router);
  return app;
};

const add = (userId) =>
  request(appFor(userId))
    .post(`/${ASSISTANT}`)
    .send({
      endpoint: 'assistants',
      functions: [{ type: 'function', function: { name: 'go' } }],
      metadata: { domain: 'example.com' },
    });

const remove = (userId) =>
  request(appFor(userId)).delete(`/${ASSISTANT}/one/model?endpoint=assistants`);

describe('the actions of a private assistant', () => {
  beforeEach(ownedByOwner);

  it('are not added by somebody who only knows the assistant id', async () => {
    const res = await add('another-account');

    expect(res.status).not.toBe(200);
    expect(mockOpenAI.beta.assistants.update).not.toHaveBeenCalled();
    expect(db.updateAction).not.toHaveBeenCalled();
    expect(db.updateAssistantDoc).not.toHaveBeenCalled();
  });

  it('are not removed by somebody who only knows the assistant id', async () => {
    const res = await remove('another-account');

    expect(res.status).not.toBe(200);
    expect(mockOpenAI.beta.assistants.update).not.toHaveBeenCalled();
    expect(db.deleteAction).not.toHaveBeenCalled();
    expect(db.updateAssistantDoc).not.toHaveBeenCalled();
  });

  it('are still added and removed by its author', async () => {
    expect((await add(OWNER)).status).toBe(200);
    expect((await remove(OWNER)).status).toBe(200);
    expect(db.deleteAction).toHaveBeenCalledWith({
      actionId: 'one',
      assistantId: ASSISTANT,
    });
  });
});
