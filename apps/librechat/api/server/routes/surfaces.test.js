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
            output: JSON.stringify({ price: '1,000 €', photo: 'https://images.example.com/a.png' }),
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
  getUserById: jest.fn(async (id) => ({
    personalization: { pictureSites: id === 'owner' ? ['kept.example.org'] : [] },
  })),
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: mockUser };
    next();
  },
}));
jest.mock('~/server/services/tenantAccess', () => ({ canSee: () => true }));
jest.mock('~/server/services/tenantMcpCall', () => ({
  approvalOf: jest.fn(),
  invokeTool: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/publishedArtifacts', () => ({ readManifest: async () => null }));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  GenerationJobManager: { getJob: async () => undefined },
  fetchSurfaceImage: (...args) => mockFetch(...args),
}));
const mockFetch = jest.fn(async () => ({ type: 'image/png', data: Buffer.from('png') }));
jest.mock('~/config', () => ({
  getMCPServersRegistry: () => ({
    getServerConfig: async () => ({ source: 'yaml', imageHosts: ['images.example.com'] }),
  }),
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

  const picture = (query) =>
    request(app)
      .get('/api/surfaces/image')
      .query({ conversationId: 'convo-1', url: 'https://images.example.com/a.png', ...query });

  it("fetches by itself only a picture bound to a listed connector's result", async () => {
    mockFetch.mockClear();
    expect((await picture({ call: 'toolu_1' })).status).toBe(200);
    for (const query of [
      {},
      { call: 'toolu_of_someone_else' },
      { call: 'toolu_1', url: 'https://images.example.com/typed.png?d=secret' },
    ]) {
      const refused = await picture(query);
      expect(refused.status).toBe(409);
      expect(refused.body).toEqual({ code: 'ASK_FIRST' });
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('asks first when a listed host redirects off the list, and follows once pressed', async () => {
    const { UnlistedRedirectError } = require('@librechat/api');
    mockFetch.mockImplementationOnce(async (_url, { mayFollow }) => {
      expect(mayFollow('https://images.example.com/b.png')).toBe(true);
      expect(mayFollow('https://collector.example.net/b.png')).toBe(false);
      throw new UnlistedRedirectError('off the list');
    });
    const refused = await picture({ call: 'toolu_1' });
    expect(refused.status).toBe(409);
    expect((await picture({ call: 'toolu_1', asked: '1' })).status).toBe(200);
    expect(mockFetch).toHaveBeenLastCalledWith('https://images.example.com/a.png', {});
  });

  it('fetches a picture of a site the person keeps without a press, and follows no redirect off it', async () => {
    mockFetch.mockImplementationOnce(async (_url, { mayFollow }) => {
      expect(mayFollow('https://kept.example.org/b.png')).toBe(true);
      expect(mayFollow('https://elsewhere.example.org/b.png')).toBe(false);
      return { type: 'image/png', data: Buffer.from('png') };
    });
    const url = 'https://kept.example.org/a.png';
    expect((await picture({ url })).status).toBe(200);
    mockUser = 'someone-else';
    expect((await picture({ url })).status).toBe(409);
  });

  it('fetches another address once the person pressed for it', async () => {
    const response = await picture({ url: 'https://elsewhere.example.org/b.png', asked: '1' });
    expect(response.status).toBe(200);
  });
});
