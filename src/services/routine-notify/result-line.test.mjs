import { test } from "node:test";
import assert from "node:assert/strict";
import { firstLineOf, RESULT_LINE_MAX } from "./result-line.mjs";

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
