const express = require('express');
const request = require('supertest');

/** One conversation's messages, stored for one person: the query is what keeps them theirs. */
const mockStored = {
  owner: [
    {
      content: [
        {
          type: 'tool_call',
          tool_call: {
            id: 'toolu_1',
            name: 'list_mcp_double',
            output: JSON.stringify({ price: '1,000 €' }),
          },
        },
      ],
    },
  ],
};
let mockUser = 'owner';

jest.mock('~/models', () => ({
  getMessages: jest.fn(async ({ user }) => mockStored[user] ?? []),
  getFiles: jest.fn(async () => []),
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: mockUser };
    next();
  },
}));
jest.mock('~/server/services/tenantAccess', () => ({ canSee: () => true }));
jest.mock('~/server/services/publishedArtifacts', () => ({ readManifest: async () => null }));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  GenerationJobManager: { getJob: async () => undefined },
}));

const app = express();
app.use(express.json());
app.use('/api/surfaces', require('./surfaces'));

const resolve = () =>
  request(app)
    .post('/api/surfaces/resolve')
    .send({
      conversationId: 'convo-1',
      refs: [{ target: '/price', kind: 'call', id: 'toolu_1', path: '/price' }],
    });

describe('/api/surfaces', () => {
  beforeEach(() => {
    mockUser = 'owner';
  });

  it('gives the person the value of their own call', async () => {
    const response = await resolve();
    expect(response.body).toEqual({ values: { '/price': '1,000 €' } });
  });

  it("gives nothing for another person's call", async () => {
    mockUser = 'someone-else';
    const response = await resolve();
    expect(response.body).toEqual({ values: {} });
  });

  it('refuses a request that is not a list of references', async () => {
    const response = await request(app)
      .post('/api/surfaces/resolve')
      .send({ conversationId: 'convo-1', refs: [{ target: '/a', kind: 'url', id: 'x' }] });
    expect(response.status).toBe(400);
  });

  it('fetches no picture from an address the conversation does not hold', async () => {
    const response = await request(app)
      .get('/api/surfaces/image')
      .query({ conversationId: 'convo-1', url: 'https://example.com/typed.png' });
    expect(response.status).toBe(404);
  });
});
