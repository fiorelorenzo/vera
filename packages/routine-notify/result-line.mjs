// The first line of what a scheduled run answered, for the push that tells the person it finished (LOR-1081).
// Pure: `store.mjs` reads the message, this says what its first line is.

/** What a notification carries of the answer: enough to tell what it is about, short enough for a lock screen. */
export const RESULT_LINE_MAX = 140;

/** The text parts of a message in the order they were written; a reasoning part is the model's own thinking and is never shown. */
function textOf(message) {
  if (Array.isArray(message?.content)) {
    return message.content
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
 * The first line of the message that says something, cut at a word near `RESULT_LINE_MAX` with an ellipsis. A message with no text part, or only
 * blank lines and rules, has none: the notification then says only that the run finished.
 * @returns {string|null}
 */
export function firstLineOf(message, max = RESULT_LINE_MAX) {
  for (const raw of textOf(message).split(/\r?\n/)) {
    const line = plain(raw);
    if (line === "" || /^[-=_*\s]+$/.test(line)) continue;
    if (line.length <= max) return line;
    const cut = line.slice(0, max - 1);
    const at = cut.lastIndexOf(" ");
    return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.]+$/, "")}…`;
  }
  return null;
}
