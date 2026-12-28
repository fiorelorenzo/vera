const express = require('express');
const request = require('supertest');

let mockSignedIn = true;
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = { id: 'user-1', email: 'ada@example.com', role: 'USER' };
    return next();
  },
}));
let mockSession = null;
jest.mock('~/server/middleware/optionalJwtAuth', () => (req, _res, next) => {
  if (mockSession) {
    req.user = mockSession;
  }
  return next();
});
jest.mock('~/server/middleware/limiters/tenantInviteLimiter', () => (_req, _res, next) => next());
jest.mock('@librechat/data-schemas', () => ({
  installationWork: (_reason, work) => work(),
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const { createRouter } = require('../tenantInvites');

const ENV = { ...process.env };
const TOKEN = `tok-${'z'.repeat(40)}`;

function build(overrides = {}) {
  const service = {
    mint: jest.fn(async () => ({
      ok: true,
      token: TOKEN,
      kind: 'invite',
      email: 'sam@example.com',
      role: 'Support',
      expiresAt: 'later',
    })),
    inspect: jest.fn(async () => ({
      ok: true,
      kind: 'invite',
      email: 'sam@example.com',
      role: 'Support',
      passwords: true,
      expiresAt: 'later',
    })),
    redeem: jest.fn(async () => ({
      ok: true,
      kind: 'invite',
      email: 'sam@example.com',
      userId: 'u2',
    })),
    list: jest.fn(async () => ({ ok: true, pending: [], accounts: [] })),
    revoke: jest.fn(async () => ({ ok: true })),
    ...overrides.service,
  };
  const signIn = overrides.signIn ?? jest.fn(async () => 'jwt');
  const app = express();
  app.use(
    '/api/tenant/invites',
    createRouter({ invites: () => service, signIn, limiter: (_req, _res, next) => next() }),
  );
  return { app, service, signIn };
}

describe('/api/tenant/invites', () => {
  beforeEach(() => {
    mockSignedIn = true;
    process.env = {
      ...ENV,
      TENANT_ACCESS: JSON.stringify({ owner: 'o@example.com', roles: [], member: {} }),
      DOMAIN_CLIENT: 'https://vera.example.test/',
    };
  });
  afterAll(() => {
    process.env = ENV;
  });

  it('is not there without the tenant layer', async () => {
    delete process.env.TENANT_ACCESS;
    const { app } = build();
    expect(
      (await request(app).post('/api/tenant/invites/inspect').send({ token: TOKEN })).status,
    ).toBe(404);
    expect((await request(app).post('/api/tenant/invites').send({})).status).toBe(404);
  });

  it('makes a link for the signed-in person only, puts the token in the fragment, and takes the person from the session, never the body', async () => {
    const { app, service } = build();
    mockSignedIn = false;
    expect(
      (
        await request(app)
          .post('/api/tenant/invites')
          .send({ email: 'sam@example.com', kind: 'invite' })
      ).status,
    ).toBe(401);
    expect((await request(app).get('/api/tenant/invites')).status).toBe(401);
    expect(
      (await request(app).delete('/api/tenant/invites?email=a%40b.co&kind=invite')).status,
    ).toBe(401);
    expect(service.mint).not.toHaveBeenCalled();

    mockSignedIn = true;
    const res = await request(app)
      .post('/api/tenant/invites')
      .send({
        email: 'sam@example.com',
        kind: 'invite',
        actor: { email: 'o@example.com' },
        role: 'ADMIN',
      });
    expect(res.status).toBe(201);
    expect(res.body.link).toBe(`https://vera.example.test/invite#${TOKEN}`);
    expect(JSON.stringify({ ...res.body, link: '' })).not.toContain(TOKEN);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(service.mint).toHaveBeenCalledWith({
      actor: expect.objectContaining({ email: 'ada@example.com' }),
      email: 'sam@example.com',
      kind: 'invite',
    });
  });

  it('passes a refusal on with its status', async () => {
    const { app } = build({
      service: { mint: jest.fn(async () => ({ ok: false, status: 403, code: 'beyond' })) },
    });
    const res = await request(app)
      .post('/api/tenant/invites')
      .send({ email: 'sam@example.com', kind: 'invite' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('beyond');
  });

  it('shows and uses a link with no session; an invite signs the person in and a reset does not', async () => {
    mockSignedIn = false;
    const { app, service, signIn } = build();
    const seen = await request(app).post('/api/tenant/invites/inspect').send({ token: TOKEN });
    expect(seen.status).toBe(200);
    expect(seen.body).toMatchObject({ kind: 'invite', email: 'sam@example.com', role: 'Support' });

    const used = await request(app)
      .post('/api/tenant/invites/redeem')
      .send({ token: TOKEN, password: 'a-password', name: 'Sam' });
    expect(used.body).toEqual({ kind: 'invite', email: 'sam@example.com', signedIn: true });
    expect(signIn).toHaveBeenCalledWith('u2', expect.anything(), expect.anything());

    service.redeem.mockResolvedValueOnce({
      ok: true,
      kind: 'reset',
      email: 'sam@example.com',
      userId: 'u2',
    });
    const again = await request(app)
      .post('/api/tenant/invites/redeem')
      .send({ token: TOKEN, password: 'a-password' });
    expect(again.body).toEqual({ kind: 'reset', email: 'sam@example.com', signedIn: false });
    expect(signIn).toHaveBeenCalledTimes(1);
  });

  it('shows nobody the link of a person account, and takes who is signed in from the session', async () => {
    const { app, service, signIn } = build({
      service: {
        mint: jest.fn(async () => ({
          ok: true,
          token: TOKEN,
          kind: 'invite',
          email: 'sam@example.com',
          role: 'Support',
          expiresAt: 'later',
          mailOnly: true,
        })),
        redeem: jest.fn(async () => ({ ok: true, kind: 'join', email: 'sam@example.com' })),
      },
    });
    const made = await request(app)
      .post('/api/tenant/invites')
      .send({ email: 'sam@example.com', kind: 'invite' });
    expect(made.status).toBe(201);
    expect(JSON.stringify(made.body)).not.toContain(TOKEN);

    mockSession = { id: 'user-9' };
    const used = await request(app)
      .post('/api/tenant/invites/redeem')
      .send({ token: TOKEN, signedInAs: 'someone-else' });
    mockSession = null;
    expect(used.body).toMatchObject({ kind: 'join', signedIn: false });
    expect(service.redeem).toHaveBeenCalledWith(expect.objectContaining({ signedInAs: 'user-9' }));
    expect(signIn).not.toHaveBeenCalled();
  });

  it('a link that does not work is one 404 whatever the reason, and the account that was made survives a sign-in that failed', async () => {
    const { app, service } = build({
      signIn: jest.fn(async () => {
        throw new Error('no session store');
      }),
    });
    service.inspect.mockResolvedValueOnce({ ok: false, status: 404, code: 'invalid_link' });
    const gone = await request(app).post('/api/tenant/invites/inspect').send({ token: 'nope' });
    expect(gone.status).toBe(404);
    expect(gone.body.code).toBe('invalid_link');

    const used = await request(app)
      .post('/api/tenant/invites/redeem')
      .send({ token: TOKEN, password: 'a-password' });
    expect(used.status).toBe(200);
    expect(used.body.signedIn).toBe(false);
  });
});
