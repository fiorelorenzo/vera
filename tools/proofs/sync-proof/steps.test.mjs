// The sync proof adds a hosted Google account to the installation's tenant: what it writes has to be a tenant the product accepts (the install's own checks of a hosted server, its port
// and its credential file name included) and every voice has to mount it, or the proof would fail for a reason that is not its subject.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocument } from "yaml";
import { parseTenantText } from "../../../src/tenant/tenant.mjs";
import { buildTenant } from "../../../src/install/scaffold.mjs";
import { trimTenant } from "./tenant-edit.mjs";
import { CLIENT_FILE, SERVER, addServer, startsOf } from "./steps.mjs";

const scaffold = () => parseDocument(JSON.stringify(buildTenant({ id: "vera", domain: "proof.example.test", ingress: { kind: "none" }, features: "minimal", model: { kind: "gateway", url: "http://192.0.2.1:4410" }, adminEmail: "admin@example.test" })));

test("a head roll counts once: the next head's start is not the head's, though the engine's name filter lets it through", () => {
  // What `docker events --filter container=vera-librechat --format '{{.Actor.Attributes.name}}'` prints over two rolls: the next head starts, then the head restarts.
  const events = ["vera-librechat-next", "vera-librechat", "vera-librechat-next", "vera-librechat", ""].join("\n");
  assert.equal(startsOf(events, "vera-librechat"), 2);
  assert.equal(startsOf(events, "vera-librechat-next"), 2);
  assert.equal(startsOf("", "vera-librechat"), 0);
});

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
