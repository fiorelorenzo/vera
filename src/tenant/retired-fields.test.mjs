// The retired-fields normaliser (`retired-fields.mjs`) and the live-shaped tenant file that has to keep loading while fields are retired.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseTenantText, retiredPaths } from "./tenant.mjs";
import { RETIRED_FIELDS, dropRetired, droppedRetired } from "./retired-fields.mjs";
import { checkRetiredFields } from "../cli/lib/doctor.mjs";
import { renderEnv } from "../render/render-env.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";
import { SERVICE_FEATURE, mergeValues } from "./service-values.mjs";

process.env.VERA_CONFIG_HOME = mkdtempSync(join(tmpdir(), "render-config-home-"));

const HERE = dirname(fileURLToPath(import.meta.url));
const homebase = () => parseYaml(readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));

// What the coding removal retires, as a table of its own: the product's list is empty until a change removes a field and its readers, but the
// mechanism is exercised on the real schema's fields.
const TABLE = [
  { path: ["skillTrees", "workers"] },
  { path: ["skills", "machine"] },
  { path: ["access", "member", "approval"] },
  { path: ["roles", "*", "approval"] },
  { path: ["roles", "*", "grants"], value: "dispatch.use" },
  { path: ["access", "member", "grants"], value: "repositories.add" },
  ...RETIRED_FIELDS,
];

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
  };
  t.features.dispatch = true;
  t.skillTrees = { workers: false };
  t.features.skills = true;
  t.credentials.SKILLS_API_KEY = "skills.token";
  t.skills = { repo: "acme/skills", machine: "box-1" };
  t.access.member = { grants: ["repositories.add"], approval: { maxMode: "write" } };
  t.roles = [{ name: "ops", capabilities: {}, grants: ["dispatch.use", "browser.use"], approval: { maxMode: "write" }, members: ["ann@example.com"] }];
  return t;
}

test("dropRetired removes a key, a key under every element, and one string of a list, naming each", () => {
  const doc = { a: { b: 1, c: 2 }, roles: [{ x: 1, grants: ["p", "q"] }, { grants: ["q"] }, { grants: ["p"] }] };
  const dropped = dropRetired(doc, [{ path: ["a", "b"] }, { path: ["roles", "*", "x"] }, { path: ["roles", "*", "grants"], value: "p" }, { path: ["gone", "y"] }]);
  assert.deepEqual(doc, { a: { c: 2 }, roles: [{ grants: ["q"] }, { grants: ["q"] }, { grants: [] }] });
  assert.deepEqual(dropped.map((d) => d.text), ["a.b", "roles[0].x", "roles[0].grants (p)", "roles[2].grants (p)"]);
});

test("a file with every retired field loads, each is logged once and named by the doctor row", () => {
  const text = stringifyYaml(liveShapedTenant());
  const lines = [];
  const tenant = parseTenantText(text, "tenant.yaml", { retired: TABLE, log: (l) => lines.push(l) });
  assert.equal(lines.length, 8);
  assert.match(lines[0], /"skillTrees\.workers" is retired and ignored; remove it/);
  assert.equal(tenant.skillTrees.workers, true, "the dropped field falls back to its default");
  assert.equal(tenant.roles[0].approval, undefined);
  assert.deepEqual(tenant.roles[0].grants, ["browser.use"]);
  assert.equal(tenant.access.member.approval, undefined);
  assert.deepEqual(tenant.access.member.grants, []);
  assert.equal(droppedRetired(tenant).length, 8);
  const row = checkRetiredFields(tenant);
  assert.equal(row.status, "warn");
  for (const path of ["skillTrees.workers", "skills.machine", "roles[0].grants (dispatch.use)"]) assert.ok(row.reason.includes(path), path);
});

test("a Settings edit refuses a retired field it adds and tolerates the ones the file already carried", () => {
  const withField = stringifyYaml(liveShapedTenant());
  const clean = homebase();
  const base = stringifyYaml(clean);
  const present = retiredPaths(withField, TABLE);
  assert.equal(present.length, 8);
  assert.throws(() => parseTenantText(withField, "tenant.yaml", { retired: TABLE, refuseRetired: true, tolerate: retiredPaths(base, TABLE) }), (err) => {
    assert.match(err.message, /skillTrees\.workers is retired/);
    assert.equal(err.issues.length, 8);
    return true;
  });
  const lines = [];
  const ok = parseTenantText(withField, "tenant.yaml", { retired: TABLE, refuseRetired: true, tolerate: present, log: (l) => lines.push(l) });
  assert.equal(ok.skillTrees.workers, true);
  assert.deepEqual(lines, [], "Settings validates quietly");
});

// LOR-1256: the file of the installation that runs today loads and renders, in every milestone (before and after a field's schema entry goes).
test("the live-shaped tenant file loads and renders with the product's retired-fields list", () => {
  const tenant = parseTenantText(stringifyYaml(liveShapedTenant()), "tenant.yaml", { log: () => {} });
  assert.equal(tenant.dispatch.repos.length, 2);
  assert.ok(renderEnv(tenant).length > 0);
  assert.ok(renderLibrechat(tenant).length > 0);
  const values = mergeValues({}, tenant);
  assert.ok(Object.keys(SERVICE_FEATURE).length > 0 && values.tenant === tenant.id);
});
