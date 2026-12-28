const express = require('express');
const request = require('supertest');

const mockFindUser = jest.fn();
jest.mock('~/models', () => ({ findUser: (...args) => mockFindUser(...args) }));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
  installationWork: (_reason, work) => work(),
}));

const router = require('../tenantMemoryPayer');

const PERSON = 'a'.repeat(24);

describe('GET /api/tenant/memory-payer/person', () => {
  const before = process.env.MEMORY_GATE_KEY;
  let app;

  beforeEach(() => {
    process.env.MEMORY_GATE_KEY = 'gate-key';
    mockFindUser.mockReset();
    app = express().use('/api/tenant/memory-payer', router);
  });
  afterAll(() => {
    process.env.MEMORY_GATE_KEY = before;
  });

  const ask = (query, key = 'gate-key') =>
    request(app)
      .get('/api/tenant/memory-payer/person')
      .query(query)
      .set('Authorization', `Bearer ${key}`);

  it('names the person of an id or an address, and nothing else of theirs', async () => {
    mockFindUser.mockResolvedValue({
      _id: PERSON,
      email: 'alex@example.com',
      role: 'USER',
      name: 'Alex',
    });
    const byId = await ask({ id: PERSON });
    expect(byId.body).toEqual({ person: { userId: PERSON, email: 'alex@example.com' } });
    expect(mockFindUser).toHaveBeenLastCalledWith({ _id: PERSON }, 'email role');
    await ask({ email: 'Alex@Example.com' });
    expect(mockFindUser).toHaveBeenLastCalledWith({ email: 'alex@example.com' }, 'email role');
  });

  it('names nobody for a guest, a person account or an account that is gone', async () => {
    mockFindUser.mockResolvedValueOnce({ _id: PERSON, email: 'gwen@outside.test', role: 'GUEST' });
    expect((await ask({ id: PERSON })).body).toEqual({ person: null });
    mockFindUser.mockResolvedValueOnce({ _id: PERSON, email: 'pat@outside.test', role: 'PERSON' });
    expect((await ask({ id: PERSON })).body).toEqual({
      person: null,
      outside: true,
      account: { userId: PERSON, address: 'pat@outside.test' },
    });
    mockFindUser.mockResolvedValueOnce(null);
    expect((await ask({ id: PERSON })).body).toEqual({ person: null });
  });

  it('opens to the gate key alone and to one well formed person', async () => {
    expect((await ask({ id: PERSON }, 'another-key')).status).toBe(401);
    delete process.env.MEMORY_GATE_KEY;
    expect((await ask({ id: PERSON }, 'gate-key')).status).toBe(401);
    process.env.MEMORY_GATE_KEY = 'gate-key';
    expect((await ask({ id: 'not-an-id' })).status).toBe(400);
    expect((await ask({ id: PERSON, email: 'alex@example.com' })).status).toBe(400);
    expect(mockFindUser).not.toHaveBeenCalled();
  });
});
