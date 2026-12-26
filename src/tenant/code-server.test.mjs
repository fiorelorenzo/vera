import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { ensurePlanningKey } from "../render/render-env.mjs";
import { serviceGate } from "./service-servers.mjs";
import { parseTenantText } from "./tenant.mjs";

test("only Vera Code's own `code` server is open to every role", () => {
  assert.deepEqual(serviceGate({ name: "code", auth: { kind: "header", ref: "CODE_API_KEY" } }), {});
  assert.equal(serviceGate({ name: "code", auth: { kind: "header", ref: "THEIR_KEY" } }), null);
});

test("the code service is given the identity key it verifies its callers with", () => {
  const compose = YAML.parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
  assert.ok(compose.services.code.volumes.some((volume) => volume.endsWith(":/run/vera/identity.key:ro")));
  assert.equal(compose.services.code.environment.VERA_IDENTITY_KEY_FILE, "/run/vera/identity.key");
});

test("an installation with Vera Code on keeps its card proposals through the update, with nothing to add", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "planning-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const example = readFileSync(new URL("./tenant.example.yaml", import.meta.url), "utf8");
  const parsed = (change = () => {}) => {
    const file = YAML.parse(example);
    Object.assign(file.features, { code: true, escalation: true });
    delete file.features.planning;
    file.servers.push({ name: "code", transport: { kind: "streamable-http", url: "http://127.0.0.1:8329/mcp" }, auth: { kind: "header", header: "Authorization", ref: "CODE_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "code_status", args: {} }, chatMenu: false, timeout: 60000, identity: file.id });
    file.credentials.CODE_API_KEY = "code.token";
    file.voices[0].servers.push("code");
    change(file);
    return parseTenantText(YAML.stringify(file));
  };
  const updated = parsed();
  assert.equal(updated.features.planning, true);
  assert.deepEqual(updated.voices.map((voice) => voice.servers.includes("planning")), updated.voices.map((voice) => voice.servers.includes("code")));
  assert.equal(updated.servers.find((server) => server.name === "planning").transport.url, "http://127.0.0.1:8338/mcp");
  assert.equal(ensurePlanningKey(updated, dir), true);
  assert.equal(ensurePlanningKey(updated, dir), false, "made once");
  assert.equal(statSync(join(dir, updated.id, updated.credentials.PLANNING_API_KEY)).mode & 0o777, 0o600);

  const off = parsed((file) => (file.features.planning = false));
  assert.equal(off.features.planning, false);
  assert.equal(off.servers.some((server) => server.name === "planning"), false);
  assert.equal(parsed((file) => (file.features.escalation = false)).features.planning, false, "nowhere to ask");
  assert.equal(parsed((file) => file.voices[0].servers.pop()).features.planning, false, "no voice had a proposal to make");
});
