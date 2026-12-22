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

export const CONTINUE_PROMPT = "Your process was restarted. Look at what is already done in the checkout and go on with the card; do not start over.";
export const NUDGE_PROMPT = "You ended your turn without handing off or asking the owner. Finish the work and call handoff_ready, or call ask_owner if you cannot.";

function readState(file, session) {
  try {
    const state = JSON.parse(readFileSync(file, "utf8"));
    if (state.session === session) return state;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { session, briefed: false, reopens: 0, startedAt: null };
}

function writeState(file, state) {
  writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/**
 * @param {object} args
 * @param {() => Promise<{ client: import("./rpc.mjs").OmpRpcClient, session: { resumed: boolean } }>} args.start - omp on the claim's session,
 *   with the host tools of `tools` set.
 * @param {{ session: string, answer?: { question: string, answer: string } }} args.claim
 * @param {string} args.brief - the card's work, given once to a session.
 * @param {{ outcome: { asked: boolean, handedOff: boolean } }} args.tools - `hostTools`.
 * @param {string} args.stateFile
 * @param {() => Promise<void> | void} [args.heard] - the session has the owner's answer.
 * @param {number} [args.wallClockMs] - for the whole of the session, restarts included.
 * @param {AbortSignal} [args.signal] - the claim is lost or the runner is stopping.
 * @returns {Promise<{ status: "handed-off" | "asked" | "stopped" | "failed", reason?: string }>} `failed` reasons: `session-lost`, `crash`,
 *   `time-limit`, `cost-cap`, `no-handoff`, or what omp said of the turn.
 */
export async function runCard({ start, claim, brief, tools, stateFile, heard = () => {}, wallClockMs, signal, now = Date.now, abortGraceMs = ABORT_GRACE_MS, closeGraceMs }) {
  const state = readState(stateFile, claim.session);
  state.startedAt ??= now();
  writeState(stateFile, state);
  const { outcome } = tools;

  const stopped = new Promise((resolve) => {
    signal?.addEventListener("abort", () => resolve({ status: "stopped" }), { once: true });
    if (signal?.aborted) resolve({ status: "stopped" });
    if (wallClockMs !== undefined) setTimeout(() => resolve({ status: "failed", reason: "time-limit" }), Math.max(0, state.startedAt + wallClockMs - now())).unref();
  });

  /** One life of the process: null when it died and the session is worth another. */
  async function life() {
    const { client, session } = await start();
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
      let message = resumed ? CONTINUE_PROMPT : brief;
      if (claim.answer) message = resumed ? answerPrompt(claim.answer) : `${brief}\n\n${answerPrompt(claim.answer)}`;
      for (let nudges = 0; ; ) {
        const given = () => {
          if (!state.briefed) {
            state.briefed = true;
            writeState(stateFile, state);
          }
        };
        client.once("frame", given);
        const settled = new Promise((resolve) => client.on("frame", (frame) => frame.type === "session_settled" && resolve()));
        const turn = client.prompt(message).then(async (result) => {
          if (!result.exited && !result.sessionSettled) await Promise.race([settled, new Promise((resolve) => client.once("exit", resolve))]);
          return result;
        });
        const result = await Promise.race([turn, stopped]);
        // Limit or lost claim: the turn is aborted and the process closed, whatever it answers.
        if (!("sessionSettled" in result) && !("exited" in result)) {
          await stop();
          return result;
        }
        client.off("frame", given);
        if (outcome.handedOff) return { status: "handed-off" };
        if (result.exited) return null;
        if (claim.answer) await heard();
        if (outcome.asked) return { status: "asked" };
        if (result.status !== "completed") return { status: "failed", reason: result.error?.code === "cost_cap" ? "cost-cap" : (result.error?.message ?? result.status) };
        if (nudges++ === MAX_NUDGES) return { status: "failed", reason: "no-handoff" };
        message = NUDGE_PROMPT;
      }
    } finally {
      await client.close(closeGraceMs);
    }
  }

  for (;;) {
    const ended = await life();
    if (ended) return ended;
    if (state.reopens >= MAX_REOPENS) return { status: "failed", reason: "crash" };
    state.reopens += 1;
    writeState(stateFile, state);
  }
}
