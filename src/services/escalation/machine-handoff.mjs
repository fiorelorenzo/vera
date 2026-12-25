// A connected machine's coding agent asks for a screen handoff.
//
// The head's machine relay (`apps/librechat/.../machinesRemote.js`) calls dispatch's `/handoff/<profile>` surface as the machine's person and
// names the machine in `x-vera-machine`, which it sets only after the machine's key was checked. The handoff is then the same one
// `request_handoff` opens (the gate is the person's, with their user id, and is pushed to their phone like any other), with two differences:
//
//   - it is recorded as requested by `machine:<id>`, not by Vera. The chat's `end_handoff` cannot close it, and the machine's own
//     `end_handoff` closes only the handoffs that machine opened;
//   - it has no conversation (the push opens a new chat) and takes its window from the caller, `timeoutMin`, because the agent on the other end waits for it.
//
// Whoever answers it resumes the waiting agent by itself, so the chat line says "Resuming" (`handoffClosed`, assistantWaits false), not "Write here".
import { isMachineId } from "../../tenant/library-layout.mjs";

/** The shortest and longest window a machine may ask for, in minutes. The longest is the unit that serves the screen's own limit (an hour). */
export const MIN_TIMEOUT_MIN = 1;
export const MAX_TIMEOUT_MIN = 60;

/** The requester a machine's handoffs are recorded under, or null for anything that is not a machine id. */
export const machineRequester = (machine) => (isMachineId(machine) ? `machine:${machine}` : null);

/**
 * @param {string} name `request_handoff` or `end_handoff`
 * @param {{ reason?: unknown, steps?: unknown, page?: unknown, timeoutMin?: unknown }} args
 * @param {{ profile: string, machine: string, caller: { userId?: string|null }, refusal: (caller: object, profile: string) => string|null, requestHandoff: (args: object) => Promise<{ granted: boolean, reason?: string, deadline?: string, outcome?: Promise<unknown>, id?: string }>, endHandoff: (args: object) => Promise<object>, log?: (line: string) => void }} deps
 * @returns {Promise<{ isError: boolean, text: string }>}
 */
export async function machineHandoff(name, args, { profile, machine, caller, refusal, requestHandoff, endHandoff, log = () => {} }) {
  const requester = machineRequester(machine);
  if (!requester) return { isError: true, text: "x-vera-machine is not a machine id" };
  const refused = refusal(caller, profile);
  if (name === "end_handoff") {
    if (refused) return { isError: false, text: JSON.stringify({ closed: false, reason: refused }) };
    return { isError: false, text: JSON.stringify(await endHandoff({ profile, requester, caller })) };
  }
  if (name !== "request_handoff") return { isError: true, text: `unknown tool: ${name}` };
  if (!args?.reason) return { isError: true, text: "reason is required: one line naming what this is for and what the person is expected to do" };
  if (refused) return { isError: false, text: JSON.stringify({ granted: false, reason: refused }) };
  const minutes = args?.timeoutMin === undefined ? null : Number(args.timeoutMin);
  if (minutes !== null && !(Number.isFinite(minutes) && minutes >= MIN_TIMEOUT_MIN && minutes <= MAX_TIMEOUT_MIN)) {
    return { isError: true, text: `timeoutMin is a number of minutes from ${MIN_TIMEOUT_MIN} to ${MAX_TIMEOUT_MIN}` };
  }
  const result = await requestHandoff({
    profile,
    reason: args.reason,
    ...(args.steps === undefined ? {} : { steps: args.steps }),
    requestedBy: requester,
    conversationId: null,
    page: args.page,
    userId: caller.userId,
    ...(minutes === null ? {} : { timeoutMs: Math.round(minutes * 60_000) }),
  });
  if (!result.granted) return { isError: false, text: JSON.stringify({ granted: false, reason: result.reason }) };
  // Not awaited: the outcome runs for the length of the window, and the agent learns it by asking the relay (the escalation service's `/head/screen/status`).
  Promise.resolve(result.outcome).catch((e) => log(`handoff ${result.id} outcome failed: ${e.message}`));
  return { isError: false, text: JSON.stringify({ granted: true, deadline: result.deadline }) };
}
