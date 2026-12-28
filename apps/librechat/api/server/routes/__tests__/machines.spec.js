const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

/** The session is a header: `id:email`. */
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    const raw = req.headers['x-test-user'];
    if (!raw) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    const [id, email] = String(raw).split(':');
    req.user = { id, email, role: 'USER' };
    return next();
  },
}));
/** The sections a test hides from every person (`canSee` is the head's own check, which a spec of its own covers). */
const mockSections = { hidden: new Set() };
/** The kinds of their own account every person is refused (`cannotConnect`, covered by the access spec). */
const mockRefused = [];
jest.mock('~/server/services/tenantAccess', () => {
  const canSee = (_user, section) => !mockSections.hidden.has(section);
  return {
    canSee,
    cannotConnect: () => mockRefused,
    permissionFrom: () => 'owner@example.com',
    requireSection: (section) => (req, res, next) =>
      canSee(req.user, section)
        ? next()
        : res.status(403).json({ code: 'SECTION_NOT_GRANTED', section }),
  };
});
jest.mock('~/server/middleware/limiters/machinePairLimiters', () => {
  const pass = (_req, _res, next) => next();
  return {
    pairAddressLimiter: pass,
    pairTicketLimiter: pass,
    pollAddressLimiter: pass,
    pollTokenLimiter: pass,
  };
});
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
const mockTell = jest.fn();
jest.mock('~/server/services/outside/notices', () => ({ tell: (...args) => mockTell(...args) }));

const machinesRemote = require('../machinesRemote');
const machinesRouter = require('../machines');
const { Machine, MachinePairing } = require('~/db/models');
const { sha256, slugOf, sweepKeys } = require('~/server/services/machines');
const { IDENTITY_ENV, coreVerify } = require('../../../test/identity');

const ADA = { id: '65f0c0ffee0123456789abcd', email: 'ada@example.com' };
const SAM = { id: '65f0c0ffee0123456789abce', email: 'sam@example.com' };
const asUser = (user) => ({ 'x-test-user': `${user.id}:${user.email}` });
const ENV = { ...process.env };
const BOOT_TIMEOUT_MS = 120_000;
const realFetch = global.fetch;

let mongod;
let gate;
let skills;
let seen;
let app;
/** What a loopback upstream answers instead of `{ from }`, by label, from the URL it was asked. */
const replies = {};
/** Resolves when the upstream's connection of a held stream (`?hold=1`) is closed; null when none is open. */
let heldClosed = null;

/** What the skills service answers for the library's history: skill commits and the commits of the always-on text. */
const HISTORY = [
  { commit: 'a1', subject: 'skill(people/p/checking-ci): create', op: 'create' },
  { commit: 'b2', subject: 'rules(rules/rules.md): update', op: 'rules' },
  { commit: 'c3', subject: 'rules(people/p/machines/devbox/notes.md): update', op: 'notes' },
  { commit: 'd4', subject: 'rules(people/p): propose abc', op: 'propose' },
  { commit: 'e5', subject: 'skill(people/p/checking-ci): update', op: 'edit' },
  { commit: 'f6', subject: 'rules(people/p): approve abc', op: 'approve' },
  { commit: 'g7', subject: 'rules(people/p): refuse abd', op: 'refuse' },
];

/** A loopback upstream that records what it is sent. */
function upstream(label) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        label,
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      if (req.url.includes('hold=1')) {
        heldClosed = new Promise((resolve) => res.on('close', resolve));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: first\n\n');
        return;
      }
      if (label === 'skills' && !replies.skills && req.url.startsWith('/v1/library/history')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ entries: HISTORY }));
      }
      if (req.headers['if-none-match'] === '"same"') {
        res.writeHead(304, { etag: '"same"' });
        return res.end();
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-upstream': label,
        etag: '"new"',
      });
      return res.end(JSON.stringify(replies[label]?.(req.url) ?? { from: label }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await mongoose.connection.db
    .collection('users')
    .insertMany(
      [ADA, SAM].map((user) => ({ _id: new mongoose.Types.ObjectId(user.id), email: user.email })),
    );
  await Machine.syncIndexes();
  await MachinePairing.syncIndexes();
  gate = await upstream('gate');
  skills = await upstream('skills');
  process.env.TENANT_MEMORY_GATE_URL = urlOf(gate);
  process.env.MEMORY_GATE_KEY = 'gate-secret-'.padEnd(40, 'x');
  process.env.TENANT_SKILLS_URL = urlOf(skills);
  process.env.SKILLS_API_KEY = 'skills-bearer';
  Object.assign(process.env, IDENTITY_ENV);
  process.env.DOMAIN_CLIENT = 'https://vera.example.test/';
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: ADA.email,
    ownerUserId: ADA.id,
    memoryServer: { identity: 'acme' },
  });
  app = express();
  /** As in `index.js`: the relay before the body parsers, the session routes after. */
  app.use('/api/machines/remote', machinesRemote);
  app.use(express.json());
  app.use('/api/machines', machinesRouter);
}, BOOT_TIMEOUT_MS);

afterAll(async () => {
  process.env = ENV;
  await mongoose.disconnect();
  await mongod.stop();
  await Promise.all(
    [gate, skills].map(
      (s) =>
        new Promise((resolve) => {
          /** A held stream (`?hold=1`) keeps its connection open until it is cut. */
          s.closeAllConnections();
          s.close(resolve);
        }),
    ),
  );
});

beforeEach(async () => {
  seen = [];
  delete replies.skills;
  mockSections.hidden = new Set();
  heldClosed = null;
  delete global.fetch;
  await Machine.deleteMany({});
  await MachinePairing.deleteMany({});
});

const makeTicket = (user, body = { name: 'Work laptop' }) =>
  request(app).post('/api/machines/tickets').set(asUser(user)).send(body);

const askToPair = (ticket, extra = {}) =>
  request(app)
    .post('/api/machines/remote/pair')
    .send({
      ticket,
      hostname: 'laptop.local',
      os: 'linux',
      agents: [{ name: 'omp', version: '1.2' }],
      ...extra,
    });

const poll = (pollToken) => request(app).post('/api/machines/remote/pair/poll').send({ pollToken });

/** A whole pairing for `user`: the machine ends up with a key. */
async function connect(user, body = { name: 'Work laptop' }) {
  const ticket = (await makeTicket(user, body)).body.ticket;
  const asked = (await askToPair(ticket)).body;
  const requests = (await request(app).get('/api/machines/requests').set(asUser(user))).body
    .requests;
  await request(app).post(`/api/machines/requests/${requests[0].id}/approve`).set(asUser(user));
  const got = (await poll(asked.pollToken)).body;
  return { key: got.key, machineId: got.machineId, auth: { Authorization: `Bearer ${got.key}` } };
}

describe('D3: a machine key nobody uses for 90 days ends (docs/develop/outside-doors.md)', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const ago = (days) => new Date(Date.now() - days * DAY);
  const daysLeft = (endsAt) => (Date.parse(endsAt) - Date.now()) / DAY;
  /** A machine paired `days` ago and, unless `used` is null, last used `used` days ago. */
  const aged = (machineId, days, used = days) =>
    Machine.updateOne(
      { id: machineId },
      { $set: { endCountsFrom: ago(days), lastSeenAt: used === null ? null : ago(used) } },
    );
  const settings = (auth) => request(app).get('/api/machines/remote/settings').set(auth);
  const shown = async (machineId) =>
    (await request(app).get('/api/machines').set(asUser(ADA))).body.machines.find(
      (machine) => machine.id === machineId,
    );

  beforeEach(() => mockTell.mockClear());

  it('refuses a key nobody used, saying what to do, and renews nothing', async () => {
    const { auth, machineId } = await connect(ADA);
    await aged(machineId, 91);
    const refused = await settings(auth);
    expect([refused.status, refused.body.code]).toEqual([410, 'MACHINE_KEY_ENDED']);
    expect(refused.body.message).toMatch(/pair the machine again/);
    const still = await shown(machineId);
    expect(daysLeft(still.endsAt)).toBeLessThan(0);
    expect(Date.now() - Date.parse(still.lastSeenAt)).toBeGreaterThan(90 * DAY);
    /* It may still say that it removed what it had set up, and nothing else. */
    const status = (body) => request(app).post('/api/machines/remote/status').set(auth).send(body);
    expect((await status({ clientVersion: '1.21.0' })).status).toBe(410);
    expect((await status({ disconnected: true })).status).toBe(200);
  });

  it('renews a machine in use, which notices nothing', async () => {
    const { auth, machineId } = await connect(ADA);
    await aged(machineId, 200, 89);
    expect((await settings(auth)).status).toBe(200);
    expect(daysLeft((await shown(machineId)).endsAt)).toBeGreaterThan(89.9);
  });

  it('counts a key made before keys had an end from the update, so none stops the day it ships', async () => {
    const { auth, machineId } = await connect(ADA);
    await Machine.updateOne(
      { id: machineId },
      { $unset: { endCountsFrom: 1 }, $set: { lastSeenAt: ago(400) } },
    );
    await sweepKeys();
    expect(daysLeft((await shown(machineId)).endsAt)).toBeGreaterThan(89.9);
    expect(mockTell).not.toHaveBeenCalled();
    expect((await settings(auth)).status).toBe(200);
  });

  it('rotates no ended key back to life, and says the same sentence', async () => {
    const { auth, machineId } = await connect(ADA);
    await aged(machineId, 91);
    const refused = await request(app).post(`/api/machines/${machineId}/rotate`).set(asUser(ADA));
    expect([refused.status, refused.body.code]).toEqual([409, 'MACHINE_KEY_ENDED']);
    expect(refused.body.message).toBe((await settings(auth)).body.message);
  });

  it('tells the person once, a week before, and only of a machine that was used', async () => {
    const due = await connect(ADA, { name: 'Due' });
    const unused = await connect(ADA, { name: 'Unused' });
    const busy = await connect(ADA, { name: 'Busy' });
    await aged(due.machineId, 84);
    await aged(unused.machineId, 84, null);
    await aged(busy.machineId, 84, 1);
    await sweepKeys();
    await sweepKeys();
    expect(mockTell.mock.calls).toEqual([
      ['machine', { userId: ADA.id, grantId: due.machineId, name: 'Due' }],
    ]);
    /* Used again, then left again: the new end is told as well. */
    await settings(due.auth);
    await sweepKeys(Date.now() + 84 * DAY);
    expect(mockTell.mock.calls.filter(([, told]) => told.name === 'Due')).toHaveLength(2);
  });

  it('says a disconnected machine is disconnected, not ended', async () => {
    const { auth, machineId } = await connect(ADA);
    await aged(machineId, 91);
    await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA));
    const refused = await settings(auth);
    expect([refused.status, refused.body.code]).toEqual([401, 'MACHINE_KEY_INVALID']);
  });
});

