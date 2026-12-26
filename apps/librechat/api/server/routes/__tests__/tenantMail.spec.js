const express = require('express');
const request = require('supertest');

let mockUser;
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    req.user = mockUser;
    return next();
  },
}));
jest.mock('~/server/middleware/limiters/tenantInviteLimiter', () => (_req, _res, next) => next());
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const { createRouter } = require('../tenantMail');
const { createMailReset } = require('../../middleware/tenantMailReset');
const { checkDns } = require('../../services/tenantMailDns');

const ENV = { ...process.env };
const word = (label) => `${label}-${'q'.repeat(10)}`;
const SAVED = { host: 'smtp.example.test', port: 587, security: 'starttls' };

function build() {
  const send = jest.fn(async () => ({ state: 'sent' }));
  const app = express();
  app.use(
    '/api/tenant/mail',
    createRouter({ mailer: () => ({ send }), limiter: (_req, _res, next) => next() }),
  );
  return { app, send };
}

beforeEach(() => {
  mockUser = { id: 'o', email: 'owner@example.test' };
  process.env = {
    ...ENV,
    TENANT_ACCESS: JSON.stringify({
      owner: 'owner@example.test',
      member: { grants: [] },
      roles: [{ name: 'Admins', admin: true, members: ['boss@example.test'] }],
    }),
    DOMAIN_CLIENT: 'https://vera.example.test',
    ALLOW_EMAIL_LOGIN: 'true',
    TENANT_MAIL: JSON.stringify({ ...SAVED, from: 'vera@example.test', user: 'vera' }),
    TENANT_MAIL_PASSWORD_B64: Buffer.from(word('saved')).toString('base64'),
  };
});
afterAll(() => {
  process.env = ENV;
});

describe('POST /api/tenant/mail/test', () => {
  const draft = { ...SAVED, from: 'vera@example.test', user: 'vera' };

  it('sends to the owner over the draft, with the saved password only for the saved server', async () => {
    const { app, send } = build();
    const sent = await request(app).post('/api/tenant/mail/test').send(draft);
    expect(sent.body).toMatchObject({ state: 'sent', to: 'owner@example.test' });
    expect(send.mock.calls[0][0]).toMatchObject({
      to: 'owner@example.test',
      draft: { password: word('saved') },
    });

    const elsewhere = await request(app)
      .post('/api/tenant/mail/test')
      .send({ ...draft, host: 'smtp.attacker.test' });
    expect(elsewhere.status).toBe(400);
    expect(elsewhere.body.code).toBe('no_password');
    expect(send).toHaveBeenCalledTimes(1);

    await request(app)
      .post('/api/tenant/mail/test')
      .send({ ...draft, host: 'smtp.other.test', password: word('typed') });
    expect(send.mock.calls[1][0].draft).toMatchObject({ password: word('typed') });
  });

  it('is the owner’s alone, and refuses a password without TLS', async () => {
    const { app, send } = build();
    mockUser = { id: 'b', email: 'boss@example.test' };
    expect((await request(app).post('/api/tenant/mail/test').send(draft)).status).toBe(403);
    mockUser = { id: 'o', email: 'owner@example.test' };
    const bare = await request(app)
      .post('/api/tenant/mail/test')
      .send({ ...draft, security: 'none', password: word('typed') });
    expect(bare.body.code).toBe('bad_security');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('"Forgot password?" by mail', () => {
  const app = (accountMail) => {
    const server = express();
    server.use(express.json());
    server.post('/reset', createMailReset({ accountMail: () => accountMail }), (_req, res) =>
      res.status(403).send('upstream'),
    );
    return server;
  };

  it('answers every address the same, without waiting for what it does with it', async () => {
    const accountMail = { requestReset: jest.fn(() => new Promise(() => {})) };
    const known = await request(app(accountMail)).post('/reset').send({ email: 'a@example.test' });
    const unknown = await request(app(accountMail))
      .post('/reset')
      .send({ email: 'z@example.test' });
    expect(known.status).toBe(200);
    expect(unknown.body).toEqual(known.body);
    expect(accountMail.requestReset).toHaveBeenCalledTimes(2);
  });

  it('leaves the request to upstream where there is no mail or no password', async () => {
    const accountMail = { requestReset: jest.fn() };
    delete process.env.TENANT_MAIL;
    expect((await request(app(accountMail)).post('/reset').send({})).text).toBe('upstream');
    process.env.TENANT_MAIL = JSON.stringify({ ...SAVED, from: 'vera@example.test' });
    process.env.ALLOW_EMAIL_LOGIN = 'false';
    expect((await request(app(accountMail)).post('/reset').send({})).text).toBe('upstream');
    expect(accountMail.requestReset).not.toHaveBeenCalled();
  });
});

describe('the records of the sender’s domain', () => {
  const resolver = (zones) => ({
    resolveTxt: async (name) => {
      if (zones[name]) return zones[name].map((record) => [record]);
      throw Object.assign(new Error(name), { code: 'ENOTFOUND' });
    },
  });
  const states = async (zones, mail) =>
    Object.fromEntries(
      (await checkDns(mail, { resolver: resolver(zones) })).records.map((r) => [r.id, r.state]),
    );

  it('reads SPF, DKIM under the selector and a DMARC policy inherited from the parent', async () => {
    await expect(
      states(
        {
          'mail.example.test': ['v=spf1 include:_spf.example.test ~all', 'unrelated'],
          's1._domainkey.mail.example.test': ['v=DKIM1; k=rsa; p=MIGfMA0'],
          '_dmarc.example.test': ['v=DMARC1; p=reject'],
        },
        { from: 'vera@mail.example.test', dkimSelector: 's1' },
      ),
    ).resolves.toEqual({ spf: 'ok', dkim: 'ok', dmarc: 'ok' });
  });

  it('says what is missing, doubled or open to anyone', async () => {
    await expect(
      states({ 'example.test': ['v=spf1 -all', 'v=spf1 ~all'] }, { from: 'vera@example.test' }),
    ).resolves.toEqual({ spf: 'several', dkim: 'no_selector', dmarc: 'missing' });
    await expect(
      states({ 'example.test': ['v=spf1 +all'] }, { from: 'vera@example.test', dkimSelector: 'k' }),
    ).resolves.toEqual({ spf: 'weak', dkim: 'missing', dmarc: 'missing' });
  });
});
