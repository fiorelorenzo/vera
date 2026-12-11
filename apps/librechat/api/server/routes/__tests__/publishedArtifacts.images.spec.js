/**
 * An artifact's own subresources load inside the sandboxed viewer. The sandbox (no `allow-same-origin`) gives the page
 * an opaque origin, so `<img src="img/x.png">` is a cross-origin request to the head, and the app-wide helmet
 * `Cross-Origin-Resource-Policy: same-origin` refused it (`ERR_BLOCKED_BY_RESPONSE.NotSameOrigin`). The app here wears
 * the real `createSecurityHeaders()`; the route is the real one.
 *
 * The header assertions always run; the Chromium check is skipped when no Chromium is installed.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => next(),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const { createSecurityHeaders } = require('@librechat/api');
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

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function get(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        res.resume();
        res.on('end', () => resolve(res));
      })
      .on('error', reject);
  });
}

describe('artifact subresources under the real security headers', () => {
  let tmp;
  let server;
  let origin;
  let ticket;
  const previous = { dir: process.env.TENANT_ARTIFACTS_DIR, secret: process.env.JWT_SECRET };

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-images-'));
    const root = path.join(tmp, 'root');
    const dir = path.join(root, 'img-one');
    fs.mkdirSync(path.join(dir, 'img'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      `<!doctype html><title>t</title><img id="x" src="img/x.png"><script>
      const i = document.getElementById('x');
      const done = () => { document.title = i.naturalWidth > 0 ? 'loaded' : 'failed'; };
      i.complete ? done() : (i.onload = done, i.onerror = () => { document.title = 'failed'; });
      </script>`,
    );
    fs.writeFileSync(path.join(dir, 'img', 'x.png'), PNG);
    fs.writeFileSync(
      path.join(dir, 'artifact.json'),
      JSON.stringify({
        slug: 'img-one',
        title: 'Img',
        project: 'p',
        question: 'q',
        createdAt: '2026-10-19T08:00:00Z',
        by: 'test',
      }),
    );
    process.env.TENANT_ARTIFACTS_DIR = root;
    process.env.JWT_SECRET = 'a-jwt-secret-for-the-tests';
    ticket = mintTicket('img-one').ticket;

    const app = express();
    app.use(createSecurityHeaders());
    app.get('/other', (_req, res) => res.json({ ok: true }));
    app.get('/', (_req, res) => {
      res
        .type('html')
        .send(
          `<!doctype html><title>head</title><iframe id="a" sandbox="allow-scripts allow-popups allow-forms" src="/api/artifacts/view/${ticket}/index.html"></iframe>`,
        );
    });
    app.use('/api/artifacts', router);
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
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

  it('answers the page and its image cross-origin, still sandboxed without allow-same-origin', async () => {
    for (const file of ['index.html', 'img/x.png']) {
      const res = await get(`${origin}/api/artifacts/view/${ticket}/${file}`);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
      expect(res.headers['cross-origin-embedder-policy']).toBeUndefined();
      expect(res.headers['content-security-policy']).toMatch(/^sandbox allow-scripts /);
      expect(res.headers['content-security-policy']).not.toContain('allow-same-origin');
    }
  });

  it('keeps same-origin on every other route', async () => {
    const res = await get(`${origin}/other`);
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
  });

  (chromium && CHROME ? it : it.skip)(
    'loads <img src="img/x.png"> in a real Chromium',
    async () => {
      const browser = await chromium.launch({
        executablePath: CHROME,
        headless: true,
        args: ['--no-sandbox'],
      });
      try {
        const page = await browser.newPage();
        await page.goto(origin);
        const frame =
          page.frame({ url: /index\.html/ }) ??
          (await (async () => {
            await page.waitForSelector('#a');
            return page.frames().find((f) => f.url().includes('index.html'));
          })());
        await frame.waitForFunction(
          () => document.title === 'loaded' || document.title === 'failed',
        );
        // `it` is chosen at load time (skipped with no Chromium), which the rule cannot see through.
        // eslint-disable-next-line jest/no-standalone-expect
        expect(await frame.title()).toBe('loaded');
      } finally {
        await browser.close();
      }
    },
  );
});
