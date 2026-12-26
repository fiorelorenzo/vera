const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

/** The races below run many trials of real file operations, which a loaded box stretches. */
jest.setTimeout(60_000);
const {
  createWriteReceipts,
  isGatedByApprovalPolicy,
  openWriteReceipt,
  processStart,
  WINDOW_MS,
  KEEP_MS,
} = require('../mcpWriteReceipts');

/** Every file of an identity directory (`<identity>/<generation>.json`), oldest first. */
const filesOf = (dir, identity) =>
  fs
    .readdirSync(path.join(dir, identity))
    .sort()
    .map((name) => path.join(dir, identity, name));

/** The newest record of each identity in a store directory (scope pointers are not records). */
const recordsIn = (dir) =>
  fs
    .readdirSync(dir)
    .filter((n) => /^[0-9a-f]{64}$/.test(n))
    .map((identity) => {
      const file = filesOf(dir, identity)
        .filter((f) => /\/\d{6}\.json$/.test(f))
        .pop();
      return file && { file, record: JSON.parse(fs.readFileSync(file, 'utf8')) };
    })
    .filter(Boolean);

/**
 * A fake send tool that counts how many times it really ran, driven the way `_call` drives the
 * store: `open`, then the call, whose promise goes through `track`.
 */
const makeTool = (impl = async () => ({ content: [{ type: 'text', text: 'sent id=abc123' }] })) => {
  const tool = { runs: 0 };
  tool.call = async (receipts, call = {}, toolCallId = 'call_1') => {
    const open = await receipts.open({
      userId: 'u1',
      conversationId: 'c1',
      serverName: 'gws-personal',
      toolName: 'send_gmail_message',
      toolArguments: { to: 'a@example.com', body: 'hi' },
      toolCallId,
      ...call,
    });
    if (open.refuse != null) {
      return { refused: open.refuse };
    }
    if (open.replay != null) {
      return { replayed: open.replay };
    }
    const result = await open.track(
      (async () => {
        tool.runs += 1;
        const raw = await impl(tool.runs);
        open.observe(raw);
        return [raw.content?.[0]?.text, undefined];
      })(),
    );
    return { result };
  };
  return tool;
};

