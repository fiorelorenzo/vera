const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const { startSmtpServer } = require('../../../test/smtpServer');
const { createInvites } = require('../tenantInvites');
const {
  createMailer,
  sendModel,
  PER_ADDRESS,
  PER_ADDRESS_DAY,
  PER_SENDER_DAY,
  PER_HOUR,
} = require('../tenantMail');
const { createAccountMail, deviceModel, DEVICE_COOKIE } = require('../tenantAccountMail');

/** Built at run time: a literal that looks like a password is what the secrets scan exists to refuse. */
const word = (label) => `${label}-${'q'.repeat(10)}`;

const ACCESS = {
  owner: 'owner@example.test',
  member: { grants: [], voices: ['*'], connectors: ['*'] },
  roles: [
    { name: 'Administrators', admin: true, members: ['boss@example.test'], grants: [] },
    { name: 'Support', members: ['sam@example.test'], grants: [], voices: ['*'] },
  ],
};
const boss = { id: 'boss-id', email: 'boss@example.test' };
const PUBLIC = 'https://vera.example.test';
const ENV = { ...process.env };

/** The token of the one link in a message, which must lead to the installation's own address. */
const tokenIn = (message) => {
  const found = new RegExp(`${PUBLIC}/invite#([\\w-]+)`).exec(message.text);
  expect(found).not.toBeNull();
  return found[1];
};

