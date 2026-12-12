import { test } from "node:test";
import assert from "node:assert/strict";
import { readSkillMd, renderLibrarySkillMd, renderSkillMd } from "./skill-format.mjs";

const base = {
  name: "checking-ci-before-merge",
  description: "Use when a change is about to be merged and the CI status has not been read this turn.",
  body: "Read the `ci` check on the PR before saying it is green.",
};

test("a library skill renders the same bytes twice and reads back its audience", () => {
  const skill = { ...base, audience: { voices: ["chat"], agents: true, machines: ["devbox"] }, origin: "agent", source: "moved from the corpus" };
  const text = renderLibrarySkillMd(skill);
  assert.equal(renderLibrarySkillMd(skill), text);
  const read = readSkillMd(text);
  assert.equal(read.name, base.name);
  assert.equal(read.body, base.body);
  assert.deepEqual(read.audience, { voices: ["chat"], agents: true, machines: ["devbox"] });
  assert.equal(read.origin, "agent");
  assert.equal(read.source, "moved from the corpus");
  assert.deepEqual(read.voices, ["chat"]);
});

test("a library skill with no machines leaves the key out of the file", () => {
  const text = renderLibrarySkillMd({ ...base, audience: { voices: [], agents: true, machines: null }, origin: "authored" });
  assert.doesNotMatch(text, /machines/);
  assert.doesNotMatch(text, /source/);
  assert.deepEqual(readSkillMd(text).audience, { voices: [], agents: true, machines: null });
});

test("a learned skill file still reads as before, for voices and not for coding agents", () => {
  const read = readSkillMd(renderSkillMd({ ...base, voices: ["chat", "acme"] }));
  assert.deepEqual(read.voices, ["chat", "acme"]);
  assert.deepEqual(read.audience, { voices: ["chat", "acme"], agents: false, machines: null });
  assert.equal(read.origin, null);
});
