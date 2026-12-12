// The sync proof adds a hosted Google account to the installation's tenant: what it writes has to be a tenant the product accepts (the install's own checks of a hosted server, its port
// and its credential file name included) and every voice has to mount it, or the proof would fail for a reason that is not its subject.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocument } from "yaml";
import { parseTenantText } from "../../../src/tenant/tenant.mjs";
import { buildTenant } from "../../../src/install/scaffold.mjs";
import { trimTenant } from "../github-proof/tenant-edit.mjs";
import { CLIENT_FILE, SERVER, addServer } from "./steps.mjs";

const scaffold = () => parseDocument(JSON.stringify(buildTenant({ id: "assistant", domain: "proof.example.test", ingress: { kind: "none" }, features: "minimal", model: { kind: "gateway", url: "http://192.0.2.1:4410" }, adminEmail: "admin@example.test" })));

test("the added account is a valid hosted server, mounted by every voice, and adding it twice changes nothing", () => {
  const doc = addServer(trimTenant(scaffold()));
  const once = String(doc);
  const tenant = parseTenantText(once, "tenant.yaml");
  const server = tenant.servers.find((s) => s.name === SERVER);
  assert.equal(server.hosted.kind, "google-workspace");
  assert.equal(server.hosted.clientFile, CLIENT_FILE);
  assert.ok(tenant.voices.length > 0 && tenant.voices.every((v) => v.servers.includes(SERVER)));
  assert.equal(String(addServer(doc)), once);
});