describe('createWriteReceipts', () => {
  let dir;
  let clock;
  let receipts;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-receipts-'));
    clock = 1_800_000_000_000;
    receipts = createWriteReceipts({ dir, now: () => clock });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('tells the approval ledger the outcome a call settled in, in the receipts words', async () => {
    const seen = [];
    const onOutcome = (result) => seen.push(result);
    const done = makeTool();
    const failed = makeTool(async () => ({
      isError: true,
      content: [{ type: 'text', text: 'no' }],
    }));
    const unknown = makeTool(async () => {
      throw new Error('socket hang up');
    });

    await done.call(receipts, { onOutcome, toolArguments: { n: 1 } }, 'c_done');
    await failed.call(receipts, { onOutcome, toolArguments: { n: 2 } }, 'c_failed');
    await unknown
      .call(receipts, { onOutcome, toolArguments: { n: 3 } }, 'c_unknown')
      .catch(() => {});

    expect(seen).toEqual([{ outcome: 'done' }, { outcome: 'failed' }, { outcome: 'unknown' }]);
  });

  it('keeps running the call when the approval ledger callback throws', async () => {
    const tool = makeTool();

    const first = await tool.call(receipts, {
      onOutcome: () => {
        throw new Error('ledger down');
      },
    });

    expect(first.result).toEqual(['sent id=abc123', undefined]);
    expect(tool.runs).toBe(1);
  });

  it('executes the first call once and replays the record for an identical retry', async () => {
    const tool = makeTool();

    const first = await tool.call(receipts);
    const retry = await tool.call(receipts, {}, 'call_2');

    expect(first.result).toEqual(['sent id=abc123', undefined]);
    expect(tool.runs).toBe(1);
    expect(retry.replayed).toContain('[replay, not executed]');
    expect(retry.replayed).toContain('sent id=abc123');
    expect(retry.replayed).toContain('send_gmail_message on gws-personal');
  });

  it('survives a restart: a new store over the same directory still replays', async () => {
    const tool = makeTool();
    await tool.call(receipts);

    const afterRestart = createWriteReceipts({ dir, now: () => clock + 1000 });
    const retry = await tool.call(afterRestart, {}, 'call_9');

    expect(tool.runs).toBe(1);
    expect(retry.replayed).toContain('[replay, not executed]');
  });

  it.each([
    ['another argument', { toolArguments: { to: 'a@example.com', body: 'hi!' } }],
    ['another recipient', { toolArguments: { to: 'b@example.com', body: 'hi' } }],
    ['another server', { serverName: 'gws-seaview' }],
    ['another tool', { toolName: 'manage_event' }],
    ['another conversation', { conversationId: 'c2' }],
    ['another user', { userId: 'u2' }],
  ])('executes a call that differs by %s', async (_label, change) => {
    const tool = makeTool();
    await tool.call(receipts);

    const other = await tool.call(receipts, change, 'call_2');

    expect(other.result).toBeDefined();
    expect(tool.runs).toBe(2);
  });

  it('treats the same arguments in another key order as the same call', async () => {
    const tool = makeTool();
    await tool.call(receipts, { toolArguments: { to: 'a@example.com', body: 'hi' } });

    const retry = await tool.call(
      receipts,
      { toolArguments: { body: 'hi', to: 'a@example.com' } },
      'x',
    );

    expect(tool.runs).toBe(1);
    expect(retry.replayed).toBeDefined();
  });

  it('lets a deliberate second send through once the window has passed', async () => {
    const tool = makeTool();
    await tool.call(receipts);

    clock += WINDOW_MS + 1;
    const again = await tool.call(receipts, {}, 'call_2');

    expect(again.result).toBeDefined();
    expect(tool.runs).toBe(2);
  });

  it('still replays the same tool call id after the window, within the retention', async () => {
    const tool = makeTool();
    await tool.call(receipts, {}, 'call_7');

    clock += WINDOW_MS + 60_000;
    const resumed = await tool.call(receipts, {}, 'call_7');
    clock += KEEP_MS;
    const muchLater = await tool.call(receipts, {}, 'call_7');

    expect(resumed.replayed).toBeDefined();
    expect(muchLater.result).toBeDefined();
    expect(tool.runs).toBe(2);
  });

  it('records a tool-reported error as failed and lets a retry execute again', async () => {
    const tool = makeTool(async (run) =>
      run === 1
        ? { isError: true, content: [{ type: 'text', text: 'Gmail refused: quota' }] }
        : { content: [{ type: 'text', text: 'sent id=second' }] },
    );

    await tool.call(receipts);
    const [{ record }] = recordsIn(dir);
    const retry = await tool.call(receipts, {}, 'call_2');
    const third = await tool.call(receipts, {}, 'call_3');

    expect(record).toMatchObject({ state: 'failed', outcome: 'Gmail refused: quota' });
    expect(retry.result).toEqual(['sent id=second', undefined]);
    expect(third.replayed).toContain('sent id=second');
    expect(tool.runs).toBe(2);
  });

  it('records a JSON-RPC error answer as failed and a retry runs', async () => {
    const answered = Object.assign(new Error('invalid params'), { name: 'McpError', code: -32602 });
    const tool = makeTool(async (run) => {
      if (run === 1) {
        throw answered;
      }
      return { content: [{ type: 'text', text: 'sent' }] };
    });

    await expect(tool.call(receipts)).rejects.toBe(answered);
    const retry = await tool.call(receipts, {}, 'call_2');

    expect(retry.result).toBeDefined();
    expect(tool.runs).toBe(2);
  });

  it.each([
    [
      'a request timeout',
      Object.assign(new Error('timed out'), { name: 'McpError', code: -32001 }),
    ],
    ['a closed connection', Object.assign(new Error('closed'), { name: 'McpError', code: -32000 })],
    ['an abort', Object.assign(new Error('aborted'), { name: 'AbortError' })],
    ['a plain network error', new TypeError('fetch failed')],
  ])('does not assume %s did nothing: the retry is refused once, then allowed', async (_l, err) => {
    const tool = makeTool(async (run) => {
      if (run === 1) {
        throw err;
      }
      return { content: [{ type: 'text', text: 'sent' }] };
    });

    await expect(tool.call(receipts)).rejects.toBe(err);
    const retry = await tool.call(receipts, {}, 'call_2');
    const nextApproval = await tool.call(receipts, {}, 'call_3');

    expect(retry.refused).toContain('may or may not have gone through');
    expect(retry.refused).toContain('was not run again');
    expect(nextApproval.result).toBeDefined();
    expect(tool.runs).toBe(2);
  });

  describe('a pending record whose call is not running here', () => {
    const leavePending = async () => {
      const tool = makeTool();
      const open = await receipts.open({
        userId: 'u1',
        conversationId: 'c1',
        serverName: 'gws-personal',
        toolName: 'send_gmail_message',
        toolArguments: { to: 'a@example.com', body: 'hi' },
        toolCallId: 'call_1',
      });
      void open.track(new Promise(() => {}));
      return { tool, ...recordsIn(dir)[0] };
    };
    const rewrite = ({ file, record }, change) =>
      fs.writeFileSync(file, JSON.stringify({ ...record, ...change }));

    it('is an unknown outcome when its process is gone, never a second run', async () => {
      const left = await leavePending();
      rewrite(left, { boot: 'old-process', pid: 4194303 });

      const retry = await left.tool.call(
        createWriteReceipts({ dir, now: () => clock + 5000 }),
        {},
        'call_2',
      );

      expect(retry.refused).toContain('never reported back');
      expect(left.tool.runs).toBe(0);
    });

    it('is an unknown outcome when a previous incarnation left it under the same pid', async () => {
      const left = await leavePending();
      rewrite(left, { boot: 'old-process', pid: process.pid });

      const retry = await left.tool.call(
        createWriteReceipts({ dir, now: () => clock + 5000 }),
        {},
        'call_2',
      );

      expect(retry.refused).toContain('never reported back');
      expect(left.tool.runs).toBe(0);
    });

    it('is still running when another live worker holds it: refused, and the record is kept', async () => {
      const left = await leavePending();
      rewrite(left, {
        boot: 'other-worker',
        pid: process.ppid,
        procStart: processStart(process.ppid),
      });

      const retry = await left.tool.call(
        createWriteReceipts({ dir, now: () => clock + 5000 }),
        {},
        'call_2',
      );

      expect(retry.refused).toContain('already running');
      expect(recordsIn(dir)).toHaveLength(1);
      expect(left.tool.runs).toBe(0);
    });

    it('is an unknown outcome when a live process holds the pid but started at another time', async () => {
      const left = await leavePending();
      /** What a recycled container looks like: the pid answers, to a process that is not the writer. */
      rewrite(left, { boot: 'old-process', pid: process.ppid, procStart: '1' });

      const retry = await left.tool.call(
        createWriteReceipts({ dir, now: () => clock + 5000 }),
        {},
        'call_2',
      );
      const nextApproval = await left.tool.call(
        createWriteReceipts({ dir, now: () => clock + 6000 }),
        {},
        'call_3',
      );

      expect(retry.refused).toContain('never reported back');
      expect(retry.refused).not.toContain('already running');
      expect(left.tool.runs).toBe(1);
      expect(nextApproval.result).toBeDefined();
    });

    it('stamps the start time of its own process on the record it writes', async () => {
      const left = await leavePending();

      expect(left.record.pid).toBe(process.pid);
      expect(left.record.procStart).toBe(processStart(process.pid));
      expect(left.record.procStart).toMatch(/^\d+$/);
    });

    it('keeps the pid check for a record that carries no start time', async () => {
      const left = await leavePending();
      const { procStart, ...legacy } = left.record;
      fs.writeFileSync(left.file, JSON.stringify({ ...legacy, boot: 'older', pid: process.ppid }));

      const retry = await left.tool.call(
        createWriteReceipts({ dir, now: () => clock + 5000 }),
        {},
        'call_2',
      );

      expect(retry.refused).toContain('already running');
      expect(procStart).toBeDefined();
    });

    it('is refused as unknown a day later even with a new tool call id', async () => {
      const left = await leavePending();
      rewrite(left, { boot: 'old-process', pid: 4194303 });

      const retry = await left.tool.call(
        createWriteReceipts({ dir, now: () => clock + KEEP_MS - 1000 }),
        {},
        'call_new',
      );

      expect(retry.refused).toContain('never reported back');
    });
  });

  it('refuses an unknown outcome for the retention, not just the window, then lets the next approval run', async () => {
    const err = Object.assign(new Error('timed out'), { name: 'McpError', code: -32001 });
    const tool = makeTool(async (run) => {
      if (run === 1) {
        throw err;
      }
      return { content: [{ type: 'text', text: 'sent' }] };
    });
    await expect(tool.call(receipts)).rejects.toBe(err);

    clock += WINDOW_MS + 60_000;
    const comeBack = await tool.call(receipts, {}, 'a_new_card');
    const next = await tool.call(receipts, {}, 'the_next_one');

    expect(comeBack.refused).toContain('may or may not have gone through');
    expect(next.result).toBeDefined();
    expect(tool.runs).toBe(2);
  });
  it('marks a lost answer as one that may have happened, and runs it again at once only on a press that says so', async () => {
    const tool = makeTool(async (run) => {
      if (run === 1) {
        throw new Error('timed out');
      }
      return { content: [{ type: 'text', text: 'sent' }] };
    });
    await expect(tool.call(receipts)).rejects.toThrow('[may have happened] timed out');
    const again = await tool.call(receipts, { again: true }, 'a_new_card');

    expect(again.result).toBeDefined();
    expect(tool.runs).toBe(2);
  });

  it('refuses a duplicate that arrives while the first is still running', async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const tool = makeTool(async () => {
      await gate;
      return { content: [{ type: 'text', text: 'sent' }] };
    });

    const first = tool.call(receipts);
    await new Promise((resolve) => setImmediate(resolve));
    const duplicate = await tool.call(receipts, {}, 'call_2');
    release();
    await first;

    expect(duplicate.refused).toContain('already running');
    expect(tool.runs).toBe(1);
  });

  it('refuses once on an unreadable record, quarantines it, and the next approval runs', async () => {
    const tool = makeTool();
    await tool.call(receipts);
    fs.writeFileSync(recordsIn(dir)[0].file, '{not json');

    const refused = await tool.call(receipts, {}, 'call_2');
    const next = await tool.call(receipts, {}, 'call_3');

    expect(refused.refused).toContain('could not be read');
    expect(next.result).toBeDefined();
    expect(tool.runs).toBe(2);
    expect(
      fs
        .readdirSync(dir)
        .some((id) => fs.readdirSync(path.join(dir, id)).some((n) => n.includes('.bad-'))),
    ).toBe(true);
  });

  describe('a store the disk cannot serve', () => {
    const { logger } = require('@librechat/data-schemas');
    /** File modes do not bind root, so these two cannot make the disk fail there. */
    const isRoot = process.getuid?.() === 0;

    it('runs the first send, and an identical retry is replayed from memory, when it is unreadable (EACCES)', async () => {
      if (isRoot) {
        return;
      }
      const tool = makeTool();
      const locked = path.join(dir, 'locked');
      fs.mkdirSync(locked, { mode: 0o000 });
      const store = createWriteReceipts({ dir: locked, now: () => clock });

      try {
        const first = await tool.call(store);
        const retry = await tool.call(store, {}, 'call_2');

        expect(first.result).toEqual(['sent id=abc123', undefined]);
        expect(retry.replayed).toContain('[replay, not executed]');
        expect(tool.runs).toBe(1);
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('kept in memory until the api restarts'),
          expect.anything(),
        );
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    });

    it('does the same when it is read-only: replay from memory, error logged', async () => {
      if (isRoot) {
        return;
      }
      const tool = makeTool();
      const readOnly = path.join(dir, 'ro');
      fs.mkdirSync(readOnly, { mode: 0o500 });
      const store = createWriteReceipts({ dir: readOnly, now: () => clock });

      try {
        await tool.call(store);
        const retry = await tool.call(store, {}, 'call_2');

        expect(retry.replayed).toContain('[replay, not executed]');
        expect(tool.runs).toBe(1);
        expect(fs.readdirSync(readOnly)).toEqual([]);
      } finally {
        fs.chmodSync(readOnly, 0o700);
      }
    });

    it('does the same when the directory path is a regular file (ENOTDIR)', async () => {
      const tool = makeTool();
      const notADir = path.join(dir, 'blocker');
      fs.writeFileSync(notADir, 'x');
      const store = createWriteReceipts({ dir: path.join(notADir, 'sub'), now: () => clock });

      const first = await tool.call(store);
      const retry = await tool.call(store, {}, 'call_2');

      expect(first.result).toBeDefined();
      expect(retry.replayed).toContain('[replay, not executed]');
      expect(tool.runs).toBe(1);
    });

    it('keeps the same states in memory: a lost response is refused once, and a failure runs again', async () => {
      const notADir = path.join(dir, 'blocker');
      fs.writeFileSync(notADir, 'x');
      const store = createWriteReceipts({ dir: path.join(notADir, 'sub'), now: () => clock });
      const err = Object.assign(new Error('timed out'), { name: 'McpError', code: -32001 });
      const lost = makeTool(async (run) => {
        if (run === 1) {
          throw err;
        }
        return { content: [{ type: 'text', text: 'sent' }] };
      });
      const failing = makeTool(async (run) =>
        run === 1
          ? { isError: true, content: [{ type: 'text', text: 'quota' }] }
          : { content: [{ type: 'text', text: 'sent' }] },
      );

      await expect(lost.call(store)).rejects.toBe(err);
      const refused = await lost.call(store, {}, 'call_2');
      await failing.call(store, { toolName: 'post_message' });
      const again = await failing.call(store, { toolName: 'post_message' }, 'call_2');

      expect(refused.refused).toContain('may or may not have gone through');
      expect(again.result).toBeDefined();
      expect(failing.runs).toBe(2);
    });

    it('is bounded: the oldest records are dropped past the cap', async () => {
      const notADir = path.join(dir, 'blocker');
      fs.writeFileSync(notADir, 'x');
      const store = createWriteReceipts({ dir: path.join(notADir, 'sub'), now: () => clock });
      const tool = makeTool();

      for (let i = 0; i < 520; i += 1) {
        await tool.call(store, { toolArguments: { n: i } }, `c${i}`);
      }
      const newest = await tool.call(store, { toolArguments: { n: 519 } }, 'x');
      const oldest = await tool.call(store, { toolArguments: { n: 0 } }, 'y');

      expect(newest.replayed).toBeDefined();
      expect(oldest.result).toBeDefined();
    });
  });

  describe('two api processes on one directory', () => {
    it('lets exactly one of two stores run an identical call started together', async () => {
      const tool = makeTool(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { content: [{ type: 'text', text: 'sent' }] };
      });
      const other = createWriteReceipts({ dir, now: () => clock });

      const [a, b] = await Promise.all([tool.call(receipts, {}, 'a'), tool.call(other, {}, 'b')]);

      expect([a, b].filter((r) => r.result).length).toBe(1);
      expect([a, b].filter((r) => r.refused?.includes('already running')).length).toBe(1);
      expect(tool.runs).toBe(1);
    });

    it('lets exactly one of two real node processes run it', async () => {
      const counter = path.join(dir, 'runs.txt');
      const script = `
        const fs = require('fs');
        const { createWriteReceipts } = require(${JSON.stringify(require.resolve('../mcpWriteReceipts'))});
        (async () => {
          const store = createWriteReceipts({ dir: ${JSON.stringify(path.join(dir, 'shared'))} });
          const open = await store.open({ userId: 'u1', conversationId: 'c1', serverName: 'gws-personal',
            toolName: 'send_gmail_message', toolArguments: { to: 'a@example.com' }, toolCallId: 'x' });
          if (open.track) {
            await open.track((async () => {
              fs.appendFileSync(${JSON.stringify(counter)}, 'x');
              await new Promise((r) => setTimeout(r, 400));
              open.observe({ content: [{ type: 'text', text: 'sent' }] });
              return ['sent'];
            })());
          }
          process.exit(0);
        })();
      `;
      const run = () =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
          child.on('exit', resolve);
        });

      await Promise.all([run(), run(), run()]);

      expect(fs.readFileSync(counter, 'utf8')).toBe('x');
    });
  });

  describe('a different write in between supersedes a recorded one', () => {
    const x = { toolArguments: { issue: 'ENG-1', state: 'In Progress' } };
    const y = { toolArguments: { issue: 'ENG-1', state: 'Blocked' } };
    const timeout = Object.assign(new Error('timed out'), { name: 'McpError', code: -32001 });

    it('runs set X, set Y, set X (new call ids) as three sends', async () => {
      const tool = makeTool();

      await tool.call(receipts, x, 'c1');
      await tool.call(receipts, y, 'c2');
      const third = await tool.call(receipts, x, 'c3');

      expect(third.result).toBeDefined();
      expect(tool.runs).toBe(3);
    });

    it('still replays an identical retry with nothing in between', async () => {
      const tool = makeTool();

      await tool.call(receipts, y, 'c1');
      await tool.call(receipts, x, 'c2');
      const retry = await tool.call(receipts, x, 'c3');

      expect(retry.replayed).toContain('[replay, not executed]');
      expect(tool.runs).toBe(2);
    });

    it('replays both writes of a node re-run with the same call ids: no server call', async () => {
      const tool = makeTool();
      await tool.call(receipts, x, 'call-1');
      await tool.call(receipts, y, 'call-2');

      const again = await tool.call(
        createWriteReceipts({ dir, now: () => clock + 1000 }),
        x,
        'call-1',
      );
      const andThen = await tool.call(
        createWriteReceipts({ dir, now: () => clock + 2000 }),
        y,
        'call-2',
      );

      expect(again.replayed).toBeDefined();
      expect(andThen.replayed).toBeDefined();
      expect(tool.runs).toBe(2);
    });

    it('replays the older call id of a scope even after a later call re-ran the same identity', async () => {
      const tool = makeTool();
      await tool.call(receipts, x, 'c1');
      await tool.call(receipts, y, 'c2');
      await tool.call(receipts, x, 'c3');
      await tool.call(receipts, y, 'c4');
      expect(tool.runs).toBe(4);

      const rerun = await tool.call(receipts, x, 'c1');

      expect(rerun.replayed).toBeDefined();
      expect(tool.runs).toBe(4);
    });

    it('does not move on a failed write: X, Y failed, X retry replays', async () => {
      const tool = makeTool(async (run) =>
        run === 2
          ? { isError: true, content: [{ type: 'text', text: 'refused' }] }
          : { content: [{ type: 'text', text: 'sent' }] },
      );

      await tool.call(receipts, x, 'c1');
      const failed = await tool.call(receipts, y, 'c2');
      const retry = await tool.call(receipts, x, 'c3');

      expect(failed.result).toBeDefined();
      expect(retry.replayed).toBeDefined();
      expect(tool.runs).toBe(2);
    });

    it('does not move while the other write is still pending', async () => {
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      const tool = makeTool(async (run) => {
        if (run === 2) {
          await gate;
        }
        return { content: [{ type: 'text', text: 'sent' }] };
      });
      await tool.call(receipts, x, 'c1');

      const slow = tool.call(receipts, y, 'c2');
      await new Promise((resolve) => setImmediate(resolve));
      const retry = await tool.call(receipts, x, 'c3');
      release();
      await slow;

      expect(retry.replayed).toBeDefined();
    });

    it('moves on an unknown outcome: X, Y lost, X new id runs', async () => {
      const tool = makeTool(async (run) => {
        if (run === 2) {
          throw timeout;
        }
        return { content: [{ type: 'text', text: 'sent' }] };
      });

      await tool.call(receipts, x, 'c1');
      await expect(tool.call(receipts, y, 'c2')).rejects.toBe(timeout);
      const third = await tool.call(receipts, x, 'c3');

      expect(third.result).toBeDefined();
      expect(tool.runs).toBe(3);
    });

    it('does not let a write on another server or conversation supersede it', async () => {
      const tool = makeTool();

      await tool.call(receipts, {}, 'c1');
      await tool.call(receipts, { serverName: 'gws-seaview', toolArguments: { n: 1 } }, 'c2');
      await tool.call(receipts, { conversationId: 'c2', toolArguments: { n: 2 } }, 'c3');
      const retry = await tool.call(receipts, {}, 'c4');

      expect(retry.replayed).toBeDefined();
      expect(tool.runs).toBe(3);
    });
  });

  describe('a record that no longer applies is taken over without a lock', () => {
    it('runs exactly once when three stores race to replace a failed record, over many trials', async () => {
      let overRuns = 0;
      for (let trial = 0; trial < 100; trial += 1) {
        const trialDir = fs.mkdtempSync(path.join(dir, 'race-'));
        const args = { toolArguments: { trial } };
        const first = createWriteReceipts({ dir: trialDir, now: () => clock });
        const fail = makeTool(async () => ({
          isError: true,
          content: [{ type: 'text', text: 'no' }],
        }));
        await fail.call(first, args, 'c0');
        const stores = [1, 2, 3].map(() =>
          createWriteReceipts({ dir: trialDir, now: () => clock + 1000 }),
        );
        const tool = makeTool(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { content: [{ type: 'text', text: 'sent' }] };
        });

        await Promise.all(stores.map((store, i) => tool.call(store, args, `c${i + 1}`)));

        if (tool.runs !== 1) {
          overRuns += 1;
        }
      }
      expect(overRuns).toBe(0);
    });

    it('runs exactly once when three stores race over an expired done record', async () => {
      let overRuns = 0;
      for (let trial = 0; trial < 100; trial += 1) {
        const trialDir = fs.mkdtempSync(path.join(dir, 'race-'));
        const args = { toolArguments: { trial } };
        const first = createWriteReceipts({ dir: trialDir, now: () => clock });
        await makeTool().call(first, args, 'c0');
        const later = () => clock + WINDOW_MS + 1000;
        const stores = [1, 2, 3].map(() => createWriteReceipts({ dir: trialDir, now: later }));
        const tool = makeTool(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { content: [{ type: 'text', text: 'sent' }] };
        });

        await Promise.all(stores.map((store, i) => tool.call(store, args, `n${i}`)));

        if (tool.runs !== 1) {
          overRuns += 1;
        }
      }
      expect(overRuns).toBe(0);
    });

    it('runs exactly once when three stores race over a superseded done record', async () => {
      let overRuns = 0;
      for (let trial = 0; trial < 100; trial += 1) {
        const trialDir = fs.mkdtempSync(path.join(dir, 'race-'));
        const x = { toolArguments: { trial, state: 'X' } };
        const y = { toolArguments: { trial, state: 'Y' } };
        const first = createWriteReceipts({ dir: trialDir, now: () => clock });
        await makeTool().call(first, x, 'c0');
        await makeTool().call(first, y, 'c1');
        const stores = [1, 2, 3].map(() =>
          createWriteReceipts({ dir: trialDir, now: () => clock + 1000 }),
        );
        const tool = makeTool(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { content: [{ type: 'text', text: 'sent' }] };
        });

        await Promise.all(stores.map((store, i) => tool.call(store, x, `n${i}`)));

        if (tool.runs !== 1) {
          overRuns += 1;
        }
      }
      expect(overRuns).toBe(0);
    });

    it('runs exactly once when three stores race over a stale pending record of a dead process', async () => {
      let overRuns = 0;
      for (let trial = 0; trial < 100; trial += 1) {
        const trialDir = fs.mkdtempSync(path.join(dir, 'race-'));
        const args = { toolArguments: { trial } };
        const first = createWriteReceipts({ dir: trialDir, now: () => clock });
        const stuck = await first.open({
          userId: 'u1',
          conversationId: 'c1',
          serverName: 'gws-personal',
          toolName: 'send_gmail_message',
          ...args,
          toolCallId: 'c0',
        });
        void stuck.track(new Promise(() => {}));
        const [{ file, record }] = recordsIn(trialDir);
        fs.writeFileSync(file, JSON.stringify({ ...record, boot: 'dead', pid: 4194303 }));
        const later = () => clock + KEEP_MS + 1000;
        const stores = [1, 2, 3].map(() => createWriteReceipts({ dir: trialDir, now: later }));
        const tool = makeTool(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { content: [{ type: 'text', text: 'sent' }] };
        });

        await Promise.all(stores.map((store, i) => tool.call(store, args, `n${i}`)));

        if (tool.runs !== 1) {
          overRuns += 1;
        }
      }
      expect(overRuns).toBe(0);
    });

    it('is not blocked by anything but a record of that same call', async () => {
      const tool = makeTool();
      fs.writeFileSync(path.join(dir, `${'b'.repeat(64)}.json.lock`), 'left by an older version');
      fs.writeFileSync(path.join(dir, 'whatever.lock'), 'x');

      const first = await tool.call(receipts);

      expect(first.result).toBeDefined();
    });
  });

  it('prefers the memory copy on a tie: a settle that could not reach the disk still replays', async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    /** Every identity directory, writable or not. */
    const chmodIdentities = (mode) => {
      for (const name of fs.readdirSync(dir)) {
        fs.chmodSync(path.join(dir, name), mode);
      }
    };
    const tool = makeTool(async () => {
      /** The claim is on disk already; from here the volume refuses writes. */
      chmodIdentities(0o500);
      return { content: [{ type: 'text', text: 'sent id=abc123' }] };
    });

    try {
      await tool.call(receipts);
      chmodIdentities(0o700);
      const [{ record }] = recordsIn(dir);
      const retry = await tool.call(receipts, {}, 'call_2');

      expect(record.state).toBe('pending');
      expect(retry.replayed).toContain('sent id=abc123');
      expect(tool.runs).toBe(1);
    } finally {
      chmodIdentities(0o700);
    }
  });

  it('does not receipt a gated call that has no user id, and says so', async () => {
    const { logger } = require('@librechat/data-schemas');
    process.env.MCP_WRITE_RECEIPTS_DIR = dir;
    try {
      const gated = { enabled: true, mode: 'bypass', ask: ['send_gmail_message_mcp_gws-personal'] };
      const open = await openWriteReceipt({
        getPolicy: async () => gated,
        names: ['send_gmail_message_mcp_gws-personal'],
        userId: '',
        conversationId: 'c1',
        serverName: 'gws-personal',
        toolName: 'send_gmail_message',
        toolArguments: { to: 'a@example.com' },
      });
      const result = await open.track(Promise.resolve(['sent']));

      expect(result).toEqual(['sent']);
      expect(open.replay).toBeUndefined();
      expect(fs.readdirSync(dir)).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no user id'));
    } finally {
      delete process.env.MCP_WRITE_RECEIPTS_DIR;
    }
  });

  it('keeps the arguments out of the record and bounds the outcome', async () => {
    const tool = makeTool(async () => ({
      content: [{ type: 'text', text: 'x'.repeat(10_000) }],
    }));
    await tool.call(receipts, { toolArguments: { to: 'a@example.com', body: 'secret-body-text' } });

    const [{ file, record }] = recordsIn(dir);
    const raw = fs.readFileSync(file, 'utf8');

    expect(raw).not.toContain('secret-body-text');
    expect(raw).not.toContain('a@example.com');
    expect(record.outcome.length).toBeLessThan(2100);
    expect(record.outcome.endsWith('[cut]')).toBe(true);
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600');
  });

  it('prunes records older than the retention on a later call', async () => {
    const tool = makeTool();
    await tool.call(receipts);
    const old = recordsIn(dir)[0].file;
    const aged = new Date(Date.now() - 2 * KEEP_MS);
    fs.utimesSync(old, aged, aged);
    /** Not ours: an old file, and a directory shaped like a record, must survive and not stop the sweep. */
    const stranger = path.join(dir, 'notes.txt');
    fs.writeFileSync(stranger, 'not a receipt');
    fs.utimesSync(stranger, aged, aged);
    fs.mkdirSync(path.join(dir, `${'a'.repeat(64)}.json`));

    const later = createWriteReceipts({ dir, now: () => Date.now() + 2 * 60 * 60 * 1000 });
    await tool.call(later, { toolName: 'other_tool' });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(stranger)).toBe(true);
  });
});

