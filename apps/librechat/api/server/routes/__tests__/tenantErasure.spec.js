/** Who may ask for a person to be erased (`routes/tenantErasure.js`): the person themselves and an administrator, never for the owner. */
const express = require('express');
const request = require('supertest');

let mockUser;
const mockRequest = jest.fn();
const mockRun = jest.fn();
const mockFactor = jest.fn();
const mockFindOne = jest.fn();
const mockCancel = jest.fn();
let mockServices;

jest.mock('@librechat/data-schemas', () => ({
  installationWork: (_reason, work) => work(),
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('@librechat/api', () => ({ clearSessionHintCookie: jest.fn() }));
jest.mock('~/server/services/tenantErasure', () => ({
  targetsFromEnv: () => ({ services: mockServices, stores: { head: [] } }),
  defaultErasures: () => ({
    request: (...args) => mockRequest(...args),
    run: (...args) => mockRun(...args),
    get: async () => null,
    list: async () => [],
    retry: async () => null,
    cancel: (...args) => mockCancel(...args),
  }),
}));
jest.mock('~/server/controllers/UserController', () => ({
  checkDeletionFactor: (...args) => mockFactor(...args),
}));
jest.mock('~/db/models', () => ({
  User: { findOne: (query) => ({ lean: async () => mockFindOne(query) }) },
}));

const { selfErase, selfStatus, members } = require('../tenantErasure');

const OWNER = { id: 'f'.repeat(24), email: 'owner@example.com', role: 'ADMIN' };
const ADA = { id: 'a'.repeat(24), email: 'ada@example.com', role: 'USER' };
const ADMIN = { id: 'b'.repeat(24), email: 'admin@example.com', role: 'ADMIN' };
const upstream = jest.fn((_req, res) => res.json({ upstream: true }));

const app = express();
app.use((req, _res, next) => {
  req.user = mockUser;
  next();
});
app.get('/delete', selfStatus);
app.delete('/delete', express.json(), selfErase, upstream);
app.use('/people', members);

beforeAll(() => {
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: OWNER.email,
    roles: [
      { name: 'admins', members: [ADMIN.email], grants: ['users.manage'] },
      { name: 'staff', members: [ADA.email], grants: [] },
    ],
  });
});

afterAll(() => {
  delete process.env.TENANT_ACCESS;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockServices = { settings: 'http://127.0.0.1:1/erase' };
  mockFactor.mockResolvedValue({ ok: true });
  mockRequest.mockResolvedValue({ ok: true, ref: 'r1' });
  mockRun.mockResolvedValue({ ref: 'r1', state: 'done', stores: [] });
  mockFindOne.mockReturnValue({ _id: ADA.id, email: ADA.email, role: 'USER' });
});

describe('a person’s own deletion', () => {
  it('is refused, and says why, where nothing could finish it', async () => {
    mockServices = {};
    mockUser = ADA;
    expect((await request(app).get('/delete')).body).toEqual({
      erases: true,
      allowed: false,
      reason: 'needs_settings',
    });
    const res = await request(app).delete('/delete').send({ confirm: ADA.email });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('needs_settings');
    expect(mockRequest).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('never erases the owner', async () => {
    mockUser = OWNER;
    const res = await request(app).delete('/delete').send({ confirm: OWNER.email });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('owner');
    expect(mockRequest).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
    expect((await request(app).get('/delete')).body).toMatchObject({ allowed: false });
  });

  it('never erases the account the host signs in with', async () => {
    mockUser = { id: 'c'.repeat(24), email: 'sync@example.com', role: 'ADMIN' };
    const res = await request(app).delete('/delete').send({ confirm: 'sync@example.com' });
    expect(res.body.code).toBe('sync_account');
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('asks for the address typed and the second factor', async () => {
    mockUser = ADA;
    expect((await request(app).delete('/delete').send({})).body.code).toBe('confirm');
    mockFactor.mockResolvedValue({ ok: false, status: 400, message: 'token needed' });
    expect((await request(app).delete('/delete').send({ confirm: ADA.email })).status).toBe(400);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('starts the job for exactly the signed-in account', async () => {
    mockUser = ADA;
    const res = await request(app)
      .delete('/delete')
      .send({ confirm: 'Ada@example.com', userId: OWNER.id });
    expect(res.status).toBe(200);
    expect(res.body.erasure.state).toBe('done');
    expect(mockRequest).toHaveBeenCalledWith({ userId: ADA.id, email: ADA.email, by: 'self' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('leaves a guest to upstream', async () => {
    mockUser = { id: 'd'.repeat(24), email: 'guest@example.org', role: 'GUEST' };
    await request(app).delete('/delete').send({});
    expect(upstream).toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();
  });
});

describe('an administrator erasing a member', () => {
  const erase = (body) => request(app).post('/people/erase').send(body);

  it('takes users.manage', async () => {
    mockUser = ADA;
    expect((await erase({ email: ADMIN.email, confirm: ADMIN.email })).status).toBe(403);
    expect((await request(app).get('/people/erasures')).status).toBe(403);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['the owner', OWNER.email, OWNER.email, 403, 'owner'],
    ['themselves', ADMIN.email, ADMIN.email, 403, 'self'],
    ['an address typed differently', ADA.email, 'nada@example.com', 400, 'confirm'],
    ['no address', '', '', 403, 'owner'],
  ])('refuses %s', async (_what, email, confirm, status, code) => {
    mockUser = ADMIN;
    const res = await erase({ email, confirm });
    expect(res.status).toBe(status);
    expect(res.body.code).toBe(code);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('refuses an address with no account', async () => {
    mockUser = ADMIN;
    mockFindOne.mockReturnValue(null);
    expect((await erase({ email: ADA.email, confirm: ADA.email })).body.code).toBe('no_account');
  });

  it('starts the job for the member’s account, as asked by the administrator', async () => {
    mockUser = ADMIN;
    const res = await erase({ email: ADA.email, confirm: ADA.email });
    expect(res.status).toBe(200);
    expect(mockRequest).toHaveBeenCalledWith({
      userId: ADA.id,
      email: ADA.email,
      by: 'member',
      requestedBy: ADMIN.id,
    });
  });
});

describe('cancelling an erasure', () => {
  it('takes users.manage and answers the job’s refusal as it is', async () => {
    mockCancel.mockResolvedValue({ ok: false, status: 409, code: 'too_late' });
    mockUser = ADA;
    expect((await request(app).post('/people/erasures/r1/cancel')).status).toBe(403);
    expect(mockCancel).not.toHaveBeenCalled();

    mockUser = ADMIN;
    const res = await request(app).post('/people/erasures/r1/cancel');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('too_late');
    expect(mockCancel).toHaveBeenCalledWith('r1', ADMIN.id, expect.any(Function));
  });
});
