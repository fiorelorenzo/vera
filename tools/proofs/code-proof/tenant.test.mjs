// The code proof is started by hand, so nothing but this says it still fits the product: its tenant must still load, and its name server must still
// answer what a resolver asks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocument } from "yaml";
import { parseTenantText } from "../../../src/tenant/tenant.mjs";
import { buildTenant } from "../../../src/install/scaffold.mjs";
import { answer } from "./dns.mjs";
import { enableCode, trimForCode } from "./tenant.mjs";

const scaffold = () => parseDocument(JSON.stringify(buildTenant({ id: "vera", domain: "vera.example.test", ingress: { kind: "internal" }, features: "standard", memory: false, anthropicBaseUrl: "http://172.30.0.2:4410", adminEmail: "admin@example.test" })));

test("the proof's tenant loads with Vera Code off and, turned on, with its installation, project and chat tool", () => {
  const trimmed = trimForCode(scaffold());
  const off = parseTenantText(String(trimmed), "tenant.yaml");
  assert.equal(off.features.code, false);
  assert.equal(off.features.settings && off.features.escalation, true);
  assert.equal(off.servers.find((server) => server.name === "websearch").healthcheck, undefined);

  const on = parseTenantText(String(enableCode(trimmed, { repo: "example/app", image: "vera-code-runner:proof", model: "anthropic/claude-sonnet-5" })), "tenant.yaml");
  assert.equal(on.features.code, true);
  assert.deepEqual(on.code.projects.map((project) => [project.installation, project.delivery.merge, project.delivery.production.mode]), [["personal-linear", "auto", "ask"], ["personal-linear", "never", "ask"]]);
  assert.ok(on.voices[0].servers.includes("code"));
});

/** A query of one question: `name`, of type `type` (1 is A, 28 is AAAA). */
function query(name, type) {
  const labels = name.split(".").flatMap((label) => [label.length, ...Buffer.from(label)]);
  return Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, type, 0, 1]);
}

test("the name server answers the address it was given, nothing for another type of it, and no such name for every other", () => {
  const records = { "api.github.com": "172.30.0.2" };
  const a = answer(query("API.github.com", 1), records);
  assert.deepEqual([a.readUInt16BE(0), a.readUInt16BE(2) & 0xf, a.readUInt16BE(6), [...a.subarray(-4)]], [0x1234, 0, 1, [172, 30, 0, 2]]);
  const aaaa = answer(query("api.github.com", 28), records);
  assert.deepEqual([aaaa.readUInt16BE(2) & 0xf, aaaa.readUInt16BE(6)], [0, 0]);
  assert.equal(answer(query("registry.npmjs.org", 1), records).readUInt16BE(2) & 0xf, 3);
});