/**
 * The three findings of the independent audit of the first receipt store, each as the
 * reproduction that failed against it.
 */
describe('the store after its audit', () => {
  let dir;
  let clock;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-receipts-audit-'));
    clock = 1_800_000_000_000;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const identities = () => fs.readdirSync(dir).filter((n) => /^[0-9a-f]{64}$/.test(n));
  const generationsOf = (identity) => fs.readdirSync(path.join(dir, identity)).sort();

  it('never deletes the newest generation: a refused unknown record is acknowledged, not removed', async () => {
    const receipts = createWriteReceipts({ dir, now: () => clock });
    const tool = makeTool(async () => {
      throw new Error('socket hang up');
    });
    await tool.call(receipts).catch(() => {});
    const [identity] = identities();
    expect(generationsOf(identity)).toEqual(['000001.json']);

    const refused = await tool.call(receipts, {}, 'call_2');

    expect(refused.refused).toContain('may or may not have gone through');
    expect(generationsOf(identity)).toEqual(['000001.json', '000002.json']);
    expect(
      JSON.parse(fs.readFileSync(path.join(dir, identity, '000002.json'), 'utf8')),
    ).toMatchObject({
      state: 'unknown',
      ack: true,
    });
  });

  it('does not let a call in flight for minutes, refused and re-approved, write over the newer call', async () => {
    /** Two processes of one container: the first call hangs, the second store answers the person. */
    const first = createWriteReceipts({ dir, now: () => clock });
    const second = createWriteReceipts({ dir, now: () => clock });
    const run = { sent: 0 };
    const call = async (receipts, toolCallId, hang) => {
      const open = await receipts.open({
        userId: 'u1',
        conversationId: 'c1',
        serverName: 'gws-personal',
        toolName: 'send_gmail_message',
        toolArguments: { to: 'a@example.com' },
        toolCallId,
      });
      if (open.refuse != null) {
        return { refused: open.refuse };
      }
      if (open.replay != null) {
        return { replayed: open.replay };
      }
      return {
        settled: open.track(
          (async () => {
            if (hang) {
              await hang;
            }
            run.sent += 1;
            open.observe({ content: [{ type: 'text', text: `sent by ${toolCallId}` }] });
            return [`sent by ${toolCallId}`, undefined];
          })(),
        ),
      };
    };
    let release;
    const hung = new Promise((resolve) => {
      release = resolve;
    });

    const inFlight = await call(first, 'call_a', hung);
    clock += WINDOW_MS + 60_000;
    const refused = await call(second, 'call_b');
    const rerun = await call(second, 'call_c');
    await rerun.settled;
    release();
    await inFlight.settled;

    expect(refused.refused).toContain('may or may not have gone through');
    const [{ record }] = recordsIn(dir);
    /** The newest record is the call the person approved last, not the one that finished late. */
    expect(record).toMatchObject({ state: 'done', toolCallId: 'call_c' });
    expect(record.outcome).toBe('sent by call_c');
    expect(run.sent).toBe(2);
  });

  it('reads a record that vanishes between the list and the read as the newer one, not as no record', async () => {
    const receipts = createWriteReceipts({ dir, now: () => clock });
    const tool = makeTool();
    await tool.call(receipts);
    const [identity] = identities();
    const newest = path.join(dir, identity, '000001.json');
    const settled = fs.readFileSync(newest, 'utf8');
    const realRead = fs.promises.readFile;
    let vanished = false;
    jest.spyOn(fs.promises, 'readFile').mockImplementation(async (file, ...rest) => {
      if (!vanished && file === newest) {
        vanished = true;
        /** Two later generations came and went while this call was between its list and its read. */
        fs.writeFileSync(path.join(dir, identity, '000003.json'), settled);
        fs.rmSync(newest);
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      }
      return realRead(file, ...rest);
    });

    const retry = await tool.call(createWriteReceipts({ dir, now: () => clock }), {}, 'call_2');

    expect(vanished).toBe(true);
    expect(retry.replayed).toContain('sent id=abc123');
    expect(tool.runs).toBe(1);
  });

  it('lists only the identity it reads, never the whole store, however many calls it holds', async () => {
    const receipts = createWriteReceipts({ dir, now: () => clock });
    const tool = makeTool();
    for (let i = 0; i < 40; i += 1) {
      await tool.call(receipts, { toolArguments: { n: i } }, `call_${i}`);
    }
    expect(identities()).toHaveLength(40);
    const listed = [];
    const realReaddir = fs.promises.readdir;
    jest.spyOn(fs.promises, 'readdir').mockImplementation(async (target, ...rest) => {
      listed.push(String(target));
      return realReaddir(target, ...rest);
    });

    await tool.call(receipts, { toolArguments: { n: 'new' } }, 'call_new');
    await tool.call(receipts, { toolArguments: { n: 3 } }, 'call_again');

    expect(listed.length).toBeGreaterThan(0);
    expect(listed.filter((target) => target === dir)).toEqual([]);
    expect(
      listed.every((target) => path.dirname(target) === dir && /[0-9a-f]{64}$/.test(target)),
    ).toBe(true);
  });

  it('prunes an expired identity and its directory, the first layout`s flat files and a stale scope pointer', async () => {
    const receipts = createWriteReceipts({ dir, now: () => clock });
    const tool = makeTool();
    await tool.call(receipts);
    const [identity] = identities();
    const aged = new Date(Date.now() - 2 * KEEP_MS);
    for (const file of generationsOf(identity)) {
      fs.utimesSync(path.join(dir, identity, file), aged, aged);
    }
    const scopes = path.join(dir, 'scopes');
    const pointer = path.join(scopes, fs.readdirSync(scopes)[0]);
    fs.utimesSync(pointer, aged, aged);
    const flat = path.join(dir, `${'c'.repeat(64)}.000001.json`);
    fs.writeFileSync(flat, '{}');
    fs.utimesSync(flat, aged, aged);

    const later = createWriteReceipts({ dir, now: () => Date.now() + 2 * 60 * 60 * 1000 });
    /** Another conversation: the same scope would rewrite the pointer and make it fresh again. */
    await tool.call(later, { toolName: 'other_tool', conversationId: 'c2' });
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(fs.existsSync(path.join(dir, identity))).toBe(false);
    expect(fs.existsSync(pointer)).toBe(false);
    expect(fs.existsSync(flat)).toBe(false);
  });
});

