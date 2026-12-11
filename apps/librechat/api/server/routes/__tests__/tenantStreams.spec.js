/**
 * LOR-963: an update's drain waits for the connections open on the head it replaces, and the subscription streams
 * every open tab holds never end by themselves. On SIGUSR2 the head ends each of them with a normal end of response
 * (`services/tenantStreams.js`); a chat answer stream, which is the work the drain exists for, is left alone, and the head
 * keeps serving.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const express = require('express');

const mockLogger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() };
const mockListRuns = jest.fn();
const mockRunOutput = jest.fn();

jest.mock('~/models', () => ({
  getConvo: jest.fn(async () => null),
  getConvosByCursor: jest.fn(async () => ({ conversations: [] })),
  getMessages: jest.fn(async () => []),
  saveMessage: jest.fn(),
  saveConvo: jest.fn(),
}));
jest.mock('@librechat/api', () => ({
  GenerationJobManager: { getJob: jest.fn(async () => null) },
}));
jest.mock('@librechat/data-schemas', () => ({ logger: mockLogger }));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'alice', role: 'USER' };
    next();
  },
}));
jest.mock('~/server/services/tenantIdentityGuard', () => ({
  requireIdentity: () => (_req, _res, next) => next(),
}));
jest.mock('~/server/services/TenantDispatchClient', () => ({
  listRuns: (...args) => mockListRuns(...args),
  runOutput: (...args) => mockRunOutput(...args),
  answerRun: jest.fn(),
  clearRun: jest.fn(),
  clearFinishedRuns: jest.fn(),
}));
jest.mock('~/server/services/TenantEscalationClient', () => ({
  resolveGate: jest.fn(),
  gateLink: jest.fn(),
}));

const {
  HEAD_PID_FILE,
  trackStream,
  openStreamCount,
  endSubscriptionStreams,
  armDrainSignal,
} = require('~/server/services/tenantStreams');
const { bus } = require('~/server/services/tenantEvents');

const originalEnv = { ...process.env };

/** An upstream "live browser service" whose state stream stays open until the head hangs up. */
function startLiveService() {
  const seen = { open: 0 };
  const server = http.createServer((req, res) => {
    seen.open += 1;
    res.on('close', () => {
      seen.open -= 1;
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: state\ndata: {"at":1,"profiles":[]}\n\n');
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        seen,
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      }),
    ),
  );
}

const until = async (check, ms = 3000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) {
      throw new Error('timed out waiting for the condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A GET that stays open: records the events it sees and whether the response ended normally (`end`) or was cut (`aborted`). */
function open(port, url) {
  const client = { text: '', ended: false, aborted: false, status: 0 };
  const req = http.get({ port, host: '127.0.0.1', path: url }, (res) => {
    client.status = res.statusCode;
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      client.text += chunk;
    });
    res.on('end', () => {
      client.ended = true;
    });
    res.on('aborted', () => {
      client.aborted = true;
    });
  });
  req.on('error', () => {
    client.aborted = true;
  });
  client.destroy = () => req.destroy();
  return client;
}

describe('the registry', () => {
  const fakeRes = () => {
    const res = new EventEmitter();
    res.destroyed = false;
    res.writableEnded = false;
    res.end = jest.fn(() => {
      res.writableEnded = true;
    });
    return res;
  };

  beforeEach(() => {
    endSubscriptionStreams();
    jest.clearAllMocks();
  });

  it('ends every registered stream once, with the response by default, and says how many', () => {
    const a = fakeRes();
    const b = fakeRes();
    const custom = jest.fn();
    trackStream(a);
    trackStream(b, custom);
    expect(openStreamCount()).toBe(2);

    expect(endSubscriptionStreams()).toBe(2);

    expect(a.end).toHaveBeenCalledTimes(1);
    expect(custom).toHaveBeenCalledTimes(1);
    expect(openStreamCount()).toBe(0);
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('ended 2 subscription'));
    // A second signal has nothing left to end.
    expect(endSubscriptionStreams()).toBe(0);
    expect(a.end).toHaveBeenCalledTimes(1);
  });

  it('forgets a stream whose response closed, and never registers one that is already over', () => {
    const closed = fakeRes();
    trackStream(closed);
    closed.emit('close');
    expect(openStreamCount()).toBe(0);

    const gone = fakeRes();
    gone.destroyed = true;
    trackStream(gone);
    const ended = fakeRes();
    ended.writableEnded = true;
    trackStream(ended);
    expect(openStreamCount()).toBe(0);
  });

  it('ends the others when one stream throws on its way out', () => {
    const after = fakeRes();
    trackStream(fakeRes(), () => {
      throw new Error('boom');
    });
    trackStream(after);

    expect(endSubscriptionStreams()).toBe(2);
    expect(after.end).toHaveBeenCalledTimes(1);
    expect(mockLogger.error).toHaveBeenCalled();
  });

  it('writes the pid file when armed and ends the streams on SIGUSR2 without exiting', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'head-pid-'));
    const file = path.join(dir, 'head.pid');
    const proc = new EventEmitter();
    proc.pid = 4242;
    proc.exit = jest.fn();
    try {
      armDrainSignal({ file, proc });
      expect(fs.readFileSync(file, 'utf8').trim()).toBe('4242');

      const res = fakeRes();
      trackStream(res);
      proc.emit('SIGUSR2');
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(proc.exit).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('logs and still handles the signal when the pid file cannot be written', () => {
    const proc = new EventEmitter();
    proc.pid = 1;
    armDrainSignal({ file: path.join(os.tmpdir(), 'no-such-dir-lor-963', 'head.pid'), proc });
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('could not write'));
    expect(proc.listenerCount('SIGUSR2')).toBe(1);
  });

  it('names the pid file the updater reads', () => {
    expect(HEAD_PID_FILE).toBe('/tmp/librechat-head.pid');
  });
});

