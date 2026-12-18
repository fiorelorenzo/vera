const express = require('express');
const request = require('supertest');
const { GONE_PREFIXES, mountCodingGone } = require('../codingGone');

describe('retired coding routes', () => {
  const app = express();
  mountCodingGone(app);
  app.get('/api/tenant/usage', (req, res) => res.json({ ok: true }));

  it.each(GONE_PREFIXES)('%s and everything under it answers 404', async (prefix) => {
    for (const method of ['get', 'post', 'delete']) {
      await request(app)[method](prefix).expect(404);
      await request(app)[method](`${prefix}/anything/deeper`).expect(404);
    }
  });

  it('leaves the other tenant routes alone', async () => {
    await request(app).get('/api/tenant/usage').expect(200);
  });

  it('covers the three routes the card names', () => {
    expect(GONE_PREFIXES).toEqual(
      expect.arrayContaining(['/api/approvals', '/api/tenant/runs', '/api/tenant/github']),
    );
  });
});
