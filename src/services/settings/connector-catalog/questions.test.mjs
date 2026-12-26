import assert from "node:assert/strict";
import { test } from "node:test";

import { QUESTIONS, QUESTIONS_MAX, scopeQuestions } from "./questions.mjs";

const mounts = (count) => Array.from({ length: count }, (_, index) => ({ name: `google-${index}`, connector: "google-workspace" }));

test("thirty mounts of a connector are all worded, and no number of them passes what the head takes", () => {
  const thirty = scopeQuestions(QUESTIONS, mounts(30)).templates;
  assert.ok(thirty.length <= QUESTIONS_MAX);
  assert.ok(thirty.some((entry) => entry.server === "google-29"));
  const huge = scopeQuestions(QUESTIONS, mounts(500)).templates;
  assert.ok(huge.length <= QUESTIONS_MAX);
  assert.ok(huge.some((entry) => entry.server === "google-0"));
  assert.ok(huge.some((entry) => entry.server === "browser*"));
});
