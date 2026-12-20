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

test("a tenant still naming google-sso fails to load, saying to write oidc with a provider and a list of domains, and to rename the credentials", () => {
  const t = homebase();
  t.auth = { kind: "google-sso", allowedDomain: "acme.example.com" };
  t.credentials.GOOGLE_OIDC_CLIENT_ID = "google-oidc-client-id.secret";
  t.credentials.GOOGLE_OIDC_CLIENT_SECRET = "google-oidc-client-secret.secret";
  assert.throws(() => parseTenantText(stringifyYaml(t), "tenant.yaml"), (err) => {
    assert.match(err.message, /auth\.kind "google-sso" was removed: use auth: \{ kind: oidc, provider: google, allowedDomains: \[<your domain>\] \}/);
    assert.match(err.message, /allowedDomain became the list allowedDomains/);
    assert.match(err.message, /credentials\.GOOGLE_OIDC_CLIENT_ID was removed: name it OIDC_CLIENT_ID/);
    assert.match(err.message, /credentials\.GOOGLE_OIDC_CLIENT_SECRET was removed: name it OIDC_CLIENT_SECRET/);
    assert.match(err.message, /auth\.allowedDomain was removed: use auth\.allowedDomains/);
    assert.equal(err.issues.length, 4);
    return true;
  });
});

test("an entry matches a value of a key and leaves every other value of it alone, and its own message replaces the generic one", () => {
  const found = findRetired({ a: { kind: "old" }, b: { kind: "new" } }, [{ path: ["a", "kind"], equals: "old", message: "say this" }, { path: ["b", "kind"], equals: "old" }]);
  assert.deepEqual(found, [{ path: ["a", "kind"], text: "a.kind (old)", message: "say this" }]);
});
