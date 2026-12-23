// One claim of a card, run to its end: omp started on the card's session, prompted, started again when it dies, stopped at the limit of time,
// and read for how it ended. Where omp runs is the caller's (`start`, which is `startRun` for a run). What is kept between two lives of the
// runner is one small file in the run's directory, so a runner killed half way goes on where it stopped and never gives a session its brief
// twice.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { answerPrompt } from "./host-tools.mjs";

/** A session is started again this often after omp died under it. */
export const MAX_REOPENS = 2;
/** A turn that ends with neither a handoff nor a question is reminded this often. */
export const MAX_NUDGES = 2;
/** How long an abort is given to be answered before the process is closed (`client.close` then goes from stdin to SIGTERM to SIGKILL). */
export const ABORT_GRACE_MS = 15_000;
/** How often the time spent is written down, so a runner killed under a run loses no more than this. */
const COUNT_EVERY_MS = 10_000;

export const CONTINUE_PROMPT = "Your process was restarted. Look at what is already done in the checkout and go on with the card; do not start over.";
export const NUDGE_PROMPT = "You ended your turn without handing off or asking the owner. Finish the work and call handoff_ready, or call ask_owner if you cannot.";

function readState(file, session) {
  try {
    const state = JSON.parse(readFileSync(file, "utf8"));
    if (state.session === session) return state;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { session, briefed: false, reopens: 0, spentMs: 0 };
}

function writeState(file, state) {
  writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/**
 * @param {object} args
 * @param {() => Promise<{ client: import("./rpc.mjs").OmpRpcClient, session: { resumed: boolean }, stale?: Promise<void> }>} args.start - omp on the claim's session,
 *   with the host tools of `tools` set. `stale`, when it resolves, says what the process was started with is running out: it is ended and another
 *   started on the session, which does not count as a restart of a broken one.
 * @param {{ session: string, answer?: { question: string, answer: string }, followUp?: { round: number, text: string } }} args.claim - `followUp` is
 *   what brought the card back after its handoff: a round the session has not been told of starts with it.
 * @param {string} args.brief - the card's work, given once to a session.
 * @param {{ outcome: { asked: boolean, handedOff: boolean } }} args.tools - `hostTools`.
 * @param {string} args.stateFile
 * @param {() => Promise<void> | void} [args.heard] - the session has the owner's answer.
 * @param {number} [args.wallClockMs] - of the session's process running, restarts included; the hours a question waits are not counted.
 * @param {AbortSignal} [args.signal] - the claim is lost or the runner is stopping.
 * @returns {Promise<{ status: "handed-off" | "asked" | "stopped" | "failed", reason?: string }>} `failed` reasons: `session-lost`, `crash`,
 *   `time-limit`, `cost-cap`, `no-handoff`, or what omp said of the turn.
 */
export async function runCard({ start, claim, brief, tools, stateFile, heard = () => {}, wallClockMs, signal, now = Date.now, abortGraceMs = ABORT_GRACE_MS, closeGraceMs }) {
  const state = readState(stateFile, claim.session);
  const round = claim.followUp?.round ?? 0;
  // The limits of time and of restarts are each round's own.
  if (round > (state.round ?? 0)) Object.assign(state, { spentMs: 0, reopens: 0 });
  writeState(stateFile, state);
  const { outcome } = tools;
  if (wallClockMs !== undefined && state.spentMs >= wallClockMs) return { status: "failed", reason: "time-limit" };

  const began = now();
  const before = state.spentMs;
  const count = () => {
    state.spentMs = before + (now() - began);
    writeState(stateFile, state);
  };
  const counting = setInterval(count, COUNT_EVERY_MS);
  counting.unref();
  let limit;
  const stopped = new Promise((resolve) => {
    signal?.addEventListener("abort", () => resolve({ status: "stopped" }), { once: true });
    if (signal?.aborted) resolve({ status: "stopped" });
    if (wallClockMs !== undefined) {
      limit = setTimeout(() => resolve({ status: "failed", reason: "time-limit" }), wallClockMs - before);
      limit.unref();
    }
  });
  /** The claim ends at the handoff: whatever stops the run after it, the card was handed off. */
  const ending = (other) => (outcome.handedOff ? { status: "handed-off" } : other);

  const RENEW = { renew: true };
  /** The owner's answer is in the session: a later process is not told it again. */
  let heardNow = false;

  /** One life of the process: null when it died and the session is worth another. */
  async function life() {
    const { client, session, stale } = await start();
    const renewal = stale?.then(() => RENEW);
    const stop = async () => {
      await Promise.race([client.abort().catch(() => {}), after(abortGraceMs)]);
    };
    try {
      // A session that had the brief and is gone is not given it again: it would do the work twice.
      if (!session.resumed && state.briefed) return { status: "failed", reason: "session-lost" };
      // Once handed off the run's token is dead: the turn is ended as soon as omp has the tool's answer.
      client.on("sent", (message) => {
        if (message.type === "host_tool_result" && outcome.handedOff) queueMicrotask(() => client.abort().catch(() => {}));
      });
      const resumed = session.resumed && state.briefed;
      // A new session has what happened in its brief; one that goes on is told it.
      let message = !resumed ? brief : round > (state.round ?? 0) ? claim.followUp.text : CONTINUE_PROMPT;
      if (claim.answer && !heardNow) message = resumed ? answerPrompt(claim.answer) : `${brief}\n\n${answerPrompt(claim.answer)}`;
      for (let nudges = 0; ; ) {
        const given = () => {
          if (!state.briefed || round > (state.round ?? 0)) {
            state.briefed = true;
            state.round = round;
            writeState(stateFile, state);
          }
        };
        client.once("frame", given);
        const settled = new Promise((resolve) => client.on("frame", (frame) => frame.type === "session_settled" && resolve()));
        const turn = client.prompt(message).then(async (result) => {
          if (!result.exited && !result.sessionSettled) await Promise.race([settled, new Promise((resolve) => client.once("exit", resolve))]);
          return result;
        });
        const result = await Promise.race([turn, stopped, ...(renewal ? [renewal] : [])]);
        if (result === RENEW) {
          await stop();
          return outcome.handedOff ? { status: "handed-off" } : outcome.asked ? { status: "asked" } : RENEW;
        }
        // Limit or lost claim: the turn is aborted and the process closed, whatever it answers.
        if (!("sessionSettled" in result) && !("exited" in result)) {
          await stop();
          return ending(result);
        }
        client.off("frame", given);
        if (outcome.handedOff) return { status: "handed-off" };
        if (result.exited) return null;
        if (claim.answer && !heardNow) {
          heardNow = true;
          await heard();
        }
        if (outcome.asked) return { status: "asked" };
        if (result.status !== "completed") return { status: "failed", reason: result.error?.code === "cost_cap" ? "cost-cap" : (result.error?.message ?? result.status) };
        if (nudges++ === MAX_NUDGES) return { status: "failed", reason: "no-handoff" };
        message = NUDGE_PROMPT;
      }
    } finally {
      await client.close(closeGraceMs);
    }
  }

  /** omp gone under a command (its start included) is the same as omp gone under a turn. */
  const lived = () =>
    life().catch((error) => {
      if (error.exited) return null;
      throw error;
    });

  try {
    for (;;) {
      const ended = await lived();
      if (ended === RENEW) continue;
      if (ended) return ended;
      if (outcome.handedOff) return { status: "handed-off" };
      if (state.reopens >= MAX_REOPENS) return { status: "failed", reason: "crash" };
      state.reopens += 1;
      writeState(stateFile, state);
    }
  } finally {
    clearInterval(counting);
    clearTimeout(limit);
    count();
  }
}