describe('tickets', () => {
  it('needs a session and the connections section', async () => {
    expect((await request(app).post('/api/machines/tickets').send({ name: 'x' })).status).toBe(401);
    mockSections.hidden = new Set(['connections']);
    expect((await makeTicket(ADA)).status).toBe(403);
    expect((await request(app).get('/api/machines/requests').set(asUser(ADA))).status).toBe(403);
  });

  it('refuses a ticket and an approval where connecting a machine is not allowed', async () => {
    mockRefused.push('machine');
    try {
      const ticket = await makeTicket(ADA);
      expect([ticket.status, ticket.body.code, ticket.body.permissionFrom]).toEqual([
        403,
        'ACCOUNT_NOT_ALLOWED',
        'owner@example.com',
      ]);
      const approval = await request(app)
        .post('/api/machines/requests/65f0c0ffee0123456789abce/approve')
        .set(asUser(ADA));
      expect(approval.body.code).not.toBeUndefined();
      expect(approval.status).toBe(403);
    } finally {
      mockRefused.length = 0;
    }
  });

  it('makes a ticket of ten minutes that receives everything unless told otherwise', async () => {
    const before = Date.now();
    const res = await makeTicket(ADA);
    expect(res.status).toBe(201);
    expect(res.body.ticket).toMatch(/^vt_[a-f0-9]{64}$/);
    expect(res.body.receives).toEqual({
      memory: true,
      skills: true,
      rules: true,
      connectors: true,
    });
    const lifetime = new Date(res.body.expiresAt).getTime() - before;
    expect(lifetime).toBeGreaterThan(9 * 60 * 1000);
    expect(lifetime).toBeLessThanOrEqual(10 * 60 * 1000 + 5000);
    const stored = await MachinePairing.findOne({ user: ADA.id }).lean();
    expect(JSON.stringify(stored)).not.toContain(res.body.ticket);
    expect(stored.ticketHash).toBe(sha256(res.body.ticket));
    // The id of the ticket, which the page matches its request by: not the ticket, and the same one the request is listed under.
    expect(res.body.ticketId).toMatch(/^[a-f0-9]{24}$/);
    expect(res.body.ticketId).toBe(stored.requestId);
    expect(res.body.ticketId).not.toContain(res.body.ticket);
  });

  it('gives connectors only when the ticket says so once it names its receives (a page from before them asks for what it always did)', async () => {
    const old = await makeTicket(ADA, {
      name: 'Old page',
      receives: { memory: true, skills: true, rules: true },
    });
    expect(old.body.receives).toEqual({
      memory: true,
      skills: true,
      rules: true,
      connectors: false,
    });
    const only = await makeTicket(ADA, {
      name: 'Only',
      receives: { memory: false, skills: false, rules: false, connectors: true },
    });
    expect(only.status).toBe(201);
    expect(only.body.receives).toEqual({
      memory: false,
      skills: false,
      rules: false,
      connectors: true,
    });
    const bad = await makeTicket(ADA, { name: 'Bad', receives: { connectors: 'yes' } });
    expect(bad.status).toBe(400);
  });

  it('shows a machine made before connectors existed as not receiving them', async () => {
    await Machine.create({
      user: ADA.id,
      id: 'older',
      name: 'Older',
      keyHash: sha256(`vm_${'9'.repeat(64)}`),
      keyPrefix: 'vm_999999999',
      receives: { memory: true, skills: true, rules: true },
    });
    await Machine.collection.updateOne(
      { user: ADA.id, id: 'older' },
      { $unset: { 'receives.connectors': '' } },
    );
    const listed = (await request(app).get('/api/machines').set(asUser(ADA))).body.machines.find(
      (m) => m.id === 'older',
    );
    expect(listed.receives).toEqual({ memory: true, skills: true, rules: true, connectors: false });
  });

  it.each([
    [{}],
    [{ name: '' }],
    [{ name: 'x'.repeat(61) }],
    [{ name: 'bell\u0007here' }],
    [{ name: 'ok', receives: { memory: 'yes', skills: true, rules: true } }],
    [{ name: 'ok', receives: { memory: false, skills: false, rules: false } }],
    [{ name: 'ok', receives: [] }],
  ])('refuses %j', async (body) => {
    expect((await makeTicket(ADA, body)).status).toBe(400);
    expect(await MachinePairing.countDocuments({})).toBe(0);
  });

  it('allows three open tickets per person and not a fourth, and counts each person apart', async () => {
    for (let i = 0; i < 3; i += 1) {
      expect((await makeTicket(ADA)).status).toBe(201);
    }
    const fourth = await makeTicket(ADA);
    expect(fourth.status).toBe(409);
    expect(fourth.body.code).toBe('TOO_MANY_TICKETS');
    expect(await MachinePairing.countDocuments({ user: ADA.id })).toBe(3);
    expect((await makeTicket(SAM)).status).toBe(201);
  });

  it('frees a slot when a ticket expires', async () => {
    for (let i = 0; i < 3; i += 1) {
      await makeTicket(ADA);
    }
    await MachinePairing.updateOne(
      { user: ADA.id },
      { $set: { ticketExpiresAt: new Date(Date.now() - 1000) } },
    );
    expect((await makeTicket(ADA)).status).toBe(201);
  });
});

describe('pairing', () => {
  it('answers a code of 8 letters without the ambiguous ones, shown as XXXX-XXXX, and a poll token', async () => {
    const made = (await makeTicket(ADA)).body;
    const ticket = made.ticket;
    const res = await askToPair(ticket);
    expect(res.status).toBe(200);
    expect(res.body.code).toMatch(
      /^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}$/,
    );
    expect(res.body.pollToken).toMatch(/^vp_[a-f0-9]{64}$/);
    const listed = await request(app).get('/api/machines/requests').set(asUser(ADA));
    expect(listed.body.requests).toHaveLength(1);
    expect(listed.body.requests[0]).toMatchObject({
      ticketId: made.ticketId,
      code: res.body.code,
      name: 'Work laptop',
      hostname: 'laptop.local',
      os: 'linux',
      agents: [
        { name: 'omp', version: '1.2', configured: { memory: false, skills: false, rules: false } },
      ],
    });
  });

  it('spends a ticket once: the second request with it is refused', async () => {
    const ticket = (await makeTicket(ADA)).body.ticket;
    expect((await askToPair(ticket)).status).toBe(200);
    const again = await askToPair(ticket);
    expect(again.status).toBe(404);
    expect(again.body.code).toBe('TICKET_INVALID');
    expect(await MachinePairing.countDocuments({ state: 'requested' })).toBe(1);
  });

  it('spends a ticket once even when two machines ask at the same moment', async () => {
    const ticket = (await makeTicket(ADA)).body.ticket;
    const answers = await Promise.all([askToPair(ticket), askToPair(ticket), askToPair(ticket)]);
    expect(answers.map((res) => res.status).sort()).toEqual([200, 404, 404]);
  });

  it('refuses an expired ticket, an unknown one and a malformed one the same way, or as a bad request', async () => {
    const ticket = (await makeTicket(ADA)).body.ticket;
    await MachinePairing.updateOne(
      { user: ADA.id },
      { $set: { ticketExpiresAt: new Date(Date.now() - 1000) } },
    );
    expect((await askToPair(ticket)).body.code).toBe('TICKET_INVALID');
    expect((await askToPair(`vt_${'0'.repeat(64)}`)).body.code).toBe('TICKET_INVALID');
    expect((await askToPair('nope')).status).toBe(400);
    expect((await askToPair(undefined)).status).toBe(400);
  });

  it.each([
    [{ hostname: '' }],
    [{ hostname: undefined }],
    [{ os: 'x'.repeat(65) }],
    [{ agents: 'omp' }],
    [{ agents: [{ name: 'Not A Name' }] }],
    [{ agents: [{ name: 'omp' }, { name: 'omp' }] }],
    [{ agents: Array.from({ length: 9 }, (_v, i) => ({ name: `a${i}` })) }],
  ])('refuses a request that sends %j, without spending the ticket', async (extra) => {
    const ticket = (await makeTicket(ADA)).body.ticket;
    expect((await askToPair(ticket, extra)).status).toBe(400);
    expect((await askToPair(ticket)).status).toBe(200);
  });

  it('refuses a body that is not JSON or too large', async () => {
    const bad = await request(app)
      .post('/api/machines/remote/pair')
      .set('Content-Type', 'application/json')
      .send('{nope');
    expect(bad.status).toBe(400);
    const big = await request(app)
      .post('/api/machines/remote/pair')
      .send({ ticket: 'x', hostname: 'h'.repeat(40_000), os: 'linux' });
    expect(big.status).toBe(413);
  });

  it('never lets another person approve or refuse a request, and answers as for one that does not exist', async () => {
    const ticket = (await makeTicket(ADA)).body.ticket;
    const asked = (await askToPair(ticket)).body;
    const id = (await request(app).get('/api/machines/requests').set(asUser(ADA))).body.requests[0]
      .id;
    expect(
      (await request(app).get('/api/machines/requests').set(asUser(SAM))).body.requests,
    ).toEqual([]);
    for (const decision of ['approve', 'refuse']) {
      const res = await request(app)
        .post(`/api/machines/requests/${id}/${decision}`)
        .set(asUser(SAM));
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('REQUEST_NOT_FOUND');
    }
    expect((await poll(asked.pollToken)).body).toEqual({ status: 'pending' });
    expect(
      (await request(app).post('/api/machines/requests/nope/approve').set(asUser(ADA))).status,
    ).toBe(404);
  });

  it('hands the key over once and only once after the approval, and records the machine', async () => {
    const ticket = (
      await makeTicket(ADA, {
        name: 'Work laptop',
        receives: { memory: true, skills: false, rules: true },
      })
    ).body.ticket;
    const asked = (await askToPair(ticket)).body;
    expect((await poll(asked.pollToken)).body).toEqual({ status: 'pending' });
    const id = (await request(app).get('/api/machines/requests').set(asUser(ADA))).body.requests[0]
      .id;
    const approved = await request(app)
      .post(`/api/machines/requests/${id}/approve`)
      .set(asUser(ADA));
    expect(approved.body).toEqual({ id, state: 'approved' });
    expect(
      (await request(app).post(`/api/machines/requests/${id}/approve`).set(asUser(ADA))).status,
    ).toBe(404);

    const answers = await Promise.all([
      poll(asked.pollToken),
      poll(asked.pollToken),
      poll(asked.pollToken),
    ]);
    const given = answers.filter((res) => res.body.key);
    expect(given).toHaveLength(1);
    expect(answers.filter((res) => res.body.status === 'expired')).toHaveLength(2);
    const { key, machineId, base, status } = given[0].body;
    expect(status).toBe('approved');
    expect(key).toMatch(/^vm_[a-f0-9]{64}$/);
    expect(machineId).toBe('work-laptop');
    expect(base).toBe('https://vera.example.test/api/machines/remote');
    expect(given[0].body.receives).toEqual({
      memory: true,
      skills: false,
      rules: true,
      connectors: false,
    });
    expect((await poll(asked.pollToken)).body).toEqual({ status: 'expired' });

    const stored = await Machine.findOne({ user: ADA.id, id: machineId }).select('+keyHash').lean();
    expect(stored.keyHash).toBe(sha256(key));
    expect(JSON.stringify(stored)).not.toContain(key);
    expect(stored.keyPrefix).toBe(key.slice(0, 11));
    expect(stored.receives).toEqual({
      memory: true,
      skills: false,
      rules: true,
      connectors: false,
    });
    expect(await MachinePairing.countDocuments({ state: 'requested' })).toBe(0);

    const list = (await request(app).get('/api/machines').set(asUser(ADA))).body;
    expect(list.machines).toHaveLength(1);
    expect(list.machines[0]).toMatchObject({
      id: 'work-laptop',
      name: 'Work laptop',
      os: 'linux',
      hostname: 'laptop.local',
      keyPrefix: key.slice(0, 11),
      receives: { memory: true, skills: false, rules: true },
    });
    expect(JSON.stringify(list)).not.toContain('keyHash');
    expect(JSON.stringify(list)).not.toContain(key);
    expect((await request(app).get('/api/machines').set(asUser(SAM))).body.machines).toEqual([]);
  });

  it('gives two machines of the same name two ids', async () => {
    const first = await connect(ADA);
    const second = await connect(ADA);
    expect(first.machineId).toBe('work-laptop');
    expect(second.machineId).toBe('work-laptop-2');
  });

  it('burns the ticket when the person refuses, and the poll says so', async () => {
    const ticket = (await makeTicket(ADA)).body.ticket;
    const asked = (await askToPair(ticket)).body;
    const id = (await request(app).get('/api/machines/requests').set(asUser(ADA))).body.requests[0]
      .id;
    expect(
      (await request(app).post(`/api/machines/requests/${id}/refuse`).set(asUser(ADA))).body,
    ).toEqual({ id, state: 'refused' });
    expect((await poll(asked.pollToken)).body).toEqual({ status: 'refused' });
    expect((await askToPair(ticket)).status).toBe(404);
    expect(
      (await request(app).post(`/api/machines/requests/${id}/approve`).set(asUser(ADA))).status,
    ).toBe(404);
    expect(await Machine.countDocuments({})).toBe(0);
    expect(
      (await request(app).get('/api/machines/requests').set(asUser(ADA))).body.requests,
    ).toEqual([]);
  });

  it('burns the ticket when the request is not answered in time, and nothing can approve it afterwards', async () => {
    const ticket = (await makeTicket(ADA)).body.ticket;
    const asked = (await askToPair(ticket)).body;
    const id = (await request(app).get('/api/machines/requests').set(asUser(ADA))).body.requests[0]
      .id;
    await MachinePairing.updateOne(
      { requestId: id },
      { $set: { requestExpiresAt: new Date(Date.now() - 1000) } },
    );
    expect(
      (await request(app).get('/api/machines/requests').set(asUser(ADA))).body.requests,
    ).toEqual([]);
    expect(
      (await request(app).post(`/api/machines/requests/${id}/approve`).set(asUser(ADA))).status,
    ).toBe(404);
    expect((await poll(asked.pollToken)).body).toEqual({ status: 'expired' });
    expect((await MachinePairing.findOne({ requestId: id }).lean()).state).toBe('burned');
    expect((await askToPair(ticket)).status).toBe(404);
  });

  it('does not hand a key over after an approval nobody collected in time', async () => {
    const asked = (await askToPair((await makeTicket(ADA)).body.ticket)).body;
    const id = (await request(app).get('/api/machines/requests').set(asUser(ADA))).body.requests[0]
      .id;
    await request(app).post(`/api/machines/requests/${id}/approve`).set(asUser(ADA));
    await MachinePairing.updateOne(
      { requestId: id },
      { $set: { collectBy: new Date(Date.now() - 1000) } },
    );
    expect((await poll(asked.pollToken)).body).toEqual({ status: 'expired' });
    expect(await Machine.countDocuments({})).toBe(0);
  });

  it('answers expired to a poll token it does not know, and 400 to one that is not shaped like one', async () => {
    expect((await poll(`vp_${'1'.repeat(64)}`)).body).toEqual({ status: 'expired' });
    expect((await poll('nope')).status).toBe(400);
    expect((await poll(undefined)).status).toBe(400);
  });
});

