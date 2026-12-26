const express = require('express');
const request = require('supertest');

let mockUser;
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (mockUser == null) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = mockUser;
    return next();
  },
}));
jest.mock('~/server/middleware/limiters/tenantInviteLimiter', () => (_req, _res, next) => next());
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const { createRouter } = require('../tenantGuests');

const ADMIN = { id: 'u-admin', email: 'pat@example.com' };
const ID = 'a'.repeat(24);
const when = new Date('2027-01-10T00:00:00.000Z');

describe('the guests routes an administrator uses, and History being told', () => {
  let guests;
  let tell;
  let ended;
  let app;

  beforeEach(() => {
    mockUser = ADMIN;
    guests = {
      list: jest.fn(),
      listAll: jest.fn(async () => ({ ok: true, guests: [], limits: { days: 30 } })),
      extend: jest.fn(async () => ({
        ok: true,
        guest: { email: 'gwen@outside.test', expiresAt: when },
      })),
      end: jest.fn(async () => ({
        ok: true,
        failures: [],
        email: 'gwen@outside.test',
        by: 'administrator',
      })),
      invite: jest.fn(async () => ({
        ok: true,
        existing: false,
        token: 't'.repeat(40),
        linkExpiresAt: when,
        guest: { email: 'gwen@outside.test', days: 3, scope: ['chats'], expiresAt: when },
      })),
    };
    tell = jest.fn(async () => undefined);
    process.env.TENANT_ACCESS = '{"owner":"owner@example.com"}';
    ended = jest.fn(async () => undefined);
    app = express();
    app.use(
      '/api/tenant/guests',
      createRouter({ guests: () => guests, tell, accountMail: () => ({ ended }) }),
    );
  });
  afterEach(() => {
    delete process.env.TENANT_ACCESS;
  });

  it('mails a guest that their access ended only for the press that ended it', async () => {
    const answer = { ok: true, failures: [], email: 'gwen@outside.test', by: 'administrator' };
    guests.end
      .mockResolvedValueOnce({ ...answer, first: true })
      .mockResolvedValueOnce({ ...answer, first: false });
    await request(app).delete(`/api/tenant/guests/${ID}`);
    await request(app).delete(`/api/tenant/guests/${ID}`);
    expect(ended.mock.calls).toEqual([['gwen@outside.test', ADMIN.id]]);
  });

  it('lists every guest for the caller the service accepts, and passes its refusal on', async () => {
    const listed = await request(app).get('/api/tenant/guests/all');
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({ guests: [], limits: { days: 30 } });
    expect(guests.listAll).toHaveBeenCalledWith({ actor: ADMIN });
    guests.listAll.mockResolvedValueOnce({ ok: false, status: 403, code: 'forbidden' });
    const refused = await request(app).get('/api/tenant/guests/all');
    expect([refused.status, refused.body.code]).toEqual([403, 'forbidden']);
    mockUser = null;
    expect((await request(app).get('/api/tenant/guests/all')).status).toBe(401);
  });

  it('extends a guest by the days asked, and tells History who did what, to which address and until when', async () => {
    const done = await request(app).post(`/api/tenant/guests/${ID}/extend`).send({ days: 7 });
    expect(done.status).toBe(200);
    expect(guests.extend).toHaveBeenCalledWith({ actor: ADMIN, userId: ID, days: 7 });
    expect(tell).toHaveBeenCalledWith(ADMIN, {
      action: 'extend',
      email: 'gwen@outside.test',
      days: 7,
      expiresAt: when,
    });
  });

  it('tells History nothing of an extension that was refused, and says how many days remain', async () => {
    guests.extend.mockResolvedValueOnce({
      ok: false,
      status: 400,
      code: 'beyond_cap',
      maxDays: 90,
      remaining: 3,
    });
    const refused = await request(app).post(`/api/tenant/guests/${ID}/extend`).send({ days: 9 });
    expect([refused.status, refused.body]).toEqual([
      400,
      { code: 'beyond_cap', message: 'beyond_cap', maxDays: 90, remaining: 3 },
    ]);
    expect(tell).not.toHaveBeenCalled();
    expect(
      (await request(app).post('/api/tenant/guests/not-an-id/extend').send({ days: 1 })).status,
    ).toBe(404);
  });

  it('ends a guest and tells History who ended it, and tells nothing when the guest was not found', async () => {
    expect((await request(app).delete(`/api/tenant/guests/${ID}`)).status).toBe(200);
    expect(tell).toHaveBeenCalledWith(ADMIN, {
      action: 'end',
      email: 'gwen@outside.test',
      by: 'administrator',
    });
    tell.mockClear();
    guests.end.mockResolvedValueOnce({ ok: false, status: 404, code: 'not_found' });
    expect((await request(app).delete(`/api/tenant/guests/${ID}`)).status).toBe(404);
    expect(tell).not.toHaveBeenCalled();
  });

  it('tells History of a new invitation, not of asking again for a guest already invited, and never sends the link', async () => {
    const made = await request(app).post('/api/tenant/guests').send({ email: 'gwen@outside.test' });
    expect(made.status).toBe(201);
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell).toHaveBeenCalledWith(ADMIN, {
      action: 'invite',
      email: 'gwen@outside.test',
      days: 3,
      scope: ['chats'],
      expiresAt: when,
    });
    expect(JSON.stringify(tell.mock.calls)).not.toContain('invite#');
    tell.mockClear();
    guests.invite.mockResolvedValueOnce({
      ok: true,
      existing: true,
      token: null,
      linkExpiresAt: null,
      guest: { email: 'gwen@outside.test', days: 3, scope: ['chats'], expiresAt: when },
    });
    expect(
      (await request(app).post('/api/tenant/guests').send({ email: 'gwen@outside.test' })).status,
    ).toBe(200);
    expect(tell).not.toHaveBeenCalled();
  });
});
