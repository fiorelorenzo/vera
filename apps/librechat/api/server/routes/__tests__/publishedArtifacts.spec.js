const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const http = require('http');
const request = require('supertest');
const compression = require('compression');

let mockSignedIn = true;
const SESSION = { id: 'user-1', email: 'user-1@example.com', role: 'USER' };
let mockUser = SESSION;

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = mockUser;
    next();
  },
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../publishedArtifacts');
const { mintTicket } = require('~/server/services/publishedArtifacts');
const { IDENTITY_ENV } = require('../../../test/identity');

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(16),
]);

const app = express();
app.use('/api/artifacts', router);

function publish(root, slug, over = {}) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    '<link rel="stylesheet" href="style.css"><h1>sketch</h1>',
  );
  fs.writeFileSync(path.join(dir, 'style.css'), 'h1{color:red}');
  fs.writeFileSync(
    path.join(dir, 'artifact.json'),
    JSON.stringify({
      slug,
      title: `Title of ${slug}`,
      project: 'vera',
      question: 'Which one?',
      createdAt: '2026-10-19T08:00:00Z',
      by: 'omp',
      userId: 'user-1',
      ...over,
    }),
  );
  return dir;
}

describe('/api/artifacts', () => {
  let tmp;
  let root;
  const previous = {
    dir: process.env.TENANT_ARTIFACTS_DIR,
    secret: process.env.JWT_SECRET,
    access: process.env.TENANT_ACCESS,
    key: process.env.VERA_IDENTITY_SIGNING_KEY_FILE,
  };

  beforeEach(() => {
    mockSignedIn = true;
    mockUser = SESSION;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'published-artifacts-route-'));
    root = path.join(tmp, 'root');
    fs.mkdirSync(root);
    process.env.TENANT_ARTIFACTS_DIR = root;
    process.env.JWT_SECRET = 'a-jwt-secret-for-the-tests';
    /** The session of these tests is the owner, and the artifacts are theirs unless a test says whose. */
    process.env.TENANT_ACCESS = JSON.stringify({
      owner: SESSION.email,
      member: { grants: [], voices: ['*'], connectors: ['*'] },
      roles: [],
    });
    /** The service refuses an unidentified call, so the head signs the session. */
    Object.assign(process.env, IDENTITY_ENV);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const [name, value] of [
      ['TENANT_ARTIFACTS_DIR', previous.dir],
      ['JWT_SECRET', previous.secret],
      ['TENANT_ACCESS', previous.access],
      ['VERA_IDENTITY_SIGNING_KEY_FILE', previous.key],
    ]) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  const ticketFor = (slug) => mintTicket(slug).ticket;

  describe('without a directory', () => {
    it('answers 404 ARTIFACTS_NOT_CONFIGURED on every route', async () => {
      delete process.env.TENANT_ARTIFACTS_DIR;
      const ticket = ticketFor('some-slug');
      for (const url of [
        '/api/artifacts/items',
        '/api/artifacts/items/some-slug/thumb',
        '/api/artifacts/items/some-slug/ticket',
        `/api/artifacts/view/${ticket}/index.html`,
      ]) {
        const res = await request(app).get(url);
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ code: 'ARTIFACTS_NOT_CONFIGURED' });
      }
    });
  });

  describe('the session routes', () => {
    it('refuse a request with no session', async () => {
      publish(root, 'good-one');
      mockSignedIn = false;
      for (const url of [
        '/api/artifacts/items',
        '/api/artifacts/items/good-one/thumb',
        '/api/artifacts/items/good-one/ticket',
      ]) {
        expect((await request(app).get(url)).status).toBe(401);
      }
    });

    it('list the open artifacts, not cacheable', async () => {
      publish(root, 'older-one', { createdAt: '2026-10-10T08:00:00Z' });
      publish(root, 'newer-one');
      fs.writeFileSync(path.join(root, 'newer-one', 'thumb.png'), PNG);
      const res = await request(app).get('/api/artifacts/items');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.count).toBe(2);
      expect(res.body.items.map((i) => [i.slug, i.hasThumb])).toEqual([
        ['newer-one', true],
        ['older-one', false],
      ]);
      expect(res.body).toMatchObject({ retentionDays: 14, noticeDays: 10 });
    });

    it('list `seen` from the manifest: unseen until the service wrote seenAt', async () => {
      publish(root, 'opened-one', { seenAt: '2026-10-19T09:00:00Z' });
      publish(root, 'fresh-one', { createdAt: '2026-10-19T07:00:00Z' });
      publish(root, 'junk-seen', { createdAt: '2026-10-19T06:00:00Z', seenAt: 'yesterday' });
      const res = await request(app).get('/api/artifacts/items');
      expect(res.body.items.map((i) => [i.slug, i.seen])).toEqual([
        ['opened-one', true],
        ['fresh-one', false],
        ['junk-seen', false],
      ]);
    });

    it('show an artifact published before the reader joined as already seen, unless it names them', async () => {
      const reader = { ...SESSION, id: 'uNew', email: 'new@example.com', createdAt: '2026-10-20' };
      publish(root, 'for-all', { userId: 'uOld', share: { everyone: true, users: [] } });
      publish(root, 'named-me', {
        userId: 'uOld',
        createdAt: '2026-10-19T07:00:00Z',
        share: { everyone: true, users: ['uNew'] },
      });
      publish(root, 'later', {
        userId: 'uOld',
        createdAt: '2026-10-21T07:00:00Z',
        share: { everyone: true, users: [] },
      });
      mockUser = reader;
      const res = await request(app).get('/api/artifacts/items');
      expect(Object.fromEntries(res.body.items.map((i) => [i.slug, i.seen]))).toEqual({
        'for-all': true,
        'named-me': false,
        later: false,
      });
    });

    it('serve a thumbnail as a PNG that is nothing else', async () => {
      publish(root, 'good-one');
      fs.writeFileSync(path.join(root, 'good-one', 'thumb.png'), PNG);
      const res = await request(app).get('/api/artifacts/items/good-one/thumb');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      expect((await request(app).get('/api/artifacts/items/missing-one/thumb')).status).toBe(404);
      expect((await request(app).get('/api/artifacts/items/Bad_Slug/thumb')).status).toBe(404);
    });

    it('mint a ticket for an artifact that exists and for no other', async () => {
      publish(root, 'good-one');
      const res = await request(app).get('/api/artifacts/items/good-one/ticket');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toMatchObject({ slug: 'good-one', title: 'Title of good-one' });
      expect(res.body.path).toMatch(/^\/api\/artifacts\/view\/good-one\.\d+\.[A-Za-z0-9_-]{43}\/$/);
      expect(res.body.ticketExpiresAt).toBeGreaterThan(Date.now());
      expect((await request(app).get('/api/artifacts/items/missing-one/ticket')).status).toBe(404);
      expect((await request(app).get('/api/artifacts/items/..%2Fx/ticket')).status).toBe(404);
    });
  });

  describe('opening an artifact', () => {
    const SERVICE = { url: process.env.TENANT_ARTIFACTS_URL, key: process.env.ARTIFACTS_API_KEY };
    let fetchSpy;

    beforeEach(() => {
      process.env.TENANT_ARTIFACTS_URL = 'http://127.0.0.1:8327';
      process.env.ARTIFACTS_API_KEY = 'key-for-the-tests';
      fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200 });
    });

    afterEach(() => {
      fetchSpy.mockRestore();
      for (const [name, value] of [
        ['TENANT_ARTIFACTS_URL', SERVICE.url],
        ['ARTIFACTS_API_KEY', SERVICE.key],
      ]) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });

    it('marks an unseen artifact seen at the service with the head key, and answers seen', async () => {
      publish(root, 'fresh-one');
      const res = await request(app).get('/api/artifacts/items/fresh-one/ticket');
      expect(res.status).toBe(200);
      expect(res.body.seen).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe('http://127.0.0.1:8327/artifacts/fresh-one/seen');
      expect(init.method).toBe('POST');
      expect(init.headers.authorization).toBe('Bearer key-for-the-tests');
    });

    it('does not call the service again for an artifact that is already seen', async () => {
      publish(root, 'opened-one', { seenAt: '2026-10-19T09:00:00Z' });
      const res = await request(app).get('/api/artifacts/items/opened-one/ticket');
      expect(res.body.seen).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('still opens the artifact when the service is down or refuses, and says it is not seen', async () => {
      publish(root, 'fresh-one');
      fetchSpy.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      const down = await request(app).get('/api/artifacts/items/fresh-one/ticket');
      expect(down.status).toBe(200);
      expect(down.body.seen).toBe(false);
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 401 });
      const refused = await request(app).get('/api/artifacts/items/fresh-one/ticket');
      expect(refused.status).toBe(200);
      expect(refused.body.seen).toBe(false);
    });

    it('calls nothing when the deployment has no service address or key, and for a missing artifact', async () => {
      publish(root, 'fresh-one');
      delete process.env.ARTIFACTS_API_KEY;
      expect((await request(app).get('/api/artifacts/items/fresh-one/ticket')).status).toBe(200);
      process.env.ARTIFACTS_API_KEY = 'key-for-the-tests';
      expect((await request(app).get('/api/artifacts/items/missing-one/ticket')).status).toBe(404);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('the content route', () => {
    it('serves the index with the isolating headers and no session at all', async () => {
      publish(root, 'good-one');
      mockSignedIn = false;
      const res = await request(app).get(`/api/artifacts/view/${ticketFor('good-one')}/index.html`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      /** The page is the shell's child, and the shell's origin is opaque: `frame-ancestors 'self'` would refuse it there. */
      expect(res.headers['content-security-policy']).toBe(
        'sandbox allow-scripts allow-popups allow-forms',
      );
      expect(res.headers['content-security-policy']).not.toContain('allow-same-origin');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.text).toContain('<h1>sketch</h1>');
    });

    it('serves relative assets under the same ticket, each with the same headers, and the index under a trailing slash', async () => {
      const dir = publish(root, 'good-one');
      fs.mkdirSync(path.join(dir, 'img'));
      fs.writeFileSync(path.join(dir, 'img', 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      fs.writeFileSync(path.join(dir, 'data.bin'), 'x');
      const ticket = ticketFor('good-one');
      const css = await request(app).get(`/api/artifacts/view/${ticket}/style.css`);
      expect(css.status).toBe(200);
      expect(css.headers['content-type']).toBe('text/css; charset=utf-8');
      expect(css.headers['content-security-policy']).toContain(
        'sandbox allow-scripts allow-popups allow-forms',
      );
      const svg = await request(app).get(`/api/artifacts/view/${ticket}/img/a.svg`);
      expect(svg.headers['content-type']).toBe('image/svg+xml');
      expect(svg.headers['content-security-policy']).toContain('sandbox');
      const bin = await request(app).get(`/api/artifacts/view/${ticket}/data.bin`);
      expect(bin.headers['content-type']).toBe('application/octet-stream');
      expect(bin.headers['x-content-type-options']).toBe('nosniff');
      const index = await request(app).get(`/api/artifacts/view/${ticket}/index.html`);
      expect(index.status).toBe(200);
      expect(index.text).toContain('<h1>sketch</h1>');
    });

    describe('the frame', () => {
      it('answers the ticket’s directory with the shell: no script can run in it, only this origin may frame it, and the page is its one child', async () => {
        publish(root, 'good-one');
        mockSignedIn = false;
        const res = await request(app).get(
          `/api/artifacts/view/${ticketFor('good-one')}/?theme=dark`,
        );
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
        /** A real-origin document (no `sandbox`, so its frame of the page is a same-origin one) that allows no script and no network. */
        const policy = res.headers['content-security-policy'];
        expect(policy).not.toContain('sandbox');
        expect(policy).toContain("default-src 'none'");
        expect(policy).not.toContain('script-src');
        expect(policy).toContain("frame-ancestors 'self'");
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.headers['content-length']).toBe(String(Buffer.byteLength(res.text)));
        expect(res.text).not.toContain('<script');
        expect(res.text).toContain('<title>Title of good-one</title>');
        expect(res.text.match(/<iframe /g)).toHaveLength(1);
        expect(res.text).toContain('src="index.html?theme=dark"');
        expect(res.text).not.toContain('<h1>sketch</h1>');
      });

      describe('who may frame it (a browser says what a request is for and from where)', () => {
        const get = (path, headers = {}) => {
          let r = request(app).get(path);
          for (const [k, v] of Object.entries(headers)) {
            r = r.set(k, v);
          }
          return r;
        };
        const urls = () => {
          publish(root, 'good-one');
          const base = `/api/artifacts/view/${ticketFor('good-one')}`;
          return [`${base}/`, `${base}/index.html`, `${base}/style.css`];
        };

        it('refuses the shell, the page and a file when another site frames them, and answers a frame of this origin', async () => {
          for (const url of urls()) {
            for (const site of ['cross-site', 'same-site']) {
              const refused = await get(url, {
                'Sec-Fetch-Dest': 'iframe',
                'Sec-Fetch-Site': site,
              });
              expect([url.split('/').pop(), site, refused.status]).toEqual([
                url.split('/').pop(),
                site,
                404,
              ]);
              expect(refused.body).toEqual({ code: 'ARTIFACT_NOT_FOUND' });
            }
            for (const dest of ['frame', 'embed', 'object', 'fencedframe']) {
              expect(
                (await get(url, { 'Sec-Fetch-Dest': dest, 'Sec-Fetch-Site': 'cross-site' })).status,
              ).toBe(404);
            }
            const own = await get(url, {
              'Sec-Fetch-Dest': 'iframe',
              'Sec-Fetch-Site': 'same-origin',
            });
            expect(own.status).toBe(200);
          }
        });

        it('refuses a frame that says nothing about where it came from, and leaves every other way of loading alone', async () => {
          const [shell, page, css] = urls();
          expect((await get(page, { 'Sec-Fetch-Dest': 'iframe' })).status).toBe(404);
          /** A tab, a download and a stylesheet or image the page itself asks for are not frames. */
          expect(
            (await get(page, { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'none' })).status,
          ).toBe(200);
          expect(
            (await get(page, { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'cross-site' }))
              .status,
          ).toBe(200);
          expect(
            (await get(css, { 'Sec-Fetch-Dest': 'style', 'Sec-Fetch-Site': 'cross-site' })).status,
          ).toBe(200);
          /** No fetch metadata at all: a client that is not a current browser, which no page of another site is. */
          expect((await get(shell)).status).toBe(200);
          expect((await get(page)).status).toBe(200);
        });
      });

      it('is the same sheet whatever the page holds, and follows the system with no theme named', async () => {
        const one = publish(root, 'good-one');
        const two = publish(root, 'other-one', { title: 'Other' });
        fs.writeFileSync(path.join(one, 'index.html'), '<body style="margin:80px">a</body>');
        fs.writeFileSync(path.join(two, 'index.html'), '<body>b</body>');
        const css = (text) => /<style>([\s\S]*)<\/style>/.exec(text)[1];
        const a = await request(app).get(`/api/artifacts/view/${ticketFor('good-one')}/`);
        const b = await request(app).get(`/api/artifacts/view/${ticketFor('other-one')}/`);
        expect(css(a.text)).toBe(css(b.text));
        expect(a.text).toContain('<html lang="en">');
        expect(a.text).toContain('src="index.html"');
      });

      it('keeps the theme through the redirect of a ticket with no trailing slash', async () => {
        publish(root, 'good-one');
        const ticket = ticketFor('good-one');
        const res = await request(app).get(`/api/artifacts/view/${ticket}?theme=dark`);
        expect(res.status).toBe(308);
        expect(res.headers.location).toBe(`/api/artifacts/view/${ticket}/?theme=dark`);
      });

      it('is a 404 for an artifact with no page, and for a ticket nobody signed', async () => {
        const dir = publish(root, 'good-one');
        fs.rmSync(path.join(dir, 'index.html'));
        expect(
          (await request(app).get(`/api/artifacts/view/${ticketFor('good-one')}/`)).status,
        ).toBe(404);
        publish(root, 'other-one');
        const bad = `${ticketFor('other-one').slice(0, -3)}AAA`;
        expect((await request(app).get(`/api/artifacts/view/${bad}/`)).status).toBe(404);
      });

      it('puts the margin rule into a page after its doctype, for every html file, with the headers it always had', async () => {
        const dir = publish(root, 'good-one');
        fs.writeFileSync(
          path.join(dir, 'index.html'),
          '<!doctype html><html><head><title>t</title></head><body>x</body></html>',
        );
        fs.mkdirSync(path.join(dir, 'more'));
        fs.writeFileSync(path.join(dir, 'more', 'two.html'), '<p>two</p>');
        const ticket = ticketFor('good-one');
        const one = await request(app).get(`/api/artifacts/view/${ticket}/index.html?theme=dark`);
        expect(one.headers['content-security-policy']).toBe(
          'sandbox allow-scripts allow-popups allow-forms',
        );
        /** The reset and the height script go first in the head; the page's own bytes follow untouched. */
        expect(one.text).toMatch(
          /^<!doctype html><html><head><style data-artifact-frame>html,body\{margin:0!important\}html\{color-scheme:dark\}<\/style><script data-artifact-frame>[^<]*<\/script><title>t<\/title><\/head><body>x<\/body><\/html>$/,
        );
        const two = await request(app).get(`/api/artifacts/view/${ticket}/more/two.html`);
        expect(two.text).toContain('html,body{margin:0!important}');
        /** A stylesheet is not a page. */
        const css = await request(app).get(`/api/artifacts/view/${ticket}/style.css`);
        expect(css.text).toBe('h1{color:red}');
      });

      it('answers a page whole even when a range is asked, with the length of what it sent', async () => {
        publish(root, 'good-one');
        const res = await request(app)
          .get(`/api/artifacts/view/${ticketFor('good-one')}/index.html`)
          .set('Range', 'bytes=0-9');
        expect(res.status).toBe(200);
        expect(res.headers['content-range']).toBeUndefined();
        expect(res.headers['content-length']).toBe(String(Buffer.byteLength(res.text)));
        expect(res.text).toContain('<h1>sketch</h1>');
      });
    });

    it('redirects the ticket with no trailing slash to the one with it, so relative links resolve under it', async () => {
      publish(root, 'good-one');
      const ticket = ticketFor('good-one');
      const res = await request(app).get(`/api/artifacts/view/${ticket}`);
      expect(res.status).toBe(308);
      expect(res.headers.location).toBe(`/api/artifacts/view/${ticket}/`);
      expect((await request(app).get('/api/artifacts/view/not-a-ticket')).status).toBe(404);
    });

    it('answers the same bare 404 for a bad, expired, foreign or wrong-artifact ticket', async () => {
      publish(root, 'good-one');
      publish(root, 'other-one');
      const good = ticketFor('good-one');
      const [slug, expiry, signature] = good.split('.');
      const expired = mintTicket('good-one', Date.now() - 2 * 60 * 60 * 1000).ticket;
      const tampered = `other-one.${expiry}.${signature}`;
      const bodies = [];
      for (const ticket of [
        'garbage',
        expired,
        tampered,
        `${slug}.${expiry}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`,
        'x'.repeat(300),
      ]) {
        const res = await request(app).get(`/api/artifacts/view/${ticket}/index.html`);
        expect(res.status).toBe(404);
        bodies.push(res.text);
      }
      expect(new Set(bodies).size).toBe(1);
      process.env.JWT_SECRET = 'rotated';
      expect((await request(app).get(`/api/artifacts/view/${good}/index.html`)).status).toBe(404);
    });

    it('a ticket opens its own artifact only, whatever path is asked', async () => {
      publish(root, 'good-one');
      const other = publish(root, 'other-one');
      fs.writeFileSync(path.join(other, 'private.txt'), 'other private');
      const ticket = ticketFor('good-one');
      for (const target of [
        '%2e%2e/other-one/private.txt',
        '..%2Fother-one%2Fprivate.txt',
        '%2e%2e%2f%2e%2e%2fother-one%2Fprivate.txt',
        '%252e%252e/other-one/private.txt',
        '.hidden',
        '..%5Cother-one%5Cprivate.txt',
        '%00',
        'missing.html',
        '/',
      ]) {
        const res = await request(app).get(`/api/artifacts/view/${ticket}/${target}`);
        expect(res.text).not.toContain('other private');
        expect([200, 404]).toContain(res.status);
        if (target !== '/') {
          expect(res.status).toBe(404);
        }
      }
    });

    it('refuses dot segments sent as they are, which a client would normally resolve away', async () => {
      publish(root, 'good-one');
      const other = publish(root, 'other-one');
      fs.writeFileSync(path.join(other, 'private.txt'), 'other private');
      const ticket = ticketFor('good-one');
      const server = app.listen(0);
      const get = (target) =>
        new Promise((resolve, reject) => {
          http
            .get({ port: server.address().port, path: target }, (res) => {
              let body = '';
              res.on('data', (chunk) => (body += chunk));
              res.on('end', () => resolve({ status: res.statusCode, body }));
            })
            .on('error', reject);
        });
      try {
        for (const target of [
          `/api/artifacts/view/${ticket}/../other-one/private.txt`,
          `/api/artifacts/view/${ticket}/%2e%2e/other-one/private.txt`,
          `/api/artifacts/view/${ticket}/sub/../index.html`,
          `/api/artifacts/view/${ticket}/./index.html`,
          `/api/artifacts/view/${ticket}//index.html`,
          `/api/artifacts/view/${ticket}/%2e/index.html`,
        ]) {
          const res = await get(target);
          expect(res.body).not.toContain('other private');
          expect(res.status).toBe(404);
        }
      } finally {
        server.close();
      }
    });

    /** The paths of this process's open descriptors that point at `file`. */
    const openDescriptors = (file) =>
      fs
        .readdirSync('/proc/self/fd')
        .map((fd) => {
          try {
            return fs.readlinkSync(`/proc/self/fd/${fd}`);
          } catch {
            return '';
          }
        })
        .filter((target) => target === fs.realpathSync(file));

    const descriptorsClosed = async (file) => {
      for (let i = 0; i < 50 && openDescriptors(file).length > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    };

    it('closes the file when the client aborts mid-download, and sends exactly the size it promised', async () => {
      const dir = publish(root, 'good-one');
      const big = path.join(dir, 'big.bin');
      // 8 MB is still many stream chunks, so the abort lands mid-file; bigger only slows a busy runner.
      fs.writeFileSync(big, Buffer.alloc(8 * 1024 * 1024, 1));
      const ticket = ticketFor('good-one');
      const server = app.listen(0);
      try {
        await new Promise((resolve, reject) => {
          const req = http.get(
            { port: server.address().port, path: `/api/artifacts/view/${ticket}/big.bin` },
            (res) => {
              res.once('data', () => {
                expect(openDescriptors(big).length).toBe(1);
                res.destroy();
                req.destroy();
                resolve();
              });
            },
          );
          req.on('error', () => {});
          setTimeout(() => reject(new Error('no data')), 5000);
        });
        await descriptorsClosed(big);
        expect(openDescriptors(big)).toEqual([]);
        const whole = await request(app)
          .get(`/api/artifacts/view/${ticket}/big.bin`)
          .buffer(true)
          .parse((res, cb) => {
            let n = 0;
            res.on('data', (chunk) => (n += chunk.length));
            res.on('end', () => cb(null, n));
          });
        expect(whole.body).toBe(8 * 1024 * 1024);
        expect(Number(whole.headers['content-length'])).toBe(8 * 1024 * 1024);
        // The client has the last byte when the response ends; the server's stream closes the file just after, so a busy runner can still show it open here.
        await descriptorsClosed(big);
        expect(openDescriptors(big)).toEqual([]);
      } finally {
        server.close();
      }
    }, 90000);

    it('serves an empty file without leaving it open', async () => {
      const dir = publish(root, 'good-one');
      fs.writeFileSync(path.join(dir, 'empty.txt'), '');
      const res = await request(app).get(`/api/artifacts/view/${ticketFor('good-one')}/empty.txt`);
      expect(res.status).toBe(200);
      expect(res.headers['content-length']).toBe('0');
      expect(openDescriptors(path.join(dir, 'empty.txt'))).toEqual([]);
    });

    describe('byte ranges, which Safari and iOS need to play audio and video', () => {
      const BYTES = Buffer.from(Array.from({ length: 100 }, (_, i) => i));
      const media = () => {
        const dir = publish(root, 'good-one');
        fs.writeFileSync(path.join(dir, 'clip.mp3'), BYTES);
        return { dir, url: `/api/artifacts/view/${ticketFor('good-one')}/clip.mp3` };
      };
      const binary = (req) =>
        req.buffer(true).parse((res, cb) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      const expectIsolated = (res) => {
        expect(res.headers['content-security-policy']).toBe(
          "sandbox allow-scripts allow-popups allow-forms; frame-ancestors 'self'",
        );
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
      };

      it('answers a request without Range with the whole file and says ranges are accepted', async () => {
        const { url } = media();
        const res = await binary(request(app).get(url));
        expect(res.status).toBe(200);
        expect(res.headers['accept-ranges']).toBe('bytes');
        expect(res.headers['content-type']).toBe('audio/mpeg');
        expect(res.headers['content-length']).toBe('100');
        expect(res.headers['content-range']).toBeUndefined();
        expect(res.body.equals(BYTES)).toBe(true);
        expectIsolated(res);
      });

      it('answers one range with a 206 and exactly those bytes: closed, open-ended, suffix, past the end', async () => {
        const { dir, url } = media();
        for (const [header, start, end] of [
          ['bytes=0-1', 0, 1],
          ['bytes=10-19', 10, 19],
          ['bytes=90-', 90, 99],
          ['bytes=-5', 95, 99],
          ['bytes=98-500', 98, 99],
          ['bytes=-500', 0, 99],
        ]) {
          const res = await binary(request(app).get(url).set('Range', header));
          expect(res.status).toBe(206);
          expect(res.headers['content-range']).toBe(`bytes ${start}-${end}/100`);
          expect(res.headers['content-length']).toBe(String(end - start + 1));
          expect(res.headers['accept-ranges']).toBe('bytes');
          expect(res.body.equals(BYTES.subarray(start, end + 1))).toBe(true);
          expectIsolated(res);
        }
        /** The read stream closes the descriptor just after the last byte is sent, so a busy runner may see it a moment longer. */
        for (let i = 0; i < 50 && openDescriptors(path.join(dir, 'clip.mp3')).length > 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        expect(openDescriptors(path.join(dir, 'clip.mp3'))).toEqual([]);
      });

      it('answers a range that starts past the end, or a zero suffix, with a 416 naming the size, and closes the file', async () => {
        const { dir, url } = media();
        for (const header of ['bytes=100-', 'bytes=200-300', 'bytes=-0']) {
          const res = await binary(request(app).get(url).set('Range', header));
          expect(res.status).toBe(416);
          expect(res.headers['content-range']).toBe('bytes */100');
          expect(res.body.length).toBe(0);
          expectIsolated(res);
        }
        fs.writeFileSync(path.join(dir, 'empty.txt'), '');
        const empty = await request(app)
          .get(`/api/artifacts/view/${ticketFor('good-one')}/empty.txt`)
          .set('Range', 'bytes=0-');
        expect(empty.status).toBe(416);
        expect(empty.headers['content-range']).toBe('bytes */0');
        expect(openDescriptors(path.join(dir, 'clip.mp3'))).toEqual([]);
        expect(openDescriptors(path.join(dir, 'empty.txt'))).toEqual([]);
      });

      it('sends the whole file for what it does not serve as a range: several ranges, a bad header, another unit, If-Range', async () => {
        const { url } = media();
        for (const [name, value] of [
          ['Range', 'bytes=0-9,50-59'],
          ['Range', 'bytes=abc'],
          ['Range', 'bytes=5-2'],
          ['Range', 'bytes=-'],
          ['Range', 'items=0-9'],
        ]) {
          const res = await binary(request(app).get(url).set(name, value));
          expect(res.status).toBe(200);
          expect(res.body.equals(BYTES)).toBe(true);
        }
        const conditional = await binary(
          request(app).get(url).set('Range', 'bytes=0-9').set('If-Range', '"some-etag"'),
        );
        expect(conditional.status).toBe(200);
        expect(conditional.body.equals(BYTES)).toBe(true);
      });

      it('sends a part of a text file as it is behind the app’s compression, so Content-Range names the bytes sent', async () => {
        const dir = publish(root, 'good-one');
        const text = Buffer.from('a line of text that compresses well\n'.repeat(200));
        fs.writeFileSync(path.join(dir, 'notes.txt'), text);
        const zipped = express();
        zipped.use(compression());
        zipped.use('/api/artifacts', router);
        const res = await binary(
          request(zipped)
            .get(`/api/artifacts/view/${ticketFor('good-one')}/notes.txt`)
            .set('Accept-Encoding', 'gzip')
            .set('Range', 'bytes=100-2099'),
        );
        expect(res.status).toBe(206);
        expect(res.headers['content-encoding']).toBeUndefined();
        expect(res.headers['content-range']).toBe(`bytes 100-2099/${text.length}`);
        expect(res.headers['content-length']).toBe('2000');
        expect(res.body.equals(text.subarray(100, 2100))).toBe(true);
      });

      it('checks the ticket before the range', async () => {
        media();
        const res = await request(app)
          .get('/api/artifacts/view/garbage/clip.mp3')
          .set('Range', 'bytes=0-1');
        expect(res.status).toBe(404);
        expect(res.headers['content-range']).toBeUndefined();
      });
    });

    it('does not follow a symlink out of the artifact', async () => {
      const dir = publish(root, 'good-one');
      fs.writeFileSync(path.join(tmp, 'secret.txt'), 'top secret');
      fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(dir, 'leak.txt'));
      fs.symlinkSync(tmp, path.join(dir, 'up'));
      const ticket = ticketFor('good-one');
      for (const target of ['leak.txt', 'up/secret.txt']) {
        const res = await request(app).get(`/api/artifacts/view/${ticket}/${target}`);
        expect(res.status).toBe(404);
        expect(res.text).not.toContain('top secret');
      }
    });

    it('is closed once the artifact is: a valid ticket for a deleted artifact is a 404', async () => {
      const dir = publish(root, 'good-one');
      const ticket = ticketFor('good-one');
      expect((await request(app).get(`/api/artifacts/view/${ticket}/index.html`)).status).toBe(200);
      fs.rmSync(dir, { recursive: true });
      expect((await request(app).get(`/api/artifacts/view/${ticket}/index.html`)).status).toBe(404);
    });
  });

  describe('several users', () => {
    const ACCESS = {
      owner: 'owner@example.com',
      ownerUserId: 'uOwner',
      member: { grants: [], voices: ['*'], connectors: ['*'] },
      roles: [],
    };
    const OWNER = { id: 'uOwner', email: 'owner@example.com' };
    const A = { id: 'uA', email: 'a@example.com' };
    const B = { id: 'uB', email: 'b@example.com' };
    const saved = [
      'TENANT_ACCESS',
      'VERA_IDENTITY_SIGNING_KEY_FILE',
      'VERA_TENANT_ID',
      'TENANT_ARTIFACTS_URL',
      'ARTIFACTS_API_KEY',
    ].map((name) => [name, process.env[name]]);
    let fetchSpy;

    beforeEach(() => {
      process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
      process.env.TENANT_ARTIFACTS_URL = 'http://127.0.0.1:8327';
      process.env.ARTIFACTS_API_KEY = 'service-key';
      Object.assign(process.env, IDENTITY_ENV);
      fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200 });
    });

    afterEach(() => {
      fetchSpy.mockRestore();
      for (const [name, value] of saved) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });

    it('shows a guest only what names it: shared with everyone is the installation, not a guest', async () => {
      publish(root, 'for-all', { userId: 'uA', share: { everyone: true, users: [] } });
      publish(root, 'for-guest', { userId: 'uA', share: { everyone: false, users: ['uGuest'] } });
      publish(root, 'both', { userId: 'uA', share: { everyone: true, users: ['uGuest'] } });
      publish(root, 'private', { userId: 'uA' });
      const guest = { id: 'uGuest', email: 'guest@example.test', role: 'GUEST' };

      mockUser = guest;
      const list = await request(app).get('/api/artifacts/items');
      expect(list.body.items.map((item) => item.slug).sort()).toEqual(['both', 'for-guest']);
      for (const slug of ['for-all', 'private']) {
        expect((await request(app).get(`/api/artifacts/items/${slug}/thumb`)).status).toBe(404);
        expect((await request(app).get(`/api/artifacts/items/${slug}/ticket`)).status).toBe(404);
      }
      expect((await request(app).get('/api/artifacts/items/for-guest/ticket')).status).toBe(200);

      // the same artifact shared with everyone is the people of the installation's
      mockUser = B;
      const peers = await request(app).get('/api/artifacts/items');
      expect(peers.body.items.map((item) => item.slug).sort()).toEqual(['both', 'for-all']);
      expect((await request(app).get('/api/artifacts/items/for-all/ticket')).status).toBe(200);
    });

    it('shows a guest nothing when the tenant layer is off, whoever stamped the artifact', async () => {
      delete process.env.TENANT_ACCESS;
      publish(root, 'unstamped', { userId: undefined });
      publish(root, 'for-all', { userId: 'uA', share: { everyone: true, users: [] } });
      mockUser = { id: 'uGuest', email: 'guest@example.test', role: 'GUEST' };
      expect((await request(app).get('/api/artifacts/items')).body.items).toEqual([]);
      expect((await request(app).get('/api/artifacts/items/unstamped/ticket')).status).toBe(404);
      expect((await request(app).get('/api/artifacts/items/for-all/ticket')).status).toBe(404);
    });

    it("lists only the signed-in person's artifacts, and none of the stamp", async () => {
      publish(root, 'a-sketch', { userId: 'uA' });
      publish(root, 'b-sketch', { userId: 'uB' });
      mockUser = A;
      const asA = await request(app).get('/api/artifacts/items');
      expect(asA.body.items.map((i) => i.slug)).toEqual(['a-sketch']);
      expect(JSON.stringify(asA.body)).not.toContain('userId');
      mockUser = B;
      expect(
        (await request(app).get('/api/artifacts/items')).body.items.map((i) => i.slug),
      ).toEqual(['b-sketch']);
    });

    it("answers another person's thumbnail and ticket exactly as an artifact that does not exist, and marks nothing seen", async () => {
      publish(root, 'a-sketch', { userId: 'uA' });
      fs.writeFileSync(path.join(root, 'a-sketch', 'thumb.png'), PNG);
      mockUser = B;
      const missing = await request(app).get('/api/artifacts/items/missing-one/ticket');
      const theirs = await request(app).get('/api/artifacts/items/a-sketch/ticket');
      expect([theirs.status, theirs.body]).toEqual([missing.status, missing.body]);
      expect((await request(app).get('/api/artifacts/items/a-sketch/thumb')).status).toBe(404);
      expect(fetchSpy).not.toHaveBeenCalled();
      mockUser = A;
      expect((await request(app).get('/api/artifacts/items/a-sketch/thumb')).status).toBe(200);
      const own = await request(app).get('/api/artifacts/items/a-sketch/ticket');
      expect(own.status).toBe(200);
      expect(JSON.stringify(own.body)).not.toContain('userId');
    });

    it('marks an artifact seen at the service as the person who opened it', async () => {
      publish(root, 'a-sketch', { userId: 'uA' });
      mockUser = A;
      await request(app).get('/api/artifacts/items/a-sketch/ticket');
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe('http://127.0.0.1:8327/artifacts/a-sketch/seen');
      const claims = JSON.parse(
        Buffer.from(init.headers['x-vera-identity'].split('.')[1], 'base64url').toString(),
      );
      expect(claims).toMatchObject({ uid: 'uA', aud: 'artifacts' });
    });

    it('gives an artifact with no stamp to nobody, the owner included', async () => {
      publish(root, 'old-one', { userId: undefined });
      for (const user of [A, OWNER]) {
        mockUser = user;
        expect((await request(app).get('/api/artifacts/items')).body.count).toBe(0);
        expect((await request(app).get('/api/artifacts/items/old-one/ticket')).status).toBe(404);
      }
    });

    it('a ticket the owner of the artifact was given opens its files, and no session is asked', async () => {
      publish(root, 'a-sketch', { userId: 'uA' });
      mockUser = A;
      const { path: viewPath } = (await request(app).get('/api/artifacts/items/a-sketch/ticket'))
        .body;
      mockSignedIn = false;
      expect((await request(app).get(viewPath)).status).toBe(200);
    });
  });

  describe('read only', () => {
    it('registers no write verb: a POST, PUT, PATCH or DELETE on any route falls through to a 404', async () => {
      publish(root, 'good-one');
      const ticket = ticketFor('good-one');
      for (const url of [
        '/api/artifacts/items',
        '/api/artifacts/items/good-one/ticket',
        '/api/artifacts/items/good-one/thumb',
        `/api/artifacts/view/${ticket}/index.html`,
        `/api/artifacts/view/${ticket}/`,
      ]) {
        for (const verb of ['post', 'put', 'patch', 'delete']) {
          const res = await request(app)[verb](url);
          expect(res.status).toBe(404);
        }
      }
    });

    it('the route module registers GET handlers only', () => {
      const methods = router.stack.flatMap((layer) => Object.keys(layer.route?.methods ?? {}));
      expect(new Set(methods)).toEqual(new Set(['get']));
    });
  });
});