describe('mail for accounts', () => {
  let mongo;
  let smtp;
  let Token;
  let User;
  let Session;
  let invites;
  let mailer;
  let mail;

  const settings = (over = {}) =>
    JSON.stringify({
      host: '127.0.0.1',
      port: smtp.port,
      security: 'none',
      from: 'vera@example.test',
      ...over,
    });

  const person = (email, over = {}) =>
    User.create({
      email,
      provider: 'local',
      name: email.split('@')[0],
      username: email.split('@')[0],
      password: bcrypt.hashSync(word('old'), 4),
      ...over,
    });

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    ({ Token, User, Session } = createModels(mongoose));
    smtp = await startSmtpServer();
    await sendModel().init();
    await deviceModel().init();
  });

  afterAll(async () => {
    process.env = ENV;
    await smtp.close();
    await mongoose.disconnect();
    await mongo.stop();
  });

  beforeEach(async () => {
    process.env = {
      ...ENV,
      TENANT_ACCESS: JSON.stringify(ACCESS),
      ALLOW_EMAIL_LOGIN: 'true',
      DOMAIN_CLIENT: `${PUBLIC}/`,
      APP_TITLE: 'Nimbus',
      TENANT_DEFAULT_LOCALE: 'en',
      TENANT_MAIL: settings(),
    };
    await Promise.all(
      [Token, User, Session, sendModel(), deviceModel()].map((model) => model.deleteMany({})),
    );
    smtp.messages.length = 0;
    smtp.reject.clear();
    invites = createInvites({
      Token,
      User,
      createUser: (data) => User.create(data),
      roleExists: async () => true,
      deleteAllUserSessions: ({ userId }) => Session.deleteMany({ user: userId }),
    });
    mailer = createMailer();
    mail = createAccountMail({ mailer: () => mailer, invites: () => invites });
  });

  it('gets an invited person in from the mail alone', async () => {
    const made = await invites.mint({ actor: boss, email: 'sam@example.test', kind: 'invite' });
    await expect(mail.link(made)).resolves.toMatchObject({ state: 'sent' });

    const [message] = smtp.messages;
    expect(message.to).toEqual(['sam@example.test']);
    expect(message.subject).toBe('You are invited to Nimbus');
    expect(message.html).toContain('Nimbus');
    expect(message.html).not.toMatch(/<img[^>]+src="(?!cid:)/);
    await expect(
      invites.redeem({ token: tokenIn(message), password: word('new'), name: 'Sam Rivers' }),
    ).resolves.toMatchObject({ ok: true, kind: 'invite' });
    expect(await User.countDocuments({ email: 'sam@example.test' })).toBe(1);
  });

  it('writes in the language the person last had their page in', async () => {
    await person('sam@example.test', { personalization: { language: 'it' } });
    const made = await invites.mint({ actor: boss, email: 'sam@example.test', kind: 'reset' });
    await mail.link(made);
    expect(smtp.messages[0].subject).toBe('Imposta una nuova password per Nimbus');
    expect(smtp.messages[0].text).toContain('Imposta la password:');
  });

  it('lets the owner who forgot the password back in, once, by a link to their mailbox', async () => {
    await person('owner@example.test', { emailVerified: false });
    await expect(mail.requestReset(' Owner@Example.test ', {})).resolves.toMatchObject({
      state: 'sent',
    });
    const token = tokenIn(smtp.messages[0]);
    await expect(invites.redeem({ token, password: word('new') })).resolves.toMatchObject({
      ok: true,
      kind: 'reset',
    });
    const owner = await User.findOne({ email: 'owner@example.test' }, '+password').lean();
    expect(bcrypt.compareSync(word('new'), owner.password)).toBe(true);
    expect(owner.emailVerified).toBe(true);
    await expect(invites.redeem({ token, password: word('third') })).resolves.toMatchObject({
      ok: false,
    });
  });

  it('sends and keeps nothing for an address with no password account', async () => {
    await person('sam@example.test', { provider: 'openid', password: undefined });
    await mail.requestReset('sam@example.test', {});
    await mail.requestReset('nobody@example.test', {});
    expect(smtp.messages).toEqual([]);
    expect(await sendModel().countDocuments({})).toBe(0);
    expect(await Token.countDocuments({})).toBe(0);
  });

  it('stops at the limit of an address and leaves the last link working', async () => {
    await person('sam@example.test');
    for (let i = 0; i < PER_ADDRESS.reset; i += 1) {
      await mail.requestReset('sam@example.test', {});
    }
    await expect(mail.requestReset('sam@example.test', {})).resolves.toEqual({ state: 'limited' });
    expect(smtp.messages).toHaveLength(PER_ADDRESS.reset);
    await expect(
      invites.redeem({ token: tokenIn(smtp.messages.at(-1)), password: word('new') }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('stops at the limit of the installation', async () => {
    await sendModel().insertMany(
      Array.from({ length: PER_HOUR }, (_, i) => ({
        to: `p${i}@example.test`,
        kind: 'invite',
        state: 'sent',
      })),
    );
    await expect(
      mailer.send({ to: 'sam@example.test', kind: 'test', language: 'en' }),
    ).resolves.toEqual({ state: 'limited' });
    expect(smtp.messages).toEqual([]);

    /* Who forgot the password still gets back in. */
    await person('sam@example.test');
    await expect(mail.requestReset('sam@example.test', {})).resolves.toEqual({ state: 'sent' });
  });

  it('mails one bare address and nothing a mail library would read as somebody else', async () => {
    for (const to of ['x<bob@example.test>', 'a@example.test,b@example.test', 'x:y@example.test']) {
      await expect(mailer.send({ to, kind: 'guest', language: 'en' })).resolves.toEqual({
        state: 'bounced',
        reason: 'recipient',
      });
    }
    expect(smtp.messages).toEqual([]);
    expect(await sendModel().countDocuments({})).toBe(0);
  });

  it('limits what one person can have mailed to guests, whatever the addresses', async () => {
    const ask = (i, by) =>
      mailer.send({ to: `g${i}@example.test`, kind: 'ended', language: 'en', by });
    await sendModel().insertMany(
      Array.from({ length: PER_SENDER_DAY }, (_, i) => ({
        to: `old${i}@example.test`,
        kind: 'guest',
        by: 'hana',
        state: 'sent',
      })),
    );
    await expect(ask(1, 'hana')).resolves.toEqual({ state: 'limited' });
    await expect(ask(2, 'hugo')).resolves.toEqual({ state: 'sent' });
  });

  it('counts new-device notices over the day, not the hour alone', async () => {
    await sendModel().insertMany(
      Array.from({ length: PER_ADDRESS_DAY.device }, () => ({
        to: 'sam@example.test',
        kind: 'device',
        state: 'sent',
        at: new Date(Date.now() - 2 * 60 * 60 * 1000),
      })),
    );
    await expect(
      mailer.send({ to: 'sam@example.test', kind: 'device', language: 'en' }),
    ).resolves.toEqual({ state: 'limited' });
  });

  it('keeps an administrator’s reset link when somebody presses "Forgot password?"', async () => {
    await person('sam@example.test');
    const made = await invites.mint({ actor: boss, email: 'sam@example.test', kind: 'reset' });
    await mail.requestReset('sam@example.test', {});
    await expect(
      invites.redeem({ token: made.token, password: word('new') }),
    ).resolves.toMatchObject({ ok: true });
    /* Used, the mailed one stops too, and no token issued before the change is good any more. */
    await expect(
      invites.redeem({ token: tokenIn(smtp.messages[0]), password: word('third') }),
    ).resolves.toMatchObject({ ok: false });
    const account = await User.findOne({ email: 'sam@example.test' }).lean();
    expect(account.credentialsChangedAt).toBeInstanceOf(Date);
  });

  it('keeps a refused address and a refusing server for the invitation to show', async () => {
    smtp.reject.add('gone@example.test');
    await expect(
      mailer.send({ to: 'gone@example.test', kind: 'invite', language: 'en', values: {} }),
    ).resolves.toEqual({ state: 'bounced', reason: 'recipient', code: 550 });

    const locked = await startSmtpServer({ user: 'vera', pass: word('smtp') });
    process.env.TENANT_MAIL = settings({ port: locked.port, user: 'vera' });
    process.env.TENANT_MAIL_PASSWORD_B64 = Buffer.from(word('wrong')).toString('base64');
    await expect(
      mailer.send({ to: 'sam@example.test', kind: 'invite', language: 'en' }),
    ).resolves.toMatchObject({ state: 'refused', reason: 'auth' });
    process.env.TENANT_MAIL_PASSWORD_B64 = Buffer.from(word('smtp')).toString('base64');
    await expect(
      mailer.send({ to: 'kit@example.test', kind: 'invite', language: 'en' }),
    ).resolves.toEqual({ state: 'sent' });
    await locked.close();
    await expect(
      mailer.send({ to: 'lee@example.test', kind: 'invite', language: 'en' }),
    ).resolves.toMatchObject({ state: 'unreachable' });

    const last = await mailer.lastSends([
      'gone@example.test',
      'sam@example.test',
      'lee@example.test',
    ]);
    expect(last['gone@example.test']).toMatchObject({ state: 'bounced', code: 550 });
    expect(last['sam@example.test']).toMatchObject({ state: 'refused', reason: 'auth' });
    expect(last['lee@example.test']).toMatchObject({ state: 'unreachable' });
  });

  it('sends nothing over a connection that STARTTLS did not secure', async () => {
    process.env.TENANT_MAIL = settings({ security: 'starttls' });
    await expect(
      mailer.send({ to: 'sam@example.test', kind: 'invite', language: 'en' }),
    ).resolves.toMatchObject({ state: 'refused', reason: 'tls' });
    expect(smtp.messages).toEqual([]);
  });

  it('confirms a new address from its mail, with no password', async () => {
    await person('sam@example.test', { emailVerified: false });
    await mail.verifyAddress('sam@example.test');
    await expect(invites.redeem({ token: tokenIn(smtp.messages[0]) })).resolves.toMatchObject({
      ok: true,
      kind: 'verify',
    });
    expect((await User.findOne({ email: 'sam@example.test' }).lean()).emailVerified).toBe(true);
  });

  it('tells a person of a device their account was not seen on before', async () => {
    const user = await person('sam@example.test');
    const signIn = async (cookie) => {
      const res = { cookie: jest.fn() };
      await mail.noticeSignIn(
        user,
        {
          cookies: cookie ? { [DEVICE_COOKIE]: cookie } : {},
          headers: {
            'user-agent':
              'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
          },
        },
        res,
      );
      return res.cookie.mock.calls[0][1];
    };
    const first = await signIn();
    expect(smtp.messages).toEqual([]);
    await signIn(first);
    expect(smtp.messages).toEqual([]);
    await signIn();
    expect(smtp.messages).toHaveLength(1);
    expect(smtp.messages[0].subject).toBe('New sign-in to Nimbus');
    expect(smtp.messages[0].text).toContain('Chrome on Linux');
    expect(smtp.messages[0].text).toContain(`${PUBLIC}/forgot-password`);
  });

  it('tells a person their data is gone without keeping their address', async () => {
    await mail.erased({ email: 'sam@example.test', language: 'it' });
    expect(smtp.messages[0].subject).toBe('I tuoi dati su Nimbus sono stati cancellati');
    expect(await sendModel().countDocuments({})).toBe(0);
  });

  it('is off without a server: nothing leaves and no device is noted', async () => {
    delete process.env.TENANT_MAIL;
    const made = await invites.mint({ actor: boss, email: 'sam@example.test', kind: 'invite' });
    await expect(mail.link(made)).resolves.toEqual({ state: 'off' });
    const res = { cookie: jest.fn() };
    await mail.noticeSignIn({ _id: 'x', email: 'sam@example.test' }, { headers: {} }, res);
    expect(res.cookie).not.toHaveBeenCalled();
    expect(smtp.messages).toEqual([]);
  });
});