/**
 * A browser mount's click or fill is approved in the chat card (asked by the head's
 * `PreToolUse` hook), not by `toolApproval.ask`, so no receipt is opened for it. 42 of 45 ledger
 * rows since 2026-10-15 stayed "pending" because nothing told the ledger how those calls ended.
 */
describe('a call approved in the chat that no policy gates', () => {
  const policy = { enabled: true, mode: 'bypass', ask: ['send_gmail_message_mcp_gws-personal'] };
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const open = (extra = {}) => {
    const outcomes = [];
    const call = openWriteReceipt({
      getPolicy: async () => policy,
      names: ['click_mcp_browser'],
      userId: 'u1',
      conversationId: 'c1',
      serverName: 'browser',
      toolName: 'click',
      toolArguments: { uid: '1_2' },
      toolCallId: 'call_click',
      onOutcome: (result) => outcomes.push(result),
      ...extra,
    });
    return { call, outcomes };
  };
  const mcpError = (code) => Object.assign(new Error('rpc'), { name: 'McpError', code });

  it('tells the ledger the call is done, and hands the result back untouched', async () => {
    const { call, outcomes } = open({ approvedInChat: true });
    const receipt = await call;

    const result = await receipt.track(
      Promise.resolve([[{ type: 'text', text: 'clicked' }], undefined]),
    );
    await settled();

    expect(result).toEqual([[{ type: 'text', text: 'clicked' }], undefined]);
    expect(receipt.replay).toBeUndefined();
    expect(receipt.refuse).toBeUndefined();
    expect(outcomes).toEqual([{ outcome: 'done' }]);
  });

  it('reports a tool error result as failed', async () => {
    const { call, outcomes } = open({ approvedInChat: true });
    const receipt = await call;

    receipt.observe({ isError: true, content: [{ type: 'text', text: 'HUMAN_HAS_CONTROL' }] });
    await receipt.track(Promise.resolve([[], undefined]));
    await settled();

    expect(outcomes).toEqual([{ outcome: 'failed' }]);
  });

  it.each([
    ['an answer that proves the request did not run', mcpError(-32602), 'failed'],
    ['a timeout', mcpError(-32001), 'unknown'],
    ['a closed connection', mcpError(-32000), 'unknown'],
    ['an error of unrecognized shape', new Error('socket hang up'), 'unknown'],
  ])('reports %s as %s, and rethrows it', async (_name, error, expected) => {
    const { call, outcomes } = open({ approvedInChat: true });
    const receipt = await call;

    await expect(receipt.track(Promise.reject(error))).rejects.toBe(error);
    await settled();

    expect(outcomes).toEqual([{ outcome: expected }]);
  });

  it('reports nothing for a call nobody approved in a card', async () => {
    const { call, outcomes } = open();
    const receipt = await call;

    await expect(receipt.track(Promise.resolve(['ok']))).resolves.toEqual(['ok']);
    await settled();

    expect(outcomes).toEqual([]);
  });

  it('is told once for a gated call too: the receipts report it, not this path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipts-chat-'));
    process.env.MCP_WRITE_RECEIPTS_DIR = dir;
    try {
      const { call, outcomes } = open({
        approvedInChat: true,
        names: ['send_gmail_message_mcp_gws-personal'],
        serverName: 'gws-personal',
        toolName: 'send_gmail_message',
      });
      const receipt = await call;

      await receipt.track(Promise.resolve([[{ type: 'text', text: 'sent' }], undefined]));
      await settled();

      expect(outcomes).toEqual([{ outcome: 'done' }]);
    } finally {
      delete process.env.MCP_WRITE_RECEIPTS_DIR;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('isGatedByApprovalPolicy', () => {
  it('receipts a change a chat makes without a card, and no read of it', () => {
    const chat = {
      reads: ['get_doc_content_mcp_google'],
      writeCalls: [{ tools: ['create_doc_mcp_google'], plain: ['title'] }],
      readCalls: [{ tools: ['manage_focus_time_mcp_google'], plain: ['action'] }],
    };
    const gated = (name, args) =>
      isGatedByApprovalPolicy({ enabled: true, mode: 'default', chat }, [name], args);
    expect(gated('create_doc_mcp_google', { title: 'Notes' })).toBe(true);
    expect(gated('get_doc_content_mcp_google', {})).toBe(false);
    expect(gated('manage_focus_time_mcp_google', { action: 'list' })).toBe(false);
  });

  const ask = ['send_gmail_message_mcp_gws-personal', 'Message*_mcp_openwa'];

  it('is gated when ask names the tool, by exact name or glob', () => {
    const policy = { enabled: true, mode: 'bypass', ask };
    expect(isGatedByApprovalPolicy(policy, ['send_gmail_message_mcp_gws-personal'])).toBe(true);
    expect(isGatedByApprovalPolicy(policy, ['MessageSendText_mcp_openwa'])).toBe(true);
  });

  it('is not gated for a tool ask does not name under bypass', () => {
    const policy = { enabled: true, mode: 'bypass', ask };
    expect(isGatedByApprovalPolicy(policy, ['draft_gmail_message_mcp_gws-personal'])).toBe(false);
    expect(isGatedByApprovalPolicy(policy, ['send_gmail_message_mcp_gws-seaview'])).toBe(false);
  });

  it('is not gated when the policy is disabled or absent', () => {
    expect(isGatedByApprovalPolicy({ enabled: false, ask }, ['MessageSendText_mcp_openwa'])).toBe(
      false,
    );
    expect(isGatedByApprovalPolicy(undefined, ['MessageSendText_mcp_openwa'])).toBe(false);
  });

  it('gates the unmatched fallthrough in default mode, except allowed tools', () => {
    const policy = { enabled: true, mode: 'default', allow: ['read_*_mcp_srv'] };
    expect(isGatedByApprovalPolicy(policy, ['post_message_mcp_srv'])).toBe(true);
    expect(isGatedByApprovalPolicy(policy, ['read_thread_mcp_srv'])).toBe(false);
  });

  it('gates a call of a readCalls tool unless its arguments are one of the tool reads', () => {
    const tool = 'CallWixSiteAPI_mcp_wix';
    const policy = {
      enabled: true,
      mode: 'bypass',
      readCalls: [{ tool, when: [{ argument: 'method', oneOf: ['GET'] }] }],
    };
    expect(isGatedByApprovalPolicy(policy, [tool], { method: 'GET', url: 'https://x/y' })).toBe(
      false,
    );
    expect(isGatedByApprovalPolicy(policy, [tool], { method: 'POST', url: 'https://x/y' })).toBe(
      true,
    );
    expect(isGatedByApprovalPolicy(policy, [tool], '{"method":"GET"}')).toBe(true);
    expect(isGatedByApprovalPolicy(policy, [tool], undefined)).toBe(true);
  });

  it('gates a call of an askCalls tool only when its arguments match one of the tool rules', () => {
    const tool = 'CallWixSiteAPI_mcp_wix';
    for (const mode of ['bypass', 'default']) {
      const policy = {
        enabled: true,
        mode,
        askCalls: [{ tool, when: [{ argument: 'method', oneOf: ['DELETE'] }] }],
      };
      expect(isGatedByApprovalPolicy(policy, [tool], { method: 'GET', url: 'https://x/y' })).toBe(
        false,
      );
      expect(
        isGatedByApprovalPolicy(policy, [tool], { method: 'DELETE', url: 'https://x/y' }),
      ).toBe(true);
      expect(isGatedByApprovalPolicy(policy, [tool], '{"method":"GET"}')).toBe(true);
      expect(isGatedByApprovalPolicy(policy, [tool], undefined)).toBe(true);
    }
  });

  it('never gates a denied tool, and matches any spelling it is given', () => {
    const policy = { enabled: true, mode: 'bypass', ask, deny: ['send_gmail_message_mcp_gws-*'] };
    expect(isGatedByApprovalPolicy(policy, ['send_gmail_message_mcp_gws-personal'])).toBe(false);
    expect(
      isGatedByApprovalPolicy({ enabled: true, mode: 'bypass', ask }, [
        'gws-personal_send_gmail_message_mcp_gws-personal',
        'send_gmail_message_mcp_gws-personal',
      ]),
    ).toBe(true);
  });
});

describe('processStart', () => {
  it('reads the start time of a live process and nothing for a pid that is gone', () => {
    expect(processStart(process.pid)).toMatch(/^\d+$/);
    expect(processStart(4194303)).toBeNull();
  });

  it('differs between two processes started apart', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']);
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const theirs = processStart(child.pid);
      expect(theirs).toMatch(/^\d+$/);
      expect(theirs).not.toBe(processStart(process.pid));
    } finally {
      child.kill();
    }
  });
});
