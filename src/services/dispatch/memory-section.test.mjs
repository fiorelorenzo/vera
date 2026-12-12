// LOR-644, LOR-638: the worker's brief says when to recall and retain and whose archive it is; a run with no archive gets no memory section at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderMemorySection } from "./memory-section.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("the section says when to recall and retain, whose archive it is and where a fact for the group goes", () => {
  const text = renderMemorySection(true);
  assert.match(text, /Recall before you change anything/);
  assert.match(text, /Retain the lessons/);
  assert.match(text, /`lesson`/);
  assert.match(text, /never a\s+credential/);
  assert.match(text, /skill\s+`using-long-term-memory`/);
  assert.match(text, /archive of the person who gave you this assignment/);
  assert.match(text, /never written/);
  assert.doesNotMatch(text, /\{\{/);
});

test("a run with no archive gets no section", () => {
  assert.equal(renderMemorySection(false), "");
  assert.equal(renderMemorySection(undefined), "");
});

test("both briefs carry the section just before they end, and the skill it names exists in the shared tree", () => {
  for (const file of ["dispatch-issue-prompt.md", "dispatch-task-prompt.md"]) {
    const text = readFileSync(join(HERE, file), "utf8");
    assert.match(text, /\n\{\{MEMORY\}\}## Before you finish\n/, file);
  }
  assert.ok(readFileSync(join(HERE, "..", "..", "..", "skills", "shared", "using-long-term-memory", "SKILL.md"), "utf8").includes("name: using-long-term-memory"));
});
