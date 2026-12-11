// The note a run's end puts in the chat (`--internal-finish` in dispatch.mjs), built from what the run left: a heading, why it failed when it did, and the report, which for a research run
// is the answer the person asked for (LOR-1143). Pure, so what the person is shown is one tested thing.
//
// What the person is shown, on every surface, is the answer and not the question that asked for it. The chat message is the heading and then the report whole (a report longer than
// `REPORT_IN_CHAT_CHARS` is cut at a paragraph, says so, and says where the whole of it is: the agents panel). The heading carries the question as a marked excerpt, never cut bare
// mid-sentence ("... stabile di"). A push and a toast read the note's `preview`, which for research leads with the answer: a lock screen shows the first line of it, and the first line
// used to be the question.
import { clipReadable, excerpt, plainPreview } from "@assistant/core/chat-strings.mjs";

/** The longest question the heading of a research note carries before it is cut and marked. */
export const SUBJECT_CHARS = 100;

/** The most of a report the chat message carries whole. A report this long is an excerpt in the chat and complete in the agents panel (`run_output` reads it too). */
export const REPORT_IN_CHAT_CHARS = 8000;

/** Fenced code opened and not closed by a cut would swallow the line that follows it, so a cut inside one closes it. */
const closeFence = (text) => ((text.match(/^```/gm) ?? []).length % 2 === 1 ? `${text}\n\`\`\`` : text);

/** `report` as the chat message carries it: whole, or its start cut at a paragraph (at a word when there is none late enough) with `cut` set. */
export function reportInChat(report, limit = REPORT_IN_CHAT_CHARS) {
  if (report.length <= limit) return { text: report, cut: false };
  const paragraph = report.slice(0, limit).lastIndexOf("\n\n");
  return { text: closeFence(paragraph > limit / 2 ? report.slice(0, paragraph).trimEnd() : clipReadable(report, limit)), cut: true };
}

/**
 * @param {{ strings: ReturnType<typeof import("@assistant/core/chat-strings.mjs").chatStrings>, kind: string, identifier: string, exitCode: number, outcome: string, elapsed: string|null,
 *   subject: string, failure?: string, report?: string }} run - `subject` is a research's raw question (it is excerpted here) and an assignment's already clipped label.
 * @returns {{ text: string, preview?: string }} `preview` only for research; the sender reduces the text itself otherwise.
 */
export function finishNotice({ strings, kind, identifier, exitCode, outcome, elapsed, subject, failure = "", report = "" }) {
  const research = kind === "research";
  const shown = report ? reportInChat(report) : null;
  const heading = research ? strings.finishedResearch(exitCode, elapsed, excerpt(subject, SUBJECT_CHARS)) : strings.finished(identifier, outcome, elapsed, subject);
  const text = [
    heading,
    failure ? `\n${failure}` : "",
    shown ? `\n${shown.text}` : "",
    shown?.cut ? `\n${strings.reportExcerpt}` : "",
    shown ? "" : `\n${strings.noReport}`,
  ].filter(Boolean).join("\n");
  if (!research) return { text };
  return { text, preview: plainPreview([strings.finishedResearchLead(exitCode, elapsed), failure, shown?.text ?? strings.noReport].filter(Boolean).join("\n")) };
}
