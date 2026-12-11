const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const connectAssets = require('../connectAssets');

const ENV = { ...process.env };
let dir;
let app;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-assets-'));
  fs.writeFileSync(path.join(dir, 'connect.sh'), '#!/bin/sh\nORIGIN="${VERA_ORIGIN:-@ORIGIN@}"\n');
  fs.writeFileSync(path.join(dir, 'vera.mjs'), 'export const x = 1;\n');
  process.env.TENANT_CONNECT_DIR = dir;
  app = express();
  app.use(connectAssets);
});

afterAll(() => {
  process.env = ENV;
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  delete process.env.DOMAIN_CLIENT;
});

describe('the files a machine downloads to connect', () => {
  it("serves the installer with this installation's own address in it, with no session and no caching", async () => {
    process.env.DOMAIN_CLIENT = 'https://assistant.example.test/';
    const res = await request(app).get('/connect.sh');
    expect(res.status).toBe(200);
    expect(res.text).toBe('#!/bin/sh\nORIGIN="${VERA_ORIGIN:-https://assistant.example.test}"\n');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-type']).toMatch(/^text\/x-shellscript/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('falls back to the address the request came in on when the install names none', async () => {
    const res = await request(app).get('/connect.sh').set('Host', 'head.example.test:3080');
    expect(res.text).toContain('http://head.example.test:3080}"');
  });

  it('writes only a plain origin into the script, whatever the Host header says', async () => {
    for (const host of ['x"; rm -rf ~; "', 'a b', 'evil.test/$(id)', "h'$(id)"]) {
      const res = await request(app).get('/connect.sh').set('Host', host);
      expect([200, 400]).toContain(res.status);
      expect(res.text).not.toMatch(/rm -rf|\$\(id\)|"; |'\$/);
      if (res.status === 200) {
        expect(res.text).toMatch(
          /^#!\/bin\/sh\nORIGIN="\$\{VERA_ORIGIN:-http:\/\/[A-Za-z0-9.-]+(:\d+)?\}"\n$/,
        );
      }
    }
  });

  it('serves the client as it is', async () => {
    const res = await request(app).get('/connect/vera.mjs');
    expect(res.status).toBe(200);
    expect(res.text).toBe('export const x = 1;\n');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-type']).toMatch(/^text\/javascript/);
  });

  it('gives the client a strong ETag of its text and answers 304 to a matching If-None-Match', async () => {
    const first = await request(app).get('/connect/vera.mjs');
    const etag = first.headers.etag;
    const sha = crypto.createHash('sha256').update('export const x = 1;\n').digest('hex');
    expect(etag).toBe(`"${sha}"`);
    expect((await request(app).get('/connect/vera.mjs')).headers.etag).toBe(etag);

    const same = await request(app).get('/connect/vera.mjs').set('If-None-Match', etag);
    expect(same.status).toBe(304);
    expect(same.text).toBe('');
    expect(same.headers['cache-control']).toBe('no-store');
    expect(same.headers.etag).toBe(etag);

    const other = await request(app).get('/connect/vera.mjs').set('If-None-Match', '"0000"');
    expect(other.status).toBe(200);
    expect(other.text).toBe('export const x = 1;\n');
  });

  it('answers 404 when the product checkout is not mounted, and serves nothing else', async () => {
    process.env.TENANT_CONNECT_DIR = path.join(dir, 'missing');
    expect((await request(app).get('/connect.sh')).status).toBe(404);
    expect((await request(app).get('/connect/vera.mjs')).status).toBe(404);
    process.env.TENANT_CONNECT_DIR = dir;
    expect((await request(app).get('/connect/connect.sh')).status).toBe(404);
    expect((await request(app).get('/connect/package.json')).status).toBe(404);
    expect((await request(app).get('/connect/../vera.mjs')).status).toBe(404);
  });
});
