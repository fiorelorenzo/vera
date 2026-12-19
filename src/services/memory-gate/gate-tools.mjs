// The tool the memory gate adds to every memory mount, answered by the gate itself and never forwarded to Hindsight (it has no such tools):
//
//   - `answer_memory_conflict`: the person's answer to a conflict a recall marked (`conflict-marks.mjs`). It calls `answerConflict` (`conflicts.mjs`), the one the Memory page's
//     questions call, so the answer closes the conflict for every voice and every machine of the person: the record is per archive, and the next recall of any of them no
//     longer marks it;
//
// The gate lists it after Hindsight's own tools (`tools/list` of a mount) and handles its `tools/call`. It acts on the bank in the URL, which no argument can change (the
// single-bank rule: no tool takes a `bank_id`), and a group archive's mount asks for approval first like every tool its tenant file does not list in `readTools`.
import { answerConflict } from "./conflicts.mjs";

const TEXT_LIMITS = Object.freeze({ maxTextChars: 2000 });
const ANSWER_KINDS = Object.freeze(["keep_a", "keep_b", "both", "own", "later"]);

export const GATE_TOOLS = Object.freeze([
  Object.freeze({
    name: "answer_memory_conflict",
    description:
      "Record the person's answer to a memory conflict a recall marked (open_conflicts). Only after the person answered the question; never answer for them. "
      + "It closes the conflict for every voice and machine: the memory that lost is invalidated (restorable), the one that holds is confirmed.",
    inputSchema: {
      type: "object",
      properties: {
        conflict_id: { type: "string", description: "The id of the conflict, from open_conflicts." },
        answer: { type: "string", enum: ANSWER_KINDS, description: "keep_a: the first memory holds. keep_b: the second. both: both hold. own: neither as written, text says what holds. later: not now." },
        text: { type: "string", description: "With own: the memory in the person's words, one self-contained fact with its date.", maxLength: TEXT_LIMITS.maxTextChars },
        apply_rewrite: { type: "boolean", description: "With both, only when the conflict carries proposed_rewrite and the person said yes to it: stores the rewrite and invalidates both." },
      },
      required: ["conflict_id", "answer"],
      additionalProperties: false,
    },
    annotations: { title: "Answer a memory conflict", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }),
]);

export const GATE_TOOL_NAMES = new Set(GATE_TOOLS.map((tool) => tool.name));

const fail = (message) => ({ isError: true, text: message });
const ok = (body) => ({ isError: false, text: JSON.stringify({ status: "ok", ...body }) });

async function answer({ args, bank, store, call, by, now }) {
  const kind = args.answer;
  if (typeof args.conflict_id !== "string" || !args.conflict_id) return fail("answer_memory_conflict: conflict_id is required");
  if (!ANSWER_KINDS.includes(kind)) return fail(`answer_memory_conflict: answer is one of ${ANSWER_KINDS.join(", ")}`);
  if (kind === "own" && !(typeof args.text === "string" && args.text.trim())) return fail("answer_memory_conflict: an answer of your own needs its text");
  if (typeof args.text === "string" && args.text.length > TEXT_LIMITS.maxTextChars) return fail(`answer_memory_conflict: the text is at most ${TEXT_LIMITS.maxTextChars} characters`);
  if (args.text !== undefined && kind !== "own") return fail("answer_memory_conflict: text goes only with the answer own");
  if (args.apply_rewrite !== undefined && (kind !== "both" || typeof args.apply_rewrite !== "boolean")) return fail("answer_memory_conflict: apply_rewrite is a boolean and goes only with the answer both");
  try {
    await answerConflict({ store, call, bank, id: args.conflict_id, answer: { kind, text: args.text, applyRewrite: args.apply_rewrite === true }, by, now });
  } catch (err) {
    return fail(`answer_memory_conflict: ${err.message}`);
  }
  const record = store.read(bank).records[args.conflict_id];
  if (kind === "later") return ok({ conflict_id: args.conflict_id, answer: kind, closed: false, note: "Nothing changed. Do not act on either memory until the person answers." });
  return ok({ conflict_id: args.conflict_id, answer: record.answer?.kind ?? kind, closed: true, invalidated: record.answer?.invalidated ?? null });
}

/**
 * Runs one of the gate's tools.
 *
 * @param {{ name: string, args: object, bank: string, store: object, call: Function, by?: string|null, now?: () => number }} run
 * @returns {Promise<{ isError: boolean, text: string }>}
 */
export function runGateTool({ name, args, by = null, now = Date.now, ...rest }) {
  const given = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  if (name === "answer_memory_conflict") return answer({ args: given, by, now, ...rest });
  return Promise.resolve(fail(`${name} is not a tool of the memory gate`));
}
