const express = require('express');
const request = require('supertest');

const mockUpdateUser = jest.fn();
const mockFetchInitiative = jest.fn();
const mockPersonWants = jest.fn();
const mockSaveCheck = jest.fn();

jest.mock('~/models', () => ({
  updateUser: (...args) => mockUpdateUser(...args),
  getUserById: async () => ({ personalization: { timezone: 'Europe/Rome' } }),
  saveInitiativeCheck: (...args) => mockSaveCheck(...args),
}));
jest.mock('~/server/services/tenantChoices', () => ({
  fetchInitiative: (...args) => mockFetchInitiative(...args),
  fetchInitiativeSources: async () => [{ id: 'chat' }],
}));
jest.mock('~/server/services/initiative', () => ({
  personWants: (...args) => mockPersonWants(...args),
  initiativeOn: async (user) => (await mockFetchInitiative(user))?.on === true && mockPersonWants(),
}));
const mockSetState = jest.fn();
jest.mock('~/server/services/matters', () => ({
  answerMatter: (...args) => mockSetState(...args),
}));
jest.mock('~/server/services/initiative/feed', () => ({
  feedFor: async () => ({ line: null, rows: [], checked: [] }),
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: async () => ({}) }));
jest.mock('~/server/services/initiative/asked', () => ({ askedRefs: async () => [] }));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'me', email: 'me@example.com' };
    next();
  },
}));

process.env.BROWSER_GATE_KEY = 'gate';
const router = require('../tenantInitiative');

const app = express();
app.use('/api/tenant/initiative', router);

beforeEach(() => {
  jest.clearAllMocks();
  mockFetchInitiative.mockResolvedValue({ on: true, everyMinutes: 60 });
  mockPersonWants.mockResolvedValue(true);
});

describe('the initiative switch of the signed-in person', () => {
  it('answers whether the installation has it on and what they chose, asked of their own record', async () => {
    mockPersonWants.mockResolvedValue(false);
    const res = await request(app).get('/api/tenant/initiative');
    expect(res.body).toEqual({ available: true, enabled: false, push: true });
    expect(mockPersonWants).toHaveBeenCalledWith('me');
    mockFetchInitiative.mockResolvedValue(null);
    expect((await request(app).get('/api/tenant/initiative')).body.available).toBe(false);
  });

  it('stores the choice on their record alone, whatever else the body says', async () => {
    const res = await request(app)
      .put('/api/tenant/initiative')
      .send({ enabled: false, userId: 'someone-else' });
    expect(res.body).toEqual({ enabled: false });
    expect(mockUpdateUser).toHaveBeenCalledWith('me', { 'personalization.initiative': false });
  });

  it('stores the switch of the push alone, one switch at a time', async () => {
    const res = await request(app).put('/api/tenant/initiative').send({ push: false });
    expect(res.body).toEqual({ push: false });
    expect(mockUpdateUser).toHaveBeenCalledWith('me', { 'personalization.initiativePush': false });
    await request(app)
      .put('/api/tenant/initiative')
      .send({ push: true, enabled: true })
      .expect(400);
  });

  it('refuses anything but true or false', async () => {
    const res = await request(app).put('/api/tenant/initiative').send({ enabled: 'no' });
    expect(res.status).toBe(400);
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });
});

describe("the new chat's list", () => {
  it('is noted as read when the person reads it', async () => {
    await request(app).get('/api/tenant/initiative/matters').expect(200);
    expect(mockSaveCheck).toHaveBeenCalledWith('me', { listedAt: expect.any(Date) });
  });
});

describe('what the person says of a matter', () => {
  const ID = 'a'.repeat(64);
  const say = (action, id = ID) =>
    request(app).post(`/api/tenant/initiative/matters/${id}`).send({ action });

  beforeEach(() => mockSetState.mockResolvedValue(true));

  it('is recorded on their own matter: done, not interested, or put off to the next morning', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-03-02T14:30:00Z'));
    await say('done').expect(200);
    await say('not_interested').expect(200);
    await say('put_off').expect(200);
    expect(mockSetState.mock.calls.map(([user, , state]) => [user, state])).toEqual([
      ['me', 'used'],
      ['me', 'refused'],
      ['me', 'put_off'],
    ]);
    expect(mockSetState.mock.calls[2][3]).toEqual({ returnAt: new Date('2026-03-03T05:00:00Z') });
    jest.restoreAllMocks();
  });

  it('refuses another action or a malformed id, and says when there is no such matter', async () => {
    await say('delete').expect(400);
    await say('done', 'nope').expect(400);
    expect(mockSetState).not.toHaveBeenCalled();
    mockSetState.mockResolvedValue(false);
    await say('done').expect(404);
  });
});