describe('the head delivering SIGUSR2 to its real subscription routes', () => {
  let server;
  let port;
  let live;
  let chat;

  beforeAll(async () => {
    live = await startLiveService();
    process.env = {
      ...originalEnv,
      TENANT_BROWSER_PANEL: 'true',
      TENANT_BROWSER_LIVE_URL: live.url,
      BROWSER_GATE_KEY: 'gate-key-0001',
    };
    const app = express();
    app.use(express.json());
    app.use('/api/tenant', require('../tenant'));
    app.use('/api/tenant/runs', require('../tenantRuns'));
    app.use('/api/tenant/browser', require('../tenantBrowser'));
    /** Stands for the chat answer stream: not in the registry, and it must outlive the signal. */
    app.get('/api/agents/chat/stream/:id', (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"text":"par"}\n\n');
      chat = res;
    });
    app.get('/api/other', (_req, res) => res.json({ ok: true }));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    port = server.address().port;
  });

  afterAll(async () => {
    process.env = originalEnv;
    chat?.end();
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    await live.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    endSubscriptionStreams();
    mockListRuns.mockResolvedValue([{ identifier: 'LOR-7', state: 'running' }]);
    mockRunOutput.mockResolvedValue({ output: 'one\ntwo', state: 'running', rows: [] });
  });

  it('ends the inbox, browser and run streams normally, releases what they hold, and leaves a chat stream and the head alone', async () => {
    const inbox = open(port, '/api/tenant/inbox/stream');
    const browser = open(port, '/api/tenant/browser/stream?pictures=0');
    const run = open(port, '/api/tenant/runs/LOR-7/stream');
    const answer = open(port, '/api/agents/chat/stream/abc');
    await until(
      () =>
        inbox.text.includes('event: open') &&
        browser.text.includes('event: state') &&
        run.text.includes('event: state') &&
        answer.text.includes('par'),
    );
    expect(openStreamCount()).toBe(3);
    expect(live.seen.open).toBe(1);
    expect(bus.listenerCount('message')).toBeGreaterThan(0);

    // The handler `armDrainSignal` installs, driven through a stand-in for the process (a real SIGUSR2 with no handler would end the test run).
    const proc = new EventEmitter();
    proc.pid = process.pid;
    armDrainSignal({ file: path.join(os.tmpdir(), `head-${process.pid}.pid`), proc });
    proc.emit('SIGUSR2');

    await until(() => inbox.ended && browser.ended && run.ended);
    expect([inbox, browser, run].map((c) => c.aborted)).toEqual([false, false, false]);
    expect(openStreamCount()).toBe(0);
    // What each handler held for its stream is released: the bus listeners and the upstream request to the live service.
    await until(() => bus.listenerCount('message') === 0 && live.seen.open === 0);
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('ended 3 subscription'));

    // The answer being written is untouched, and the head still serves.
    expect(answer.ended).toBe(false);
    expect(answer.aborted).toBe(false);
    chat.write('data: {"text":"tial"}\n\n');
    await until(() => answer.text.includes('tial'));
    const other = open(port, '/api/other');
    await until(() => other.ended);
    expect(other.status).toBe(200);
    fs.rmSync(path.join(os.tmpdir(), `head-${process.pid}.pid`), { force: true });
    answer.destroy();
  });
});
