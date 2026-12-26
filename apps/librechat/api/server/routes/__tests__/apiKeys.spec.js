/**
 * The agent API's key routes: making and reading a key needs the permission, listing and deleting one's own does not, so a key
 * made before the permission was taken away can always be found and closed (docs/develop/outside-doors.md, "Who is in").
 */
const express = require('express');
const request = require('supertest');

const mockList = jest.fn();
const mockDelete = jest.fn();

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'uAda', role: 'USER' };
    next();
  },
}));
/** The rules of program keys have specs of their own (`programKeys.spec.js`). */
jest.mock('~/server/services/outside/programKeys', () => ({
  requireEnd: (_req, _res, next) => next(),
  creating: (create) => create,
  listing: (list) => list,
}));
jest.mock('~/server/services/tenantAccess', () => ({ can: (user) => user.role === 'ADMIN' }));
jest.mock('~/models', () => ({
  getAgentApiKeyById: jest.fn(),
  createAgentApiKey: jest.fn(),
  deleteAgentApiKey: (...args) => mockDelete(...args),
  listAgentApiKeys: (...args) => mockList(...args),
  getRoleByName: jest.fn(async () => ({ permissions: { REMOTE_AGENTS: { USE: false } } })),
}));

const app = express();
app.use(express.json());
app.use('/api/api-keys', require('../apiKeys'));

it('lists and deletes the person’s own keys without the permission, and makes none', async () => {
  mockList.mockResolvedValue([{ id: 'k1', name: 'Script' }]);
  mockDelete.mockResolvedValue(true);
  const listed = await request(app).get('/api/api-keys');
  expect(listed.body.keys).toEqual([{ id: 'k1', name: 'Script' }]);
  expect(mockList).toHaveBeenCalledWith('uAda');
  expect((await request(app).delete('/api/api-keys/k1')).status).toBe(204);
  expect(mockDelete).toHaveBeenCalledWith('k1', 'uAda');
  expect((await request(app).post('/api/api-keys').send({ name: 'new' })).status).toBe(403);
});