describe("the person's machines", () => {
  it('renames a machine without changing its id, and only for its person', async () => {
    const { machineId, auth } = await connect(ADA);
    const renamed = await request(app)
      .patch(`/api/machines/${machineId}`)
      .set(asUser(ADA))
      .send({ name: '  Desk   PC ' });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ id: 'work-laptop', name: 'Desk PC' });
    expect(
      (
        await request(app)
          .patch(`/api/machines/${machineId}`)
          .set(asUser(SAM))
          .send({ name: 'Mine' })
      ).status,
    ).toBe(404);
    expect(
      (await request(app).patch(`/api/machines/${machineId}`).set(asUser(ADA)).send({ name: '' }))
        .status,
    ).toBe(400);
    expect(
      (await request(app).patch('/api/machines/nowhere').set(asUser(ADA)).send({ name: 'x' })).body
        .code,
    ).toBe('MACHINE_NOT_FOUND');
    expect((await request(app).post('/api/machines/remote/status').set(auth).send({})).status).toBe(
      200,
    );
  });

  it('removes a machine and its key stops working at once; another person cannot', async () => {
    const { machineId, auth } = await connect(ADA);
    const mine = () => request(app).get('/api/machines/remote/memory/mcp/').set(auth);
    expect((await mine()).status).toBe(200);
    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(SAM))).status).toBe(
      404,
    );
    expect((await mine()).status).toBe(200);
    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA))).status).toBe(
      204,
    );
    seen = [];
    const gone = await mine();
    expect(gone.status).toBe(401);
    expect(gone.body.code).toBe('MACHINE_KEY_INVALID');
    expect(seen).toHaveLength(0);
    // A second delete removes the revoked row; a third finds nothing.
    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA))).status).toBe(
      204,
    );
    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA))).status).toBe(
      404,
    );
    expect((await request(app).delete('/api/machines/Not_An_Id').set(asUser(ADA))).status).toBe(
      404,
    );
  });

  it('makes ids that the skills service accepts', () => {
    const core = path.resolve(__dirname, '../../../../../../src/tenant/library-layout.mjs');
    const names = [
      'Work laptop',
      'Luca’s MacBook Pro',
      '  ---  ',
      'ÉTÉ 2026',
      'x'.repeat(80),
      'memory abcdef012345',
    ];
    const ids = names.flatMap((name) => [slugOf(name), slugOf(name, 2), slugOf(name, 17)]);
    const script = `import(${JSON.stringify(core)}).then((m) => process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).map((id) => m.isMachineId(id)))));`;
    const accepted = JSON.parse(
      execFileSync(process.execPath, ['-e', script, JSON.stringify(ids)], { encoding: 'utf8' }),
    );
    expect(accepted.every(Boolean)).toBe(true);
    expect(slugOf('Work laptop')).toBe('work-laptop');
    expect(slugOf('Work laptop', 2)).toBe('work-laptop-2');
    expect(slugOf('  ---  ')).toBe('machine');
    expect(slugOf('x'.repeat(80), 12)).toHaveLength(40);
  });
});

