// What a plan and a question of the agent's own are as gates (LOR-1117). omp's `ask` tool puts one HTML `<form>` to its host and its plan mode puts a plan to approve; Vera answers both in the
// run's task panel, through the gate store (`kind: "plan"` and `kind: "ask"`), so a question outlives a restart of any service and the answer never passes through the chat voice's model.
//
// The gate carries what the panel draws (`form`: `{ title, plan }` for a plan, `{ html }` for an ask) and is resolved with a JSON text this module writes and reads, so the head's route, the escalation
// service and the supervisor agree on one shape:
//
//   plan   {"plan":"approve"}  |  {"plan":"refine","feedback":"<what to change>"}
//   ask    {"ask":"submit","data":{"<field name>": "<text>" | <number> | true | false | ["<value>", ...]}}  |  {"ask":"cancel"}
//
// Any other resolution (the store closed the gate: "expired: ...", the supervisor withdrew it) reads as a question nobody answered.
//
// Secret input stays out: a form that asks for a password, a key or a token is refused before it is shown (`formWantsSecret`); that is `request_secret`'s job (AGENTS.md), never this.

export const FEEDBACK_MAX = 4000;
/** A field's answer, and how many fields one form has: far over what a few questions need, small enough for a gate's resolution. */
export const ANSWER_MAX = 2000;
export const ANSWER_FIELDS_MAX = 40;
export const ANSWER_ITEMS_MAX = 40;

/** The resolution text of the person's answer to a plan: `{ action: "approve" }` or `{ action: "refine", feedback }`. Null when it is neither. */
export function planResolution(answer) {
  if (answer?.action === "approve") return JSON.stringify({ plan: "approve" });
  if (answer?.action === "refine") {
    const feedback = typeof answer.feedback === "string" ? answer.feedback.trim() : "";
    if (!feedback || feedback.length > FEEDBACK_MAX) return null;
    return JSON.stringify({ plan: "refine", feedback });
  }
  return null;
}

/** Reads a plan gate's resolution: `approve`, `refine` with the person's words, or `closed` (nobody answered it, or something else did). */
export function parsePlanResolution(text) {
  const parsed = parseJson(text);
  if (parsed?.plan === "approve") return { action: "approve" };
  if (parsed?.plan === "refine" && typeof parsed.feedback === "string" && parsed.feedback.trim()) return { action: "refine", feedback: parsed.feedback.trim() };
  return { action: "closed", reason: String(text ?? "").slice(0, 200) };
}

/** True for the values a form's data holds: text, a number, a yes or no (a card of a `booldeck`), or a list of text. */
const fieldValue = (v) => (typeof v === "string" && v.length <= ANSWER_MAX) || (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean" || (Array.isArray(v) && v.length <= ANSWER_ITEMS_MAX && v.every((x) => typeof x === "string" && x.length <= ANSWER_MAX));

/** Whether `data` is a form's submitted values: a plain object of at most `ANSWER_FIELDS_MAX` fields, each text, a number, a yes or no or a list of text. */
export function validAskData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const entries = Object.entries(data);
  return entries.length <= ANSWER_FIELDS_MAX && entries.every(([name, v]) => name.length > 0 && name.length <= 200 && fieldValue(v));
}

/** The form as it goes in a gate: nothing that cannot be shown there and would only make it big. The panel draws no pictures, so an inline picture's bytes (a `data:` address) and a drawing (`<svg>`) are dropped. */
export function formForGate(html) {
  return String(html ?? "").replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, "<svg></svg>").replace(/\bsrc\s*=\s*(?:"data:[^"]*"|'data:[^']*')/gi, 'src=""');
}

/** The resolution text of the person's answer to a form: `{ data }` to submit it, `{ cancel: true }` to dismiss it. Null for anything else. */
export function askResolution(answer) {
  if (answer?.cancel === true) return JSON.stringify({ ask: "cancel" });
  if (validAskData(answer?.data)) return JSON.stringify({ ask: "submit", data: answer.data });
  return null;
}

/** Reads an ask gate's resolution: `{ data }` once submitted, `{ cancelled: true }` otherwise (dismissed, or nobody answered). */
export function parseAskResolution(text) {
  const parsed = parseJson(text);
  if (parsed?.ask === "submit" && validAskData(parsed.data)) return { data: parsed.data };
  return { cancelled: true, reason: String(text ?? "").slice(0, 200) };
}

function parseJson(text) {
  try {
    const parsed = JSON.parse(String(text ?? ""));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** A form as plain text, for a notification and a transcript line: its words, one block a line, no markup. */
export function formText(html) {
  return String(html ?? "")
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/legend|\/label|\/pre|\/fieldset|\/card)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, name) => {
      if (name[0] === "#") {
        const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : " ";
      }
      return ENTITIES[name.toLowerCase()] ?? all;
    })
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

const SECRET_NAME = /(pass(word|wd|phrase|code)?\b|secret|token|api[-_ ]?key|private[-_ ]?key|credential|\botp\b|one[-_ ]?time|\bcvv\b|\bcvc\b|card[-_ ]?number|\bpin\b)/i;
const SECRET_AUTOCOMPLETE = /(current-password|new-password|one-time-code|cc-number|cc-csc)/i;

/**
 * Why a form must not be shown, or null: it asks for a password, a key, a token or a card number. Looks at the controls (`<input>`, `<textarea>`, `<select>`): the `type` of a password field, and the
 * `autocomplete` and the `name` or `id` of any of them (a label's wording is the agent's, and a question about a "token budget" is not a secret). A form a person types a secret into does not go through a task panel: the agent has `request_secret` for it.
 */
export function formWantsSecret(html) {
  for (const control of String(html ?? "").matchAll(/<(input|textarea|select)\b([^>]*)>/gi)) {
    const attrs = control[2];
    const get = (name) => attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"))?.slice(1).find((v) => v !== undefined) ?? "";
    if (/^password$/i.test(get("type"))) return "a password field";
    if (SECRET_AUTOCOMPLETE.test(get("autocomplete"))) return "a field the browser fills with a secret";
    const named = [get("name"), get("id")].find((v) => SECRET_NAME.test(v));
    if (named !== undefined) return `a field named "${named.slice(0, 40)}"`;
  }
  return null;
}
