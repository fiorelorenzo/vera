// What a runner asks of the service (docs/develop/servers/code.md, "Runners"). The head is the only caller: it has checked the machine's key and says
// which machine (`runner`) and whose (`person`) every request is, so nothing a machine writes in a body chooses either. A runner works its
// person's cards alone.

/** How long a request for work is held open while there is none, and how often the queue is looked at meanwhile. */
export const POLL_MS = 25_000;
const POLL_STEP_MS = 1000;
/** A runner whose request for work just ended still counts as asking: it asks again at once. */
export const ASKING_MS = 5000;
const MAX_CAPACITY = 16;

const count = (value, max) => (Number.isInteger(value) && value > 0 ? Math.min(value, max) : 0);
const word = (value) => (typeof value === "string" ? value.slice(0, 200) : undefined);

/**
 * What a runner says of itself, held to the fields that are read. One that `followsSettings` has no number of its own, so only Settings
 * limits it; the `capacity` of 1 it also says is for a service that does not know the word.
 */
const reportOf = (report = {}) => ({
  capacity: report.followsSettings === true ? MAX_CAPACITY : count(report.capacity, MAX_CAPACITY),
  ...(report.followsSettings === true ? { followsSettings: true } : {}),
  canRun: report.canRun === true,
  reason: word(report.reason),
  freeMemoryMb: count(report.freeMemoryMb, 2 ** 31),
  platform: word(report.platform),
  engine: word(report.engine),
  version: word(report.version),
  arch: word(report.arch),
  memoryMb: count(report.memoryMb, 2 ** 31) || undefined,
  browser: report.browser !== false,
  nested: report.nested !== false,
});

/**
 * `handle(op, body, signal)` answers `[status, json]`.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {ReturnType<typeof import("./run-tools.mjs").createRunTools>} deps.tools
 * @param {ReturnType<typeof import("./findings.mjs").createFindings>} deps.findings
 * @param {ReturnType<typeof import("./job.mjs").createJobs>} deps.jobs
 * @param {string} [deps.owner] - the installation's owner: a card with no person is theirs.
 * @param {number} [deps.pollMs]
 */
export function createRunnerApi({ board, tools, findings, jobs, owner, pollMs = POLL_MS, stepMs = POLL_STEP_MS }) {
  const stale = [409, { error: "this runner does not hold that card" }];
  const held = (ok, extra = {}) => (ok ? [200, extra] : stale);

  /**
   * The request for work each runner has open. A runner asks one at a time, and a proxy in front of the head may never say it hung up, so one left
   * open ends when its runner stops or asks again: else it would give the next card to a runner that is gone, and report that runner as seen.
   */
  const polls = new Map();
  /** When each runner's request for work last ran its course. */
  const answered = new Map();
  const asking = (runner) => polls.has(runner) || Date.now() - (answered.get(runner) ?? -Infinity) < ASKING_MS;
  const endPoll = (runner) => {
    polls.get(runner)?.abort();
    answered.delete(runner);
  };

  const TOOLS = {
    ask: (claim, { input }) => tools.ask(claim, input ?? {}),
    handoff: (claim, { observed, input }) => tools.handoff(claim, observed ?? {}, input ?? {}),
    card: (claim) => tools.card(claim),
    link: (claim, { input }) => tools.link(claim, input ?? {}),
    finding: (claim, { input }) => findings.report(claim, input ?? {}),
  };

  const OPS = {
    /** Whether a runner is welcome, asked before one is installed: nothing changes. */
    check: () => [200, {}],
    /** The next card for this runner, held open until there is one or the wait is over. */
    async poll({ runner, person, name, report }, signal) {
      const about = reportOf(report);
      // A runner that cannot run a card is seen and given none.
      const capacity = about.canRun ? about.capacity : 0;
      // The machine's name is the head's to say, never the runner's.
      board.report(runner, { ...about, person, name: word(name) });
      const mine = (card) => (card.person ?? owner)?.toLowerCase() === person.toLowerCase();
      const until = Date.now() + pollMs;
      endPoll(runner);
      const over = new AbortController();
      polls.set(runner, over);
      const gone = () => signal?.aborted || over.signal.aborted;
      try {
        for (;;) {
          if (gone()) return [200, { claim: null }];
          const claim = capacity ? await board.assign({ runner, capacity, mine, asking }) : null;
          // Gone while the card was being read: it goes back rather than waiting out a lease nobody holds.
          if (claim && gone()) board.giveBack(claim);
          if (gone()) return [200, { claim: null }];
          if (claim || Date.now() >= until) return [200, { claim }];
          await new Promise((resolve) => setTimeout(resolve, stepMs));
        }
      } finally {
        if (polls.get(runner) === over) polls.delete(runner);
        if (!gone()) answered.set(runner, Date.now());
      }
    },

    /** What the claimed card is run with (`job.mjs`). */
    async job({ claim }) {
      const made = await jobs.of(claim);
      return made ? [200, made] : stale;
    },
    heartbeat({ claim }) {
      const beat = board.heartbeat(claim);
      return beat ? [200, beat] : stale;
    },
    /** A runner that lost the answer carrying its new token asks for another. */
    token({ claim }) {
      const token = board.reissue(claim);
      return token ? [200, { token }] : stale;
    },
    /** The model the run works with, as the runner compiled it. */
    configured: ({ claim, model }) => held(typeof model === "string" && board.configured(claim, model)),
    heard: ({ claim }) => held(board.heard(claim)),
    /** The run's turn ended with its question out. */
    await: ({ claim }) => held(board.awaitOwner(claim)),
    "give-back": ({ claim }) => held(board.giveBack(claim)),
    /** The run failed for good: the card says why and is not queued again. */
    failed: ({ claim, reason }) => held(tools.failed(claim, word(reason) ?? "unknown")),
    async tool(body) {
      const tool = TOOLS[body.tool];
      return tool ? [200, await tool(body.claim, body)] : [404, { error: "no such tool" }];
    },
    /** The runner is stopping: what it holds goes back, and it is not missed. */
    stop({ runner }) {
      endPoll(runner);
      board.stopRunner(runner);
      return [200, {}];
    },
    /** The runner was removed or switched off: its sessions are given up too. */
    forget({ runner }) {
      endPoll(runner);
      board.stopRunner(runner);
      board.forget(runner);
      return [200, {}];
    },
  };

  return {
    async handle(op, body, signal) {
      const run = Object.hasOwn(OPS, op) ? OPS[op] : null;
      if (!run) return [404, { error: "not found" }];
      const { runner, person } = body ?? {};
      if (typeof runner !== "string" || !runner || typeof person !== "string" || !person) return [400, { error: "a runner and its person are required" }];
      // The claim is this runner's, whatever the body says of it.
      const claim = { key: body.claim?.key, epoch: body.claim?.epoch, runner };
      return run({ ...body, claim }, signal);
    },
  };
}
