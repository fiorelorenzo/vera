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
  await refused(s.settings.change(ADMIN, set(["code", "image"], "evil/image:1")), 403, /set by whoever runs the server/);
  // A project added whole asks for what each of its values does: its token's name is a key.
  const added = { id: "site", installation: "lin", team: "WEB", repos: [{ repo: "example/site" }], credential: "GH" };
  await refused(s.settings.change(EDITOR, { ops: [{ op: "append", path: ["code", "projects"], value: added }] }), 403, /credentials\.write/);
  await s.settings.change(ADMIN, { ops: [{ op: "append", path: ["code", "projects"], value: added }] });
});

test("two projects share a team only when each names a label of its own", async (t) => {
  const s = await makeSettings({ tenantText: withCode });
  t.after(s.cleanup);
  const { team } = project(s);
  const second = { id: "site", installation: "lin", ...(team ? { team } : {}), repos: [{ repo: "example/site" }], credential: "GH" };
  const add = (value) => s.settings.change(ADMIN, { ops: [{ op: "append", path: ["code", "projects"], value }] });
  await refused(add({ ...second, label: "site" }), 422, /give each of them a label/);
  await s.settings.change(ADMIN, set(["code", "projects", 0, "label"], "app"));
  await refused(add(second), 422, /give each of them a label/);
  await refused(add({ ...second, label: "App" }), 422, /with the label "App"/);
  await add({ ...second, label: "site" });
});

test("publishing to production by itself, or changing what it publishes, takes users.manage", async (t) => {
  const s = await makeSettings({ tenantText: withCode });
  t.after(s.cleanup);
  const mode = ["code", "projects", 0, "delivery", "production", "mode"];
  await refused(s.settings.change(EDITOR, set(mode, "auto")), 403, /users\.manage/);
  await s.settings.change(ADMIN, set(mode, "auto"));
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "repos", 0, "repo"], "example/other")), 403, /users\.manage/);
  // Nor may what it passes first be taken away, or a preview be made to publish.
  for (const [key, value] of [["checks", ["true"]], ["ci", false]]) await refused(s.settings.change(EDITOR, set(["code", "projects", 0, key], value)), 403, /users\.manage/);
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "delivery", "preview"], { trigger: "branch:main", mode: "auto" })), 403, /users\.manage/);
  // Turning it off is the editor's.
  await s.settings.change(EDITOR, set(mode, "ask"));
  assert.equal(project(s).delivery.production.mode, "ask");
});

test("an agent setting a run would refuse, and a value that is not one, are refused with a sentence", async (t) => {
  const s = await makeSettings({ tenantText: withCode });
  t.after(s.cleanup);
  // A model no run can call: no protocol, the id of a plan's provider, a protocol the relay does not speak.
  for (const model of ["gpt", "claude/claude-sonnet-5", "google/gemini"]) {
    await refused(s.settings.change(EDITOR, set(["code", "agent"], { models: { roles: { default: model } } })), 422, /^Write the main model as anthropic\/<id> or openai\/<id>, for example anthropic\/claude-sonnet-5\.$/);
  }
  await refused(s.settings.change(EDITOR, set(["code", "agent", "models", "roles", "default"], "claude/claude-sonnet-5")), 422, /^Write the main model as anthropic\/<id> or openai\/<id>/);
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "agent"], { models: { roles: { default: "claude/claude-sonnet-5" } } })), 422, /^Write the main model as anthropic\/<id> or openai\/<id>/);
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "agent"], { limits: { maxCostUsd: -1 } })), 422, /^The most spent on one card has to be a number above zero\.$/);
  await refused(s.settings.change(EDITOR, set(["code", "agent"], { models: { byCardType: { x: null }, roles: { default: "anthropic/m" } } })), 422, /^"models\.byCardType\.x" has to hold settings by name/);
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "delivery", "merge"], "sometimes")), 422, /not a valid configuration/);
});

test("the installation's own keys are never a project's token, and are marked so the head does not offer them", async (t) => {
  const own = ["SETTINGS_API_KEY", "JWT_SECRET", "CREDS_KEY", "MONGO_PASSWORD", "OPENID_SESSION_SECRET"];
  const s = await makeSettings({
    tenantText: (text) => {
      const tenant = parse(withCode(text));
      for (const ref of own) tenant.credentials[ref] ??= `${ref.toLowerCase()}.secret`;
      return stringify(tenant);
    },
  });
  t.after(s.cleanup);
  const credential = ["code", "projects", 0, "credential"];
  for (const ref of own) await refused(s.settings.change(ADMIN, set(credential, ref)), 403, new RegExp(`${ref} belongs to the installation`));
  const marked = new Set((await s.settings.state(ADMIN)).credentials.filter((row) => row.installation).map((row) => row.ref));
  for (const ref of own) assert.ok(marked.has(ref), ref);
  assert.ok(!marked.has("GH") && !marked.has("GH_OTHER"), "a token of the operator's is still offered");
});

test("who may start work, and nested containers, take users.manage", async (t) => {
  const s = await makeSettings({ tenantText: withCode });
  t.after(s.cleanup);
  const delegators = set(["code", "installations", 0, "delegators"], [{ email: "editor@example.com", person: "admin@example.com" }]);
  await refused(s.settings.change(EDITOR, delegators), 403, /users\.manage/);
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "nestedContainers"], true)), 403, /users\.manage/);
  // Taking ready cards lets whoever can move one to Todo give work in a delegator's name.
  await refused(s.settings.change(EDITOR, set(["code", "projects", 0, "takeReady"], true)), 403, /users\.manage/);
  await s.settings.change(ADMIN, set(["code", "projects", 0, "takeReady"], true));
  assert.equal(project(s).takeReady, true);
  await s.settings.change(ADMIN, delegators);
});

test("a ready label is GitHub's alone, and a ready status Jira's", async (t) => {
  const s = await makeSettings({ tenantText: withCode });
  t.after(s.cleanup);
  await refused(s.settings.change(ADMIN, set(["code", "projects", 0, "readyLabel"], "ready")), 422, /only a GitHub project has/);
  await refused(s.settings.change(ADMIN, set(["code", "projects", 0, "states"], { ready: "To Do" })), 422, /which its tracker does not have/);
});

test("while a project takes ready cards, whatever says which ones takes users.manage", async (t) => {
  const s = await makeSettings({ tenantText: withCode });
  t.after(s.cleanup);
  const at = (...rest) => ["code", "projects", 0, ...rest];
  // Off, they are the editor's as before.
  await s.settings.change(EDITOR, set(at("team"), "APP"));
  await s.settings.change(EDITOR, set(at("label"), "app"));
  await s.settings.change(ADMIN, set(at("takeReady"), true));
  for (const [path, value] of [[at("team"), "WEB"], [at("label"), "bug"], [at("repos"), [{ repo: "example/other" }]], [at("readyLabel"), "bug"], [at("states"), { ready: "Backlog" }]]) await refused(s.settings.change(EDITOR, set(path, value)), 403, /users\.manage/);
  await s.settings.change(ADMIN, set(at("team"), "WEB"));
  // Nor may the rest of its tracker's projects be changed to give it more teams.
  await s.settings.change(ADMIN, { ops: [{ op: "append", path: ["code", "projects"], value: { id: "site", installation: "lin", team: "SITE", repos: [{ repo: "example/site" }], credential: "GH" } }] });
  await s.settings.change(EDITOR, set(at("checks"), ["pnpm test"]));
});
