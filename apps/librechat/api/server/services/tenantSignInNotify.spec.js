jest.mock('~/server/services/TenantEscalationClient', () => ({
  reportSignIn: jest.fn(async () => ({ status: 200 })),
}));
jest.mock('~/models', () => ({
  getUserById: jest.fn(async () => ({ email: 'ada@example.com' })),
}));

const { MCPTokenStorage } = require('@librechat/api');
const { reportSignIn } = require('~/server/services/TenantEscalationClient');
const { noticeGoogleSignIn } = require('./tenantSignInNotify');

const settled = () => new Promise((resolve) => setImmediate(resolve));
const user = { id: 'u-ada', email: 'ada@example.com' };
const call = (server, answer) =>
  noticeGoogleSignIn({ user, server, config: { title: 'Google Work' }, answer });

describe('the report of an ended sign-in', () => {
  const key = process.env.BROWSER_GATE_KEY;
  beforeEach(() => {
    process.env.BROWSER_GATE_KEY = `key-${'k'.repeat(36)}`;
    reportSignIn.mockClear();
  });
  afterAll(() => {
    process.env.BROWSER_GATE_KEY = key;
  });

  it("reads a Google account's refusal, not a mail that quotes it, and says once that it works again", async () => {
    call('gws-a', [[{ type: 'text', text: 'Subject: **ACTION REQUIRED: Google sign-in needed' }]]);
    call('gws-a', 'Found 3 messages');
    call('mail', '**ACTION REQUIRED: Google Authentication Needed for x**');
    await settled();
    expect(reportSignIn.mock.calls.map(([, report]) => report.state)).toEqual(['restored']);

    reportSignIn.mockClear();
    call('gws-a', [
      [
        {
          type: 'text',
          text: '**Authentication Required: Token Expired/Revoked for Google Gmail**',
        },
      ],
    ]);
    call('gws-a', 'Error calling tool: **ACTION REQUIRED: Google Authentication Needed for you**');
    await settled();
    expect(reportSignIn.mock.calls[0]).toEqual([
      user,
      { server: 'gws-a', name: 'Google Work', state: 'ended' },
    ]);
    expect(reportSignIn.mock.calls.every(([, report]) => report.state === 'ended')).toBe(true);
  });

  it('passes every refusal on, and a call that failed some other way says nothing', async () => {
    const refusal = '**ACTION REQUIRED: Google Authentication Needed for you**';
    call('gws-b', refusal);
    call('gws-b', refusal);
    noticeGoogleSignIn({ user, server: 'gws-b', config: {}, answer: 'timeout', failed: true });
    await settled();
    expect(reportSignIn.mock.calls.map(([, report]) => report.state)).toEqual(['ended', 'ended']);
  });

  it("reports what the head's OAuth storage says of a person, by their id", async () => {
    MCPTokenStorage.onAuthorizationChange('u-bo', 'linear', true);
    await settled();
    expect(reportSignIn).toHaveBeenCalledWith(
      { email: 'ada@example.com', id: 'u-bo' },
      { server: 'linear', name: 'linear', state: 'ended' },
    );
  });
});
