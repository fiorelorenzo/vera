const express = require('express');
const request = require('supertest');

const mockProjects = [];
const mockShared = new Set();

jest.mock('mongoose', () => ({}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn() },
  isSharedChatProject: async (_mongoose, id) => mockShared.has(id),
}));
jest.mock('~/server/services/tenantIdentity', () => ({
  identityHeaders: (user, { machine }) => ({ 'x-vera-identity': `${user.id}/${machine}` }),
}));
jest.mock('~/server/services/projectPages', () => ({
  projectsService: () => ({ url: 'http://projects.test', token: 't' }),
}));
jest.mock('~/server/services/machines', () => ({ hiddenSection: () => null }));
jest.mock('~/models', () => ({
  listChatProjects: async (userId) => ({
    projects: mockProjects.filter((p) => p.user === userId),
  }),
  getChatProject: async (userId, id) =>
    mockProjects.find((p) => p._id === id && p.user === userId) ?? null,
  createChatProject: async (userId, { name, instructions }) => {
    const _id = String(mockProjects.length + 1).padStart(24, '0');
    const project = { _id, user: userId, name, instructions };
    mockProjects.push(project);
    return project;
  },
}));

const { createMachineProjects } = require('../machinesRemoteProjects');

const authenticate = async (req) => ({
  user: { id: 'ada' },
  machine: { id: 'desk', receives: { connectors: req.get('x-off') !== '1' } },
});
const app = express().use('/projects', createMachineProjects(authenticate));

let sent;
beforeEach(() => {
  mockProjects.length = 0;
  mockShared.clear();
  sent = [];
  global.fetch = jest.fn(async (url, init) => {
    sent.push({ url, ...init });
    return new Response(JSON.stringify(init.method === 'PUT' ? { commit: 'c' } : { pages: [] }));
  });
});

it('makes the project, touches none of an existing one, and writes as the machine', async () => {
  const first = await request(app)
    .post('/projects')
    .send({ name: 'Acme', instructions: 'Be brief.' })
    .expect(200);
  expect(first.body.instructions).toBe('set');
  const again = await request(app)
    .post('/projects')
    .send({ name: 'Acme', instructions: 'Something else.' })
    .expect(200);
  expect(again.body).toMatchObject({ id: first.body.id, instructions: 'kept' });
  expect(mockProjects).toHaveLength(1);
  expect(mockProjects[0].instructions).toBe('Be brief.');

  await request(app)
    .put(`/projects/${first.body.id}/file?path=notes/a.md`)
    .set('content-type', 'application/octet-stream')
    .send(Buffer.from('# A\n'))
    .expect(200);
  const put = sent[sent.length - 1];
  expect(put.url).toBe(`http://projects.test/v1/projects/${first.body.id}/file?path=notes%2Fa.md`);
  expect(put.headers['x-vera-identity']).toBe('ada/desk');
  expect(String(put.body)).toBe('# A\n');
});

it('refuses a shared project, and a machine that receives no connectors', async () => {
  const { body } = await request(app).post('/projects').send({ name: 'Team' }).expect(200);
  mockShared.add(body.id);
  const refused = await request(app).post('/projects').send({ name: 'Team' }).expect(409);
  expect(refused.body.code).toBe('PROJECT_SHARED');
  await request(app).put(`/projects/${body.id}/file?path=a.md`).send('x').expect(409);
  const off = await request(app).post('/projects').set('x-off', '1').send({ name: 'Team' });
  expect(off.status).toBe(403);
});

it('reads nothing of a body before it knows the machine', async () => {
  const refused = await request(app)
    .put(`/projects/${'0'.repeat(24)}/file?path=a.md`)
    .set('x-off', '1')
    .send(Buffer.alloc(21 * 1024 * 1024));
  expect(refused.status).toBe(403);
});
