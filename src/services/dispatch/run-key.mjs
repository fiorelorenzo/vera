// LOR-813: the key one run is given to ask its own channel for a GitHub token (`GET /worker/<id>/github-token`).
//
// It is an HMAC-SHA256 of the run, under a key derived from the dispatch bearer, and not the bearer itself, for three reasons:
//   - The bearer opens every route of the service (any run's channel, `/mcp` with a signed identity). What an agent holds in its environment to push with must open one route of one run:
//     a prompt-injected agent that prints its environment gives away a key that is useless for anything but its own run's token, and the route refuses it once the run has ended.
//   - It is derived, never stored: nothing is written next to the run record, so a record that is copied, logged or listed carries no key. The service and the materializer compute the same
//     value from the bearer file they both read.
//   - It names the run by identifier AND run id (`runId` is new for each run, a re-dispatched issue has the same identifier), so the key of an earlier run of the same issue does not open the new one.
// The route compares it in constant time; the route also refuses a run that is no longer live, which is what makes the key useless after the run ends.
import { createHmac, timingSafeEqual } from "node:crypto";

const DERIVATION = "assistant/dispatch/run-key/v1";

/** @param {string} bearer the dispatch bearer @param {{ identifier: string, runId: string }} run */
export function runKeyFor(bearer, { identifier, runId }) {
  const derived = createHmac("sha256", bearer).update(DERIVATION).digest();
  return createHmac("sha256", derived).update(`${identifier}\n${runId}`).digest("hex");
}

/** Whether `presented` is the key of `run`, in constant time (a different length is a mismatch, decided without comparing bytes). */
export function runKeyMatches(bearer, run, presented) {
  if (typeof presented !== "string" || typeof run?.identifier !== "string" || typeof run?.runId !== "string") return false;
  const wanted = Buffer.from(runKeyFor(bearer, run));
  const given = Buffer.from(presented);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

// LOR-1170: the key a run's EGRESS PROXY (the sidecar the supervisor starts beside the agent's container) asks the run's channel with. It names the same run, under a derivation of its own, so the agent's own key
// does not open what the proxy's does: the broker lends an injected key only to the proxy, and the proxy's key is in the sidecar's environment and in the supervisor's, never the agent's.
const EGRESS_DERIVATION = "assistant/dispatch/run-key/egress/v1";

/** @param {string} bearer the dispatch bearer @param {{ identifier: string, runId: string }} run */
export function egressKeyFor(bearer, { identifier, runId }) {
  const derived = createHmac("sha256", bearer).update(EGRESS_DERIVATION).digest();
  return createHmac("sha256", derived).update(`${identifier}\n${runId}`).digest("hex");
}

/** Whether `presented` is the egress key of `run`, in constant time. */
export function egressKeyMatches(bearer, run, presented) {
  if (typeof presented !== "string" || typeof run?.identifier !== "string" || typeof run?.runId !== "string") return false;
  const wanted = Buffer.from(egressKeyFor(bearer, run));
  const given = Buffer.from(presented);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
