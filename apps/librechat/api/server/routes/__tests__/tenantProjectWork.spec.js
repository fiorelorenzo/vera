const express = require('express');
const request = require('supertest');

const mockProjects = new Map();
const mockReads = jest.fn();

jest.mock('@librechat/api', () => ({
  MAX_TRACKER_LINKS: 10,
  trackerKind: (url) => (url === 'https://mcp.linear.app/mcp' ? 'linear' : null),
  listLinearProjects: async () => [
    { id: 'p1', name: 'Rollout' },
    { id: 'p2', name: 'Second' },
  ],
  findJiraProject: jest.fn(),
  readTrackerWork: (...args) => mockReads(...args),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn() },
  getTenantId: () => undefined,
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: req.get('x-user'), role: 'USER' };
    next();
  },
  configMiddleware: (_req, _res, next) => next(),
}));
jest.mock('~/server/services/projectPages', () => ({ projectsService: () => ({}) }));
jest.mock('~/server/services/tenantAccess', () => ({
  canReachConnector: (user, server) => user.id === 'ada' || server !== 'linear-acme',
}));
jest.mock('~/server/services/tenantMcpCall', () => ({
  approvalOf: () => async () => 'allow',
  connect: jest.fn(),
  invokeTool: jest.fn(),
}));
jest.mock('~/server/services/MCP', () => ({
  getMCPSetupData: async () => ({
    mcpConfig: {
      'linear-acme': { url: 'https://mcp.linear.app/mcp' },
      crm: { url: 'https://crm.example.com/mcp' },
    },
  }),
}));
jest.mock('~/config', () => ({
  getMCPManager: () => ({
    getServerToolFunctions: async () => ({ 'ListIssues_mcp_linear-acme': {} }),
  }),
}));
jest.mock('~/models', () => ({
  getChatProject: async (userId, id) => {
    const project = mockProjects.get(id);
    if (project?.user === userId) return project;
    return project?.readers?.includes(userId)
      ? { ...project, trackerLinks: undefined, access: 'viewer' }
      : null;
  },
  getChatProjectTrackerLinks: async (_userId, id) => mockProjects.get(id)?.trackerLinks ?? [],
  updateChatProject: async (_userId, id, update) => Object.assign(mockProjects.get(id), update),
}));

const mockGithub = jest.fn();
jest.mock('~/server/services/tenantGithubCalls', () => ({
  githubAvailable: () => true,
  githubCall: (user, method, path) => mockGithub(user, method, path),
}));

const router = require('../tenantProjectWork');

const ID = 'a'.repeat(24);
const app = express().use('/api/tenant/project-work', router);
const as = (user, method, path = '') =>
  request(app)[method](`/api/tenant/project-work/${ID}${path}`).set('x-user', user);

beforeEach(() => {
  mockProjects.clear();
  mockProjects.set(ID, { user: 'ada' });
  mockReads.mockReset().mockResolvedValue({ items: [{ key: 'ACME-1' }], more: false });
  mockGithub.mockReset().mockResolvedValue({ status: 200, body: { app: null } });
});

it('links GitHub issues under the name GitHub gives them, and reads them with each person’s own sign-in', async () => {
  mockGithub.mockImplementation(async (user, _method, path) => {
    if (path === '/v1/github') return { status: 200, body: { app: { signIn: true } } };
    if (path.startsWith('/v1/github/tracker')) {
      return { status: 200, body: { id: 'r10', name: 'acme/app', url: 'https://github.com/acme' } };
    }
    return user.id === 'ada'
      ? { status: 200, body: { state: 'ok', items: [{ key: '#7' }], more: false } }
      : { status: 200, body: { state: 'needs_sign_in' } };
  });
  const without = await as('ada', 'get').expect(200);
  expect(without.body.connectors.map((c) => c.server)).not.toContain('github');
  mockProjects.get(ID).repositories = [{ id: 'link-one' }];
  await as('ada', 'post', '/links').send({ server: 'github', id: 'r10' }).expect(200);
  const mine = await as('ada', 'get').expect(200);
  expect(mine.body.links).toEqual([
    expect.objectContaining({ kind: 'github', name: 'acme/app', state: 'ok' }),
  ]);
  expect(mine.body.connectors.map((c) => c.server)).toContain('github');
  mockProjects.get(ID).readers = ['grace'];
  const theirs = await as('grace', 'get').expect(200);
  expect(theirs.body.links).toEqual([{ server: 'github', kind: 'github', state: 'needs_sign_in' }]);
});

it('links a tracker project under the name the tracker gives it, and reads its work on every request', async () => {
  await as('ada', 'post', '/links').send({ server: 'linear-acme', id: 'p1' }).expect(200);
  const first = await as('ada', 'get').expect(200);
  expect(first.body.links).toEqual([
    expect.objectContaining({ name: 'Rollout', state: 'ok', items: [{ key: 'ACME-1' }] }),
  ]);
  expect(first.body.connectors.map((c) => c.server)).toEqual(['linear-acme']);
  mockReads.mockResolvedValue({ items: [], more: false });
  const next = await as('ada', 'get').expect(200);
  expect(next.body.links[0].items).toEqual([]);
});

it('reads nothing for a person who does not reach the connector', async () => {
  mockProjects.set(ID, {
    user: 'grace',
    trackerLinks: [{ server: 'linear-acme', kind: 'linear', id: 'p1', name: 'Rollout' }],
  });
  const answer = await as('grace', 'get').expect(200);
  expect(answer.body.links[0].state).toBe('no_access');
  expect(mockReads).not.toHaveBeenCalled();
  await as('grace', 'post', '/links').send({ server: 'linear-acme', id: 'p1' }).expect(404);
});

it('keeps both of two links made at once', async () => {
  await Promise.all(
    ['p1', 'p2'].map((id) => as('ada', 'post', '/links').send({ server: 'linear-acme', id })),
  );
  const answer = await as('ada', 'get').expect(200);
  expect(answer.body.links.map((link) => link.id).sort()).toEqual(['p1', 'p2']);
});

it("answers another person's project as one that does not exist", async () => {
  expect((await as('grace', 'get')).status).toBe(404);
  expect((await as('grace', 'delete', '/links?server=linear-acme&id=p1')).status).toBe(404);
});

it('says a connector that needs a sign-in, and unlinks', async () => {
  await as('ada', 'post', '/links').send({ server: 'linear-acme', id: 'p1' }).expect(200);
  mockReads.mockRejectedValue(Object.assign(new Error('sign in'), { state: 'needs_sign_in' }));
  const answer = await as('ada', 'get').expect(200);
  expect(answer.body.links[0].state).toBe('needs_sign_in');
  await as('ada', 'delete', '/links?server=linear-acme&id=p1').expect(200);
  expect((await as('ada', 'get')).body.links).toEqual([]);
});

it('tells a member the name of a linked tracker project only when their own connector answers', async () => {
  mockProjects.set(ID, {
    user: 'grace',
    readers: ['ada', 'eve'],
    trackerLinks: [{ server: 'linear-acme', kind: 'linear', id: 'p1', name: 'Rollout' }],
  });
  expect((await as('ada', 'get')).body.links[0]).toMatchObject({ name: 'Rollout', state: 'ok' });
  expect((await as('eve', 'get')).body.links[0]).toEqual({
    server: 'linear-acme',
    kind: 'linear',
    state: 'no_access',
  });
});
