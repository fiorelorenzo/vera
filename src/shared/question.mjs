// One record for every question (LOR-1550): a form schema, the MCP elicitation subset (a flat object of string, number,
// integer or boolean properties, `enum`, arrays of an enum for several choices, `required`), and the answer
// `{ action: "accept" | "decline" | "cancel", content? }`. Every answer route checks here, so the chat, the phone and a
// later channel accept the same things.
//
// The record is the gate store's. A gate written without a schema (a worker's, or one from before this) has the schema of
// its options; an answer written as a plain string is an accepted one, and the string stays in `resolution` for the workers
// that read it.

export const ACTIONS = Object.freeze(["accept", "decline", "cancel"]);
/** A line of text in answer to a question that offered no options. */
export const MAX_ANSWER_TEXT = 2000;
const EXPIRED = "expired";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The schema a gate asks with: its own, or one string property `answer`, one of its options when it offered any. */
export function schemaOfGate(gate) {
  if (isObject(gate?.form?.requestedSchema)) return gate.form.requestedSchema;
  const options = gate?.options ?? [];
  const answer = options.length > 0 ? { type: "string", enum: [...options] } : { type: "string", minLength: 1, maxLength: MAX_ANSWER_TEXT };
  return { type: "object", properties: { answer }, required: ["answer"] };
}

/** The values a choice accepts, from `enum` or from titled `oneOf`/`anyOf` constants; null when any value of the type does. */
function choicesOf(schema) {
  if (Array.isArray(schema.enum)) return schema.enum;
  const titled = schema.oneOf ?? schema.anyOf;
  return Array.isArray(titled) ? titled.map((each) => each?.const) : null;
}

function checkValue(schema, value) {
  if (schema.type === "array") {
    const choices = choicesOf(schema.items ?? {});
    if (!Array.isArray(value) || choices === null || value.some((item) => !choices.includes(item))) return "is some of its choices";
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? choices.length)) return "has too few or too many choices";
    return null;
  }
  if (schema.type === "boolean") return typeof value === "boolean" ? null : "is yes or no";
  if (schema.type === "number" || schema.type === "integer") {
    const whole = schema.type !== "integer" || Number.isInteger(value);
    if (typeof value !== "number" || !Number.isFinite(value) || !whole) return `is ${schema.type === "integer" ? "a whole number" : "a number"}`;
    return value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity) ? "is out of range" : null;
  }
  if (schema.type !== "string" || typeof value !== "string") return "is some text";
  const choices = choicesOf(schema);
  if (choices !== null) return choices.includes(value) ? null : "is one of its options";
  const max = schema.maxLength ?? MAX_ANSWER_TEXT;
  return value.length < (schema.minLength ?? 0) || value.length > max ? `is some text of at most ${max} characters` : null;
}

/** Why `content` does not answer `schema`, in words; null when it does. */
export function checkContent(schema, content) {
  if (!isObject(content)) return "an answer has its content";
  const properties = schema?.properties ?? {};
  for (const name of schema?.required ?? []) {
    if (!Object.hasOwn(content, name)) return `the answer lacks "${name}"`;
  }
  for (const [name, value] of Object.entries(content)) {
    if (!Object.hasOwn(properties, name)) return `the question asks no "${name}"`;
    const why = checkValue(properties[name], value);
    if (why !== null) return `"${name}" ${why}`;
  }
  return null;
}

/** The plain string a reader of `resolution` gets for an answer. */
export function resolutionOf({ action, content }) {
  if (action !== "accept") return action === "decline" ? "declined" : "cancelled";
  const values = Object.values(content ?? {});
  return values.length === 1 && typeof values[0] === "string" ? values[0] : JSON.stringify(content);
}

/** The envelope of a gate's answer, whoever wrote it; null while the gate is open. */
export function answerOf(gate) {
  if (gate?.status !== "resolved") return null;
  if (gate.answer) return gate.answer;
  const resolution = String(gate.resolution ?? "");
  return gate.closed || resolution.startsWith(EXPIRED) ? { action: "cancel" } : { action: "accept", content: { answer: resolution } };
}
