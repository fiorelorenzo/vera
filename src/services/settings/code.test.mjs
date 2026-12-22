import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { ADMIN, EDITOR, makeSettings } from "./test-support.mjs";

/** The fixture with Vera Code on: one tracker and one project that asks before production. */
const withCode = (text) => {
  const tenant = parse(text);
  Object.assign(tenant.features, { code: true, escalation: true });
  Object.assign(tenant.credentials, { APP_ID: "linear.id", APP_SECRET: "linear.secret", HOOK: "linear.hook", GH: "github.token", GH_OTHER: "github.other", APP_KEY: "github-app.pem" });
  tenant.code = {
    installations: [{ id: "lin", tracker: "linear", app: { clientId: "APP_ID", clientSecret: "APP_SECRET", webhookSecret: "HOOK" } }],
    projects: [{ id: "app", installation: "lin", repos: [{ repo: "example/app" }], credential: "GH", delivery: { production: { trigger: "workflow:deploy.yml", mode: "ask" } } }],
  };
  return stringify(tenant);
};

const project = (s) => parse(readFileSync(join(s.dir, "tenant.yaml"), "utf8")).code.projects[0];
const set = (path, value) => ({ ops: [{ op: "set", path, value }] });
const refused = (promise, status, match) => assert.rejects(promise, (error) => error.status === status && match.test(error.message));

test("a project's work is edited with settings.write, a key's name with credentials.write, and the images stay the operator's", async (t) => {
  const s = await makeSettings({ tenantText: withCode });
  t.after(s.cleanup);
  await s.settings.change(EDITOR, set(["code", "projects", 0, "checks"], ["pnpm test"]));
  await s.settings.change(EDITOR, set(["code", "agent"], { models: { roles: { default: "anthropic/claude-sonnet-5" } }, limits: { maxCostUsd: 5 } }));
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "credential"], "GH_OTHER")), 403, /credentials\.write/);
  await s.settings.change(ADMIN, set(["code", "projects", 0, "credential"], "GH_OTHER"));
  await refused(s.settings.change(ADMIN, set(["code", "image"], "evil/image:1")), 403, /set by the operator/);
  // A project added whole asks for what each of its values does: its token's name is a key.
  const added = { id: "site", installation: "lin", team: "WEB", repos: [{ repo: "example/site" }], credential: "GH" };
  await refused(s.settings.change(EDITOR, { ops: [{ op: "append", path: ["code", "projects"], value: added }] }), 403, /credentials\.write/);
  await s.settings.change(ADMIN, { ops: [{ op: "append", path: ["code", "projects"], value: added }] });
});

test("publishing to production by itself, or changing what it publishes, takes users.manage", async (t) => {
  const s = await makeSettings({ tenantText: withCode });
  t.after(s.cleanup);
  const mode = ["code", "projects", 0, "delivery", "production", "mode"];
  await refused(s.settings.change(EDITOR, set(mode, "auto")), 403, /users\.manage/);
  await s.settings.change(ADMIN, set(mode, "auto"));
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "repos", 0, "repo"], "example/other")), 403, /users\.manage/);
  // Nothing of what is published, and turning it off: the editor's.
  await s.settings.change(EDITOR, set(["code", "projects", 0, "checks"], ["pnpm test"]));
  await s.settings.change(EDITOR, set(mode, "ask"));
  assert.equal(project(s).delivery.production.mode, "ask");
});

test("an agent setting a run would refuse, and a value that is not one, are refused with a sentence", async (t) => {
  const s = await makeSettings({ tenantText: withCode });
  t.after(s.cleanup);
  await refused(s.settings.change(EDITOR, set(["code", "agent"], { models: { roles: { default: "gpt" } } })), 422, /a run would refuse this: models\.roles\.default/);
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "agent"], { limits: { maxCostUsd: -1 } })), 422, /limits\.maxCostUsd/);
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "delivery", "merge"], "sometimes")), 422, /not a valid configuration/);
});
