const express = require('express');
const request = require('supertest');

const mockListApprovalLedger = jest.fn();
const mockListWaitingChats = jest.fn();
const mockListConversationDecisions = jest.fn();
const mockHasCapability = jest.fn();
let mockUser = { id: 'user-1', role: 'USER' };

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: (...args) => mockHasCapability(...args),
}));
jest.mock('~/models', () => ({
  listConversationDecisions: (...args) => mockListConversationDecisions(...args),
}));
jest.mock('~/server/services/approvalLedger', () => ({
  listApprovalLedger: (...args) => mockListApprovalLedger(...args),
  listWaitingChats: (...args) => mockListWaitingChats(...args),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
  SystemCapabilities: { READ_AUDIT_LOG: 'read:audit_log', ACCESS_ADMIN: 'access:admin' },
  APPROVAL_LEDGER_STATES: ['approved', 'edited', 'rejected', 'answered', 'pending'],
}));

const approvalsRouter = require('../approvals');

const app = express();
/** The extended parser is the one that could turn a query value into an object. */
app.set('query parser', 'extended');
app.use('/api/approvals', approvalsRouter);

describe('GET /api/approvals/waiting', () => {
  it('lists the viewer’s own waiting chats, whatever their capabilities', async () => {
    mockUser = { id: 'user-1', role: 'ADMIN', tenantId: 'acme' };
    mockHasCapability.mockResolvedValue(true);
    mockListWaitingChats.mockResolvedValue([{ conversationId: 'c1', tools: [] }]);

    const res = await request(app).get('/api/approvals/waiting');

    expect(res.body).toEqual({ chats: [{ conversationId: 'c1', tools: [] }] });
    expect(mockListWaitingChats).toHaveBeenCalledWith({ viewerId: 'user-1', tenantId: 'acme' });
  });

  it('says it cannot tell rather than that nothing waits', async () => {
    mockListWaitingChats.mockRejectedValue(new Error('store down'));

    const res = await request(app).get('/api/approvals/waiting');

    expect(res.status).toBe(500);
  });
});

describe('GET /api/approvals/ledger', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { id: 'user-1', role: 'USER' };
    mockHasCapability.mockResolvedValue(false);
    mockListApprovalLedger.mockResolvedValue({ scope: 'own', rows: [] });
  });

  it('lists the viewer’s own decisions when the viewer lacks the audit log capability', async () => {
    const res = await request(app).get('/api/approvals/ledger?state=rejected&q=gmail&limit=20');

    expect(res.status).toBe(200);
    expect(mockHasCapability).toHaveBeenCalledWith(mockUser, 'access:admin');
    expect(mockListApprovalLedger).toHaveBeenCalledWith({
      viewerId: 'user-1',
      canReadAll: false,
      state: 'rejected',
      q: 'gmail',
      cursor: undefined,
      limit: 20,
      /* What a personal agent of somebody else is called in the rows. */
      language: 'en',
    });
  });

  it('lists everyone’s decisions for a viewer who holds the admin surface and the audit log', async () => {
    mockHasCapability.mockResolvedValue(true);

    await request(app).get('/api/approvals/ledger');

    expect(mockListApprovalLedger).toHaveBeenCalledWith(
      expect.objectContaining({ viewerId: 'user-1', canReadAll: true }),
    );
  });

  it.each(['access:admin', 'read:audit_log'])(
    'keeps a role that holds only %s to its own rows',
    async (held) => {
      mockHasCapability.mockImplementation(async (_user, capability) => capability === held);

      await request(app).get('/api/approvals/ledger');

      expect(mockListApprovalLedger).toHaveBeenCalledWith(
        expect.objectContaining({ viewerId: 'user-1', canReadAll: false }),
      );
    },
  );

  it('falls back to the viewer’s own rows when the capability check fails', async () => {
    mockHasCapability.mockRejectedValue(new Error('db down'));

    const res = await request(app).get('/api/approvals/ledger');

    expect(res.status).toBe(200);
    expect(mockListApprovalLedger).toHaveBeenCalledWith(
      expect.objectContaining({ canReadAll: false }),
    );
  });

  it.each([
    ['an unknown state', 'state=maybe'],
    ['a repeated state', 'state=approved&state=rejected'],
    ['a search object', 'q[$ne]=x'],
    ['an over-long search', `q=${'a'.repeat(101)}`],
    ['a fractional limit', 'limit=2.5'],
    ['a limit that is not a number', 'limit=many'],
  ])('answers a code, not text, for %s', async (_name, query) => {
    const res = await request(app).get(`/api/approvals/ledger?${query}`);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'INVALID_LEDGER_QUERY' });
    expect(mockListApprovalLedger).not.toHaveBeenCalled();
  });

  it('answers a code for a cursor the store refuses', async () => {
    const error = new Error('invalid ledger cursor');
    error.name = 'LedgerCursorError';
    mockListApprovalLedger.mockRejectedValue(error);

    const res = await request(app).get('/api/approvals/ledger?cursor=nope');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'INVALID_LEDGER_QUERY' });
  });

  it('answers a code when the store fails, without its message', async () => {
    mockListApprovalLedger.mockRejectedValue(new Error('mongo exploded: secret'));

    const res = await request(app).get('/api/approvals/ledger');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'LEDGER_UNAVAILABLE' });
  });
});