describe('the relay', () => {
  it("relays memory calls to the gate as the head, for the person's bank, tagged with the machine", async () => {
    const { auth, machineId } = await connect(SAM);
    const res = await request(app)
      .post('/api/machines/remote/memory/v1/default/banks/whatever/memories/recall?limit=2')
      .set(auth)
      .set('Cookie', 'refreshToken=secret')
      .set('X-Vera-Identity', 'v1.forged')
      .set('X-Memory-Tags', 'owner:ada')
      .set('X-Forwarded-For', '203.0.113.9')
      .set('Content-Type', 'application/json')
      .send('{"query":"é"}');
    expect(res.status).toBe(200);
    expect(res.headers['x-upstream']).toBe('gate');
    expect(seen).toHaveLength(1);
    const [call] = seen;
    expect(call.method).toBe('POST');
    expect(call.url).toBe(`/v1/default/banks/acme-${SAM.id}/memories/recall?limit=2`);
    expect(call.body).toBe('{"query":"é"}');
    expect(call.headers.authorization).toBe(`Bearer ${process.env.MEMORY_GATE_KEY}`);
    expect(call.headers['x-memory-tags']).toBe(`machine:${machineId}`);
    for (const name of ['cookie', 'x-vera-identity', 'x-forwarded-for']) {
      expect(call.headers[name]).toBeUndefined();
    }
    expect(JSON.stringify(call.headers)).not.toContain(auth.Authorization.slice(7));
  });

  it('gives the owner the bare bank and relays the MCP path with a trailing slash', async () => {
    const { auth } = await connect(ADA);
    await request(app)
      .post('/api/machines/remote/memory/mcp')
      .set(auth)
      .set('Content-Type', 'application/json')
      .send('{}');
    await request(app)
      .post('/api/machines/remote/memory/mcp/other-bank/')
      .set(auth)
      .set('Content-Type', 'application/json')
      .send('{}');
    expect(seen.map((call) => call.url)).toEqual(['/mcp/acme/', '/mcp/acme/']);
  });

  it("relays library calls to the skills service as the person and as the machine's agent", async () => {
    const { auth, machineId } = await connect(SAM);
    const res = await request(app)
      .put('/api/machines/remote/skills/v1/library/skills/checking-ci-before-merge?why=x&limit=3')
      .set(auth)
      .set('X-Vera-Agent', 'claude-code')
      .set('X-Vera-Machine', 'someone-else')
      .set('X-Vera-Identity', 'v1.forged')
      .set('Cookie', 'refreshToken=secret')
      .send({ description: 'd', body: 'b' });
    expect(res.status).toBe(200);
    const [call] = seen;
    expect(call.label).toBe('skills');
    expect(call.method).toBe('PUT');
    expect(call.url).toBe('/v1/library/skills/checking-ci-before-merge?limit=3');
    expect(JSON.parse(call.body)).toEqual({ description: 'd', body: 'b' });
    expect(call.headers.authorization).toBe('Bearer skills-bearer');
    expect(call.headers['x-vera-machine']).toBe(machineId);
    expect(call.headers['x-vera-agent']).toBe('claude-code');
    expect(call.headers.cookie).toBeUndefined();
    expect(call.headers['x-vera-identity']).not.toBe('v1.forged');
    const verified = coreVerify(call.headers['x-vera-identity'], { aud: 'skills' });
    expect(verified).toMatchObject({
      ok: true,
      identity: { userId: SAM.id, email: SAM.email, aud: 'skills' },
    });
  });

  it('names the agent unknown when the header is missing or not a name', async () => {
    const { auth } = await connect(SAM);
    await request(app).get('/api/machines/remote/skills/v1/library/skills').set(auth);
    await request(app)
      .get('/api/machines/remote/skills/v1/library/skills')
      .set(auth)
      .set('X-Vera-Agent', 'Not A Name');
    await request(app)
      .get('/api/machines/remote/skills/v1/library/skills')
      .set(auth)
      .set('X-Vera-Agent', 'a'.repeat(33));
    expect(seen.map((call) => call.headers['x-vera-agent'])).toEqual([
      'unknown',
      'unknown',
      'unknown',
    ]);
  });

  it("relays the library routes of a machine's own notes and no other machine's", async () => {
    const { auth, machineId } = await connect(SAM);
    expect(
      (
        await request(app)
          .get(`/api/machines/remote/skills/v1/library/machines/${machineId}/notes`)
          .set(auth)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get('/api/machines/remote/skills/v1/library/machines/other/notes')
          .set(auth)
      ).status,
    ).toBe(404);
    expect(seen).toHaveLength(1);
  });

  it.each([
    [undefined],
    ['Bearer'],
    ['Bearer '],
    ['Bearer gate-secret'],
    [`Bearer mk_${'a'.repeat(64)}`],
    [`Bearer vm_${'a'.repeat(63)}`],
    [`Bearer vm_${'A'.repeat(64)}`],
    [`Bearer vm_${'a'.repeat(65)}`],
    [`bearer vm_${'a'.repeat(64)}`],
    [`Basic vm_${'a'.repeat(64)}`],
    [`Bearer vm_${'a'.repeat(64)}`],
  ])('refuses the Authorization %p and forwards nothing', async (auth) => {
    await connect(SAM);
    seen = [];
    for (const url of [
      '/memory/mcp/',
      '/memory/v1/default/banks/x/memories',
      '/skills/v1/library/skills',
    ]) {
      let req = request(app).get(`/api/machines/remote${url}`);
      if (auth !== undefined) {
        req = req.set('Authorization', auth);
      }
      expect((await req).status).toBe(401);
    }
    expect((await request(app).post('/api/machines/remote/status').send({})).status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it("refuses a session, a key of another kind and the head's own gate key", async () => {
    const res = await request(app).get('/api/machines/remote/memory/mcp/').set(asUser(ADA));
    expect(res.status).toBe(401);
    const gateKey = await request(app)
      .get('/api/machines/remote/memory/mcp/')
      .set('Authorization', `Bearer ${process.env.MEMORY_GATE_KEY}`);
    expect(gateKey.status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it.each([
    ['GET', '/'],
    ['GET', '/memory'],
    ['GET', '/memory/'],
    ['GET', '/memory/keys/acme'],
    ['GET', '/memory/cleanup/acme'],
    ['GET', '/memory/mcp/a/b/'],
    ['GET', '/memory/v1/default/banks/'],
    ['GET', '/memory/v1/default/other'],
    ['GET', '/memory/v1/default/banks/x/../../keys/y'],
    ['GET', '/memory/mcp/..%2Fkeys/'],
    ['GET', '/skills/v1/team/skills'],
    ['GET', '/skills/v1/library'],
    ['GET', '/skills/v1/library/'],
    ['GET', '/skills/v1/library/skills/../../team/skills'],
    ['GET', '/skills/v1/library/skills/Bad_Name'],
    ['GET', '/skills/v1/library/skills/a/edit/b'],
    ['GET', '/skills/v1/library/rules/other.md'],
    ['GET', '/skills/v1/library/proposals/not-an-id'],
    ['GET', '/skills/v1/library/machines/a/b/notes'],
    ['GET', '/skills/skills'],
    ['GET', '/pair'],
    ['PATCH', '/memory/mcp/'],
    ['OPTIONS', '/memory/mcp/'],
    ['HEAD', '/skills/v1/library/skills'],
    ['GET', '/keys'],
    ['GET', '/status'],
  ])('answers 404 to %s %s with a valid key and forwards nothing', async (method, url) => {
    const { auth } = await connect(SAM);
    seen = [];
    const res = await request(app)[method.toLowerCase()](`/api/machines/remote${url}`).set(auth);
    expect(res.status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it('answers 404 to an unlisted path before it looks at the key', async () => {
    const res = await request(app)
      .get('/api/machines/remote/skills/v1/team/skills')
      .set('Authorization', `Bearer vm_${'a'.repeat(64)}`);
    expect(res.status).toBe(404);
  });

  it('refuses what the machine was not given: memory, skills and rules are three switches', async () => {
    /** A skills-only machine's history is filtered by the relay, which asks the service itself with the platform's fetch. */
    global.fetch = realFetch;
    const { auth } = await connect(SAM, {
      name: 'Server',
      receives: { memory: false, skills: true, rules: false },
    });
    expect((await request(app).get('/api/machines/remote/memory/mcp/').set(auth)).body).toEqual({
      code: 'NOT_RECEIVED',
      needs: 'memory',
    });
    expect(
      (await request(app).get('/api/machines/remote/skills/v1/library/rules').set(auth)).body,
    ).toEqual({ code: 'NOT_RECEIVED', needs: 'rules' });
    expect(
      (
        await request(app)
          .post('/api/machines/remote/skills/v1/library/proposals')
          .set(auth)
          .send({})
      ).status,
    ).toBe(403);
    expect(seen).toHaveLength(0);
    expect(
      (await request(app).get('/api/machines/remote/skills/v1/library/skills').set(auth)).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get('/api/machines/remote/skills/v1/library/history?limit=5&name=x-y')
          .set(auth)
      ).status,
    ).toBe(200);
    expect(seen.map((call) => call.url)).toEqual([
      '/v1/library/skills',
      '/v1/library/history?limit=5&name=x-y',
    ]);
  });

  it("answers a machine's bundle from the skills service, for this machine, with what it receives, and passes the ETag both ways", async () => {
    const { auth, machineId } = await connect(SAM, {
      name: 'Server',
      receives: { memory: false, skills: true, rules: true },
    });
    const res = await request(app)
      .get('/api/machines/remote/skills/bundle?machine=other&name=x')
      .set(auth)
      .set('X-Vera-Machine', 'other')
      .set('X-Vera-Receives', 'memory,skills,rules')
      .set('Cookie', 'refreshToken=secret');
    expect(res.status).toBe(200);
    expect(res.headers.etag).toBe('"new"');
    const [call] = seen;
    expect(call.label).toBe('skills');
    expect(call.url).toBe('/v1/library/bundle');
    expect(call.headers['x-vera-machine']).toBe(machineId);
    expect(call.headers['x-vera-receives']).toBe('skills,rules');
    expect(call.headers.cookie).toBeUndefined();
    expect(call.headers.authorization).toBe('Bearer skills-bearer');

    const unchanged = await request(app)
      .get('/api/machines/remote/skills/bundle')
      .set(auth)
      .set('If-None-Match', '"same"');
    expect(unchanged.status).toBe(304);
    expect(seen[1].headers['if-none-match']).toBe('"same"');

    /** Only the bundle takes the caller's ETag; no other relayed path does. */
    await request(app)
      .get('/api/machines/remote/skills/v1/library/skills')
      .set(auth)
      .set('If-None-Match', '"same"');
    expect(seen[2].url).toBe('/v1/library/skills');
    expect(seen[2].headers['if-none-match']).toBeUndefined();
    expect(seen[2].headers['x-vera-receives']).toBeUndefined();
  });

  it('has one door to the bundle and one to the MCP server, and each needs skills or rules', async () => {
    const { auth } = await connect(SAM, {
      name: 'Memory only',
      receives: { memory: true, skills: false, rules: false },
    });
    for (const path of ['/skills/bundle', '/skills/mcp', '/skills/mcp/']) {
      const res = await request(app).get(`/api/machines/remote${path}`).set(auth);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ code: 'NOT_RECEIVED', needs: ['skills', 'rules'] });
    }
    expect(seen).toHaveLength(0);
    /** The library's own prefix is not a second way in. */
    for (const path of [
      '/skills/v1/library/bundle',
      '/skills/v1/library/mcp',
      '/skills/bundle/x',
    ]) {
      expect((await request(app).get(`/api/machines/remote${path}`).set(auth)).status).toBe(404);
    }
    const rulesOnly = await connect(SAM, {
      name: 'Rules only',
      receives: { memory: false, skills: false, rules: true },
    });
    expect(
      (await request(app).get('/api/machines/remote/skills/bundle').set(rulesOnly.auth)).status,
    ).toBe(200);
    expect(seen[0].headers['x-vera-receives']).toBe('rules');
  });

  it("relays the MCP server as the machine's agent, with what it receives, and nothing of the caller's", async () => {
    const { auth, machineId } = await connect(SAM);
    const res = await request(app)
      .post('/api/machines/remote/skills/mcp')
      .set(auth)
      .set('X-Vera-Agent', 'codex')
      .set('X-Vera-Receives', 'memory')
      .set('Mcp-Session-Id', 'abc')
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json')
      .send('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
    expect(res.status).toBe(200);
    const [call] = seen;
    expect(call.method).toBe('POST');
    expect(call.url).toBe('/v1/library/mcp');
    expect(call.body).toBe('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
    expect(call.headers['x-vera-machine']).toBe(machineId);
    expect(call.headers['x-vera-agent']).toBe('codex');
    expect(call.headers['x-vera-receives']).toBe('memory,skills,rules');
    expect(call.headers['mcp-session-id']).toBe('abc');
    expect(call.headers.authorization).toBe('Bearer skills-bearer');
    expect(call.headers['x-vera-identity']).toBeDefined();
  });

  it('stamps lastSeenAt on every call', async () => {
    const { auth, machineId } = await connect(SAM);
    expect((await Machine.findOne({ id: machineId }).lean()).lastSeenAt).toBeNull();
    await request(app).get('/api/machines/remote/skills/v1/library/skills').set(auth);
    const first = (await Machine.findOne({ id: machineId }).lean()).lastSeenAt;
    expect(Date.now() - first.getTime()).toBeLessThan(10_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await request(app).get('/api/machines/remote/skills/v1/library/skills').set(auth);
    expect((await Machine.findOne({ id: machineId }).lean()).lastSeenAt.getTime()).toBeGreaterThan(
      first.getTime(),
    );
  });

  it('is 404 for a service that is not configured, and 502 when it does not answer', async () => {
    const { auth } = await connect(SAM);
    const saved = process.env.TENANT_SKILLS_URL;
    process.env.TENANT_SKILLS_URL = '';
    expect(
      (await request(app).get('/api/machines/remote/skills/v1/library/skills').set(auth)).body.code,
    ).toBe('SKILLS_NOT_CONFIGURED');
    process.env.TENANT_SKILLS_URL = 'http://127.0.0.1:9';
    expect(
      (await request(app).get('/api/machines/remote/skills/v1/library/skills').set(auth)).status,
    ).toBe(502);
    process.env.TENANT_SKILLS_URL = saved;
    delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
    expect(
      (await request(app).get('/api/machines/remote/skills/v1/library/skills').set(auth)).status,
    ).toBe(503);
    Object.assign(process.env, IDENTITY_ENV);
    expect(seen).toHaveLength(0);
  });
});

describe('status', () => {
  it('records what the client found, configured and when it synced', async () => {
    const { auth, machineId } = await connect(ADA);
    const synced = '2026-11-20T10:00:00.000Z';
    const res = await request(app)
      .post('/api/machines/remote/status')
      .set(auth)
      .send({
        clientVersion: '0.3.1',
        lastSyncAt: synced,
        agents: [
          { name: 'omp', version: '14.2', configured: { memory: true, skills: true, rules: true } },
          { name: 'codex', configured: { memory: true, skills: false, rules: false } },
        ],
      });
    expect(res.status).toBe(200);
    const listed = (await request(app).get('/api/machines').set(asUser(ADA))).body.machines.find(
      (m) => m.id === machineId,
    );
    expect(listed.clientVersion).toBe('0.3.1');
    expect(listed.lastSyncAt).toBe(synced);
    expect(listed.agents).toEqual([
      {
        name: 'omp',
        version: '14.2',
        configured: { memory: true, skills: true, rules: true, connectors: false },
      },
      {
        name: 'codex',
        configured: { memory: true, skills: false, rules: false, connectors: false },
      },
    ]);
  });

  it('takes a sync time in the future as now, and refuses what it cannot read without changing anything', async () => {
    const { auth, machineId } = await connect(ADA);
    await request(app)
      .post('/api/machines/remote/status')
      .set(auth)
      .send({ lastSyncAt: '2999-01-01T00:00:00Z' });
    expect(
      Date.now() - (await Machine.findOne({ id: machineId }).lean()).lastSyncAt.getTime(),
    ).toBeLessThan(10_000);
    for (const body of [
      { lastSyncAt: 'yesterday' },
      { lastSyncAt: 5 },
      { clientVersion: 'x'.repeat(65) },
      { agents: [{ name: 'BAD' }] },
      { agents: [{ name: 'omp', configured: { memory: 'yes' } }] },
    ]) {
      expect(
        (await request(app).post('/api/machines/remote/status').set(auth).send(body)).status,
      ).toBe(400);
    }
    expect((await Machine.findOne({ id: machineId }).lean()).clientVersion).toBeUndefined();
  });
});

describe('hook switches and the states a client reports', () => {
  const ALL_ON = {
    'reflect-gate': true,
    'gmail-format-guard': true,
    'ui-render-reminder': true,
  };
  const row = async (user, id) =>
    (await request(app).get('/api/machines').set(asUser(user))).body.machines.find(
      (m) => m.id === id,
    );

  it('PATCH hooks stores the switches and the view shows them', async () => {
    const { machineId } = await connect(ADA);
    expect((await row(ADA, machineId)).hooks).toEqual(ALL_ON);
    expect((await row(ADA, machineId)).hooksChangedAt).toBeNull();

    const patched = await request(app)
      .patch(`/api/machines/${machineId}/hooks`)
      .set(asUser(ADA))
      .send({ hooks: { 'reflect-gate': false } });
    expect(patched.status).toBe(200);
    expect(patched.body.hooks).toEqual({ ...ALL_ON, 'reflect-gate': false });
    expect(patched.body.hooksChangedAt).toEqual(expect.any(String));
    /** A second change keeps the first: only the ids named are set. */
    await request(app)
      .patch(`/api/machines/${machineId}/hooks`)
      .set(asUser(ADA))
      .send({ hooks: { 'ui-render-reminder': false } });
    expect((await row(ADA, machineId)).hooks).toEqual({
      'reflect-gate': false,
      'gmail-format-guard': true,
      'ui-render-reminder': false,
    });
    await request(app)
      .patch(`/api/machines/${machineId}/hooks`)
      .set(asUser(ADA))
      .send({ hooks: { 'reflect-gate': true } });
    expect((await row(ADA, machineId)).hooks['reflect-gate']).toBe(true);
  });

  it("refuses an unknown hook or a value that is not a boolean, and a machine that is not the person's", async () => {
    const { machineId } = await connect(ADA);
    const patch = (user, id, body) =>
      request(app).patch(`/api/machines/${id}/hooks`).set(asUser(user)).send(body);
    for (const hooks of [
      { 'vera-sync': false },
      { 'reflect-gate': 'no' },
      { 'reflect-gate': false, nope: true },
      {},
      [],
      null,
    ]) {
      expect((await patch(ADA, machineId, { hooks })).status).toBe(400);
    }
    expect((await patch(ADA, machineId, {})).status).toBe(400);
    expect((await row(ADA, machineId)).hooks).toEqual(ALL_ON);
    expect((await patch(SAM, machineId, { hooks: { 'reflect-gate': false } })).status).toBe(404);
    expect((await patch(ADA, 'nowhere', { hooks: { 'reflect-gate': false } })).status).toBe(404);
    expect(
      (await patch(ADA, 'memory-abcdef012345', { hooks: { 'reflect-gate': false } })).status,
    ).toBe(404);
    expect((await row(SAM, machineId)) ?? null).toBeNull();
  });

  it('status records hook states and drops unknown ones', async () => {
    const { auth, machineId } = await connect(ADA);
    const post = (body) => request(app).post('/api/machines/remote/status').set(auth).send(body);
    const sent = [
      { agent: 'claude', hook: 'reflect-gate', state: 'installed' },
      { agent: 'claude', hook: 'gmail-format-guard', state: 'edited' },
      { agent: 'codex', hook: 'gmail-format-guard', state: 'off' },
      { agent: 'omp', hook: 'ui-render-reminder', state: 'skipped' },
      { agent: 'omp', hook: 'reflect-gate', state: 'absent' },
      /** What a newer client may send: dropped, never a failure. */
      { agent: 'claude', hook: 'vera-sync', state: 'installed' },
      { agent: 'claude', hook: 'ui-render-reminder', state: 'broken' },
      { agent: 'BAD AGENT', hook: 'reflect-gate', state: 'installed' },
      { agent: 'claude', hook: 'reflect-gate', state: 'off' },
      'nonsense',
      null,
    ];
    expect((await post({ hooks: sent })).status).toBe(200);
    expect((await row(ADA, machineId)).hookStates).toEqual([
      { agent: 'claude', hook: 'reflect-gate', state: 'installed' },
      { agent: 'claude', hook: 'gmail-format-guard', state: 'edited' },
      { agent: 'codex', hook: 'gmail-format-guard', state: 'off' },
      { agent: 'omp', hook: 'ui-render-reminder', state: 'skipped' },
      { agent: 'omp', hook: 'reflect-gate', state: 'absent' },
    ]);
    /** A status without them leaves what is stored; one that is not a list, or holds more than 24, is refused and changes nothing. */
    expect((await post({ clientVersion: '1.5.0' })).status).toBe(200);
    expect((await row(ADA, machineId)).hookStates).toHaveLength(5);
    expect((await post({ hooks: 'all' })).status).toBe(400);
    expect((await post({ hooks: Array(25).fill(sent[0]) })).status).toBe(400);
    expect((await row(ADA, machineId)).hookStates).toHaveLength(5);
    expect((await post({ hooks: [] })).status).toBe(200);
    expect((await row(ADA, machineId)).hookStates).toEqual([]);
  });
});

const STATUS = '/api/machines/remote/status';
const connected = async (user = ADA, body = { name: 'Work laptop' }) => {
  const made = await connect(user, body);
  const listed = (await request(app).get('/api/machines').set(asUser(user))).body.machines;
  return { ...made, row: listed.find((machine) => machine.id === made.machineId) };
};

describe("a machine's profile", () => {
  const services = (user, id, body) =>
    request(app).patch(`/api/machines/${id}/services`).set(asUser(user)).send(body);

  it('refuses a service switched off from the next call, and serves it again when switched on', async () => {
    const { auth, machineId } = await connected();
    const secrets = () => request(app).get('/api/machines/remote/secrets').set(auth);

    const off = await services(ADA, machineId, { services: { secrets: false, memory: false } });
    expect(off.status).toBe(200);
    expect(off.body.services).toMatchObject({ secrets: false, memory: false, browser: true });
    expect((await secrets()).body).toEqual({ code: 'NOT_RECEIVED', needs: 'secrets' });
    expect((await request(app).get('/api/machines/remote/memory/mcp/').set(auth)).body).toEqual({
      code: 'NOT_RECEIVED',
      needs: 'memory',
    });
    const told = await request(app).get('/api/machines/remote/settings').set(auth);
    expect(told.body.receives.memory).toBe(false);

    await services(ADA, machineId, { services: { secrets: true } });
    expect((await secrets()).body.code).not.toBe('NOT_RECEIVED');
  });

  it("refuses an unknown service, and another person's machine", async () => {
    const { machineId } = await connected();
    expect((await services(ADA, machineId, { services: { kitchen: false } })).status).toBe(400);
    expect((await services(SAM, machineId, { services: { secrets: false } })).status).toBe(404);
  });

  it('never gives the id of a removed machine to another one', async () => {
    const first = await connected();
    await request(app).delete(`/api/machines/${first.machineId}`).set(asUser(ADA));
    await request(app).delete(`/api/machines/${first.machineId}`).set(asUser(ADA));
    const second = await connected();
    expect(second.machineId).not.toBe(first.machineId);
  });
});

describe("a machine's question", () => {
  const ASK = '/api/machines/remote/ask';
  const escalation = require('~/server/services/TenantEscalationClient');

  afterEach(() => jest.restoreAllMocks());

  it('goes on as the machine and its person, with nothing of the body but the question', async () => {
    const asked = jest
      .spyOn(escalation, 'machineAsk')
      .mockResolvedValue({ status: 200, body: { ok: true, id: 'gate-1', deadline: 'later' } });
    const { auth, machineId } = await connected();
    const answer = await request(app)
      .post(ASK)
      .set(auth)
      .send({ question: 'Ship it?', machine: 'other', userId: 'someone' });
    expect(answer.body).toEqual({ id: 'gate-1', deadline: 'later' });
    expect(asked).toHaveBeenCalledWith(expect.objectContaining({ id: ADA.id }), {
      question: 'Ship it?',
      machine: machineId,
      name: 'Work laptop',
    });
  });

  it('is refused for a machine whose profile has questions off', async () => {
    const asked = jest.spyOn(escalation, 'machineAsk');
    const { auth, machineId } = await connected();
    await request(app)
      .patch(`/api/machines/${machineId}/services`)
      .set(asUser(ADA))
      .send({ services: { ask: false } });
    const answer = await request(app).post(ASK).set(auth).send({ question: 'Ship it?' });
    expect(answer.body).toEqual({ code: 'NOT_RECEIVED', needs: 'ask' });
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('a machine publishing and telling', () => {
  const escalation = require('~/server/services/TenantEscalationClient');

  afterEach(() => jest.restoreAllMocks());

  it('notifies as the machine and its person', async () => {
    const told = jest
      .spyOn(escalation, 'machineNotify')
      .mockResolvedValue({ status: 200, body: { ok: true, sent: 1 } });
    const { auth, machineId } = await connected();
    const answer = await request(app)
      .post('/api/machines/remote/notify')
      .set(auth)
      .send({ title: 'Done', userId: 'someone' });
    expect(answer.body).toEqual({ sent: 1 });
    expect(told).toHaveBeenCalledWith(expect.objectContaining({ id: ADA.id }), {
      title: 'Done',
      machine: machineId,
      name: 'Work laptop',
    });
  });

  it('publishes a page bound to no chat, as the machine, saying whether it may push', async () => {
    const real = global.fetch;
    const seen = jest
      .fn()
      .mockResolvedValue({ status: 201, json: async () => ({ slug: 'report' }) });
    global.fetch = seen;
    process.env.TENANT_ARTIFACTS_URL = 'http://127.0.0.1:1';
    process.env.ARTIFACTS_API_KEY = 'k';
    const { auth, machineId } = await connected();
    await request(app)
      .patch(`/api/machines/${machineId}/services`)
      .set(asUser(ADA))
      .send({ services: { ask: false } });
    const answer = await request(app)
      .post('/api/machines/remote/artifacts')
      .set(auth)
      .send({ slug: 'report', conversationId: 'c1', replace: true, by: 'Vera', html: '<p>' });
    expect(answer.status).toBe(201);
    expect(JSON.parse(seen.mock.calls[0][1].body)).toEqual({
      slug: 'report',
      html: '<p>',
      by: `machine:${machineId}`,
      machine: { name: 'Work laptop', push: false },
    });
    delete process.env.TENANT_ARTIFACTS_URL;
    delete process.env.ARTIFACTS_API_KEY;
    global.fetch = real;
  });

  it('refuses artifacts for a machine whose profile has them off, and anything but reading and publishing', async () => {
    const { auth, machineId } = await connected();
    await request(app)
      .patch(`/api/machines/${machineId}/services`)
      .set(asUser(ADA))
      .send({ services: { artifacts: false } });
    const list = await request(app).get('/api/machines/remote/artifacts').set(auth);
    expect(list.body).toEqual({ code: 'NOT_RECEIVED', needs: 'artifacts' });
    const remove = await request(app).delete('/api/machines/remote/artifacts/report').set(auth);
    expect(remove.status).toBe(404);
  });
});

describe("rotating a machine's key, and its calls", () => {
  const TOKEN = `vr_${'1'.repeat(64)}`;
  const REMOTE = '/api/machines/remote';
  const rotate = (id, user = ADA) =>
    request(app).post(`/api/machines/${id}/rotate`).set(asUser(user));

  it('refuses the old key at once, and collects the new one with the token given at pairing alone', async () => {
    const machines = require('~/server/services/machines');
    const { auth, machineId } = await connected();
    expect((await rotate(machineId)).body).toEqual({ code: 'PAIR_AGAIN' });
    await Machine.updateOne(
      { id: machineId },
      {
        $set: {
          rotationHash: require('node:crypto').createHash('sha256').update(TOKEN).digest('hex'),
        },
      },
    );
    const before = await Machine.findOne({ id: machineId }).lean();
    expect((await rotate(machineId, SAM)).status).toBe(404);
    expect((await rotate(machineId)).body.keyPending).toBe(true);
    expect((await request(app).get(`${REMOTE}/settings`).set(auth)).status).toBe(401);
    await expect(machines.machineExists(before)).resolves.toBe(false);

    const collect = () => request(app).post(`${REMOTE}/rotate`).send({ rotationToken: TOKEN });
    const lost = (await collect()).body.key;
    const { key } = (await collect()).body;
    const using = (value) =>
      request(app)
        .get(`${REMOTE}/settings`)
        .set({ authorization: `Bearer ${value}` });
    expect((await using(lost)).status).toBe(401);
    expect((await using(key)).status).toBe(200);
    expect((await collect()).status).toBe(409);
  });

  it("lists a machine's calls to its person only", async () => {
    const { machineId } = await connected();
    const machines = require('~/server/services/machines');
    await machines.recordCall({
      user: ADA,
      machine: { id: machineId },
      server: 'linear',
      tool: 'list_issues',
      result: 'ok',
    });
    const read = (user) => request(app).get(`/api/machines/${machineId}/calls`).set(asUser(user));
    expect((await read(ADA)).body.calls).toEqual([
      { server: 'linear', tool: 'list_issues', result: 'ok', at: expect.any(String) },
    ]);
    expect((await read(SAM)).body.calls).toEqual([]);
  });
});

describe('disconnecting, and what the page shows of a machine', () => {
  it('revokes the key and keeps the row, marked revoked, until it is removed by a second delete', async () => {
    const { auth, machineId } = await connected();
    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA))).status).toBe(
      204,
    );
    // The key is refused at once, on the relay and on the status route for anything but the cleanup report.
    expect((await request(app).get('/api/machines/remote/memory/mcp/').set(auth)).status).toBe(401);
    expect((await request(app).post(STATUS).set(auth).send({ clientVersion: '1' })).status).toBe(
      401,
    );
    const row = (await request(app).get('/api/machines').set(asUser(ADA))).body.machines[0];
    expect(row.id).toBe(machineId);
    expect(typeof row.revokedAt).toBe('string');
    expect(JSON.stringify(row)).not.toContain('keyHash');

    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA))).status).toBe(
      204,
    );
    expect((await request(app).get('/api/machines').set(asUser(ADA))).body.machines).toEqual([]);
    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA))).status).toBe(
      404,
    );
  });

  it('takes the cleanup report from a revoked key, and only that, and then forgets the machine', async () => {
    const { auth, machineId } = await connected();
    await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA));
    expect((await request(app).post(STATUS).set(auth).send({ disconnected: true })).status).toBe(
      200,
    );
    expect((await request(app).get('/api/machines').set(asUser(ADA))).body.machines).toEqual([]);
    expect((await request(app).post(STATUS).set(auth).send({ disconnected: true })).status).toBe(
      401,
    );
  });

  it('takes a disconnect the machine reports on its own, with a live key', async () => {
    const { auth } = await connected();
    expect((await request(app).post(STATUS).set(auth).send({ disconnected: 'yes' })).status).toBe(
      400,
    );
    expect((await request(app).post(STATUS).set(auth).send({ disconnected: true })).status).toBe(
      200,
    );
    expect((await request(app).get('/api/machines').set(asUser(ADA))).body.machines).toEqual([]);
  });

  it('stores the skills the client counted and the revision it synced', async () => {
    const { auth, machineId } = await connected();
    const skillsBody = { authored: 49, agent: 4, learned: 2, vendored: 20, product: 18 };
    expect(
      (await request(app).post(STATUS).set(auth).send({ skills: skillsBody, revision: 'abc123' }))
        .status,
    ).toBe(200);
    const row = (await request(app).get('/api/machines').set(asUser(ADA))).body.machines.find(
      (machine) => machine.id === machineId,
    );
    expect(row.revision).toBe('abc123');
    expect(row.revokedAt).toBeNull();
    /** The team's skills are a sixth count: counted when sent, zero for a client that predates it, never a reason to refuse. */
    expect(row.skills).toEqual({ ...skillsBody, team: 0 });
    const withTeam = { ...skillsBody, team: 3 };
    expect((await request(app).post(STATUS).set(auth).send({ skills: withTeam })).status).toBe(200);
    expect(
      (await request(app).get('/api/machines').set(asUser(ADA))).body.machines.find(
        (machine) => machine.id === machineId,
      ).skills,
    ).toEqual(withTeam);
    expect(
      (
        await request(app)
          .post(STATUS)
          .set(auth)
          .send({ skills: { ...skillsBody, team: -2 } })
      ).status,
    ).toBe(400);
    for (const bad of [
      { skills: { authored: -1, agent: 0, learned: 0, vendored: 0, product: 0 } },
      { skills: { authored: 1 } },
      { skills: { authored: 1.5, agent: 0, learned: 0, vendored: 0, product: 0 } },
      { skills: 'many' },
      { revision: 12 },
    ]) {
      expect((await request(app).post(STATUS).set(auth).send(bad)).status).toBe(400);
    }
  });

  it('answers the rules state from the skills service as the person: open proposals and the library revision', async () => {
    replies.skills = (url) =>
      url.startsWith('/v1/library/proposals')
        ? { proposals: [{ id: 'a' }, { id: 'b' }] }
        : { entries: [{ commit: 'cafe01', at: '2026-11-20T10:00:00Z' }] };
    const res = await request(app).get('/api/machines').set(asUser(ADA));
    expect(res.body.rules).toEqual({ openProposals: 2, currentRevision: 'cafe01' });
    const asked = seen.filter((call) => call.label === 'skills');
    expect(asked.map((call) => call.url).sort()).toEqual([
      '/v1/library/history?limit=1',
      '/v1/library/proposals?state=open',
    ]);
    expect(asked[0].headers.authorization).toBe('Bearer skills-bearer');
    expect(asked[0].headers['x-vera-identity']).toBeDefined();
  });

  it('answers the rules state as unknown when the skills service is not there', async () => {
    delete process.env.TENANT_SKILLS_URL;
    try {
      const res = await request(app).get('/api/machines').set(asUser(ADA));
      expect(res.status).toBe(200);
      expect(res.body.rules).toEqual({ openProposals: null, currentRevision: null });
    } finally {
      process.env.TENANT_SKILLS_URL = urlOf(skills);
    }
  });

  it("lists what a machine wrote through the library's history filtered by that machine, for its owner only", async () => {
    const { machineId } = await connected();
    replies.skills = () => ({ entries: [{ commit: 'c1', op: 'create', machine: machineId }] });
    seen = [];
    const res = await request(app).get(`/api/machines/${machineId}/activity`).set(asUser(ADA));
    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(1);
    expect(seen.find((call) => call.label === 'skills').url).toBe(
      `/v1/library/history?machine=${machineId}&limit=20`,
    );
    expect(
      (await request(app).get(`/api/machines/${machineId}/activity`).set(asUser(SAM))).status,
    ).toBe(404);
    expect(
      (await request(app).get('/api/machines/memory-0123abcd/activity').set(asUser(ADA))).status,
    ).toBe(404);
  });
});

