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

// What a question is about, beside its plain text (docs/develop/servers/code.md, "What a question carries"). The gate store takes only a valid one, and
// the head is given only a valid one.

export const ABOUT_VERSION = 1;
export const ABOUT_KINDS = Object.freeze(["merge", "preview", "release", "revert", "workflows", "plan", "plan-question", "finding", "round", "choice"]);
const LINKS = new Set(["change", "card", "preview"]);
const CODE = /^[a-z][a-z-]{0,39}$/;

/** `value` as bounded plain text on one line, with no markup and no address, cut between words; undefined when nothing is left. */
export function plainText(value, max) {
  if (typeof value !== "string") return undefined;
  const text = value
    .slice(0, max * 4)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^<>]*>/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*|\bwww\.\S+|\b(?:javascript|data|mailto):\S+/gi, " ")
    .replace(/^\s{0,3}(?:#{1,6}|>)\s+/gm, "")
    .replace(/[`*<>|~]/g, "")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text || undefined;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const isText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
const isFactValue = (value) => isText(value, 500) || typeof value === "boolean" || Number.isFinite(value) || (Array.isArray(value) && value.length <= 20 && value.every((item) => isText(item, 500)));
const isList = (value, max, each) => Array.isArray(value) && value.length <= max && value.every((item) => isObject(item) && each(item));
const isAnswerText = (text) => isObject(text) && text.name === "text" && isText(text.label, 200) && typeof text.required === "boolean" && Number.isInteger(text.maxLength);

/** Whether `about` is one this version reads. */
export function isAbout(about) {
  return (
    isObject(about) &&
    about.v === ABOUT_VERSION &&
    ABOUT_KINDS.includes(about.kind) &&
    isText(about.title, 500) &&
    (about.summary === undefined || isText(about.summary, 500)) &&
    (about.card === undefined || isText(about.card, 200)) &&
    isList(about.facts, 20, (fact) => CODE.test(fact.type) && Object.values(fact).every(isFactValue)) &&
    isList(about.links, 5, (link) => LINKS.has(link.type) && isText(link.url, 2000) && link.url.startsWith("https://")) &&
    isList(about.answers, 12, (answer) => isText(answer.value, 200) && isText(answer.label, 200) && (answer.consequence === undefined || CODE.test(answer.consequence)) && (answer.text === undefined || isAnswerText(answer.text)))
  );
}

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

/** `text` in at most `max` characters, a cut said by an ellipsis so that nobody reads it as the end. */
export const cutMarked = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
