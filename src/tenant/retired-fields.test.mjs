// The retired-fields normaliser (`retired-fields.mjs`) and the live-shaped tenant file that has to keep loading while fields are retired.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseTenantText, retiredPaths } from "./tenant.mjs";
import { dropRetired, droppedRetired } from "./retired-fields.mjs";
import { checkRetiredFields } from "../cli/lib/doctor.mjs";
import { renderEnv } from "../render/render-env.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";
import { SERVICE_FEATURE, mergeValues } from "./service-values.mjs";

process.env.VERA_CONFIG_HOME = mkdtempSync(join(tmpdir(), "render-config-home-"));

const HERE = dirname(fileURLToPath(import.meta.url));
const homebase = () => parseYaml(readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));

/** A tenant file in the shape of the installation that runs today: repos with `owners` only, `linear*` keys, the dispatch inbox sender, `features.dispatch`, a role granting `dispatch.use`, a harness. */
export function liveShapedTenant() {
  const t = homebase();
  t.dispatch = {
    repos: [
      { url: "https://github.com/acme/site", owners: ["sam@example.com"] },
      { url: "https://github.com/acme/api", owners: ["sam@example.com"] },
    ],
    linearTokenFile: "linear.token",
    linearTeamId: "team-1",
    linearInitiative: "Release",
    linearRepoLabel: "repo",
    commitEmail: "bot@example.com",
    commitName: "Acme bot",
    approval: { mode: "write" },
    agent: { thinking: "high" },
  };
  t.containerHarness = { workerEnv: { ANTHROPIC_API_KEY: "ANTHROPIC_API_KEY" } };
  t.features.dispatch = true;
  assert.equal(t.inbox.senders[0].name, "dispatch", "the sender keeps its old name");
  assert.equal(t.inbox.senders[0].tokenRef, "DISPATCH_INBOX_TOKEN");
  t.skillTrees = { workers: false };
  t.features.skills = true;
  t.credentials.SKILLS_API_KEY = "skills.token";
  t.skills = { machine: "box-1" };
  t.access.member = { grants: ["repositories.add"], approval: { maxMode: "write" } };
  t.roles = [{ name: "ops", capabilities: {}, grants: ["dispatch.use", "repositories.add", "browser.use"], approval: { maxMode: "write" }, members: ["ann@example.com"] }];
  return t;
}

const EXPECTED = ["features.dispatch", "dispatch", "containerHarness", "skillTrees.workers", "skills.machine", "roles[0].approval", "access.member.approval", "roles[0].grants (dispatch.use)", "roles[0].grants (repositories.add)", "access.member.grants (repositories.add)"];

test("dropRetired removes a key, a key under every element, and one string of a list, naming each", () => {
  const doc = { a: { b: 1, c: 2 }, roles: [{ x: 1, grants: ["p", "q"] }, { grants: ["q"] }, { grants: ["p"] }] };
  const dropped = dropRetired(doc, [{ path: ["a", "b"] }, { path: ["roles", "*", "x"] }, { path: ["roles", "*", "grants"], value: "p" }, { path: ["gone", "y"] }]);
  assert.deepEqual(doc, { a: { c: 2 }, roles: [{ grants: ["q"] }, { grants: ["q"] }, { grants: [] }] });
  assert.deepEqual(dropped.map((d) => d.text), ["a.b", "roles[0].x", "roles[0].grants (p)", "roles[2].grants (p)"]);
});

test("a file with every retired field loads, each is logged once and named by the doctor row", () => {
  const text = stringifyYaml(liveShapedTenant());
  const lines = [];
  const tenant = parseTenantText(text, "tenant.yaml", { log: (l) => lines.push(l) });
  assert.equal(lines.length, EXPECTED.length);
  assert.match(lines[0], /"features.dispatch" is retired and ignored; remove it/);
  assert.equal(tenant.dispatch, undefined);
  assert.equal(tenant.containerHarness, undefined);
  assert.deepEqual(tenant.skillTrees, { head: true }, "the dropped field falls back to its default");
  assert.equal(tenant.skills.machine, undefined);
  assert.equal(tenant.features.dispatch, undefined);
  assert.equal(tenant.roles[0].approval, undefined);
  assert.deepEqual(tenant.roles[0].grants, ["browser.use"]);
  assert.equal(tenant.access.member.approval, undefined);
  assert.deepEqual(tenant.access.member.grants, []);
  assert.deepEqual(droppedRetired(tenant), EXPECTED);
  const row = checkRetiredFields(tenant);
  assert.equal(row.status, "warn");
  for (const path of EXPECTED) assert.ok(row.reason.includes(path), path);
});

test("a Settings edit refuses a retired field it adds and tolerates the ones the file already carried", () => {
  const withField = stringifyYaml(liveShapedTenant());
  const base = stringifyYaml(homebase());
  const present = retiredPaths(withField);
  assert.equal(present.length, EXPECTED.length);
  assert.throws(() => parseTenantText(withField, "tenant.yaml", { refuseRetired: true, tolerate: retiredPaths(base) }), (err) => {
    assert.match(err.message, /dispatch is retired/);
    assert.equal(err.issues.length, EXPECTED.length);
    return true;
  });
  const lines = [];
  const ok = parseTenantText(withField, "tenant.yaml", { refuseRetired: true, tolerate: present, log: (l) => lines.push(l) });
  assert.deepEqual(ok.skillTrees, { head: true });
  assert.deepEqual(lines, [], "Settings validates quietly");
});

// LOR-1256, LOR-1280: the file of the installation that runs today loads and renders, before and after a field's schema entry goes.
test("the live-shaped tenant file loads and renders with the product's retired-fields list", () => {
  const tenant = parseTenantText(stringifyYaml(liveShapedTenant()), "tenant.yaml", { log: () => {} });
  assert.equal(tenant.inbox.senders[0].name, "dispatch");
  assert.ok(renderEnv(tenant).length > 0);
  assert.ok(renderLibrechat(tenant).length > 0);
  const values = mergeValues({}, tenant);
  assert.ok(Object.keys(SERVICE_FEATURE).length > 0 && values.tenant === tenant.id);
});

test("a tenant that still names skills.repo or skills.tokenRef is told the field is gone: dropped with a log line on load, refused on an edit", () => {
  const t = homebase();
  t.features.skills = true;
  t.credentials.SKILLS_API_KEY = "skills.token";
  t.skills = { repo: "acme/skills", tokenRef: "SKILLS_API_KEY" };
  const text = stringifyYaml(t);
  const lines = [];
  const tenant = parseTenantText(text, "tenant.yaml", { log: (line) => lines.push(line) });
  assert.equal(tenant.skills.repo, undefined);
  assert.deepEqual(lines, ['tenant.yaml: tenant.yaml "skills.repo" is retired and ignored; remove it', 'tenant.yaml: tenant.yaml "skills.tokenRef" is retired and ignored; remove it']);
  assert.throws(() => parseTenantText(text, "tenant.yaml", { refuseRetired: true }), /skills\.repo is retired: it is no longer read, so it cannot be set/);
});
