/**
 * Who is given their export (`routes/tenantExport.js`): the fresh proof a download takes, and the address it answers.
 */
const express = require('express');
const request = require('supertest');

let mockAccount;
let mockSession;
let mockFactor;
const mockExports = {
  view: jest.fn(async () => ({ state: 'ready' })),
  request: jest.fn(),
  run: jest.fn(),
  ticket: jest.fn(async () => 'one-time'),
  open: jest.fn(async () => null),
};

jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
jest.mock('@librechat/api', () => ({
  comparePassword: jest.fn(async (user, password) => password === 'right'),
  compareSecret: jest.fn(),
  shouldUseSecureCookie: () => false,
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'a'.repeat(24) };
    next();
  },
  passkeyStepUpLimiter: (_req, _res, next) => next(),
}));
jest.mock('~/server/services/tenantAccess', () => ({ tenantActive: () => true }));
jest.mock('~/server/services/guestRole', () => ({ isGuest: () => false }));
jest.mock('~/server/services/tenantExport', () => ({
  TICKET_MS: 300000,
  defaultExports: () => mockExports,
  targetsFromEnv: () => ({}),
}));
jest.mock('~/models', () => ({
  getUserById: async () => mockAccount,
  findSession: async () => mockSession,
}));
jest.mock('~/server/controllers/UserController', () => ({
  checkDeletionFactor: async () => mockFactor,
}));

const app = express();
app.use(express.json());
app.use('/api/user/export', require('../tenantExport'));

const ask = (body, cookie) => {
  const sent = request(app).post('/api/user/export/ticket');
  return (cookie ? sent.set('Cookie', cookie) : sent).send(body);
};
const signedIn = (minutesAgo) => ({
  _id: { getTimestamp: () => new Date(Date.now() - minutesAgo * 60_000) },
});

beforeEach(() => {
  mockAccount = { password: 'hash' };
  mockSession = null;
  mockFactor = { ok: true };
  mockExports.ticket.mockClear();
});

describe('a download takes a fresh proof', () => {
  it('asks the password of an account that has one, and its second factor when it has one', async () => {
    expect((await ask({})).body).toEqual({ code: 'password' });
    expect((await ask({ password: 'wrong' })).status).toBe(403);
    mockFactor = { ok: false, status: 400 };
    expect((await ask({ password: 'right' })).body).toEqual({ code: 'second_factor' });
    expect(mockExports.ticket).not.toHaveBeenCalled();
    mockFactor = { ok: true };
    const given = await ask({ password: 'right' });
    /** Nothing secret in the address: the key is a cookie of this browser alone. */
    expect(given.body).toEqual({ url: '/api/user/export/file' });
    expect(given.headers['set-cookie'][0]).toMatch(
      /^vera_export=one-time;.*Path=\/api\/user\/export;.*HttpOnly.*SameSite=Strict/,
    );
  });

  it('asks an account without a password to have signed in just now', async () => {
    mockAccount = {};
    expect((await ask({ password: 'right' })).body).toEqual({ code: 'sign_in_again' });
    mockSession = signedIn(30);
    expect((await ask({}, 'refreshToken=x')).body).toEqual({ code: 'sign_in_again' });
    mockSession = signedIn(2);
    expect((await ask({}, 'refreshToken=x')).status).toBe(200);
  });

  it('opens the archive with the cookie’s key and nothing of the address', async () => {
    const fetched = await request(app)
      .get('/api/user/export/file')
      .set('Cookie', 'vera_export=kept');
    expect(fetched.status).toBe(404);
    expect(mockExports.open).toHaveBeenLastCalledWith('kept');
    await request(app).get('/api/user/export/file?ticket=leaked');
    expect(mockExports.open).toHaveBeenLastCalledWith(undefined);
  });
});
