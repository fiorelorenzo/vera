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
jest.mock('~/server/services/tenantAccess', () => ({
  canSee: () => true,
  canReachConnector: (_user, server) => server !== 'gws-theirs',
  isGoogleServer: (server) => server.startsWith('gws'),
}));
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

  describe('a Drive file’s thumbnail', () => {
    const { approvalOf, invokeTool } = require('~/server/services/tenantMcpCall');
    const png = Buffer.alloc(64);
    png.writeUInt32BE(0x89504e47, 0);
    png.write('IHDR', 12, 'latin1');
    png.writeUInt32BE(8, 16);
    png.writeUInt32BE(8, 20);
    const said = (text, isError) => ({ content: [{ type: 'text', text }], isError });
    /** What the person's Google server answers, by file: only the owner's account can open any of them. */
    const files = {
      mine: `Thumbnail: ${png.toString('base64')}`,
      plain: 'No thumbnail',
      page: `Thumbnail: ${Buffer.from('<html><body></body></html>').toString('base64')}`,
      huge: `Thumbnail: ${Buffer.concat([png, Buffer.alloc(6 * 1024 * 1024)]).toString('base64')}`,
    };
    let denied;

    beforeEach(() => {
      denied = new Set();
      approvalOf.mockImplementation(() => async (tool) => {
        if (denied.has(tool)) {
          return 'deny';
        }
        return tool === 'get_drive_file_permissions' ? 'allow' : 'ask';
      });
      invokeTool.mockReset();
      invokeTool.mockImplementation(async ({ req, tool, args }) => {
        const text = req.user.id === 'owner' ? files[args.file_id] : undefined;
        if (text == null) {
          return said('API error: <HttpError 404 ... File not found>', true);
        }
        if (tool === 'get_drive_file_permissions') {
          return said('File: Plan\nType: application/pdf\nSize: 10 bytes');
        }
        return said(text);
      });
    });

    const thumbnail = (file, account = 'gws-work') =>
      request(app).get('/api/surfaces/drive/thumbnail').query({ file, account });

    it('is offered with the drawn card and served from the head under the person’s session', async () => {
      const drawn = await request(app)
        .post('/api/surfaces/resolve')
        .send({
          conversationId: 'convo-1',
          refs: [{ target: '/file', kind: 'drive', id: 'mine', account: 'gws-work' }],
        });
      expect(drawn.body.values['/file']).toMatchObject({ name: 'Plan', thumbnail: true });
      expect(invokeTool).toHaveBeenCalledTimes(1);

      const response = await thumbnail('mine');
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('image/png');
      expect(response.headers['cache-control']).toBe('private, max-age=60');
      expect(response.headers.vary).toContain('Authorization');
      expect(Buffer.from(response.body)).toEqual(png);
    });

    it('is not found for a file without one, one the person cannot open and an answer that is not a small picture', async () => {
      for (const file of ['plain', 'page', 'huge', 'unknown']) {
        const response = await thumbnail(file);
        expect([file, response.status]).toEqual([file, 404]);
        expect(response.body).toEqual({ code: 'NOT_FOUND' });
      }
      mockUser = 'someone-else';
      expect((await thumbnail('mine')).status).toBe(404);
    });

    it('asks nothing for a forged id, a connector that is not theirs or not Google’s, or a refused tool', async () => {
      for (const [file, account] of [
        ["mine' or '1'='1", 'gws-work'],
        ['../mine', 'gws-work'],
        [['mine', 'mine'], 'gws-work'],
        ['mine', 'gws-theirs'],
        ['mine', 'linear'],
        [undefined, 'gws-work'],
      ]) {
        expect((await thumbnail(file, account)).status).toBe(404);
      }
      denied.add('get_drive_file_thumbnail');
      expect((await thumbnail('mine')).status).toBe(404);
      expect(invokeTool).not.toHaveBeenCalled();
    });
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