describe('revoking a ticket', () => {
  it('burns an unspent ticket and frees its slot, for its owner only', async () => {
    const made = (await makeTicket(ADA)).body;
    expect(
      (await request(app).delete(`/api/machines/tickets/${made.ticketId}`).set(asUser(SAM))).status,
    ).toBe(404);
    expect(
      (await request(app).delete(`/api/machines/tickets/${made.ticketId}`).set(asUser(ADA))).status,
    ).toBe(204);
    expect((await askToPair(made.ticket)).status).toBe(404);
    expect(
      (await request(app).delete(`/api/machines/tickets/${made.ticketId}`).set(asUser(ADA))).status,
    ).toBe(404);
    expect((await request(app).delete('/api/machines/tickets/zz').set(asUser(ADA))).status).toBe(
      404,
    );
    for (let i = 0; i < 3; i += 1) {
      expect((await makeTicket(ADA)).status).toBe(201);
    }
  });

  it('burns the ticket of a request that waits, so its code can no longer be approved', async () => {
    const made = (await makeTicket(ADA)).body;
    await askToPair(made.ticket);
    expect(
      (await request(app).delete(`/api/machines/tickets/${made.ticketId}`).set(asUser(ADA))).status,
    ).toBe(204);
    expect(
      (await request(app).get('/api/machines/requests').set(asUser(ADA))).body.requests,
    ).toEqual([]);
  });
});

