const express = require('express');
const request = require('supertest');
const { SystemRoles } = require('librechat-data-provider');
const { GUEST_ROLE } = require('~/server/services/guestRole');
const { isGuestAllowed, createGuestGate } = require('../guestSession');

const GUEST = { id: 'g1', email: 'guest@example.test', role: 'GUEST' };
const MEMBER = { id: 'm1', email: 'member@example.test', role: 'USER' };

/** A head with a gate that reads the session from a fake bearer, and the routes of a real one: allowed, not listed, and brand new. */
function appFor(users) {
  const app = express();
  app.use(
    createGuestGate({
      authenticate: async (req) => {
        const token = req.headers.authorization.replace(/^Bearer\s+/i, '');
        if (token === 'boom') {
          throw new Error('database down');
        }
        return users[token] ?? null;
      },
    }),
  );
  app.get('/api/config', (_req, res) => res.json({ served: 'config' }));
  app.get('/api/share/:shareId', (_req, res) => res.json({ served: 'share' }));
  app.delete('/api/share/:shareId', (_req, res) => res.json({ served: 'unshare' }));
  app.get('/api/convos', (_req, res) => res.json({ served: 'convos' }));
  /* a route an upstream merge adds tomorrow, which nobody listed */
  app.post('/api/brand-new/thing', (_req, res) => res.json({ served: 'new' }));
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  return app;
}

describe('guest session allowlist', () => {
  it('names the role the head seeds', () => {
    expect(GUEST_ROLE).toBe(SystemRoles.GUEST);
  });

  it.each([
    ['GET', '/api/config'],
    ['GET', '/api/config/'],
    ['HEAD', '/api/config'],
    ['POST', '/api/auth/login'],
    ['POST', '/api/auth/passkey/login/options'],
    ['POST', '/api/auth/passkey/register/verify'],
    ['GET', '/api/auth/passkey'],
    ['PATCH', '/api/auth/passkey/pk1'],
    ['DELETE', '/api/auth/passkey/pk1'],
    ['POST', '/api/auth/logout'],
    ['POST', '/api/auth/refresh'],
    ['POST', '/api/auth/resetPassword'],
    ['POST', '/api/auth/requestPasswordReset'],
    ['GET', '/api/user'],
    ['DELETE', '/api/user/delete'],
    ['GET', '/api/roles/GUEST'],
    ['GET', '/api/share/abc123'],
    ['GET', '/api/share/abc123/config'],
    ['GET', '/api/share/abc123/files/f1'],
    ['GET', '/api/share/abc123/files/f1/preview'],
    ['GET', '/api/share/abc123/files/f1/download'],
    ['GET', '/api/artifacts/items'],
    ['GET', '/api/artifacts/items/a-slug/thumb'],
    ['GET', '/api/artifacts/items/a-slug/ticket'],
    ['GET', '/api/artifacts/view/ticket1/'],
    ['GET', '/api/artifacts/view/ticket1/css/site.css'],
    ['GET', '/api/artifacts/public/a-slug/token1/index.html'],
  ])('lets a guest through to %s %s', (method, path) => {
    expect(isGuestAllowed(method, path)).toBe(true);
  });

  it.each([
    // what a guest never reaches: other people's chats and records, every write, every admin and tenant route
    ['GET', '/api/convos'],
    ['GET', '/api/messages/abc'],
    ['POST', '/api/agents/chat/agents'],
    ['GET', '/api/memories'],
    ['GET', '/api/admin/users'],
    ['GET', '/api/tenant/settings/features'],
    ['GET', '/api/tenant/people'],
    ['GET', '/api/permissions/search-principals'],
    ['GET', '/api/files'],
    ['GET', '/api/keys'],
    ['GET', '/api/workspace/files'],
    ['GET', '/api/memory-browser/memories'],
    ['GET', '/metrics'],
    ['GET', '/health'],
    // the share routes a grant allows to make, change or end a link, and the ones a link's reader does not need
    ['GET', '/api/share'],
    ['GET', '/api/share/link/c1'],
    ['POST', '/api/share/c1'],
    ['PATCH', '/api/share/abc123'],
    ['DELETE', '/api/share/abc123'],
    ['POST', '/api/share/abc123/fork'],
    ['PUT', '/api/permissions/shared_link/abc123'],
    // an artifact's owner's side: sharing, answers, closing, the people picker
    ['GET', '/api/artifacts/items/a-slug/share'],
    ['POST', '/api/artifacts/items/a-slug/share'],
    ['POST', '/api/artifacts/items/a-slug/public'],
    ['POST', '/api/artifacts/items/a-slug/close'],
    ['POST', '/api/artifacts/items/a-slug/answers'],
    ['GET', '/api/artifacts/items/a-slug/people'],
    // the account's other writes, and another role's record
    ['PATCH', '/api/user/preferences'],
    ['POST', '/api/user/email/change'],
    ['GET', '/api/roles/ADMIN'],
    ['GET', '/api/roles/USER'],
    ['PUT', '/api/roles/GUEST/prompts'],
    ['POST', '/api/config'],
    // spellings Express would route anyway
    ['GET', '/API/CONFIG'],
    ['GET', '//api/config'],
    ['GET', '/api//config'],
    ['GET', '/api/config/extra'],
    ['GET', '/api/share/abc/../../admin/users'],
    ['GET', '/api/share/abc/files/f1/preview/extra'],
    ['GET', '/api/artifacts/items/a-slug/thumb/extra'],
    ['GET', '/api/artifacts/items/a-slug'],
    ['GET', '/api/auth'],
    ['POST', '/api/auth/register'],
    ['GET', '/api/auth/graph-token'],
    ['POST', '/api/auth/cloudfront/refresh'],
    ['POST', '/api/auth/2fa/enable'],
    ['POST', '/api/auth/2fa/verify-temp'],
    ['GET', '/api/auth/login'],
    ['POST', '/api/auth/anything-new'],
    ['PUT', '/api/auth/passkey/pk1'],
    ['GET', '/api/user/me'],
  ])('refuses a guest %s %s', (method, path) => {
    expect(isGuestAllowed(method, path)).toBe(false);
  });
});

