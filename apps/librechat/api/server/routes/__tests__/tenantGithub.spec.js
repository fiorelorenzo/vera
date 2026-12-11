const http = require('http');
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
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../tenantGithub');

const app = express();
app.set('trust proxy', 1);
app.use('/api/tenant/github', router);

const KEY = 'settings-key-0001';
const IDENTITY_KEY = 'i'.repeat(40);
const originalEnv = { ...process.env };
/** Built at run time: a literal state or binding in a spec reads as a secret to the repo's scanner. */
const STATE = `st-${'s'.repeat(30)}`;
const BINDING = `bd-${'b'.repeat(30)}`;
const OTHER_BINDING = `bd-${'o'.repeat(30)}`;
const APP_COOKIE = 'assistant_gh_app';
const USER_COOKIE = 'assistant_gh_user';

/** The host's Settings service, stood in for: records what it was asked and answers as the test says, per path. */
function startUpstream() {
  const seen = [];
  const answers = new Map();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      const answer = answers.get(req.url) ?? { status: 200, body: { ok: true } };
      res.writeHead(answer.status, { 'content-type': 'application/json', 'x-leak': 'y' });
      res.end(JSON.stringify(answer.body));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, seen, answers, url: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

const appStartAnswer = {
  action: `https://github.com/settings/apps/new?state=${STATE}`,
  manifest: { name: 'Assistant', url: 'https://assistant.example.test' },
  state: STATE,
  binding: BINDING,
  expiresInSec: 600,
};
const userStartAnswer = {
  url: `https://github.com/login/oauth/authorize?client_id=Iv1.abc&state=${STATE}`,
  state: STATE,
  binding: BINDING,
  expiresInSec: 600,
};
const bad = {
  status: 400,
  body: { ok: false, code: 'bad_state', message: 'This sign-in link has expired. Start again.' },
};

const cookiesOf = (res) => [].concat(res.headers['set-cookie'] ?? []);
const cookieNamed = (res, name) => cookiesOf(res).find((c) => c.startsWith(`${name}=`));

let upstream;
beforeEach(async () => {
  mockSignedIn = true;
  upstream = await startUpstream();
  process.env = {
    ...originalEnv,
    TENANT_SETTINGS_URL: upstream.url,
    TENANT_SETTINGS_API_KEY: KEY,
    ASSISTANT_IDENTITY_KEY: IDENTITY_KEY,
  };
});
afterEach(async () => {
  await new Promise((resolve) => upstream.server.close(resolve));
});
afterAll(() => {
  process.env = originalEnv;
});

describe('/api/tenant/github', () => {
  it('is not there without the Settings service configured', async () => {
    delete process.env.TENANT_SETTINGS_URL;
    await request(app).post('/api/tenant/github/app/start').send({}).expect(404);
    await request(app).get('/api/tenant/github/installed').expect(404);
    expect(upstream.seen).toHaveLength(0);
  });

  describe('starting the app (an administrator, as the signed-in person)', () => {
    it('needs a session', async () => {
      mockSignedIn = false;
      await request(app).post('/api/tenant/github/app/start').send({}).expect(401);
      await request(app).post('/api/tenant/github/user/start').send({}).expect(401);
      expect(upstream.seen).toHaveLength(0);
    });

    it('asks the service as the person, passes only the organisation and the name, and answers the form to post and nothing else', async () => {
      upstream.answers.set('/v1/github/app/start', { status: 200, body: appStartAnswer });
      const res = await request(app)
        .post('/api/tenant/github/app/start')
        .send({ org: 'acme', name: 'Acme Assistant', binding: 'x', state: 'y', extra: 1 })
        .expect(200);
      expect(res.body).toEqual({
        action: appStartAnswer.action,
        manifest: appStartAnswer.manifest,
      });
      const [call] = upstream.seen;
      expect(call.method).toBe('POST');
      expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(call.headers['x-assistant-identity']).toMatch(/^v1\./);
      expect(JSON.parse(call.body)).toEqual({ org: 'acme', name: 'Acme Assistant' });
    });

    it('keeps the binding in an HttpOnly, SameSite=Lax cookie of this path and never in the body', async () => {
      upstream.answers.set('/v1/github/app/start', { status: 200, body: appStartAnswer });
      const res = await request(app).post('/api/tenant/github/app/start').send({}).expect(200);
      const cookie = cookieNamed(res, APP_COOKIE);
      expect(cookie).toContain(`${APP_COOKIE}=${BINDING}`);
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Lax');
      expect(cookie).toContain('Path=/api/tenant/github');
      expect(cookie).toContain('Max-Age=600');
      expect(cookie).not.toContain('Secure');
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(BINDING);
      expect(res.body).not.toHaveProperty('binding');
      expect(res.body).not.toHaveProperty('state');
      expect(res.body).not.toHaveProperty('expiresInSec');

      const behindTls = await request(app)
        .post('/api/tenant/github/app/start')
        .set('X-Forwarded-Proto', 'https')
        .send({})
        .expect(200);
      expect(cookieNamed(behindTls, APP_COOKIE)).toContain('Secure');
    });

    it("passes the service's refusal on with its status and its words, and sets no cookie", async () => {
      upstream.answers.set('/v1/github/app/start', {
        status: 409,
        body: {
          ok: false,
          code: 'app_exists',
          message: 'The installation already has a GitHub app.',
          binding: BINDING,
          secret: 'nope',
        },
      });
      const res = await request(app).post('/api/tenant/github/app/start').send({}).expect(409);
      expect(res.body).toEqual({
        ok: false,
        code: 'app_exists',
        message: 'The installation already has a GitHub app.',
      });
      expect(cookiesOf(res)).toHaveLength(0);
    });

    it('does not answer a form the service did not make, and says so when the service is down', async () => {
      upstream.answers.set('/v1/github/app/start', { status: 200, body: { ok: true } });
      const res = await request(app).post('/api/tenant/github/app/start').send({}).expect(502);
      expect(cookiesOf(res)).toHaveLength(0);
      process.env.TENANT_SETTINGS_URL = 'http://127.0.0.1:1';
      await request(app).post('/api/tenant/github/app/start').send({}).expect(502);
    });
  });

  describe("starting a person's own connection", () => {
    it('answers the address of GitHub only, sets its own cookie, and takes returnTo from a short list', async () => {
      upstream.answers.set('/v1/github/user/start', { status: 200, body: userStartAnswer });
      const res = await request(app)
        .post('/api/tenant/github/user/start')
        .send({ returnTo: 'connections' })
        .expect(200);
      expect(res.body).toEqual({ url: userStartAnswer.url });
      expect(cookieNamed(res, USER_COOKIE)).toContain(`${USER_COOKIE}=${BINDING}`);
      expect(cookieNamed(res, USER_COOKIE)).toContain('HttpOnly');
      expect(JSON.parse(upstream.seen[0].body)).toEqual({ returnTo: 'connections' });
      expect(upstream.seen[0].headers['x-assistant-identity']).toMatch(/^v1\./);

      await request(app)
        .post('/api/tenant/github/user/start')
        .send({ returnTo: 'https://evil.example.test/' })
        .expect(200);
      expect(JSON.parse(upstream.seen[1].body)).toEqual({ returnTo: 'settings' });

      // A return an earlier page asked for is the place it has become.
      await request(app)
        .post('/api/tenant/github/user/start')
        .send({ returnTo: 'account' })
        .expect(200);
      expect(JSON.parse(upstream.seen[2].body)).toEqual({ returnTo: 'connections' });
      await request(app)
        .post('/api/tenant/github/user/start')
        .send({ returnTo: 'repositories' })
        .expect(200);
      expect(JSON.parse(upstream.seen[3].body)).toEqual({ returnTo: 'settings' });
    });

    it('says why there is no app yet, in the same shape', async () => {
      upstream.answers.set('/v1/github/user/start', {
        status: 409,
        body: { ok: false, code: 'no_app', message: 'There is no GitHub app yet.' },
      });
      const res = await request(app).post('/api/tenant/github/user/start').send({}).expect(409);
      expect(res.body.code).toBe('no_app');
      expect(cookiesOf(res)).toHaveLength(0);
    });
  });

  describe('the callbacks (no session: the cookie is the check)', () => {
    const callback = (
      path,
      { cookie, query = `code=abc123&state=${STATE}`, headers = {} } = {},
    ) => {
      const req = request(app).get(`/api/tenant/github${path}?${query}`);
      if (cookie) req.set('Cookie', cookie);
      for (const [name, value] of Object.entries(headers)) req.set(name, value);
      return req;
    };

    it('sends the code, the state and the cookie to the service with the bearer and no identity, clears the cookie and goes to the area', async () => {
      mockSignedIn = false;
      upstream.answers.set('/v1/github/callbacks/app', {
        status: 200,
        body: {
          ok: true,
          slug: 'acme-assistant',
          name: 'Acme Assistant',
          returnTo: 'settings',
        },
      });
      const res = await callback('/app/callback', { cookie: `${APP_COOKIE}=${BINDING}` }).expect(
        302,
      );
      expect(res.headers.location).toBe('/settings?area=connections&tab=repositories&github=app');
      const [call] = upstream.seen;
      expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(call.headers['x-assistant-identity']).toBeUndefined();
      expect(JSON.parse(call.body)).toEqual({ code: 'abc123', state: STATE, binding: BINDING });
      expect(cookieNamed(res, APP_COOKIE)).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
      expect(res.text).not.toContain(BINDING);
    });

    it('sends a missing cookie back with an error and never asks the service', async () => {
      const res = await callback('/app/callback').expect(302);
      expect(res.headers.location).toBe(
        '/settings?area=connections&tab=repositories&github=error&reason=bad_state',
      );
      const user = await callback('/user/callback', { cookie: 'other=1' }).expect(302);
      expect(user.headers.location).toBe(
        '/settings?area=connections&tab=repositories&github=error&reason=bad_state',
      );
      expect(upstream.seen).toHaveLength(0);
    });

    it("sends the service the cookie it has, so another browser's state is refused by the service: the person lands on the error and nothing is stored", async () => {
      upstream.answers.set('/v1/github/callbacks/user', bad);
      const res = await callback('/user/callback', {
        cookie: `${USER_COOKIE}=${OTHER_BINDING}`,
      }).expect(302);
      expect(res.headers.location).toBe(
        '/settings?area=connections&tab=repositories&github=error&reason=bad_state',
      );
      expect(JSON.parse(upstream.seen[0].body).binding).toBe(OTHER_BINDING);
      expect(cookieNamed(res, USER_COOKIE)).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
    });

    it('treats a replay as the service does: refused, once the cookie is gone it is not even asked', async () => {
      upstream.answers.set('/v1/github/callbacks/user', bad);
      await callback('/user/callback', { cookie: `${USER_COOKIE}=${BINDING}` }).expect(302);
      // The browser dropped the cleared cookie: the second visit has none.
      const again = await callback('/user/callback').expect(302);
      expect(again.headers.location).toContain('github=error&reason=bad_state');
      expect(upstream.seen).toHaveLength(1);
    });

    it('goes back to where the person started: the service says it on success, the hint cookie when it failed', async () => {
      upstream.answers.set('/v1/github/callbacks/user', {
        status: 200,
        body: { ok: true, login: 'ada', returnTo: 'connections' },
      });
      const ok = await callback('/user/callback', {
        cookie: `${USER_COOKIE}=${BINDING}; assistant_gh_user_to=settings`,
      }).expect(302);
      expect(ok.headers.location).toBe('/connections?tab=repositories&github=connected');

      upstream.answers.set('/v1/github/callbacks/user', {
        status: 200,
        body: { ok: true, login: 'ada', returnTo: 'settings' },
      });
      const admin = await callback('/user/callback', {
        cookie: `${USER_COOKIE}=${BINDING}; assistant_gh_user_to=connections`,
      }).expect(302);
      expect(admin.headers.location).toBe(
        '/settings?area=connections&tab=repositories&github=connected',
      );

      upstream.answers.set('/v1/github/callbacks/user', bad);
      const failed = await callback('/user/callback', {
        cookie: `${USER_COOKIE}=${BINDING}; assistant_gh_user_to=connections`,
      }).expect(302);
      expect(failed.headers.location).toBe(
        '/connections?tab=repositories&github=error&reason=bad_state',
      );
    });

    it("lands a return begun before the update on the place it has become: the old repositories area is the administrator's Connections, the old account tab the person's", async () => {
      upstream.answers.set('/v1/github/callbacks/user', {
        status: 200,
        body: { ok: true, login: 'ada', returnTo: 'account' },
      });
      const person = await callback('/user/callback', {
        cookie: `${USER_COOKIE}=${BINDING}; assistant_gh_user_to=repositories`,
      }).expect(302);
      expect(person.headers.location).toBe('/connections?tab=repositories&github=connected');

      upstream.answers.set('/v1/github/callbacks/user', {
        status: 200,
        body: { ok: true, login: 'ada', returnTo: 'repositories' },
      });
      const admin = await callback('/user/callback', {
        cookie: `${USER_COOKIE}=${BINDING}`,
      }).expect(302);
      expect(admin.headers.location).toBe(
        '/settings?area=connections&tab=repositories&github=connected',
      );

      upstream.answers.set('/v1/github/callbacks/user', bad);
      const failed = await callback('/user/callback', {
        cookie: `${USER_COOKIE}=${BINDING}; assistant_gh_user_to=account`,
      }).expect(302);
      expect(failed.headers.location).toBe(
        '/connections?tab=repositories&github=error&reason=bad_state',
      );
    });

    it('takes a refusal of GitHub (the person said no) to the error without exchanging anything', async () => {
      const res = await callback('/user/callback', {
        cookie: `${USER_COOKIE}=${BINDING}`,
        query: `error=access_denied&state=${STATE}`,
      }).expect(302);
      expect(res.headers.location).toBe(
        '/settings?area=connections&tab=repositories&github=error&reason=denied',
      );
      expect(upstream.seen).toHaveLength(0);
    });

    it('words only a reason it knows the shape of, and an unreachable service as such', async () => {
      upstream.answers.set('/v1/github/callbacks/app', {
        status: 502,
        body: { ok: false, code: 'Not A Code!', message: 'x' },
      });
      const odd = await callback('/app/callback', { cookie: `${APP_COOKIE}=${BINDING}` });
      expect(odd.headers.location).toBe(
        '/settings?area=connections&tab=repositories&github=error&reason=failed',
      );

      upstream.answers.set('/v1/github/callbacks/app', {
        status: 422,
        body: { ok: false, code: 'manifest_refused', message: 'x' },
      });
      const known = await callback('/app/callback', { cookie: `${APP_COOKIE}=${BINDING}` });
      expect(known.headers.location).toBe(
        '/settings?area=connections&tab=repositories&github=error&reason=manifest_refused',
      );

      process.env.TENANT_SETTINGS_URL = 'http://127.0.0.1:1';
      const down = await callback('/app/callback', { cookie: `${APP_COOKIE}=${BINDING}` });
      expect(down.headers.location).toBe(
        '/settings?area=connections&tab=repositories&github=error&reason=unreachable',
      );
    });

    it('does not pass anything but printable, bounded values to the service', async () => {
      const res = await callback('/app/callback', {
        cookie: `${APP_COOKIE}=${BINDING}`,
        query: `code=${'a'.repeat(600)}&state=${STATE}`,
      });
      expect(res.headers.location).toContain('reason=bad_state');
      expect(upstream.seen).toHaveLength(0);
    });
  });

  describe("the app's Setup URL", () => {
    it('goes to the area whatever GitHub appends, and needs no session', async () => {
      mockSignedIn = false;
      const res = await request(app)
        .get('/api/tenant/github/installed?installation_id=42&setup_action=install')
        .expect(302);
      expect(res.headers.location).toBe(
        '/settings?area=connections&tab=repositories&github=installed',
      );
      expect(upstream.seen).toHaveLength(0);
    });
  });

  it('answers 404 for any other path', async () => {
    await request(app).get('/api/tenant/github').expect(404);
    await request(app).post('/api/tenant/github/app/callback').send({}).expect(404);
    await request(app).get('/api/tenant/github/app/start').expect(404);
    await request(app).post('/api/tenant/github/access').send({}).expect(404);
    expect(upstream.seen).toHaveLength(0);
  });
});
