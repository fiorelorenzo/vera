import { test } from "node:test";
import assert from "node:assert/strict";
import { createSkillsPushAuth } from "./push-auth.mjs";

const missing = () => {
  throw new Error("credential CONN_SKILLS_PUSH is empty");
};

test("no skills.tokenRef: the GitHub App's auth is the push auth as it was, and none at all is none", async () => {
  const app = async () => "ghs_app";
  assert.equal(createSkillsPushAuth({ read: missing, app }), app);
  assert.equal(createSkillsPushAuth({ read: missing }), null);
});

test("a typed credential wins over the App, and is read again at each ask so a rotated token is the next call's", async () => {
  let value = "github_pat_one";
  const auth = createSkillsPushAuth({ ref: "CONN_SKILLS_PUSH", read: () => value, app: async () => assert.fail("the App is not asked while the credential has a value") });
  assert.equal(await auth(), "github_pat_one");
  value = "github_pat_two";
  assert.equal(await auth(), "github_pat_two");
});

test("a credential with no value falls back to the App; with no App the error names the credential", async () => {
  assert.equal(await createSkillsPushAuth({ ref: "CONN_SKILLS_PUSH", read: missing, app: async () => "ghs_app" })(), "ghs_app");
  await assert.rejects(createSkillsPushAuth({ ref: "CONN_SKILLS_PUSH", read: missing })(), /CONN_SKILLS_PUSH that skills\.tokenRef names holds no value: type the skills repository's GitHub token in Settings/);
});

test("a value git's credential helper could not carry is refused by name, never passed on", async () => {
  await assert.rejects(createSkillsPushAuth({ ref: "CONN_SKILLS_PUSH", read: () => "two words" })(), /CONN_SKILLS_PUSH is not a GitHub token/);
});
