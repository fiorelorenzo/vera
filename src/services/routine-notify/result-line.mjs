// The first line of what a scheduled run answered, for the push that tells the person it finished.
// Pure: `store.mjs` reads the message, this says what its first line is.
//
// The answer is what the message says after its last step: a voice may write a sentence before its first tool call ("I'll check"), which is not the result.

/** What a notification carries of the answer: enough to tell what it is about, short enough for a lock screen. */
export const RESULT_LINE_MAX = 140;

/** The tool calls that draw a card for the person (`data-provider`'s `ARGS_CARD_TOOLS`): part of the answer, not a step on the way to it. */
const CARD_TOOLS = new Set(["present", "present_card"]);

const isStep = (part) => part?.type === "tool_call" && !CARD_TOOLS.has(part.tool_call?.name);

/** Whether the answer draws a card for the person after its last step: something to read, although it has no line of its own. */
export function presentsCard(message) {
  if (!Array.isArray(message?.content)) return false;
  return message.content.slice(message.content.findLastIndex(isStep) + 1).some((part) => part?.type === "tool_call" && CARD_TOOLS.has(part.tool_call?.name));
}

/** Whether the message says anything at all, a step's preamble included: text, or a card. */
export function saysSomething(message) {
  if (!Array.isArray(message?.content)) return Boolean(message?.text?.trim?.());
  return message.content.some((part) =>
    part?.type === "text" ? Boolean((typeof part.text === "string" ? part.text : part.text?.value)?.trim()) : part?.type === "tool_call" && CARD_TOOLS.has(part.tool_call?.name),
  );
}

/** The text parts after the last step, in the order they were written; a reasoning part is the model's own thinking and is never shown. */
function textOf(message) {
  if (Array.isArray(message?.content)) {
    return message.content
      .slice(message.content.findLastIndex(isStep) + 1)
      .filter((part) => part?.type === "text")
      .map((part) =>
        typeof part.text === "string" ? part.text : (part.text?.value ?? ""),
      )
      .join("\n");
  }
  return typeof message?.text === "string" ? message.text : "";
}

/** Markdown that would read as noise in a notification: heading marks, bullets, quotes, emphasis, code ticks and link syntax. */
function plain(line) {
  return line
    .replace(/^\s{0,3}(#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The first line of the answer that says something, cut at a word near `RESULT_LINE_MAX` with an ellipsis. A message with no text after its last
 * step, or only blank lines and rules, has none: the notification then says only that the run finished.
 * @returns {string|null}
 */
export function firstLineOf(message, max = RESULT_LINE_MAX) {
  for (const raw of textOf(message).split(/\r?\n/)) {
    // A code fence's own line (and its language) says nothing.
    if (/^\s*(```|~~~)/.test(raw)) continue;
    const line = plain(raw);
    if (line === "" || /^[-=_*\s]+$/.test(line)) continue;
    if (line.length <= max) return line;
    const cut = line.slice(0, max - 1);
    const at = cut.lastIndexOf(" ");
    return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.]+$/, "")}…`;
  }
  return null;
}
