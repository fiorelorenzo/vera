// The product's skill trees as the head sees them: which directories, which voices, which ids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containerAdminSkillDirs, containerSkillDirs, headSkillScopes, headTreeDirs, productSkillVoices, readProductSkills } from "./skill-trees.mjs";
import { deploymentSkillId, skillIdsByVoice } from "./skills-scope.mjs";

function write(root, tree, name, { voices, audience = tree } = {}) {
  const dir = join(root, "skills", tree, name);
  mkdirSync(dir, { recursive: true });
  const meta = `metadata:\n  audience: ${audience}\n${voices ? `  voices: [${voices.join(", ")}]\n` : ""}`;
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Use when ${name} applies, a fixture.\n${meta}---\n\nbody\n`);
}

function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), "skill-trees-"));
  try {
    write(root, "shared", "keeping-notes");
    write(root, "head", "asking-in-chat");
    write(root, "head", "narrow-one", { voices: ["alpha"] });
    mkdirSync(join(root, "skills/shared/broken"), { recursive: true });
    writeFileSync(join(root, "skills/shared/broken/SKILL.md"), "no frontmatter\n");
    return fn(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const tenant = (extra = {}) => ({ voices: [{ id: "alpha" }, { id: "beta" }, { id: "gamma" }], features: {}, skillTrees: { head: true }, ...extra });

test("readProductSkills lists a tree's skills and reports a file it cannot parse without throwing", () => withRoot((root) => {
  const shared = readProductSkills(["shared"], root);
  assert.deepEqual(shared.map((s) => [s.name, s.error ? "error" : "ok"]), [["broken", "error"], ["keeping-notes", "ok"]]);
  assert.equal(shared[1].audience, "shared");
  assert.deepEqual(readProductSkills(["head"], root).find((s) => s.name === "narrow-one").voices, ["alpha"]);
}));

test("a skill with no metadata.voices goes to every eligible voice, one that names voices to those of them", () => withRoot((root) => {
  const scopes = Object.fromEntries(headSkillScopes(tenant(), root).map((s) => [s.name, s.voices]));
  assert.deepEqual(scopes["keeping-notes"], ["alpha", "beta", "gamma"]);
  assert.deepEqual(scopes["narrow-one"], ["alpha"]);
  assert.equal(scopes.broken, undefined, "a skill that does not parse is not scoped");
}));

test("skillTrees.voices narrows who sees product skills at all, and head: false removes them", () => withRoot((root) => {
  const narrowed = tenant({ skillTrees: { head: true, voices: ["beta"] } });
  assert.deepEqual(productSkillVoices(narrowed), ["beta"]);
  const scopes = Object.fromEntries(headSkillScopes(narrowed, root).map((s) => [s.name, s.voices]));
  assert.deepEqual(scopes["keeping-notes"], ["beta"]);
  assert.deepEqual(scopes["narrow-one"], [], "alpha is not eligible");
  // An empty list is "no voice", omission is "every voice".
  const none = tenant({ skillTrees: { head: true, voices: [] } });
  assert.deepEqual(productSkillVoices(none), []);
  assert.ok(headSkillScopes(none, root).every((s) => s.voices.length === 0));
  assert.deepEqual(productSkillVoices(tenant()), ["alpha", "beta", "gamma"]);
  assert.deepEqual(headSkillScopes(tenant({ skillTrees: { head: false } }), root), []);
  assert.deepEqual(headTreeDirs(tenant({ skillTrees: { head: false } }), root), []);
  assert.deepEqual(headTreeDirs(tenant(), root), [join(root, "skills/shared"), join(root, "skills/head"), join(root, "skills/admin")]);
}));

test("the product skills' ids land in the same allowlists as learned ones, once each", () => withRoot((root) => {
  const learned = [{ name: "own-habit", voices: ["alpha"] }, { name: "keeping-notes", voices: ["alpha"] }];
  const ids = skillIdsByVoice([...learned, ...headSkillScopes(tenant(), root)], ["alpha", "beta", "gamma"]);
  assert.ok(ids.alpha.includes(deploymentSkillId("own-habit")));
  assert.ok(ids.alpha.includes(deploymentSkillId("keeping-notes")));
  assert.equal(ids.alpha.filter((id) => id === deploymentSkillId("keeping-notes")).length, 1, "a name from two sources is one id");
  assert.ok(!ids.beta.includes(deploymentSkillId("own-habit")));
  assert.ok(ids.beta.includes(deploymentSkillId("asking-in-chat")));
  assert.ok(!ids.gamma.includes(deploymentSkillId("narrow-one")));
}));

test("the head's directory list puts the product's trees, then the team's skills, and never the working copy's top level", () => {
  assert.deepEqual(containerSkillDirs(tenant()), ["/skills-product/shared", "/skills-product/head", "/skills-product/admin"]);
  assert.deepEqual(containerSkillDirs(tenant({ features: { skills: true } })), ["/skills-product/shared", "/skills-product/head", "/skills-product/admin", "/skills/team"]);
  assert.deepEqual(containerSkillDirs(tenant({ features: { skills: true }, skillTrees: { head: false } })), ["/skills/team"]);
  assert.deepEqual(containerSkillDirs(tenant({ skillTrees: { head: false } })), []);
  // The administrators' guide is listed apart too, so the head gives it to the owner and administrators alone.
  assert.deepEqual(containerAdminSkillDirs(tenant()), ["/skills-product/admin"]);
  assert.deepEqual(containerAdminSkillDirs(tenant({ skillTrees: { head: false } })), []);
});
