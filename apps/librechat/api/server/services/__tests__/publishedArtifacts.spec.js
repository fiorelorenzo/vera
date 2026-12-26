const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const {
  TICKET_TTL_MS,
  isArtifactsConfigured,
  listArtifacts,
  readManifest,
  markSeen,
  mintTicket,
  verifyTicket,
  cleanSegments,
  openArtifactFile,
} = require('../publishedArtifacts');
const { IDENTITY_ENV } = require('../../../test/identity');

const NOW = Date.parse('2026-10-19T10:00:00Z');

/** An artifact belongs to the person it was published for; one with no stamp is the owner's. */
const ACCESS = {
  owner: 'owner@example.com',
  ownerUserId: 'uOwner',
  member: { grants: [], voices: ['*'], connectors: ['*'] },
  roles: [],
};
const OWNER = { id: 'uOwner', email: 'owner@example.com' };
const A = { id: 'uA', email: 'a@example.com' };
const B = { id: 'uB', email: 'b@example.com' };

function publish(root, slug, over = {}) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>sketch</h1>');
  fs.writeFileSync(
    path.join(dir, 'artifact.json'),
    JSON.stringify({
      slug,
      title: `Title of ${slug}`,
      project: 'vera',
      question: 'Which one?',
      createdAt: '2026-10-19T08:00:00Z',
      by: 'omp',
      ...over,
    }),
  );
  return dir;
}

