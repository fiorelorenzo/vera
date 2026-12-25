// What a notification says: a title that names what it is about and a text with one fact, both short enough for a lock screen.
// Every notification built here passes through `notification`, which holds the two limits; the words are the phrasebook's
// (`render/chat-strings.mjs`).
import { chatStrings, clipReadable } from "../../render/chat-strings.mjs";

export const TITLE_MAX = 40;
export const TEXT_MAX = 90;

/** `value` on one line of at most `max` characters, cut at a word with an ellipsis. */
export function clipLine(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${clipReadable(text, max - 1).replace(/[\s,;:.]+$/, "")}…`;
}

/** The two words of a push: `from` is the title the service worker shows, `text` its line. */
export const notification = (title, text) => ({ from: clipLine(title, TITLE_MAX), text: clipLine(text, TEXT_MAX) });

/**
 * A chat's reply ended while the person was not looking: the chat's title and the first line of the answer, or that it stopped on an error.
 * A temporary chat puts neither its title nor its words on a lock screen.
 * @param {string} locale
 * @param {{ title?: string|null, line?: string|null, failed?: boolean, temporary?: boolean }} reply `line` is `firstLineOf` of the answer, null when it has none
 */
export function replyNotification(locale, { title, line, failed = false, temporary = false }) {
  const s = chatStrings(locale).reply;
  const subject = temporary ? s.temporary : String(title ?? "").trim() || s.untitled;
  return notification(subject, failed ? s.interrupted : ((!temporary && line) || s.ready));
}
