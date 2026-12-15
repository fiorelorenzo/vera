import { test } from "node:test";
import { join } from "node:path";
import assert from "node:assert/strict";
import { checkComposeServices, checkIngress, expectedServices } from "./doctor-compose.mjs";
import { WHERE, composeTenant } from "./fixture.mjs";

const where = { ...WHERE, compose: "/c.yml", repoRoot: WHERE.repo };

test("every service the features enable is expected, the guard with the broker, the proxy with its ingress kind", () => {
  const full = composeTenant({ features: "full", browserEgress: ["example.com"] });
  const names = expectedServices(full, where);
  for (const name of ["dispatch", "docker-guard-agents", "escalation", "browser-broker", "docker-guard", "websearch", "proxy", "memory-gate", "hindsight"]) assert.ok(names.includes(name), name);
  assert.ok(!names.includes("tunnel"));
  assert.ok(names.includes("workspace") && names.includes("docker-guard-sandbox"), "the workspace service and the guard its runs go through");
  assert.ok(names.includes("sandbox-egress"), "and the proxy a run reaches the internet through");
  const noWorkspace = composeTenant({ features: "minimal" });
  assert.ok(!expectedServices(noWorkspace, where).includes("sandbox-egress"), "nobody runs it where there is no workspace");
});

test("each expected service passes only as a running container that is not unhealthy", () => {
  const tenant = composeTenant({ features: "minimal", ingress: { kind: "internal" } });
  const rows = (map) => checkComposeServices(tenant, { ...where, psFn: () => new Map(Object.entries(map)) });
  const door = { "head-switch": { state: "running", health: null } };
  assert.deepEqual(rows({ websearch: { state: "running", health: null }, proxy: { state: "running", health: "healthy" }, ...door }).map((r) => r.status), ["pass", "pass", "pass"]);
  const failed = rows({ websearch: { state: "exited", health: null }, proxy: { state: "running", health: "unhealthy" }, ...door });
  assert.deepEqual(failed.map((r) => [r.name, r.status, r.reason]), [["vera-websearch", "fail", "container is exited"], ["vera-proxy", "fail", "container health is unhealthy"], ["vera-head-switch", "pass", undefined]]);
  // The door the head is reached at is judged when there is one (an installation older than it has none): a door that is not running is a head nobody reaches, and the check says it.
  assert.deepEqual(rows({ websearch: { state: "running", health: null }, proxy: { state: "running", health: null }, "head-switch": { state: "exited", health: null } }).filter((r) => r.status === "fail").map((r) => [r.name, r.reason]), [["vera-head-switch", "container is exited"]]);
  assert.equal(rows({ websearch: { state: "running", health: null }, proxy: { state: "running", health: null } }).length, 2, "no door on the machine: nothing to judge");
  assert.equal(rows({})[0].reason, "container not created");
  assert.ok(checkComposeServices(tenant, { ...where, psFn: () => null }).every((r) => r.reason === "docker compose could not be asked"));
});

test("ingress: kind none asks the head directly, internal asks the proxy for the tenant's own name, acme and tunnel ask the public name", async () => {
  const none = composeTenant({ features: "minimal", ingress: { kind: "none" } });
  assert.equal((await checkIngress(none, { headFn: async () => 200, publicFn: async () => assert.fail("no public name") })).status, "pass");
  assert.equal((await checkIngress(none, { headFn: async () => 0, publicFn: async () => {} })).status, "fail");

  const internal = composeTenant({ features: "minimal", ingress: { kind: "internal" } });
  const asked = [];
  const ok = await checkIngress(internal, { probeFn: async (domain) => { asked.push(domain); return { status: 200, issuer: "Caddy Local Authority" }; }, publicFn: async () => assert.fail("no public name") });
  assert.deepEqual(asked, ["vera.example.test"]);
  assert.match(ok.reason, /Caddy Local Authority/);
  assert.match((await checkIngress(internal, { probeFn: async () => ({ error: "ECONNREFUSED" }), publicFn: async () => {} })).reason, /did not answer on 127\.0\.0\.1:443 \(ECONNREFUSED\)/);
  assert.match((await checkIngress(internal, { probeFn: async () => ({ status: 502 }), publicFn: async () => {} })).reason, /answered 502/);

  for (const kind of ["acme", "tunnel"]) {
    const tenant = composeTenant({ features: "minimal", ingress: { kind } });
    assert.deepEqual(await checkIngress(tenant, { publicFn: async (d) => ({ status: "pass", reason: d }) }), { status: "pass", reason: "vera.example.test" });
  }
});

test("the installation's own check is expected with the guard it reads the containers through", () => {
  const on = composeTenant({ features: "standard", ingress: { kind: "none" } });
  assert.ok(on.features.selfMonitor);
  const names = expectedServices(on, where);
  assert.ok(names.includes("self-monitor") && names.includes("docker-guard-monitor"));
  const off = composeTenant({ features: "standard", ingress: { kind: "none" } }, (t) => { t.features.selfMonitor = false; });
  assert.ok(!expectedServices(off, where).some((n) => n.includes("monitor")));
});