describe('GET /api/approvals/ledger and the approvals section', () => {
  const ACCESS = {
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['*'], sections: ['files'] },
    roles: [
      {
        name: 'ops',
        admin: false,
        members: ['ops@example.com'],
        grants: [],
        voices: ['*'],
        connectors: ['*'],
        sections: ['approvals'],
      },
    ],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
    mockHasCapability.mockResolvedValue(false);
    mockListApprovalLedger.mockResolvedValue({ scope: 'own', rows: [] });
  });

  afterEach(() => {
    delete process.env.TENANT_ACCESS;
  });

  it('refuses a member whose role lists no approvals section, and reads nothing', async () => {
    mockUser = { id: 'user-2', role: 'USER', email: 'member@example.com' };

    const res = await request(app).get('/api/approvals/ledger');

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'SECTION_NOT_GRANTED', section: 'approvals' });
    expect(mockListApprovalLedger).not.toHaveBeenCalled();
  });

  it('answers a role that lists the section, and the owner', async () => {
    for (const email of ['ops@example.com', 'owner@example.com']) {
      mockUser = { id: 'user-3', role: 'USER', email };
      const res = await request(app).get('/api/approvals/ledger');
      expect([email, res.status]).toEqual([email, 200]);
    }
  });
});

describe('GET /api/approvals/decisions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { id: 'user-1', role: 'USER' };
    mockListConversationDecisions.mockResolvedValue([
      {
        toolCallId: 'call-1',
        name: 'send_mail',
        decision: 'reject',
        reason: 'not yet',
        messageId: 'response-1',
        decidedAt: new Date('2026-12-25T10:00:00.000Z'),
      },
    ]);
  });

  it('answers only the viewer’s own decisions of the chat', async () => {
    const res = await request(app).get('/api/approvals/decisions?conversationId=chat-1');

    expect(mockListConversationDecisions).toHaveBeenCalledWith({
      user: 'user-1',
      conversationId: 'chat-1',
    });
    expect(res.body.decisions).toEqual([
      {
        toolCallId: 'call-1',
        name: 'send_mail',
        decision: 'reject',
        reason: 'not yet',
        outcome: null,
        withheld: null,
        messageId: 'response-1',
        decidedAt: '2026-12-25T10:00:00.000Z',
      },
    ]);
  });

  it.each(['', '?conversationId[$ne]=x'])(
    'refuses a query that is not one chat (%s)',
    async (query) => {
      const res = await request(app).get(`/api/approvals/decisions${query}`);

      expect(res.status).toBe(400);
      expect(mockListConversationDecisions).not.toHaveBeenCalled();
    },
  );
});