describe("a machine's code runner", () => {
  const services = (id, body) =>
    request(app).patch(`/api/machines/${id}/services`).set(asUser(ADA)).send({ services: body });
  const asked = [];

  beforeEach(() => {
    asked.length = 0;
    process.env.TENANT_CODE_URL = 'http://code.test';
    process.env.CODE_SERVICE_KEY = 'code-head-key';
    global.fetch = async (url, options) => {
      if (!String(url).startsWith('http://code.test/')) {
        return realFetch(url, options);
      }
      asked.push({
        op: String(url).slice('http://code.test/runner/'.length),
        key: options.headers.authorization,
        body: JSON.parse(options.body),
      });
      return Response.json({ claim: null });
    };
  });

  afterEach(() => {
    global.fetch = realFetch;
    delete process.env.TENANT_CODE_URL;
    delete process.env.CODE_SERVICE_KEY;
  });

  it('gives a run its lease only with a run token, on a machine whose runner is still on', async () => {
    const { machineId } = await connected();
    const token = `vr_${'a'.repeat(64)}`;
    const answered = [];
    global.fetch = async (url, options) => {
      if (!String(url).startsWith('http://code.test/')) {
        return realFetch(url, options);
      }
      if (String(url).endsWith('/run-token')) {
        return Response.json({ person: ADA.email, machine: machineId, key: 'lin:c' });
      }
      answered.push(JSON.parse(options.body));
      return Response.json({ lease: { id: 'git-push' } }, { status: 201 });
    };
    const lease = (bearer) =>
      request(app)
        .post('/api/machines/remote/run/leases')
        .set('authorization', `Bearer ${bearer}`)
        .send({ secret: 'git-push' });

    expect((await lease('vm_not_a_run_token')).status).toBe(401);
    expect((await lease(token)).body).toEqual({ code: 'NOT_RECEIVED', needs: 'code' });
    await services(machineId, { code: true });
    expect((await lease(token)).status).toBe(201);
    expect(answered).toEqual([{ token, method: 'POST', path: '/leases', secret: 'git-push' }]);
  });

  it('is off until switched on, asks as the machine and its person whatever the body says, and is forgotten', async () => {
    const { auth, machineId } = await connected();
    const poll = () =>
      request(app)
        .post('/api/machines/remote/code/poll')
        .set(auth)
        .send({ report: { capacity: 1 }, runner: 'someone/else', person: SAM.email });
    const refused = await poll();
    expect([refused.status, refused.body.needs]).toEqual([403, 'code']);

    await services(machineId, { code: true });
    expect((await poll()).body).toEqual({ claim: null });
    const who = { runner: `${ADA.id}/${machineId}`, person: ADA.email };
    expect(asked).toEqual([
      {
        op: 'poll',
        key: 'Bearer code-head-key',
        body: { report: { capacity: 1 }, ...who, name: 'Work laptop' },
      },
    ]);
    expect((await request(app).post('/api/machines/remote/code/assign').set(auth)).status).toBe(
      404,
    );

    mockSections.hidden.add('connections');
    expect((await poll()).status).toBe(403);
    mockSections.hidden.delete('connections');

    await services(machineId, { code: false });
    await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA));
    expect(asked.slice(1)).toEqual([
      { op: 'forget', key: 'Bearer code-head-key', body: who },
      { op: 'forget', key: 'Bearer code-head-key', body: who },
    ]);
  });
});

