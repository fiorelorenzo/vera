const express = require('express');
const request = require('supertest');

const mockUpdateUser = jest.fn();
const mockFetchInitiative = jest.fn();
const mockPersonWants = jest.fn();

jest.mock('~/models', () => ({ updateUser: (...args) => mockUpdateUser(...args) }));
jest.mock('~/server/services/tenantChoices', () => ({
  fetchInitiative: (...args) => mockFetchInitiative(...args),
}));
jest.mock('~/server/services/initiative', () => ({
  personWants: (...args) => mockPersonWants(...args),
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'me', email: 'me@example.com' };
    next();
  },
}));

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
    expect(res.body).toEqual({ available: true, enabled: false });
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

  it('refuses anything but true or false', async () => {
    const res = await request(app).put('/api/tenant/initiative').send({ enabled: 'no' });
    expect(res.status).toBe(400);
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });
});
