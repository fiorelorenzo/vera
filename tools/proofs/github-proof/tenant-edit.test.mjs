// The proof's edit of the tenant must leave a tenant the product accepts, with the services the proof does not use gone from it and from the voice that mounted them:
// an edit that left a mount of a stopped service behind would make the installation's own agent sync fail, and the proof would fail for a reason that is not its subject.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocument } from "yaml";
import { parseTenantText } from "../../../src/tenant/tenant.mjs";
import { buildTenant } from "../../../src/install/scaffold.mjs";
import { declareRoles, setRepoHost, trimTenant } from "./tenant-edit.mjs";

const scaffold = () => parseDocument(JSON.stringify(buildTenant({ id: "assistant", domain: "proof.example.test", ingress: { kind: "none" }, features: "standard", model: { kind: "gateway", url: "http://192.0.2.1:4410" }, adminEmail: "admin@example.test" })));

test("a trimmed standard tenant is still a valid tenant, keeps dispatch and Settings, and no voice mounts what was taken out", () => {
  const doc = trimTenant(scaffold());
  setRepoHost(doc, "git.stub.test");
  declareRoles(doc, [{ name: "team", members: ["alice@example.test"], grants: ["dispatch.use"] }, { name: "others", members: ["bob@example.test"], grants: ["dispatch.use"] }]);
  const tenant = parseTenantText(String(doc), "tenant.yaml");
  assert.equal(tenant.features.memory, false);
  assert.equal(tenant.features.watch, false);
  assert.equal(tenant.features.dispatch, true);
  assert.equal(tenant.features.settings, true);
  assert.deepEqual(tenant.servers.map((s) => s.name), ["websearch", "dispatch"]);
  assert.deepEqual(tenant.voices[0].servers, ["websearch", "dispatch"]);
  assert.equal(tenant.dispatch.repoHost, "git.stub.test");
  assert.deepEqual(tenant.roles.map((r) => [r.name, r.members]), [["team", ["alice@example.test"]], ["others", ["bob@example.test"]]]);
});
