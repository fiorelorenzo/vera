// The proof's edit of the tenant must leave a tenant the product accepts, with the services the proof does not use gone from it and from the voice that mounted them:
// an edit that left a mount of a stopped service behind would make the installation's own agent sync fail, and the proof would fail for a reason that is not its subject.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocument } from "yaml";
import { parseTenantText } from "../../../src/tenant/tenant.mjs";
import { buildTenant } from "../../../src/install/scaffold.mjs";
import { trimTenant } from "./tenant-edit.mjs";

const scaffold = () => parseDocument(JSON.stringify(buildTenant({ id: "vera", domain: "proof.example.test", ingress: { kind: "none" }, features: "standard", model: { kind: "gateway", url: "http://192.0.2.1:4410" }, adminEmail: "admin@example.test" })));

test("trimmed with memory, the tenant keeps the memory feature, both archives and the voice's mounts and kept tools of them, and loses the rest", () => {
  const tenant = parseTenantText(String(trimTenant(scaffold(), { memory: true })), "tenant.yaml");
  assert.equal(tenant.features.memory, true);
  assert.equal(tenant.features.watch, false);
  assert.deepEqual(tenant.servers.map((s) => s.name).sort(), ["memory", "team-memory", "websearch"]);
  assert.deepEqual([...tenant.voices[0].servers].sort(), ["memory", "team-memory", "websearch"]);
  assert.deepEqual(Object.keys(tenant.voices[0].keep ?? {}).sort(), ["memory", "team-memory"]);
});

test("a trimmed standard tenant is still a valid tenant, keeps Settings, and no voice mounts what was taken out", () => {
  const tenant = parseTenantText(String(trimTenant(scaffold())), "tenant.yaml");
  assert.equal(tenant.features.memory, false);
  assert.equal(tenant.features.watch, false);
  assert.equal(tenant.features.settings, true);
  assert.deepEqual(tenant.servers.map((s) => s.name), ["websearch"]);
  assert.deepEqual(tenant.voices[0].servers, ["websearch"]);
});
