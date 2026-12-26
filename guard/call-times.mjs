// Where the time of each `tools/call` went, for the shim (`mcp-shim.mjs`). A call is always in exactly one phase, so the
// phases of a record add up to its total. A record holds a tool's name, how it ended and milliseconds: nothing a call
// carried. The escalation service keeps them (`src/services/escalation/browser-times.mjs`, which also prints them).

/**
 * `wait`: before the guard acts on the call (the profile being started, the handoff check, the tab checks), and the pause
 * before a retry. `gate`: the look at the element, the pre-filter and the service's answer. `queue`: behind other calls in
 * the browser server, which runs one at a time. `browser`: the browser server's own time, the page settling after an action included (it cannot be told apart
 * from outside). `labels`: the snapshot labels sent to the service. `after`: what else is done on the answer before it
 * leaves (tabs told to the broker, password checks). `challenge`: the bot challenge check. `picture`: the picture for the
 * panel. `own`: a tool the shim answers itself.
 */
export const CALL_PHASES = ["wait", "gate", "queue", "browser", "labels", "after", "challenge", "picture", "own"];
export const CALL_RESULTS = ["ok", "failed", "refused"];
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** A tool's name as a record holds it: the model writes the name it calls, so anything that is not shaped like one is `other`. */
export const toolName = (name) => (typeof name === "string" && TOOL_NAME.test(name) ? name : "other");

/**
 * @param {(record: { tool: string, result: string, ms: number, phases: Record<string, number> }) => void} report - called once per call, after its answer is written
 */
export function createCallTimes(report, now = () => performance.now()) {
  const calls = new Map();
  // When the browser server last answered, and for which client call: one sent before that was waiting behind it until then.
  let answeredAt = 0;
  let answeredFor;
  const spend = (call, at) => {
    call.phases[call.phase] = (call.phases[call.phase] ?? 0) + at - call.mark;
    call.mark = at;
  };
  const enter = (id, phase) => {
    const call = calls.get(id);
    if (!call) return;
    spend(call, now());
    call.phase = phase;
  };
  return {
    start(id, tool) {
      const at = now();
      calls.set(id, { tool: toolName(tool), start: at, mark: at, phase: "wait", phases: {}, refused: false });
    },
    now,
    enter,
    /** The guard said no: the answer that follows is a refusal, not a failure. */
    refused(id) {
      const call = calls.get(id);
      if (call) call.refused = true;
    },
    /**
     * The browser server answered. `id` is the client's call, where one is known: the answer is its own, or (with `sent`, when
     * it was asked) that of a call the shim made for it. What was waited behind another call's is `queue`, out of the phase
     * that was waiting.
     */
    browserAnswered(id, sent) {
      const at = now();
      const call = calls.get(id);
      if (call && sent === undefined && call.phase !== "browser") return; // the same answer, looked at again
      if (call && answeredFor !== id) {
        const queued = answeredAt - Math.max(call.mark, sent ?? 0);
        if (queued > 0) {
          call.phases.queue = (call.phases.queue ?? 0) + queued;
          call.mark += queued;
        }
      }
      if (call && sent === undefined) enter(id, "after");
      answeredAt = at;
      answeredFor = id;
    },
    /** The call's answer is written (or the client gave it up). */
    done(id, failed) {
      const call = calls.get(id);
      if (!call) return;
      calls.delete(id);
      spend(call, now());
      report({
        tool: call.tool,
        result: call.refused ? "refused" : failed ? "failed" : "ok",
        ms: Math.round(call.mark - call.start),
        phases: Object.fromEntries(Object.entries(call.phases).map(([phase, ms]) => [phase, Math.round(ms)])),
      });
    },
  };
}
