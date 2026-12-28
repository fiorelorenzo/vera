const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    const email = req.get('x-test-user');
    if (!email) {
      return res.status(401).end();
    }
    req.user = { email };
    return next();
  },
}));
jest.mock('~/server/services/tenantAccess', () => ({
  settingsAccess: (user) => ({ read: user.email === 'admin@example.test' }),
}));

const tenantGuide = require('../tenantGuide');

const ENV = { ...process.env };
const FILES = {
  'use/README.md': '# Use\n\n[Chat](chat.md), [Files](files.md), [in Italian](it/README.md)\n',
  'use/chat.md': '# Your chat\n\nPress Send.\n',
  'use/files.md': '# Files\n\nOpen Files.\n',
  'use/it/README.md': '# Usare\n\n[File](files.md), [Chat](chat.md)\n',
  'use/it/chat.md': '# La tua chat\n',
  'use/it/files.md': '# I file\n',
  'use/img/files.it.png': 'png',
  'administer/README.md': '# Administer\n\n[People](people.md), [Reference](reference.md)\n',
  'administer/people.md': '# People\n',
  'administer/reference.md': '<!-- reference: English only -->\n\n# Reference\n',
};

let dir;
let app;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-'));
  for (const [name, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  process.env.TENANT_GUIDE_DIR = dir;
  app = express();
  app.use(tenantGuide);
});

afterAll(() => {
  process.env = ENV;
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = (email, query = '') => request(app).get(`/${query}`).set('x-test-user', email);
const ids = (res) => res.body.pages.map((page) => page.id);

describe('the guide inside the head', () => {
  it('asks a session for the pages', async () => {
    expect((await request(app).get('/')).status).toBe(401);
  });

  it("keeps the administrators' pages from who cannot read the settings", async () => {
    expect(ids(await read('sam@example.test'))).toEqual(['use/chat', 'use/files']);
    expect(ids(await read('admin@example.test'))).toEqual([
      'use/chat',
      'use/files',
      'administer/people',
    ]);
  });

  it("answers in the person's language, in that index's order, with each page's title", async () => {
    const res = await read('sam@example.test', '?lang=it-IT');
    expect(res.body.pages.map((page) => page.title)).toEqual(['I file', 'La tua chat']);
  });

  it('serves a picture with no session, and nothing that is not one', async () => {
    expect((await request(app).get('/img/files.it.png')).status).toBe(200);
    expect((await request(app).get('/img/..%2Fchat.md')).status).toBe(404);
    expect((await request(app).get('/img/none.en.png')).status).toBe(404);
  });
});