describe('a machine named like the relay', () => {
  it('gets an id of its own, and can be renamed and removed like any other', async () => {
    const { isMachineId } = require('~/server/services/machines');
    for (const name of ['Remote', 'REMOTE', '  remote  ', 'remote!']) {
      expect(slugOf(name)).not.toBe('remote');
    }
    expect(isMachineId('remote')).toBe(false);
    expect(isMachineId('remote-2')).toBe(true);
    const { machineId, auth } = await connect(ADA, { name: 'Remote' });
    expect(machineId).not.toBe('remote');
    expect(isMachineId(machineId)).toBe(true);
    const renamed = await request(app)
      .patch(`/api/machines/${machineId}`)
      .set(asUser(ADA))
      .send({ name: 'Desk' });
    expect(renamed.status).toBe(200);
    expect((await request(app).get('/api/machines/remote/memory/mcp/').set(auth)).status).toBe(200);
    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA))).status).toBe(
      204,
    );
    expect((await request(app).get('/api/machines/remote/memory/mcp/').set(auth)).status).toBe(401);
    /** A live machine is revoked first (the row stays for the page); removing the revoked row is a second delete. */
    expect(await Machine.countDocuments({ user: ADA.id })).toBe(1);
    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(ADA))).status).toBe(
      204,
    );
    expect(await Machine.countDocuments({ user: ADA.id, removedAt: null })).toBe(0);
  });
});

describe("the person's sections", () => {
  const MEMORY_CALLS = [
    ['GET', '/memory/mcp/'],
    ['POST', '/memory/v1/default/banks/x/memories/recall'],
  ];
  const LIBRARY_CALLS = [
    ['GET', '/skills/v1/library/skills'],
    ['PUT', '/skills/v1/library/skills/checking-ci-before-merge'],
    ['GET', '/skills/v1/library/history'],
    ['POST', '/skills/v1/library/undo'],
    ['GET', '/skills/v1/library/rules'],
    ['PUT', '/skills/v1/library/rules/rules.md'],
    ['GET', '/skills/v1/library/proposals'],
    ['POST', '/skills/v1/library/proposals'],
  ];
  const call = (auth, [method, url]) =>
    request(app)[method.toLowerCase()](`/api/machines/remote${url}`).set(auth).send({});

  it.each(MEMORY_CALLS)(
    'refuses %s %s with 403 when the person cannot see memory, and forwards nothing',
    async (...target) => {
      const { auth } = await connect(SAM);
      seen = [];
      mockSections.hidden = new Set(['memory']);
      const res = await call(auth, target);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ code: 'SECTION_NOT_GRANTED', section: 'memory' });
      expect(seen).toHaveLength(0);
    },
  );

  it.each(LIBRARY_CALLS)(
    'refuses %s %s with 403 when the person cannot see skills, and forwards nothing',
    async (...target) => {
      const { auth } = await connect(SAM);
      seen = [];
      mockSections.hidden = new Set(['skills']);
      const res = await call(auth, target);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ code: 'SECTION_NOT_GRANTED', section: 'skills' });
      expect(seen).toHaveLength(0);
    },
  );

  it("refuses the notes of the machine's own too", async () => {
    const { auth, machineId } = await connect(SAM);
    mockSections.hidden = new Set(['skills']);
    const res = await request(app)
      .get(`/api/machines/remote/skills/v1/library/machines/${machineId}/notes`)
      .set(auth);
    expect(res.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('checks on every request, so a section removed later stops a key that already works, and one given back starts it', async () => {
    const { auth } = await connect(SAM);
    const memory = () => request(app).get('/api/machines/remote/memory/mcp/').set(auth);
    const library = () =>
      request(app).get('/api/machines/remote/skills/v1/library/skills').set(auth);
    expect([(await memory()).status, (await library()).status]).toEqual([200, 200]);
    mockSections.hidden = new Set(['memory']);
    expect([(await memory()).status, (await library()).status]).toEqual([403, 200]);
    mockSections.hidden = new Set(['skills']);
    expect([(await memory()).status, (await library()).status]).toEqual([200, 403]);
    mockSections.hidden = new Set();
    expect([(await memory()).status, (await library()).status]).toEqual([200, 200]);
  });

  it('still takes a status from a machine whose person lost a section', async () => {
    const { auth } = await connect(SAM);
    mockSections.hidden = new Set(['memory', 'skills']);
    expect(
      (
        await request(app)
          .post('/api/machines/remote/status')
          .set(auth)
          .send({ clientVersion: '1' })
      ).status,
    ).toBe(200);
  });

  it('refuses a ticket that asks for what the person cannot see, and lists what it would have given', async () => {
    mockSections.hidden = new Set(['memory']);
    const memory = await makeTicket(ADA, {
      name: 'x',
      receives: { memory: true, skills: false, rules: false },
    });
    expect(memory.status).toBe(403);
    expect(memory.body).toEqual({ code: 'SECTION_NOT_GRANTED', section: 'memory' });
    mockSections.hidden = new Set(['skills']);
    for (const receives of [
      { memory: false, skills: true, rules: false },
      { memory: false, skills: false, rules: true },
    ]) {
      const res = await makeTicket(ADA, { name: 'x', receives });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ code: 'SECTION_NOT_GRANTED', section: 'skills' });
    }
    expect(await MachinePairing.countDocuments({})).toBe(0);
    const ok = await makeTicket(ADA, {
      name: 'x',
      receives: { memory: true, skills: false, rules: false },
    });
    expect(ok.status).toBe(201);
  });

  it('gives a ticket with no receives what the person can see, and refuses one when they can see nothing', async () => {
    mockSections.hidden = new Set(['memory']);
    const some = await makeTicket(ADA);
    expect(some.status).toBe(201);
    expect(some.body.receives).toEqual({
      memory: false,
      skills: true,
      rules: true,
      connectors: true,
    });
    mockSections.hidden = new Set(['memory', 'skills']);
    /** The connectors are the Connections page's, which a person who reaches machines at all sees: they are what is left. */
    const left = await makeTicket(ADA);
    expect(left.body.receives).toEqual({
      memory: false,
      skills: false,
      rules: false,
      connectors: true,
    });
    const none = await makeTicket(ADA, {
      name: 'Work laptop',
      receives: { memory: true, skills: true, rules: true },
    });
    expect(none.status).toBe(403);
    expect(none.body.code).toBe('SECTION_NOT_GRANTED');
  });
});

