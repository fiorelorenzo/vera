jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const { createInboxOrder } = require('../tenantInboxTurn');

const TIMING = { pollMs: 100, maxWaitMs: 1000, settleMs: 50 };

/** A clock the fake sleep advances, so waits cost no real time. `onSleep(n, state)` runs after the nth. */
function harness({ job, saved = false, onSleep } = {}) {
  let time = 0;
  const state = { job, saved };
  const sleeps = [];
  const order = createInboxOrder({
    getJob: async () => state.job,
    isSaved: async () => state.saved,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
      onSleep?.(sleeps.length, state);
    },
    now: () => time,
    timing: TIMING,
  });
  return { order, state, sleeps, elapsed: () => time };
}

const running = (responseMessageId = 'answer-1') => ({
  status: 'running',
  metadata: { userId: 'u', responseMessageId },
});

describe('createInboxOrder (LOR-655)', () => {
  it('does not wait when no turn is answering', async () => {
    const { order, sleeps } = harness({ job: null });
    await expect(order.mustWait('c', 'u')).resolves.toBe(false);
    await expect(order.deliver('c', 'u', async () => 'written')).resolves.toBe('written');
    expect(sleeps).toEqual([]);
  });

  it('waits while the answer is not saved, then takes the settle margin', async () => {
    const { order, sleeps } = harness({
      job: running(),
      onSleep: (n, state) => {
        if (n === 3) {
          state.saved = true;
        }
      },
    });
    await expect(order.mustWait('c', 'u')).resolves.toBe(true);
    let sleptWhenWritten;
    await order.deliver('c', 'u', async () => {
      sleptWhenWritten = [...sleeps];
    });
    expect(sleptWhenWritten).toEqual([
      TIMING.pollMs,
      TIMING.pollMs,
      TIMING.pollMs,
      TIMING.settleMs,
    ]);
  });

  it('treats a job with no response id as answering until it is over', async () => {
    const { order, state } = harness({ job: { status: 'running', metadata: { userId: 'u' } } });
    await expect(order.mustWait('c', 'u')).resolves.toBe(true);
    state.job = { status: 'complete', metadata: { userId: 'u' } };
    await expect(order.mustWait('c', 'u')).resolves.toBe(false);
  });

  it("ignores another person's job and a job that is not answering", async () => {
    const other = harness({
      job: { ...running(), metadata: { userId: 'x', responseMessageId: 'a' } },
    });
    await expect(other.order.mustWait('c', 'u')).resolves.toBe(false);
    for (const status of ['complete', 'error', 'aborted']) {
      const done = harness({ job: { ...running(), status } });
      await expect(done.order.mustWait('c', 'u')).resolves.toBe(false);
    }
  });

  it('lets go of a turn that never ends once the longest wait has passed', async () => {
    const { order, elapsed } = harness({ job: running() });
    await expect(order.deliver('c', 'u', async () => 'written')).resolves.toBe('written');
    expect(elapsed()).toBeGreaterThanOrEqual(TIMING.maxWaitMs);
    expect(elapsed()).toBeLessThan(TIMING.maxWaitMs + 2 * TIMING.pollMs + TIMING.settleMs);
  });

  it('holds a post while an aborted or failed turn has not saved its partial answer', async () => {
    const pending = (status) => ({
      status,
      metadata: { userId: 'u', responseMessageId: 'a', terminalPersistencePending: true },
    });
    for (const status of ['aborted', 'error', 'complete']) {
      const { order, state } = harness({
        job: pending(status),
        onSleep: (n, s) => {
          if (n === 2) {
            s.job = {
              ...s.job,
              metadata: { ...s.job.metadata, terminalPersistencePending: false },
            };
          }
        },
      });
      await expect(order.mustWait('c', 'u')).resolves.toBe(true);
      let sleptWhenWritten;
      await order.deliver('c', 'u', async () => {
        sleptWhenWritten = state.job.metadata.terminalPersistencePending;
      });
      expect(sleptWhenWritten).toBe(false);
    }
  });

  it('looks again after the settle margin: a follow-up sent in that window is waited for too', async () => {
    const { order, state, sleeps } = harness({
      job: running('answer-1'),
      onSleep: (n, s) => {
        if (n === 1) {
          s.saved = true;
        }
        /** The settle sleep is the second: a new turn starts during it. */
        if (n === 2) {
          s.job = { ...running('answer-2'), createdAt: 2 };
          s.saved = false;
        }
        /** Its answer lands after the third and fourth sleeps. */
        if (n === 4) {
          s.saved = true;
        }
      },
    });
    let sleptWhenWritten;
    await order.deliver('c', 'u', async () => {
      sleptWhenWritten = [...sleeps];
    });
    expect(state.job.metadata.responseMessageId).toBe('answer-2');
    expect(sleptWhenWritten).toEqual([
      TIMING.pollMs,
      TIMING.settleMs,
      TIMING.pollMs,
      TIMING.pollMs,
      TIMING.settleMs,
    ]);
  });

  it('spends the give-up budget once per stuck turn: later posts do not wait it again', async () => {
    const stuck = { ...running(), createdAt: 1 };
    const { order, elapsed } = harness({ job: stuck });
    const written = [];
    await Promise.all([1, 2, 3].map((n) => order.deliver('c', 'u', async () => written.push(n))));
    expect(written).toEqual([1, 2, 3]);
    expect(elapsed()).toBeGreaterThanOrEqual(TIMING.maxWaitMs);
    expect(elapsed()).toBeLessThan(TIMING.maxWaitMs + 2 * TIMING.pollMs + TIMING.settleMs);
    /** A post made later while the same turn is still stuck is not held at all. */
    await expect(order.mustWait('c', 'u')).resolves.toBe(false);
    const before = elapsed();
    await order.deliver('c', 'u', async () => written.push(4));
    expect(elapsed()).toBe(before);
  });

  it('gives a new turn its own budget after a stuck one', async () => {
    const { order, state, elapsed } = harness({ job: { ...running('a1'), createdAt: 1 } });
    await order.deliver('c', 'u', async () => {});
    const spent = elapsed();
    state.job = { ...running('a2'), createdAt: 2 };
    await expect(order.mustWait('c', 'u')).resolves.toBe(true);
    await order.deliver('c', 'u', async () => {});
    expect(elapsed() - spent).toBeGreaterThanOrEqual(TIMING.maxWaitMs);
  });

  it('treats a job lookup that fails as no turn', async () => {
    const order = createInboxOrder({
      getJob: async () => {
        throw new Error('redis down');
      },
      isSaved: async () => false,
      sleep: async () => {},
      timing: TIMING,
    });
    await expect(order.mustWait('c', 'u')).resolves.toBe(false);
    await expect(order.deliver('c', 'u', async () => 'written')).resolves.toBe('written');
  });

  it('runs the posts of one conversation one after the other, in the order they came', async () => {
    const { order } = harness({ job: null });
    const log = [];
    const slow = order.deliver('c', 'u', async () => {
      log.push('first start');
      await new Promise((resolve) => setTimeout(resolve, 20));
      log.push('first end');
    });
    await expect(order.mustWait('c', 'u')).resolves.toBe(true);
    const next = order.deliver('c', 'u', async () => {
      log.push('second');
    });
    await Promise.all([slow, next]);
    expect(log).toEqual(['first start', 'first end', 'second']);
    await expect(order.mustWait('c', 'u')).resolves.toBe(false);
  });

  it('does not let a failed post stop the next one, and does not make conversations wait for each other', async () => {
    const { order } = harness({ job: null });
    const failed = order.deliver('c', 'u', async () => {
      throw new Error('boom');
    });
    const next = order.deliver('c', 'u', async () => 'written');
    await expect(failed).rejects.toThrow('boom');
    await expect(next).resolves.toBe('written');

    let release;
    const held = order.deliver('a', 'u', () => new Promise((resolve) => (release = resolve)));
    await expect(order.mustWait('b', 'u')).resolves.toBe(false);
    release();
    await held;
  });
});
