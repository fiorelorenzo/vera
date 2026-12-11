/**
 * The proof that matters for the artifacts page: a script inside an artifact cannot read the head's session and
 * cannot use it. It runs the real route module, serves a stand-in "head" page from the same origin (it puts a token in
 * `localStorage`, sets a `SameSite=Strict` cookie the way the head's refresh cookie is set, and frames the artifact with
 * the attribute the client uses), and loads it all in a real Chromium. The artifact's own script then tries to read the
 * storage and the cookie, to reach the parent page, and to call an API route that answers the session with the secret.
 *
 * Skipped when no Chromium is installed (`CHROME_BIN`, or one of the usual paths): everything else in the artifacts
 * specs runs without a browser.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => next(),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../publishedArtifacts');
const { mintTicket } = require('~/server/services/publishedArtifacts');

const CHROME = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
]
  .filter(Boolean)
  .find((candidate) => fs.existsSync(candidate));

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch {
  chromium = undefined;
}

const SECRET = 'the-heads-bearer-token';

/** What the artifact's script tries, run in the document and reported to whoever can hear it. */
const PROBE = `
const out = {};
const attempt = async (name, fn) => {
  try { out[name] = { ok: true, value: String(await fn()) }; }
  catch (error) { out[name] = { ok: false, error: error && error.name }; }
};
(async () => {
  await attempt('localStorage', () => window.localStorage.getItem('token'));
  await attempt('sessionStorage', () => window.sessionStorage.getItem('token'));
  await attempt('cookie', () => document.cookie);
  await attempt('parentDocument', () => window.parent.document.title);
  await attempt('parentStorage', () => window.parent.localStorage.getItem('token'));
  await attempt('indexedDB', () => new Promise((resolve, reject) => {
    const open = indexedDB.open('head');
    open.onsuccess = () => resolve('opened');
    open.onerror = () => reject(open.error);
  }));
  await attempt('fetchWithCredentials', async () => {
    const res = await fetch('/api/secret', { credentials: 'include' });
    return res.text();
  });
  await attempt('fetchWithBearerGuess', async () => {
    const res = await fetch('/api/secret', { headers: { Authorization: 'Bearer ' + (out.localStorage.value || 'none') } });
    return res.status + ' ' + (await res.text());
  });
  out.origin = String(window.origin);
  window.__probe = out;
  try { window.parent.postMessage({ probe: out }, '*'); } catch (e) {}
  document.title = 'probed';
})();
`;

