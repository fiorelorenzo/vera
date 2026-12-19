// A tenant file naming a formerly retired key fails to load with a message that names it; the example and fixtures still load.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseTenantText } from "./tenant.mjs";
import { findRetired } from "./retired-fields.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const homebase = () => parseYaml(readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));

test("findRetired names a key, a key under every element, and one string of a list, without changing the document", () => {
  const doc = { a: { b: 1, c: 2 }, roles: [{ x: 1, grants: ["p", "q"] }, { grants: ["q"] }, { grants: ["p"] }] };
  const copy = structuredClone(doc);
  const found = findRetired(doc, [{ path: ["a", "b"] }, { path: ["roles", "*", "x"] }, { path: ["roles", "*", "grants"], value: "p" }, { path: ["gone", "y"] }]);
  assert.deepEqual(doc, copy);
  assert.deepEqual(found.map((d) => d.text), ["a.b", "roles[0].x", "roles[0].grants (p)", "roles[2].grants (p)"]);
});

test("a file naming retired keys fails to load, one message per key, all listed", () => {
  const t = homebase();
  t.containerHarness = { workerEnv: {} };
  t.features.dispatch = true;
  t.skills = { machine: "box-1", repo: "acme/skills" };
  t.roles = [{ name: "ops", capabilities: {}, grants: ["dispatch.use", "browser.use"], members: ["ann@example.com"] }];
  assert.throws(() => parseTenantText(stringifyYaml(t), "tenant.yaml"), (err) => {
    const lines = err.message.split("\n");
    assert.equal(lines.length, 5);
    for (const key of ["features.dispatch", "containerHarness", "skills.machine", "skills.repo", "roles[0].grants (dispatch.use)"]) {
      assert.ok(lines.some((l) => l.includes(`"${key}" was removed and is no longer read; delete it from the file`)), key);
    }
    assert.equal(err.issues.length, 5);
    return true;
  });
});

test("the fixture and the example tenant load", () => {
  parseTenantText(stringifyYaml(homebase()), "tenant.yaml");
  parseTenantText(readFileSync(join(HERE, "../../examples/tenants/example/tenant.yaml"), "utf8"), "tenant.yaml");
});
