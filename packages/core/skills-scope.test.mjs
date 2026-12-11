// The structural scope only works if the ids written to an agent are the ids the head derives for
// the skill, so the first test pins one against what the fork's own loader produced for the same
// directory (run 2026-09-29 against the built `@librechat/api`: `checking-ci` loaded as
// 6b034298b0833de2644ff2f9, with `metadata.voices` accepted and no warning).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploymentSkillId, readSkillScopes, readTeamSkillScopes, skillIdsByVoice } from "./skills-scope.mjs";
import { skillsDirFor, skillsHomeFor } from "./skills-dir.mjs";

test("the id matches the one the head's own loader derived for the same name", () => {
  assert.equal(deploymentSkillId("checking-ci"), "6b034298b0833de2644ff2f9");
});

function withDir(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "skills-scope-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, "SKILL.md"), content);
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const md = (name, voices) => `---\nname: ${name}\ndescription: Use when something applies here today.\nmetadata:\n  voices: [${voices}]\n---\n\nBody.\n`;

test("each voice gets the ids of exactly the skills that name it, sorted, and an empty list when none do", () => {
  withDir({ "one-skill": md("one-skill", "chat"), "two-skill": md("two-skill", "chat, acme") }, (dir) => {
    const scopes = readSkillScopes(dir);
    const ids = skillIdsByVoice(scopes, ["chat", "acme", "studio"]);
    assert.deepEqual(ids.chat, [deploymentSkillId("one-skill"), deploymentSkillId("two-skill")].sort());
    assert.deepEqual(ids.acme, [deploymentSkillId("two-skill")]);
    assert.deepEqual(ids.studio, [], "no skill for a voice is an empty scope, never everyone's");
  });
});

test("a skill that does not parse contributes to nobody's scope instead of everybody's", () => {
  withDir({ broken: "no frontmatter at all", "ok-skill": md("ok-skill", "chat") }, (dir) => {
    const scopes = readSkillScopes(dir);
    assert.ok(scopes.find((s) => s.name === "broken").error);
    const ids = skillIdsByVoice(scopes, ["chat"]);
    assert.deepEqual(ids.chat, [deploymentSkillId("ok-skill")]);
  });
});

test("a directory whose name differs from the frontmatter name is reported, not scoped to an id the head never derives", () => {
  withDir({ "dir-name": md("other-name", "chat") }, (dir) => {
    const [row] = readSkillScopes(dir);
    assert.match(row.error, /directory is "dir-name" but the frontmatter name is "other-name"/);
    assert.deepEqual(skillIdsByVoice([row], ["chat"]), { chat: [] });
  });
});

test("a voice named in a skill that the tenant does not have is ignored, and a missing directory is empty", () => {
  withDir({ "odd-skill": md("odd-skill", "ghost") }, (dir) => {
    assert.deepEqual(skillIdsByVoice(readSkillScopes(dir), ["chat"]), { chat: [] });
  });
  assert.deepEqual(readSkillScopes("/no/such/dir"), []);
});

test("the working copy defaults under the tenant's own data directory, and honours a configured one", () => {
  assert.match(skillsDirFor({ id: "acme" }), /\/\.local\/share\/assistant\/acme\/skills$/);
  assert.equal(skillsDirFor({ id: "acme", skills: { dir: "/srv/skills" } }), "/srv/skills");
});

test("on the compose profile the working copy resolves under the services' home", () => {
  const tenant = { id: "acme", deploy: { profile: "compose" } };
  assert.equal(skillsDirFor(tenant, skillsHomeFor(tenant, { ASSISTANT_SVC_HOME: "/srv/home" })), "/srv/home/.local/share/assistant/acme/skills");
  assert.equal(skillsHomeFor(tenant, {}, "/home/admin"), "/home/home");
  assert.equal(skillsHomeFor({ id: "acme", deploy: { profile: "ec2-nginx" } }, { ASSISTANT_SVC_HOME: "/x" }, "/home/admin"), "/home/admin");
});

test("a team skill (LOR-707) goes to every voice of the tenant, and a learned skills directory never lists the team directory as a skill", () => {
  const dir = mkdtempSync(join(tmpdir(), "skills-team-"));
  try {
    mkdirSync(join(dir, "own-habit"), { recursive: true });
    writeFileSync(join(dir, "own-habit", "SKILL.md"), md("own-habit", "chat"));
    mkdirSync(join(dir, "team", "greeting-clients"), { recursive: true });
    writeFileSync(join(dir, "team", "greeting-clients", "SKILL.md"), "---\nname: greeting-clients\ndescription: Use when a client writes in for the first time.\nmetadata:\n  audience: team\n---\n\nBody.\n");
    assert.deepEqual(readSkillScopes(dir).map((s) => s.name), ["own-habit"], "team/ has no SKILL.md of its own: it is a group, not a skill");
    const voices = ["chat", "acme"];
    const ids = skillIdsByVoice([...readSkillScopes(dir), ...readTeamSkillScopes(dir, voices)], voices);
    assert.ok(ids.chat.includes(deploymentSkillId("greeting-clients")) && ids.acme.includes(deploymentSkillId("greeting-clients")));
    assert.ok(!ids.acme.includes(deploymentSkillId("own-habit")));
    assert.deepEqual(readTeamSkillScopes("/no/such/dir", voices), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