describe('guest gate', () => {
  const users = { guest: GUEST, member: MEMBER };

  it('answers a guest 403 on a route nobody listed, and serves a member the same route', async () => {
    const app = appFor(users);
    const refused = await request(app)
      .post('/api/brand-new/thing')
      .set('Authorization', 'Bearer guest');
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('GUEST_FORBIDDEN');
    const served = await request(app)
      .post('/api/brand-new/thing')
      .set('Authorization', 'Bearer member');
    expect(served.status).toBe(200);
  });

  it('serves a guest what the list names and nothing else on the same path', async () => {
    const app = appFor(users);
    const guest = (method, path) => request(app)[method](path).set('Authorization', 'Bearer guest');
    expect((await guest('get', '/api/config')).body).toEqual({ served: 'config' });
    expect((await guest('get', '/api/share/abc')).body).toEqual({ served: 'share' });
    expect((await guest('delete', '/api/share/abc')).status).toBe(403);
    expect((await guest('get', '/api/convos')).status).toBe(403);
  });

  it('lets a request with no token, an unknown token or a member through untouched', async () => {
    const app = appFor(users);
    expect((await request(app).get('/api/convos')).status).toBe(200);
    expect(
      (await request(app).get('/api/convos').set('Authorization', 'Bearer nobody')).status,
    ).toBe(200);
    expect(
      (await request(app).get('/api/convos').set('Authorization', 'Bearer member')).status,
    ).toBe(200);
    expect((await request(app).get('/api/convos').set('Authorization', 'Basic abc')).status).toBe(
      200,
    );
  });

  it('fails closed when the session cannot be read', async () => {
    const app = appFor(users);
    const res = await request(app).get('/api/convos').set('Authorization', 'Bearer boom');
    expect(res.status).toBe(500);
  });
});
