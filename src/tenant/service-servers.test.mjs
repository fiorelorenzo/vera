import { test } from "node:test";
import assert from "node:assert/strict";
import { isMemoryServer, isOwnService, serviceGate, serviceGates } from "./service-servers.mjs";

test("the installation's own services are told from connectors by name", () => {
  assert.deepEqual(serviceGate({ name: "dispatch" }), { capability: "dispatch.use" });
  assert.deepEqual(serviceGate({ name: "skills" }), { section: "skills" });
  assert.deepEqual(serviceGate({ name: "watch" }), {});
  assert.equal(serviceGate({ name: "hindsight" }), null, "a server is not memory by its name");
  assert.equal(serviceGate({ name: "websearch" }), null);
  assert.equal(serviceGate({ name: "linear-acme", transport: { kind: "streamable-http", url: "https://mcp.example.com/mcp" } }), null);
});

test("serviceGates lists only the services among the servers, and the pickers leave out services and browser mounts", () => {
  const servers = [{ name: "dispatch" }, { name: "browser-sam" }, { name: "crm" }, { name: "pages" }];
  assert.deepEqual(serviceGates(servers), { dispatch: { capability: "dispatch.use" }, pages: {} });
  assert.deepEqual(servers.filter((server) => !isOwnService(server)).map((server) => server.name), ["crm"]);
});

test("every memory server is part of the installation", () => {
  assert.deepEqual(serviceGate({ memory: "personal" }), {});
  assert.deepEqual(serviceGate({ name: "team-memory", memory: "group" }), {});
  assert.deepEqual(serviceGates([{ name: "archive", memory: "personal" }, { name: "crm" }]), { archive: {} });
  assert.equal(isMemoryServer({ name: "hindsight" }), false);
  assert.equal(isOwnService({ name: "archive", memory: "personal" }), true);
});