describe('a long-lived stream', () => {
  /** Opens a held stream on the relay over a real socket; resolves once the first event has arrived. */
  async function openStream(port, auth) {
    let onClose;
    const closed = new Promise((resolve) => {
      onClose = resolve;
    });
    const first = new Promise((resolve, reject) => {
      const req = http.request(
        { port, host: '127.0.0.1', path: '/api/machines/remote/memory/mcp/?hold=1', headers: auth },
        (res) => {
          res.on('data', () => resolve());
          res.on('close', onClose);
          res.on('error', () => {});
        },
      );
      req.on('error', (error) => {
        onClose();
        reject(error);
      });
      req.end();
    });
    await first;
    /** Wrapped: an async function that returned the promise itself would wait for the stream to end. */
    return { closed };
  }
  const within = (promise, ms) =>
    Promise.race([
      promise.then(() => 'closed'),
      new Promise((resolve) => setTimeout(() => resolve('open'), ms)),
    ]);
  let server;
  beforeEach(async () => {
    machinesRemote.options.recheckMs = 50;
    server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
  });
  afterEach(async () => {
    machinesRemote.options.recheckMs = 30_000;
    await new Promise((resolve) => server.close(resolve));
  });

  it('ends when its machine is removed, on both sides of the relay', async () => {
    const { auth, machineId } = await connect(SAM);
    const { closed } = await openStream(server.address().port, auth);
    expect(await within(closed, 300)).toBe('open');
    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(SAM))).status).toBe(
      204,
    );
    expect(await within(closed, 3000)).toBe('closed');
    expect(await within(heldClosed, 3000)).toBe('closed');
  });

  it('ends when its person loses the section it was opened for', async () => {
    const { auth } = await connect(SAM);
    const { closed } = await openStream(server.address().port, auth);
    mockSections.hidden = new Set(['memory']);
    expect(await within(closed, 3000)).toBe('closed');
    expect(await within(heldClosed, 3000)).toBe('closed');
  });

  it('stays open while the machine and the section stand', async () => {
    const { auth } = await connect(SAM);
    const { closed } = await openStream(server.address().port, auth);
    expect(await within(closed, 500)).toBe('open');
    expect(await Machine.countDocuments({})).toBe(1);
    server.closeAllConnections();
  });
});

describe('the size of a relayed body', () => {
  const json = { 'Content-Type': 'application/json' };

  it('refuses a skills body over 6 MB before anything is forwarded, and takes one of exactly 6 MB', async () => {
    const { auth } = await connect(SAM);
    seen = [];
    const url = '/api/machines/remote/skills/v1/library/skills/checking-ci-before-merge';
    const big = await request(app).put(url).set(auth).set(json).send('a'.repeat(6_000_001));
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ code: 'BODY_TOO_LARGE' });
    expect(seen).toHaveLength(0);
    const exact = await request(app).put(url).set(auth).set(json).send('a'.repeat(6_000_000));
    expect(exact.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it("refuses a memory body over the gate's own 10 MB", async () => {
    const { auth } = await connect(SAM);
    seen = [];
    const url = '/api/machines/remote/memory/v1/default/banks/x/memories';
    const big = await request(app)
      .post(url)
      .set(auth)
      .set(json)
      .send('a'.repeat(10 * 1024 * 1024 + 1));
    expect(big.status).toBe(413);
    expect(seen).toHaveLength(0);
  });

  it('refuses a body that grows past the limit with no length announced', async () => {
    const { auth } = await connect(SAM);
    seen = [];
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    /* A head that answers and closes while the caller still sends resets the connection, and the caller may see that instead of the
     * answer: the body is read to its end first. */
    let readToEnd = false;
    server.on('request', (incoming) => incoming.on('end', () => (readToEnd = true)));
    const status = await new Promise((resolve) => {
      const req = http.request(
        {
          port: server.address().port,
          host: '127.0.0.1',
          method: 'PUT',
          path: '/api/machines/remote/skills/v1/library/skills/checking-ci-before-merge',
          headers: { ...auth, ...json, 'Transfer-Encoding': 'chunked' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', () => resolve('error'));
      /* Well past the skills limit of 6 MB, and short of twice it, where the head stops reading. */
      for (let i = 0; i < 29; i += 1) {
        req.write(Buffer.alloc(400_000, 'a'));
      }
      req.end();
    });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    expect(status).toBe(413);
    expect(readToEnd).toBe(true);
    expect(seen).toHaveLength(0);
  });
});
describe('the bundle and the MCP path obey the same checks', () => {
  const json = { 'Content-Type': 'application/json' };
  const BUNDLE_AND_MCP = [
    ['GET', '/skills/bundle'],
    ['POST', '/skills/mcp'],
  ];

  it.each(BUNDLE_AND_MCP)(
    'refuses %s %s with 403 when the person cannot see skills, and forwards nothing',
    async (method, url) => {
      const { auth } = await connect(SAM);
      seen = [];
      mockSections.hidden = new Set(['skills']);
      const res = await request(app)
        [method.toLowerCase()](`/api/machines/remote${url}`)
        .set(auth)
        .send({});
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ code: 'SECTION_NOT_GRANTED', section: 'skills' });
      expect(seen).toHaveLength(0);
    },
  );

  it.each(BUNDLE_AND_MCP)('%s %s still works when only memory is hidden', async (method, url) => {
    const { auth } = await connect(SAM);
    mockSections.hidden = new Set(['memory']);
    const res = await request(app)
      [method.toLowerCase()](`/api/machines/remote${url}`)
      .set(auth)
      .send({});
    expect(res.status).toBe(200);
  });

  it('stops a revoked machine at the bundle and the MCP path at once', async () => {
    const { auth, machineId } = await connect(SAM);
    expect((await request(app).delete(`/api/machines/${machineId}`).set(asUser(SAM))).status).toBe(
      204,
    );
    seen = [];
    for (const [method, url] of BUNDLE_AND_MCP) {
      const res = await request(app)
        [method.toLowerCase()](`/api/machines/remote${url}`)
        .set(auth)
        .send({});
      expect(res.status).toBe(401);
    }
    expect(seen).toHaveLength(0);
  });

  it('caps what the MCP path takes at the skills service limit, by length and by what arrives', async () => {
    const { auth } = await connect(SAM);
    seen = [];
    const url = '/api/machines/remote/skills/mcp';
    const big = await request(app).post(url).set(auth).set(json).send('a'.repeat(6_000_001));
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ code: 'BODY_TOO_LARGE' });
    expect(seen).toHaveLength(0);
    expect(
      (await request(app).post(url).set(auth).set(json).send('a'.repeat(6_000_000))).status,
    ).toBe(200);
  });
});

describe('the library history of a machine without rules', () => {
  const history = (auth) =>
    request(app).get('/api/machines/remote/skills/v1/library/history?limit=10').set(auth);
  const ops = (res) => res.body.entries.map((entry) => entry.op);
  /** The relay asks the skills service itself for a history it has to filter, with the platform's own fetch. */
  beforeEach(() => {
    global.fetch = realFetch;
  });

  it('lists skill commits only', async () => {
    const { auth } = await connect(SAM, {
      name: 'Server',
      receives: { memory: false, skills: true, rules: false },
    });
    const res = await history(auth);
    expect(res.status).toBe(200);
    expect(ops(res)).toEqual(['create', 'edit']);
    expect(JSON.stringify(res.body)).not.toMatch(/rules\(|notes|propose|approve|refuse/);
  });

  it('lists everything for a machine that receives the rules', async () => {
    const { auth } = await connect(SAM, {
      name: 'Laptop',
      receives: { memory: false, skills: true, rules: true },
    });
    expect(ops(await history(auth))).toEqual([
      'create',
      'rules',
      'notes',
      'propose',
      'edit',
      'approve',
      'refuse',
    ]);
  });

  it('answers a method the history does not have as 404 without asking the service', async () => {
    const { auth } = await connect(SAM, {
      name: 'Server',
      receives: { memory: false, skills: true, rules: false },
    });
    seen = [];
    expect(
      (await request(app).delete('/api/machines/remote/skills/v1/library/history').set(auth))
        .status,
    ).toBe(404);
    expect(seen).toHaveLength(0);
  });
});

describe('closing what is yours', () => {
  it('lists and disconnects a person’s own machines, never another’s, without the connections section', async () => {
    const { machineId } = await connect(ADA);
    mockSections.hidden = new Set(['connections']);
    const listed = await request(app).get('/api/machines').set(asUser(ADA));
    expect(listed.body.machines.map((machine) => machine.id)).toEqual([machineId]);
    expect((await request(app).get('/api/machines').set(asUser(SAM))).body.machines).toEqual([]);
    const close = (user) => request(app).delete(`/api/machines/${machineId}`).set(asUser(user));
    expect((await close(SAM)).status).toBe(404);
    expect((await close(ADA)).status).toBe(204);
  });

  it('cancels open tickets and approved requests nobody collected, of that person alone', async () => {
    const unused = (await makeTicket(ADA)).body.ticket;
    const approved = (await askToPair((await makeTicket(ADA)).body.ticket)).body;
    const [waiting] = (await request(app).get('/api/machines/requests').set(asUser(ADA))).body
      .requests;
    await request(app).post(`/api/machines/requests/${waiting.id}/approve`).set(asUser(ADA));
    const theirs = (await makeTicket(SAM)).body.ticket;
    mockSections.hidden = new Set(['connections']);

    expect((await request(app).delete('/api/machines/tickets').set(asUser(ADA))).status).toBe(204);
    expect((await poll(approved.pollToken)).body.key).toBeUndefined();
    expect((await askToPair(unused)).status).toBe(404);
    expect(await Machine.countDocuments({})).toBe(0);
    expect((await askToPair(theirs)).status).toBe(200);
  });
});
