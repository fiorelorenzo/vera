const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (_req, res) => res.status(401).json({ message: 'Unauthorized' }),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../publishedArtifacts');

const app = express();
app.use('/api/artifacts', router);

/** The secret the service mints: 24 random bytes, base64url. Built here, never written out. */
const secret = () => crypto.randomBytes(24).toString('base64url');
const MANIFEST_MARK = 'owner-conversation-marker';

describe('the public view-only link (LOR-760)', () => {
  let tmp;
  let root;
  let token;
  const slug = 'a-public-page';
  const manifestFile = () => path.join(root, slug, 'artifact.json');
  const base = () => `/api/artifacts/public/${slug}/${token}`;
  const writeManifest = (over = {}) =>
    fs.writeFileSync(
      manifestFile(),
      JSON.stringify({
        slug,
        title: 'A public page',
        project: 'assistant',
        question: 'Which one?',
        createdAt: '2026-10-19T08:00:00Z',
        by: 'omp',
        userId: 'owner-id',
        conversationId: MANIFEST_MARK,
        questions: [{ id: 'q1', text: 'Pick', kind: 'open' }],
        ...(token ? { publicToken: token } : {}),
        ...over,
      }),
    );
  const previous = { dir: process.env.TENANT_ARTIFACTS_DIR, secret: process.env.JWT_SECRET };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'public-artifact-'));
    root = path.join(tmp, 'root');
    fs.mkdirSync(path.join(root, slug), { recursive: true });
    fs.writeFileSync(path.join(root, slug, 'index.html'), '<h1>sketch</h1><img src="pic.png">');
    fs.writeFileSync(path.join(root, slug, 'pic.png'), 'png');
    /** A neighbour that is not public: its files must not open under this link. */
    fs.mkdirSync(path.join(root, 'someone-elses'));
    fs.writeFileSync(path.join(root, 'someone-elses', 'index.html'), '<p>private</p>');
    fs.writeFileSync(
      path.join(root, 'someone-elses', 'artifact.json'),
      JSON.stringify({
        slug: 'someone-elses',
        title: 'Private',
        createdAt: '2026-10-19T08:00:00Z',
        publicToken: secret(),
      }),
    );
    token = secret();
    writeManifest();
    process.env.TENANT_ARTIFACTS_DIR = root;
    process.env.JWT_SECRET = 'a-jwt-secret-for-the-tests';
  });

  afterEach(() => {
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

  it('shows the same shell and the page to a request with no session, read only, under the ticket route’s headers', async () => {
    const shell = await request(app).get(`${base()}/`);
    expect(shell.status).toBe(200);
    expect(shell.text).toContain('<iframe');
    expect(shell.text).toContain('src="index.html"');
    expect(shell.text).not.toContain('<script');
    expect(shell.headers['content-security-policy']).toContain("frame-ancestors 'self'");
    expect(shell.headers['content-security-policy']).toContain("default-src 'none'");
    expect(shell.headers['referrer-policy']).toBe('no-referrer');
    expect(shell.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(shell.headers['set-cookie']).toBeUndefined();

    const page = await request(app).get(`${base()}/index.html`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('<h1>sketch</h1>');
    expect(page.headers['content-security-policy']).toBe(
      'sandbox allow-scripts allow-popups allow-forms',
    );
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect((await request(app).get(`${base()}/pic.png`)).status).toBe(200);
  });

  it('shows no question form and nothing of the manifest: it names the owner, the conversation and the questions', async () => {
    const bodies = [
      (await request(app).get(`${base()}/`)).text,
      (await request(app).get(`${base()}/index.html`)).text,
    ];
    for (const text of bodies) {
      expect(text).not.toContain(MANIFEST_MARK);
      expect(text).not.toContain('Pick');
    }
    for (const file of ['artifact.json', 'artifact.json/']) {
      const res = await request(app).get(`${base()}/${file}`);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain(MANIFEST_MARK);
      expect(res.text).not.toContain(token);
    }
  });

  it('answers a bare 404 to a wrong token, a token of another artifact, a malformed one and a missing one', async () => {
    const other = JSON.parse(
      fs.readFileSync(path.join(root, 'someone-elses', 'artifact.json'), 'utf8'),
    ).publicToken;
    const guesses = [
      `/api/artifacts/public/${slug}/${secret()}/`,
      `/api/artifacts/public/${slug}/${other}/`,
      `/api/artifacts/public/someone-elses/${token}/`,
      `/api/artifacts/public/${slug}/short/`,
      `/api/artifacts/public/${slug}/${token.slice(0, -1)}/`,
      `/api/artifacts/public/${slug}/${token}x/`,
      `/api/artifacts/public/${slug}/${token.toUpperCase()}/`,
      `/api/artifacts/public/no-such-artifact/${token}/`,
      `/api/artifacts/public/${slug}/${secret()}/index.html`,
      `/api/artifacts/public/${slug}/${secret()}`,
    ];
    for (const url of guesses) {
      const res = await request(app).get(url);
      expect([url, res.status]).toEqual([url, 404]);
      expect(res.body).toEqual({ code: 'ARTIFACT_NOT_FOUND' });
    }
  });

  it('is a 404 for an artifact that never had a link, even with its own slug and an empty or odd token', async () => {
    writeManifest({ publicToken: undefined });
    for (const t of [token, 'undefined', 'null', '0'.repeat(32)]) {
      expect((await request(app).get(`/api/artifacts/public/${slug}/${t}/`)).status).toBe(404);
    }
  });

  it('stops at once when the link is turned off, and a link turned on again is another address', async () => {
    expect((await request(app).get(`${base()}/`)).status).toBe(200);
    const first = base();
    writeManifest({ publicToken: undefined });
    expect((await request(app).get(`${first}/`)).status).toBe(404);
    expect((await request(app).get(`${first}/index.html`)).status).toBe(404);
    expect((await request(app).get(first)).status).toBe(404);
    token = secret();
    writeManifest();
    expect((await request(app).get(`${first}/`)).status).toBe(404);
    expect((await request(app).get(`${base()}/`)).status).toBe(200);
  });

  it('stops at once when the artifact is closed', async () => {
    expect((await request(app).get(`${base()}/`)).status).toBe(200);
    fs.rmSync(path.join(root, slug), { recursive: true });
    expect((await request(app).get(`${base()}/`)).status).toBe(404);
    expect((await request(app).get(`${base()}/index.html`)).status).toBe(404);
  });

  it('redirects the address with no trailing slash, so relative files resolve, only for a live link', async () => {
    const res = await request(app).get(`${base()}?theme=dark`);
    expect(res.status).toBe(308);
    expect(res.headers.location).toBe(`${base()}/?theme=dark`);
  });

  describe('a link that no longer opens, followed in a tab (LOR-879)', () => {
    const inTab = {
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
    };

    it('sends the person to the head’s courtesy page, the same one whatever the reason', async () => {
      const turnedOff = base();
      writeManifest({ publicToken: undefined });
      const wrongToken = `/api/artifacts/public/${slug}/${'x'.repeat(32)}`;
      const neverExisted = `/api/artifacts/public/no-such-artifact/${'y'.repeat(32)}`;
      for (const url of [
        `${turnedOff}/`,
        turnedOff,
        `${wrongToken}/`,
        wrongToken,
        `${neverExisted}/`,
      ]) {
        const res = await request(app).get(url).set(inTab);
        expect([url, res.status, res.headers.location]).toEqual([
          url,
          303,
          '/artifact-unavailable',
        ]);
        expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
      }
    });

    it('keeps the bare 404 for a file under the link, a frame and a request that is not a navigation', async () => {
      writeManifest({ publicToken: undefined });
      const cases = [
        [`${base()}/index.html`, inTab],
        [`${base()}/`, { ...inTab, 'Sec-Fetch-Dest': 'iframe' }],
        [`${base()}/`, { 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors' }],
        [`${base()}/`, {}],
      ];
      for (const [url, headers] of cases) {
        const res = await request(app).get(url).set(headers);
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ code: 'ARTIFACT_NOT_FOUND' });
      }
    });

    it('still opens a live link in a tab', async () => {
      expect((await request(app).get(`${base()}/`).set(inTab)).status).toBe(200);
    });
  });

  it('answers nothing but the artifact’s own files: no other artifact, no way out of its directory, no route of the head', async () => {
    const outside = [
      `${base()}/../someone-elses/index.html`,
      `${base()}/%2e%2e/someone-elses/index.html`,
      `${base()}/..%2fsomeone-elses%2findex.html`,
      `${base()}/.hidden`,
      `${base()}/items`,
      `${base()}/items/${slug}/ticket`,
      `${base()}/view/anything/`,
      `/api/artifacts/public/${slug}/${token}/..`,
      `/api/artifacts/public/${slug}/`,
      `/api/artifacts/public/`,
    ];
    for (const url of outside) {
      const res = await request(app).get(url);
      expect([url, res.status]).toEqual([url, 404]);
      expect(res.text).not.toContain('private');
    }
    /** Only `GET` is registered: a write verb falls through. */
    for (const method of ['post', 'put', 'delete']) {
      expect((await request(app)[method](`${base()}/`)).status).toBe(404);
    }
  });

  describe('a page of another site', () => {
    const framed = (site) => ({
      'Sec-Fetch-Dest': 'iframe',
      'Sec-Fetch-Site': site,
    });

    it('cannot frame the shell or the page, from another site, another port of the host, or with no relation', async () => {
      for (const site of ['cross-site', 'same-site', 'none']) {
        for (const file of ['', 'index.html', 'pic.png']) {
          const res = await request(app).get(`${base()}/${file}`).set(framed(site));
          expect([site, file, res.status]).toEqual([site, file, 404]);
          expect(res.body).toEqual({ code: 'ARTIFACT_NOT_FOUND' });
        }
      }
      for (const dest of ['frame', 'embed', 'object', 'fencedframe']) {
        const res = await request(app)
          .get(`${base()}/`)
          .set({ 'Sec-Fetch-Dest': dest, 'Sec-Fetch-Site': 'cross-site' });
        expect(res.status).toBe(404);
      }
    });

    it('still opens in a tab, and in a frame of the same origin (the shell frames its page)', async () => {
      const tab = await request(app)
        .get(`${base()}/`)
        .set({ 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'none' });
      expect(tab.status).toBe(200);
      const nested = await request(app).get(`${base()}/index.html`).set(framed('same-origin'));
      expect(nested.status).toBe(200);
    });
  });
});
