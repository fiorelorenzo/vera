const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: mockLogger,
}));

const {
  notifyBrowserDecisions,
  isBrowserTool,
  NOTIFY_TIMEOUT_MS,
} = require('../browserGateNotify');
const { IDENTITY_ENV } = require('../../../test/identity');

const request = (tool_call_id, name) => ({ tool_call_id, name, arguments: {} });
const pendingAction = (...requests) => ({
  actionId: 'act_1',
  payload: { type: 'tool_approval', action_requests: requests, review_configs: [] },
});
const decisionsFor = (...pairs) =>
  pairs.map(([tool_call_id, decision]) => ({ tool_call_id, decision }));
const ok = () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
const base = { userId: 'user_1', conversationId: 'convo_1' };

describe('browserGateNotify', () => {
  let fetchMock;
  const realFetch = global.fetch;
  const realUrl = process.env.BROWSER_GATE_URL;
  const realKey = process.env.BROWSER_GATE_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.BROWSER_GATE_URL;
    process.env.BROWSER_GATE_KEY = 'test-gate-key';
    fetchMock = jest.fn(async () => ok());
    global.fetch = fetchMock;
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
    if (realUrl === undefined) {
      delete process.env.BROWSER_GATE_URL;
    } else {
      process.env.BROWSER_GATE_URL = realUrl;
    }
    if (realKey === undefined) {
      delete process.env.BROWSER_GATE_KEY;
    } else {
      process.env.BROWSER_GATE_KEY = realKey;
    }
  });

  describe('isBrowserTool', () => {
    it.each([
      ['click_mcp_browser', true],
      ['navigate_page_mcp_browser-seaview', true],
      ['take_snapshot_mcp_browser-vortexlabs', true],
      ['click_mcp_browser-harbor', true],
      ['click_mcp_browserless', false],
      ['send_gmail_message_mcp_gws-personal', false],
      ['click', false],
      ['_mcp_browser', false],
      [undefined, false],
    ])('%s -> %s', (name, expected) => {
      expect(isBrowserTool(name)).toBe(expected);
    });
  });

  it('reports only the browser calls of the action, to the loopback guard, with who and where', async () => {
    const count = await notifyBrowserDecisions({
      ...base,
      pendingAction: pendingAction(
        request('call_a', 'click_mcp_browser'),
        request('call_b', 'send_gmail_message_mcp_gws-personal'),
        request('call_c', 'navigate_page_mcp_browser-seaview'),
      ),
      decisions: decisionsFor(['call_a', 'approve'], ['call_b', 'approve'], ['call_c', 'reject']),
    });
    expect(count).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const calls = fetchMock.mock.calls.map(([url, init]) => ({
      url,
      method: init.method,
      body: JSON.parse(init.body),
    }));
    expect(calls).toEqual([
      {
        url: 'http://127.0.0.1:8321/browser-gate/chat-decision',
        method: 'POST',
        body: {
          toolUseId: 'call_a',
          decision: 'approve',
          conversationId: 'convo_1',
          userId: 'user_1',
        },
      },
      {
        url: 'http://127.0.0.1:8321/browser-gate/chat-decision',
        method: 'POST',
        body: {
          toolUseId: 'call_c',
          decision: 'reject',
          conversationId: 'convo_1',
          userId: 'user_1',
        },
      },
    ]);
  });

  it('maps approve to approve and every other decision to reject', async () => {
    await notifyBrowserDecisions({
      ...base,
      pendingAction: pendingAction(
        request('a', 'click_mcp_browser'),
        request('b', 'click_mcp_browser'),
        request('c', 'click_mcp_browser'),
        request('d', 'click_mcp_browser'),
        request('e', 'click_mcp_browser'),
      ),
      decisions: decisionsFor(
        ['a', 'approve'],
        ['b', 'reject'],
        ['c', 'edit'],
        ['d', 'respond'],
        ['e', 'something-else'],
      ),
    });
    const sent = Object.fromEntries(
      fetchMock.mock.calls.map(([, init]) => {
        const body = JSON.parse(init.body);
        return [body.toolUseId, body.decision];
      }),
    );
    expect(sent).toEqual({ a: 'approve', b: 'reject', c: 'reject', d: 'reject', e: 'reject' });
  });

  it('makes no request for an action with no browser call, for a call with no decision, or for a question', async () => {
    await notifyBrowserDecisions({
      ...base,
      pendingAction: pendingAction(request('a', 'send_gmail_message_mcp_gws-personal')),
      decisions: decisionsFor(['a', 'approve']),
    });
    await notifyBrowserDecisions({
      ...base,
      pendingAction: pendingAction(request('a', 'click_mcp_browser')),
      decisions: [],
    });
    await notifyBrowserDecisions({
      ...base,
      pendingAction: {
        actionId: 'act_2',
        payload: { type: 'ask_user_question', question: { question: 'q' } },
      },
      decisions: decisionsFor(['a', 'approve']),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the shared key in x-browser-gate-key on every report', async () => {
    process.env.BROWSER_GATE_KEY = 'secret-key-1';
    await notifyBrowserDecisions({
      ...base,
      pendingAction: pendingAction(
        request('a', 'click_mcp_browser'),
        request('b', 'fill_mcp_browser-seaview'),
      ),
      decisions: decisionsFor(['a', 'approve'], ['b', 'reject']),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.headers['x-browser-gate-key']).toBe('secret-key-1');
      expect(init.headers['content-type']).toBe('application/json');
      expect(init.body).not.toContain('secret-key-1');
    }
  });

  it.each([
    ['unset', undefined],
    ['blank', '   '],
  ])(
    'makes no request when the key is %s, logs an error once, and does not throw',
    async (_label, value) => {
      if (value === undefined) {
        delete process.env.BROWSER_GATE_KEY;
      } else {
        process.env.BROWSER_GATE_KEY = value;
      }
      await expect(
        notifyBrowserDecisions({
          ...base,
          pendingAction: pendingAction(
            request('a', 'click_mcp_browser'),
            request('b', 'click_mcp_browser-seaview'),
          ),
          decisions: decisionsFor(['a', 'approve'], ['b', 'approve']),
        }),
      ).resolves.toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockLogger.error).toHaveBeenCalledTimes(1);
      expect(String(mockLogger.error.mock.calls[0][0])).toContain('BROWSER_GATE_KEY');
    },
  );

  it('does not complain about a missing key when no browser call is decided', async () => {
    delete process.env.BROWSER_GATE_KEY;
    await notifyBrowserDecisions({
      ...base,
      pendingAction: pendingAction(request('a', 'send_gmail_message_mcp_gws-personal')),
      decisions: decisionsFor(['a', 'approve']),
    });
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('follows BROWSER_GATE_URL and tolerates a trailing slash', async () => {
    process.env.BROWSER_GATE_URL = 'http://10.0.0.5:9000/browser-gate/';
    await notifyBrowserDecisions({
      ...base,
      pendingAction: pendingAction(request('a', 'click_mcp_browser')),
      decisions: decisionsFor(['a', 'approve']),
    });
    expect(fetchMock.mock.calls[0][0]).toBe('http://10.0.0.5:9000/browser-gate/chat-decision');
  });

  it('is bounded to two seconds when the guard never answers, and the resume goes on', async () => {
    jest.useFakeTimers();
    let signal;
    fetchMock.mockImplementation((_url, init) => {
      signal = init.signal;
      return new Promise(() => undefined);
    });
    const result = notifyBrowserDecisions({
      ...base,
      pendingAction: pendingAction(request('a', 'click_mcp_browser')),
      decisions: decisionsFor(['a', 'approve']),
    });
    await jest.advanceTimersByTimeAsync(NOTIFY_TIMEOUT_MS - 1);
    expect(signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe(0);
    expect(NOTIFY_TIMEOUT_MS).toBe(2000);
    expect(signal.aborted).toBe(true);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
  });

  it('bounds the whole batch, not each report in turn', async () => {
    jest.useFakeTimers();
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    const result = notifyBrowserDecisions({
      ...base,
      pendingAction: pendingAction(
        request('a', 'click_mcp_browser'),
        request('b', 'fill_mcp_browser-seaview'),
      ),
      decisions: decisionsFor(['a', 'approve'], ['b', 'approve']),
    });
    await jest.advanceTimersByTimeAsync(NOTIFY_TIMEOUT_MS);
    await expect(result).resolves.toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a network error', () => Promise.reject(new Error('ECONNREFUSED'))],
    ['an HTTP 500', () => Promise.resolve({ ok: false, status: 500, json: async () => ({}) })],
    [
      'a refusal in the body',
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ ok: false, reason: 'no such ask' }),
        }),
    ],
    [
      'an answer that is not JSON',
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('Unexpected token');
          },
        }),
    ],
  ])('never throws into the resume on %s, and logs it', async (_label, answer) => {
    fetchMock.mockImplementation(answer);
    await expect(
      notifyBrowserDecisions({
        ...base,
        pendingAction: pendingAction(request('a', 'click_mcp_browser')),
        decisions: decisionsFor(['a', 'approve']),
      }),
    ).resolves.toBe(0);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(String(mockLogger.warn.mock.calls[0][0])).toContain('call a of convo_1');
  });

  it('counts the reports the guard acknowledged when only some are', async () => {
    fetchMock
      .mockImplementationOnce(async () => ok())
      .mockImplementationOnce(() => Promise.reject(new Error('reset')));
    const count = await notifyBrowserDecisions({
      ...base,
      pendingAction: pendingAction(
        request('a', 'click_mcp_browser'),
        request('b', 'click_mcp_browser-seaview'),
      ),
      decisions: decisionsFor(['a', 'approve'], ['b', 'approve']),
    });
    expect(count).toBe(1);
  });

  it.each([
    ['no pending action', { ...base, pendingAction: null, decisions: [] }],
    [
      'no decisions array',
      {
        ...base,
        pendingAction: pendingAction(request('a', 'click_mcp_browser')),
        decisions: undefined,
      },
    ],
    [
      'no user',
      {
        userId: undefined,
        conversationId: 'c',
        pendingAction: pendingAction(request('a', 'click_mcp_browser')),
        decisions: decisionsFor(['a', 'approve']),
      },
    ],
    [
      'a payload with no requests',
      { ...base, pendingAction: { payload: { type: 'tool_approval' } }, decisions: [] },
    ],
  ])('answers 0 and makes no request for malformed input: %s', async (_label, params) => {
    await expect(notifyBrowserDecisions(params)).resolves.toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('browserGateNotify: the answering user is signed', () => {
  const realFetch2 = global.fetch;
  const savedKey = process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
  const claimsOf = (value) => JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());
  const action = pendingAction(request('call_1', 'click_mcp_browser'));
  const decisions = decisionsFor(['call_1', 'approve']);

  beforeEach(() => {
    process.env.BROWSER_GATE_KEY = 'test-gate-key';
    Object.assign(process.env, IDENTITY_ENV);
  });
  afterEach(() => {
    global.fetch = realFetch2;
    if (savedKey === undefined) {
      delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
    } else {
      process.env.VERA_IDENTITY_SIGNING_KEY_FILE = savedKey;
    }
  });

  it("sends A's identity for A's answer and B's for B's, next to the key and the unchanged body", async () => {
    const fetchMock = jest.fn(async () => ok());
    global.fetch = fetchMock;
    for (const [id, email] of [
      ['user_a', 'a@example.com'],
      ['user_b', 'b@example.com'],
    ]) {
      await notifyBrowserDecisions({
        userId: id,
        user: { id, email },
        conversationId: 'convo_1',
        pendingAction: action,
        decisions,
      });
    }
    const [first, second] = fetchMock.mock.calls.map(([, init]) => init);
    expect(claimsOf(first.headers['x-vera-identity'])).toMatchObject({
      uid: 'user_a',
      aud: 'escalation',
    });
    expect(claimsOf(second.headers['x-vera-identity'])).toMatchObject({
      uid: 'user_b',
      aud: 'escalation',
    });
    expect(first.headers['x-browser-gate-key']).toBe('test-gate-key');
    expect(JSON.parse(first.body)).toMatchObject({ userId: 'user_a', conversationId: 'convo_1' });
  });

  it('sends no identity without a session or without the key', async () => {
    const fetchMock = jest.fn(async () => ok());
    global.fetch = fetchMock;
    await notifyBrowserDecisions({
      userId: 'user_a',
      conversationId: 'convo_1',
      pendingAction: action,
      decisions,
    });
    delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
    await notifyBrowserDecisions({
      userId: 'user_a',
      user: { id: 'user_a', email: 'a@example.com' },
      conversationId: 'convo_1',
      pendingAction: action,
      decisions,
    });
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.headers['x-vera-identity']).toBeUndefined();
    }
  });
});
