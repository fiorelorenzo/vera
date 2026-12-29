import { test } from "node:test";
import assert from "node:assert/strict";
import { firstLineOf, presentsCard, saysSomething, RESULT_LINE_MAX } from "./result-line.mjs";
import { emptyState, planNotifications } from "./notify.mjs";
import { chatStrings } from "../../render/chat-strings.mjs";
import { notificationsIn } from "../notify/notifications.mjs";

const parts = (...texts) => ({
  content: texts.map((text) => ({ type: "text", text })),
});

test("the first line that says something, without the markdown around it", () => {
  assert.equal(
    firstLineOf(
      parts(
        "\n\n## **Three** relevant stories on [digital health](https://x.example)\n\nmore",
      ),
    ),
    "Three relevant stories on digital health",
  );
  assert.equal(firstLineOf(parts("- first point\n- second")), "first point");
});

test("the model's own thinking is never the line", () => {
  assert.equal(
    firstLineOf({
      content: [
        { type: "think", think: "secret reasoning" },
        { type: "text", text: "The answer." },
      ],
    }),
    "The answer.",
  );
  assert.equal(
    firstLineOf({ content: [{ type: "think", think: "only thinking" }] }),
    null,
  );
});

const text = (value) => ({ type: "text", text: value });
const call = (name) => ({ type: "tool_call", tool_call: { name, args: "{}" } });

/** What the phone shows of one successful run whose answer is `content`; null when nothing is sent. */
function noteOf(...content) {
  const line = firstLineOf({ content }) ?? (presentsCard({ content }) ? "" : saysSomething({ content }) ? false : null);
  const [message] = planNotifications({
    runs: [{ _id: "r1", scheduleId: "s1", status: "success", conversationId: "c1", updatedAt: new Date() }],
    disabled: [],
    names: { s1: "Evening check" },
    state: emptyState(),
    resultLines: { c1: line },
    strings: chatStrings("it").routine,
  }).messages;
  return message.pushOnly ? message.notification.text : null;
}

test("the answer is read after its last step: the sentence before the first one is neither the marker's place nor the line sent", () => {
  const opening = [text("Controllo subito."), call("search_mcp_mail"), text("Guardo anche il calendario."), call("get_events_mcp_gws")];
  assert.equal(noteOf(...opening, text("Niente da segnalare.")), null);
  assert.match(noteOf(...opening, text("Domani alle 9 c'è una riunione.\nAltro.")), /Domani alle 9 c'è una riunione\./);
  assert.doesNotMatch(noteOf(...opening, text("Domani alle 9 c'è una riunione.")), /Controllo/);
});

test("an answer with no steps is read whole; a run that wrote only before its last step is still said done, one that wrote nothing is not", () => {
  assert.equal(noteOf(text("Niente da segnalare")), null);
  assert.equal(noteOf(text("Niente da segnalare"), call("search_mcp_mail")), notificationsIn("en").scheduleResult({ name: "Evening check", unread: true }).text);
  assert.equal(noteOf(call("search_mcp_mail")), null);
});

test("a presented card is part of the answer: the text before it is the line, a card with none only says the run is done", () => {
  const steps = [text("Controllo."), call("search_mcp_mail")];
  assert.match(noteOf(...steps, text("Due cose da vedere:"), call("present")), /Due cose da vedere/);
  assert.equal(noteOf(...steps, call("present")), notificationsIn("en").scheduleResult({ name: "Evening check", line: "" }).text);
});

test("a long line is cut at a word with an ellipsis, inside the limit", () => {
  const line = firstLineOf(parts(`${"word ".repeat(80)}`));
  assert.ok(line.length <= RESULT_LINE_MAX);
  assert.ok(line.endsWith("…"));
  assert.ok(!/\s…$/.test(line));
});

test("a message with no text, or only rules and blank lines, has no line", () => {
  assert.equal(firstLineOf(parts("\n---\n\n***\n")), null);
  assert.equal(firstLineOf({ content: [] }), null);
  assert.equal(
    firstLineOf({ text: "Plain text message" }),
    "Plain text message",
  );
});