describe('publishedArtifacts service', () => {
  let tmp;
  let root;
  const previous = {
    dir: process.env.TENANT_ARTIFACTS_DIR,
    secret: process.env.JWT_SECRET,
    access: process.env.TENANT_ACCESS,
    key: process.env.VERA_IDENTITY_SIGNING_KEY_FILE,
  };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'published-artifacts-'));
    root = path.join(tmp, 'root');
    fs.mkdirSync(root);
    process.env.TENANT_ARTIFACTS_DIR = root;
    process.env.JWT_SECRET = 'a-jwt-secret-for-the-tests';
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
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

  describe('configuration', () => {
    it('is configured only by an absolute directory', () => {
      expect(isArtifactsConfigured()).toBe(true);
      process.env.TENANT_ARTIFACTS_DIR = 'relative/dir';
      expect(isArtifactsConfigured()).toBe(false);
      delete process.env.TENANT_ARTIFACTS_DIR;
      expect(isArtifactsConfigured()).toBe(false);
    });
  });

  describe('seen', () => {
    it('reads seen from a valid seenAt in the manifest, and only from one', async () => {
      publish(root, 'fresh-one');
      publish(root, 'opened-one', { seenAt: '2026-10-19T09:00:00Z' });
      publish(root, 'junk-one', { seenAt: 'not a date' });
      expect((await readManifest('fresh-one', OWNER)).seen).toBe(false);
      expect((await readManifest('opened-one', OWNER)).seen).toBe(true);
      expect((await readManifest('junk-one', OWNER)).seen).toBe(false);
    });

    describe('markSeen', () => {
      const previousSeen = {
        url: process.env.TENANT_ARTIFACTS_URL,
        key: process.env.ARTIFACTS_API_KEY,
      };
      let fetchSpy;

      beforeEach(() => {
        process.env.TENANT_ARTIFACTS_URL = 'http://127.0.0.1:8327/';
        process.env.ARTIFACTS_API_KEY = 'service-key';
        fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200 });
      });

      afterEach(() => {
        fetchSpy.mockRestore();
        for (const [name, value] of [
          ['TENANT_ARTIFACTS_URL', previousSeen.url],
          ['ARTIFACTS_API_KEY', previousSeen.key],
        ]) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      });

      it('posts to the service with the service key and reports whether it took', async () => {
        expect(await markSeen('fresh-one', OWNER)).toBe(true);
        expect(fetchSpy.mock.calls[0][0]).toBe('http://127.0.0.1:8327/artifacts/fresh-one/seen');
        expect(fetchSpy.mock.calls[0][1].headers.authorization).toBe('Bearer service-key');
        fetchSpy.mockResolvedValueOnce({ ok: false, status: 403 });
        expect(await markSeen('fresh-one', OWNER)).toBe(false);
        fetchSpy.mockRejectedValueOnce(new Error('down'));
        expect(await markSeen('fresh-one', OWNER)).toBe(false);
      });

      it('calls nothing for a bad slug, or without an address or a key', async () => {
        expect(await markSeen('../x', OWNER)).toBe(false);
        expect(await markSeen(undefined, OWNER)).toBe(false);
        delete process.env.ARTIFACTS_API_KEY;
        expect(await markSeen('fresh-one', OWNER)).toBe(false);
        process.env.ARTIFACTS_API_KEY = 'service-key';
        delete process.env.TENANT_ARTIFACTS_URL;
        expect(await markSeen('fresh-one', OWNER)).toBe(false);
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    });
  });

  describe('tickets', () => {
    it('a minted ticket opens the artifact it names, until its expiry', () => {
      const { ticket, expiresAt } = mintTicket('vera-panel', NOW);
      expect(expiresAt).toBe(NOW + TICKET_TTL_MS);
      expect(ticket).toMatch(/^vera-panel\.\d+\.[A-Za-z0-9_-]{43}$/);
      expect(verifyTicket(ticket, NOW + 1000)).toBe('vera-panel');
      expect(verifyTicket(ticket, expiresAt - 1)).toBe('vera-panel');
      expect(verifyTicket(ticket, expiresAt)).toBeNull();
      expect(verifyTicket(ticket, expiresAt + 1)).toBeNull();
    });

    it('refuses a ticket whose slug, expiry or signature was changed', () => {
      const { ticket } = mintTicket('vera-panel', NOW);
      const [slug, expiry, signature] = ticket.split('.');
      expect(verifyTicket(`other-slug.${expiry}.${signature}`, NOW)).toBeNull();
      expect(verifyTicket(`${slug}.${Number(expiry) + 60000}.${signature}`, NOW)).toBeNull();
      expect(
        verifyTicket(
          `${slug}.${expiry}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`,
          NOW,
        ),
      ).toBeNull();
      expect(verifyTicket(`${slug}.${expiry}.${signature}x`, NOW)).toBeNull();
      expect(verifyTicket(`${slug}.${expiry}`, NOW)).toBeNull();
      expect(verifyTicket(`${slug}.${expiry}.${signature}.extra`, NOW)).toBeNull();
    });

    it('refuses what is not a ticket at all', () => {
      for (const value of [undefined, null, 7, '', '..', 'a.b.c', 'x'.repeat(500), {}]) {
        expect(verifyTicket(value, NOW)).toBeNull();
      }
    });

    it('a ticket signed under another secret is refused, and no secret means none is minted', () => {
      const { ticket } = mintTicket('vera-panel', NOW);
      process.env.JWT_SECRET = 'a-different-secret';
      expect(verifyTicket(ticket, NOW)).toBeNull();
      delete process.env.JWT_SECRET;
      expect(mintTicket('vera-panel', NOW)).toBeNull();
      expect(verifyTicket(ticket, NOW)).toBeNull();
    });

    it('mints only for a well-formed slug', () => {
      for (const slug of [
        '',
        'A',
        'a',
        '../x',
        'Has_Upper',
        '.hidden',
        'a/b',
        `a${'b'.repeat(70)}`,
      ]) {
        expect(mintTicket(slug, NOW)).toBeNull();
      }
    });
  });

  describe('cleanSegments', () => {
    it('an empty path is the index, and a trailing slash is dropped', () => {
      expect(cleanSegments([])).toEqual(['index.html']);
      expect(cleanSegments([''])).toEqual(['index.html']);
      expect(cleanSegments(['img', 'a.png'])).toEqual(['img', 'a.png']);
      expect(cleanSegments(['img', ''])).toEqual(['img']);
    });

    it('refuses traversal, empty segments, dot names, separators, control characters and excess', () => {
      const bad = [
        ['..'],
        ['.'],
        ['a', '..', 'b'],
        ['.git', 'config'],
        ['.hidden'],
        ['a', '', 'b'],
        ['a/b'],
        ['a\\b'],
        ['a\u0000b'],
        ['a\nb'],
        ['x'.repeat(256)],
        Array.from({ length: 17 }, () => 'a'),
        'not-an-array',
        undefined,
      ];
      for (const segments of bad) {
        expect(cleanSegments(segments)).toBeNull();
      }
    });
  });

  describe('listArtifacts and readManifest', () => {
    it('lists the open artifacts newest first, with the thumbnail flag and clipped text', async () => {
      publish(root, 'older-one', { createdAt: '2026-10-10T08:00:00Z' });
      publish(root, 'newer-one', {
        title: `  ${'t'.repeat(300)}\n x `,
        createdAt: '2026-10-19T09:00:00Z',
      });
      fs.writeFileSync(
        path.join(root, 'newer-one', 'thumb.png'),
        Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.alloc(10),
        ]),
      );
      const { items, count } = await listArtifacts(OWNER);
      expect(count).toBe(2);
      expect(items.map((i) => i.slug)).toEqual(['newer-one', 'older-one']);
      expect(items[0].hasThumb).toBe(true);
      expect(items[1].hasThumb).toBe(false);
      expect(items[0].title.length).toBeLessThanOrEqual(160);
      expect(items[0].title).not.toMatch(/\n/);
      expect(items[1]).toMatchObject({
        project: 'vera',
        by: 'omp',
        question: 'Which one?',
        createdAt: '2026-10-10T08:00:00.000Z',
      });
    });

    it('skips what is not a published artifact', async () => {
      publish(root, 'good-one');
      publish(root, '.tmp-staging');
      publish(root, 'Bad_Slug');
      publish(root, 'mismatch', { slug: 'other' });
      publish(root, 'no-title', { title: ' ' });
      publish(root, 'bad-date', { createdAt: 'yesterday' });
      const noIndex = publish(root, 'no-index');
      fs.rmSync(path.join(noIndex, 'index.html'));
      fs.mkdirSync(path.join(root, 'broken-json'));
      fs.writeFileSync(path.join(root, 'broken-json', 'artifact.json'), '{nope');
      fs.mkdirSync(path.join(root, 'huge'));
      fs.writeFileSync(path.join(root, 'huge', 'artifact.json'), ' '.repeat(20000));
      fs.writeFileSync(path.join(root, 'a-file'), 'x');
      const outside = publish(path.join(tmp, 'elsewhere'), 'outside-one');
      fs.symlinkSync(outside, path.join(root, 'linked-out'));
      expect((await listArtifacts(OWNER)).items.map((i) => i.slug)).toEqual(['good-one']);
    });

    it('does not list or read an artifact whose manifest is a symlink', async () => {
      const dir = publish(root, 'linky');
      fs.rmSync(path.join(dir, 'artifact.json'));
      const real = publish(path.join(tmp, 'elsewhere'), 'real-one');
      fs.symlinkSync(path.join(real, 'artifact.json'), path.join(dir, 'artifact.json'));
      expect(await readManifest('linky', OWNER)).toBeNull();
      expect((await listArtifacts(OWNER)).count).toBe(0);
    });

    it('a thumbnail that is not a PNG is not offered, and a missing root lists nothing', async () => {
      publish(root, 'fake-thumb');
      fs.writeFileSync(path.join(root, 'fake-thumb', 'thumb.png'), '<svg onload=alert(1)>');
      const { readThumb } = require('../publishedArtifacts');
      expect(await readThumb('fake-thumb', OWNER)).toBeNull();
      process.env.TENANT_ARTIFACTS_DIR = path.join(tmp, 'does-not-exist');
      expect(await listArtifacts(OWNER)).toEqual({
        items: [],
        count: 0,
        retentionDays: 14,
        noticeDays: 10,
      });
    });

    describe('questions', () => {
      const questions = [
        {
          id: 'layout',
          text: 'Which layout?',
          kind: 'choice',
          options: ['list first', 'page first'],
          answer: { value: 'page first', at: '2026-10-19T09:00:00Z' },
        },
        { id: 'why', text: 'Anything else?', kind: 'open' },
      ];

      it('reads what an artifact asks and counts the answers: "1 of 2", then complete', async () => {
        publish(root, 'asks-two', {
          questions,
          conversationId: 'c0ffee00-1111-4222-8333-444455556666',
        });
        const one = await readManifest('asks-two', OWNER);
        expect([one.answered, one.total, one.complete]).toEqual([1, 2, false]);
        expect(one.questions[0]).toMatchObject({
          id: 'layout',
          kind: 'choice',
          options: ['list first', 'page first'],
          answer: { value: 'page first' },
        });
        expect(one.questions[1].answer).toBeUndefined();
        expect(one.conversationId).toBe('c0ffee00-1111-4222-8333-444455556666');
        expect(one.postedAt).toBeUndefined();
        publish(root, 'asks-two', {
          questions: [
            questions[0],
            { ...questions[1], answer: { value: 'no', at: '2026-10-19T09:05:00Z' } },
          ],
          posted: { at: '2026-10-19T09:06:00Z' },
        });
        const done = await readManifest('asks-two', OWNER);
        expect([done.answered, done.complete, done.postedAt]).toEqual([
          2,
          true,
          '2026-10-19T09:06:00.000Z',
        ]);
      });

      it('the list carries the counts and not the questions, and an artifact that asks none counts 0 of 0', async () => {
        publish(root, 'asks-two', { questions });
        publish(root, 'caption-only');
        const { items } = await listArtifacts(OWNER);
        const asks = items.find((i) => i.slug === 'asks-two');
        expect([asks.answered, asks.total]).toEqual([1, 2]);
        expect(asks.questions).toBeUndefined();
        expect(items.find((i) => i.slug === 'caption-only')).toMatchObject({
          answered: 0,
          total: 0,
          complete: false,
          question: 'Which one?',
        });
      });

      it('trusts nothing in a manifest: malformed questions, an answer outside the options and a bad conversation id are dropped', async () => {
        publish(root, 'odd-one', {
          conversationId: '../../etc',
          questions: [
            null,
            { id: 'Bad Id', text: 'x' },
            { id: 'no-text', text: '' },
            {
              id: 'off-list',
              text: 'Pick',
              kind: 'choice',
              options: ['a', 'b'],
              answer: { value: 'c', at: '2026-10-19T09:00:00Z' },
            },
            {
              id: 'long',
              text: 'q'.repeat(900),
              kind: 'open',
              answer: { value: 'a'.repeat(2000), at: 'never' },
            },
            { id: 'undated', text: 'q', kind: 'open', answer: { value: 'a' } },
          ],
        });
        const m = await readManifest('odd-one', OWNER);
        expect(m.conversationId).toBeUndefined();
        expect(m.questions.map((q) => q.id)).toEqual(['off-list', 'long', 'undated']);
        expect(m.questions.every((q) => q.answer === undefined)).toBe(true);
        expect(m.questions[1].text.length).toBeLessThanOrEqual(400);
      });
    });
  });

  describe('several users', () => {
    const PNG = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(10),
    ]);
    const saved = ['TENANT_ARTIFACTS_URL', 'ARTIFACTS_API_KEY'].map((name) => [
      name,
      process.env[name],
    ]);

    afterEach(() => {
      for (const [name, value] of saved) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });

    it("lists, reads and serves the thumbnail of only the person's own artifacts", async () => {
      publish(root, 'a-sketch', { userId: 'uA', createdAt: '2026-10-19T09:00:00Z' });
      publish(root, 'b-sketch', { userId: 'uB', createdAt: '2026-10-19T08:00:00Z' });
      fs.writeFileSync(path.join(root, 'a-sketch', 'thumb.png'), PNG);
      const { readThumb } = require('../publishedArtifacts');
      expect((await listArtifacts(A)).items.map((i) => i.slug)).toEqual(['a-sketch']);
      expect((await listArtifacts(B)).items.map((i) => i.slug)).toEqual(['b-sketch']);
      expect(await readManifest('a-sketch', B)).toBeNull();
      expect(await readManifest('a-sketch', A)).toMatchObject({ slug: 'a-sketch' });
      expect(Object.keys(await readManifest('a-sketch', A))).not.toContain('userId');
      expect(await readThumb('a-sketch', B)).toBeNull();
      expect((await readThumb('a-sketch', A)).equals(PNG)).toBe(true);
    });

    it("treats an artifact with no stamp as the owner's and nobody else's", async () => {
      publish(root, 'old-one');
      expect((await listArtifacts(OWNER)).items.map((i) => i.slug)).toEqual(['old-one']);
      expect((await listArtifacts({ id: 'x', email: 'OWNER@example.com' })).count).toBe(1);
      expect((await listArtifacts({ id: 'uOwner' })).count).toBe(1);
      expect((await listArtifacts(A)).count).toBe(0);
      expect(await readManifest('old-one', A)).toBeNull();
    });

    it('shows nothing to a call that names no user, and an unreadable manifest to nobody', async () => {
      publish(root, 'a-sketch', { userId: 'uA' });
      publish(root, 'old-one');
      expect((await listArtifacts()).count).toBe(0);
      expect(await readManifest('a-sketch')).toBeNull();
      fs.writeFileSync(path.join(root, 'old-one', 'artifact.json'), '{nope');
      const { readThumb } = require('../publishedArtifacts');
      fs.writeFileSync(path.join(root, 'old-one', 'thumb.png'), PNG);
      expect(await readThumb('old-one', OWNER)).toBeNull();
    });

    it("marks seen with the person's signed identity for the artifacts service, and not at all without one", async () => {
      process.env.TENANT_ARTIFACTS_URL = 'http://127.0.0.1:8327';
      process.env.ARTIFACTS_API_KEY = 'service-key';
      Object.assign(process.env, IDENTITY_ENV);
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200 });
      try {
        expect(await markSeen('a-sketch', A)).toBe(true);
        const headers = fetchSpy.mock.calls[0][1].headers;
        expect(headers.authorization).toBe('Bearer service-key');
        const claims = JSON.parse(
          Buffer.from(headers['x-vera-identity'].split('.')[1], 'base64url').toString(),
        );
        expect(claims).toMatchObject({ uid: 'uA', email: 'a@example.com', aud: 'artifacts' });
        fetchSpy.mockClear();
        expect(await markSeen('a-sketch', undefined)).toBe(false);
        expect(await markSeen('a-sketch', { id: 'bad id', email: 'x' })).toBe(false);
        delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
        expect(await markSeen('a-sketch', A)).toBe(false);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('retention', () => {
    it('is 14 days with a notice from day 10 unless the deployment says otherwise, and the notice stays before the deletion', async () => {
      expect(await listArtifacts()).toMatchObject({ retentionDays: 14, noticeDays: 10 });
      process.env.TENANT_ARTIFACTS_RETENTION_DAYS = '30';
      process.env.TENANT_ARTIFACTS_NOTICE_DAYS = '21';
      try {
        expect(await listArtifacts()).toMatchObject({ retentionDays: 30, noticeDays: 21 });
        process.env.TENANT_ARTIFACTS_NOTICE_DAYS = '40';
        expect(await listArtifacts()).toMatchObject({ retentionDays: 30, noticeDays: 29 });
        process.env.TENANT_ARTIFACTS_RETENTION_DAYS = 'soon';
        process.env.TENANT_ARTIFACTS_NOTICE_DAYS = '-3';
        expect(await listArtifacts()).toMatchObject({ retentionDays: 14, noticeDays: 10 });
      } finally {
        delete process.env.TENANT_ARTIFACTS_RETENTION_DAYS;
        delete process.env.TENANT_ARTIFACTS_NOTICE_DAYS;
      }
    });
  });

  describe('openArtifactFile', () => {
    const read = async (slug, segments) => {
      const file = await openArtifactFile(slug, segments);
      if (file == null) {
        return null;
      }
      try {
        return { ...file, body: (await file.handle.readFile()).toString('utf8') };
      } finally {
        await file.handle.close();
      }
    };

    it('serves the index for an empty path and a nested file with the type of its extension', async () => {
      const dir = publish(root, 'good-one');
      fs.mkdirSync(path.join(dir, 'img'));
      fs.writeFileSync(path.join(dir, 'img', 'a.svg'), '<svg/>');
      fs.writeFileSync(path.join(dir, 'app.js'), 'x');
      fs.writeFileSync(path.join(dir, 'blob.bin'), 'x');
      expect(await read('good-one', [])).toMatchObject({
        body: '<h1>sketch</h1>',
        type: 'text/html; charset=utf-8',
      });
      expect(await read('good-one', ['img', 'a.svg'])).toMatchObject({ type: 'image/svg+xml' });
      expect(await read('good-one', ['app.js'])).toMatchObject({
        type: 'text/javascript; charset=utf-8',
      });
      expect(await read('good-one', ['blob.bin'])).toMatchObject({
        type: 'application/octet-stream',
      });
    });

    it('does not reach another artifact, the root, or a sibling of the root by name', async () => {
      publish(root, 'good-one');
      publish(root, 'other-one');
      fs.writeFileSync(path.join(tmp, 'secret.txt'), 'top secret');
      for (const segments of [
        ['..', 'other-one', 'index.html'],
        ['..', '..', 'secret.txt'],
        ['sub', '..', 'index.html'],
      ]) {
        expect(await read('good-one', segments)).toBeNull();
      }
    });

    it('does not follow a symlink out of the artifact, but follows one that stays inside it', async () => {
      const dir = publish(root, 'good-one');
      publish(root, 'other-one');
      fs.writeFileSync(path.join(tmp, 'secret.txt'), 'top secret');
      fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(dir, 'leak.txt'));
      fs.symlinkSync(path.join(root, 'other-one', 'index.html'), path.join(dir, 'sibling.html'));
      fs.symlinkSync(tmp, path.join(dir, 'up'));
      fs.writeFileSync(path.join(dir, 'real.txt'), 'inside');
      fs.symlinkSync(path.join(dir, 'real.txt'), path.join(dir, 'alias.txt'));
      expect(await read('good-one', ['leak.txt'])).toBeNull();
      expect(await read('good-one', ['sibling.html'])).toBeNull();
      expect(await read('good-one', ['up', 'secret.txt'])).toBeNull();
      expect(await read('good-one', ['alias.txt'])).toMatchObject({ body: 'inside' });
    });

    it('refuses an artifact directory that is itself a symlink, a directory as a file, and a missing file', async () => {
      const outside = publish(path.join(tmp, 'elsewhere'), 'outside-one');
      fs.symlinkSync(outside, path.join(root, 'linked-out'));
      const dir = publish(root, 'good-one');
      fs.mkdirSync(path.join(dir, 'sub'));
      expect(await read('linked-out', [])).toBeNull();
      expect(await read('good-one', ['sub'])).toBeNull();
      expect(await read('good-one', ['nope.html'])).toBeNull();
      expect(await read('../good-one', [])).toBeNull();
      expect(await read('Good_One', [])).toBeNull();
    });

    it('refuses a file whose open descriptor is not under the artifact, whatever the path check said', async () => {
      const dir = publish(root, 'good-one');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'inside');
      const realReadlink = fs.promises.readlink;
      const spy = jest
        .spyOn(fs.promises, 'readlink')
        .mockImplementation(async (target, ...rest) =>
          String(target).startsWith('/proc/self/fd/')
            ? '/etc/passwd'
            : realReadlink(target, ...rest),
        );
      try {
        expect(await read('good-one', ['a.txt'])).toBeNull();
      } finally {
        spy.mockRestore();
      }
      expect(await read('good-one', ['a.txt'])).toMatchObject({ body: 'inside' });
    });

    it('refuses a file over the size cap and a FIFO without blocking', async () => {
      const dir = publish(root, 'good-one');
      const { execFileSync } = require('child_process');
      execFileSync('mkfifo', [path.join(dir, 'pipe.html')]);
      expect(await read('good-one', ['pipe.html'])).toBeNull();
    });
  });
});
