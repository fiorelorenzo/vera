import { test } from "node:test";
import assert from "node:assert/strict";
import { RULE_FILES, isMachineId, isPersonKey, isSourceId, libraryRel, librarySkillsRel, machineNotesRel, proposalsRel, rulesRel, sourceRel, sourcesRel } from "./library-layout.mjs";

test("library paths refuse anything that is not a plain key", () => {
  assert.throws(() => libraryRel("../x"), /not a person key/);
  assert.throws(() => libraryRel("A1"), /not a person key/);
  assert.throws(() => libraryRel(""), /not a person key/);
  assert.throws(() => machineNotesRel("u1", "a/b"), /not a machine id/);
  assert.throws(() => machineNotesRel("u1", "-dev"), /not a machine id/);
  assert.throws(() => rulesRel("u1", "x.md"), /not a rule file/);
  assert.throws(() => rulesRel("u1", "../rules.md"), /not a rule file/);
  assert.throws(() => sourceRel("u1", "../x"), /not a source id/);
  assert.throws(() => sourceRel("u1", "Upper"), /not a source id/);
  assert.throws(() => sourcesRel("../x"), /not a person key/);
});

test("library paths sit under people/<key>", () => {
  assert.equal(libraryRel("65f0c1"), "people/65f0c1");
  assert.equal(librarySkillsRel("65f0c1"), "people/65f0c1/skills");
  assert.equal(rulesRel("65f0c1", "rules.md"), "people/65f0c1/rules/rules.md");
  assert.equal(machineNotesRel("65f0c1", "devbox"), "people/65f0c1/machines/devbox/notes.md");
  assert.equal(proposalsRel("65f0c1"), "people/65f0c1/proposals");
  assert.equal(sourcesRel("65f0c1"), "people/65f0c1/sources");
  assert.equal(sourceRel("65f0c1", "anthropic-skills"), "people/65f0c1/sources/anthropic-skills.json");
  assert.equal(isSourceId("a".repeat(40)), true);
  assert.equal(isSourceId("a".repeat(41)), false);
  assert.deepEqual(RULE_FILES, ["profile.md", "rules.md", "writing.md"]);
  assert.equal(isPersonKey("65f0c1"), true);
  assert.equal(isMachineId("desktop-2"), true);
  assert.equal(isMachineId("x".repeat(41)), false);
});