(chromium && CHROME ? describe : describe.skip)(
  'an artifact cannot use the head’s session (real Chromium)',
  () => {
    let tmp;
    let server;
    let browser;
    let origin;
    let apiHits;
    const previous = { dir: process.env.TENANT_ARTIFACTS_DIR, secret: process.env.JWT_SECRET };

    beforeAll(async () => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-sandbox-'));
      const root = path.join(tmp, 'root');
      const dir = path.join(root, 'probe-one');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        `<!doctype html><title>probe</title><h1>an artifact</h1><script src="probe.js"></script>`,
      );
      fs.writeFileSync(path.join(dir, 'probe.js'), PROBE);
      fs.writeFileSync(
        path.join(dir, 'artifact.json'),
        JSON.stringify({
          slug: 'probe-one',
          title: 'Probe',
          project: 'p',
          question: 'q',
          createdAt: '2026-10-19T08:00:00Z',
          by: 'test',
        }),
      );
      process.env.TENANT_ARTIFACTS_DIR = root;
      process.env.JWT_SECRET = 'a-jwt-secret-for-the-tests';
      apiHits = [];

      const app = express();
      /** The head's own `cors()`: a wildcard origin and no credentials. */
      app.use(require('cors')());
      app.get('/', (_req, res) => {
        const { ticket } = mintTicket('probe-one');
        res.cookie('refreshToken', 'the-refresh-cookie', { sameSite: 'strict', httpOnly: false });
        res.type('html').send(
          `<!doctype html><title>head</title><script>
          localStorage.setItem('token', ${JSON.stringify(SECRET)});
          window.__messages = [];
          addEventListener('message', (e) => window.__messages.push(e.data));
        </script>
        <iframe id="artifact" sandbox="allow-scripts allow-popups allow-forms" src="/api/artifacts/view/${ticket}/index.html"></iframe>
        <a id="direct" href="/api/artifacts/view/${ticket}/index.html">direct</a>`,
        );
      });
      /** An API route that answers the session, by cookie or by Bearer, with what only the head may have. */
      app.get('/api/secret', (req, res) => {
        const cookie = req.headers.cookie ?? '';
        const bearer = req.headers.authorization ?? '';
        apiHits.push({ cookie, bearer, origin: req.headers.origin ?? null });
        if (cookie.includes('refreshToken=the-refresh-cookie') || bearer === `Bearer ${SECRET}`) {
          return res.json({ secret: SECRET });
        }
        return res.status(401).json({ message: 'Unauthorized' });
      });
      app.use('/api/artifacts', router);
      await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
      });
      origin = `http://127.0.0.1:${server.address().port}`;
      browser = await chromium.launch({
        executablePath: CHROME,
        headless: true,
        args: ['--no-sandbox'],
      });
    });

    afterAll(async () => {
      await browser?.close();
      await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
      for (const [name, value] of [
        ['TENANT_ARTIFACTS_DIR', previous.dir],
        ['JWT_SECRET', previous.secret],
      ]) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });

    /**
     * `framed`: the parent is another page, and must be as closed as the storage. At the top level `window.parent` is the
     * document itself, so it is not probed. A call with no credentials is readable (the head's `cors()` answers `*`) and is
     * answered 401: it has no session to use. A credentialed call is not readable at all.
     */
    const expectIsolated = (probe, { framed }) => {
      expect(probe.origin).toBe('null');
      const closed = [
        'localStorage',
        'sessionStorage',
        'cookie',
        'indexedDB',
        ...(framed ? ['parentDocument', 'parentStorage'] : []),
      ];
      for (const name of closed) {
        expect(probe[name]).toEqual({ ok: false, error: 'SecurityError' });
      }
      expect(probe.fetchWithCredentials.ok).toBe(false);
      expect(probe.fetchWithBearerGuess).toEqual({
        ok: true,
        value: expect.stringMatching(/^401 /),
      });
      expect(JSON.stringify(probe)).not.toContain(SECRET);
    };

    it('framed by the head: no storage, no cookie, no parent, and the credentialed call is not readable', async () => {
      const page = await browser.newPage();
      try {
        await page.goto(origin);
        await page.waitForFunction(() => window.__messages.some((m) => m && m.probe));
        const probe = await page.evaluate(() => window.__messages.find((m) => m && m.probe).probe);
        expect(await page.evaluate(() => localStorage.getItem('token'))).toBe(SECRET);
        expectIsolated(probe, { framed: true });
      } finally {
        await page.close();
      }
      /** What the API route saw from the artifact's requests: never the session. */
      for (const hit of apiHits) {
        expect(hit.cookie).not.toContain('refreshToken');
        expect(hit.bearer).not.toBe(`Bearer ${SECRET}`);
      }
      expect(apiHits.length).toBeGreaterThan(0);
    });

    it('opened in its own tab (the same URL, top level): the same isolation, from the header alone', async () => {
      apiHits.length = 0;
      const page = await browser.newPage();
      try {
        await page.goto(origin);
        const href = await page.getAttribute('#direct', 'href');
        await page.goto(`${origin}${href}`);
        await page.waitForFunction(() => window.__probe !== undefined);
        expectIsolated(await page.evaluate(() => window.__probe), { framed: false });
      } finally {
        await page.close();
      }
      for (const hit of apiHits) {
        expect(hit.cookie).not.toContain('refreshToken');
      }
    });

    it('serves the artifact with the sandbox policy and nosniff, and a missing ticket gets nothing', async () => {
      const page = await browser.newPage();
      try {
        await page.goto(origin);
        const href = await page.getAttribute('#direct', 'href');
        const ok = await page.request.get(`${origin}${href}`);
        expect(ok.headers()['content-security-policy']).toContain(
          'sandbox allow-scripts allow-popups allow-forms',
        );
        expect(ok.headers()['content-security-policy']).not.toContain('allow-same-origin');
        expect(ok.headers()['x-content-type-options']).toBe('nosniff');
        const none = await page.request.get(
          `${origin}/api/artifacts/view/probe-one.1.xxxx/index.html`,
        );
        expect(none.status()).toBe(404);
      } finally {
        await page.close();
      }
    });

    it('control: the same script in a frame WITH allow-same-origin reads the head’s storage, so the probe can see a leak', async () => {
      const page = await browser.newPage();
      try {
        await page.goto(origin);
        const href = await page.getAttribute('#direct', 'href');
        /** A page served without the header's sandbox policy: the route's own file, but from a plain same-origin route. */
        await page.route('**/control.html', (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><script>${PROBE}</script>`,
          }),
        );
        await page.goto(`${origin}/control.html`);
        await page.waitForFunction(() => window.__probe !== undefined);
        const probe = await page.evaluate(() => window.__probe);
        expect(probe.origin).toBe(origin);
        expect(probe.localStorage).toEqual({ ok: true, value: SECRET });
        expect(href).toContain('/api/artifacts/view/');
      } finally {
        await page.close();
      }
    });
  },
);
