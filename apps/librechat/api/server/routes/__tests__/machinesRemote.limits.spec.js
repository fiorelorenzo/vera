const express = require('express');
const request = require('supertest');

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
/** The pairing's database is not under test here: every request that gets past the limiters finds nothing. */
const mockPairing = {
  requestPairing: jest.fn(async () => null),
  pollPairing: jest.fn(async () => ({ status: 'pending' })),
};
jest.mock('~/server/services/machines', () => ({
  ...mockPairing,
  cleanText: (value) => (typeof value === 'string' && value !== '' ? value : null),
  parseAgents: () => [],
  authenticateKey: jest.fn(),
}));

const machinesRemote = require('../machinesRemote');

const TICKET = (n) => `vt_${String(n).padStart(64, '0')}`;
const TOKEN = (n) => `vp_${String(n).padStart(64, '0')}`;
const pair = (app, ticket, ip) =>
  request(app)
    .post('/api/machines/remote/pair')
    .set('X-Forwarded-For', ip)
    .send({ ticket, hostname: 'laptop', os: 'linux' });
const poll = (app, pollToken, ip) =>
  request(app)
    .post('/api/machines/remote/pair/poll')
    .set('X-Forwarded-For', ip)
    .send({ pollToken });

/** A fresh app (and so fresh limiter stores) per test would need a fresh module registry; the tests use disjoint tickets and addresses instead. */
const app = express();
app.set('trust proxy', true);
app.use('/api/machines/remote', machinesRemote);
app.use(express.json());

describe('the pairing calls are limited by the secret and by the address', () => {
  it('stops a ticket after five attempts, from any address', async () => {
    for (let i = 0; i < 5; i += 1) {
      expect((await pair(app, TICKET(1), `198.51.100.${i + 1}`)).status).toBe(404);
    }
    const sixth = await pair(app, TICKET(1), '198.51.100.9');
    expect(sixth.status).toBe(429);
    expect(sixth.body.code).toBe('rate_limited');
    expect((await pair(app, TICKET(2), '198.51.100.9')).status).toBe(404);
  });

  it('stops an address after twenty attempts, whatever the tickets', async () => {
    for (let i = 0; i < 20; i += 1) {
      expect((await pair(app, TICKET(100 + i), '203.0.113.7')).status).toBe(404);
    }
    expect((await pair(app, TICKET(200), '203.0.113.7')).status).toBe(429);
    expect((await pair(app, TICKET(201), '203.0.113.8')).status).toBe(404);
  });

  it('stops a poll token after four hundred polls and an address after six hundred', async () => {
    for (let i = 0; i < 400; i += 1) {
      expect((await poll(app, TOKEN(1), '192.0.2.1')).status).toBe(200);
    }
    expect((await poll(app, TOKEN(1), '192.0.2.2')).status).toBe(429);
    expect((await poll(app, TOKEN(2), '192.0.2.2')).status).toBe(200);
    for (let i = 0; i < 600; i += 1) {
      expect((await poll(app, TOKEN(10 + i), '192.0.2.3')).status).toBe(200);
    }
    expect((await poll(app, TOKEN(900), '192.0.2.3')).status).toBe(429);
  }, 60_000);
});
