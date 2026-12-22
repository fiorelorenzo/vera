import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import YAML from "yaml";
import { serviceGate } from "./service-servers.mjs";

test("only Vera Code's own `code` server is open to every role", () => {
  assert.deepEqual(serviceGate({ name: "code", auth: { kind: "header", ref: "CODE_API_KEY" } }), {});
  assert.equal(serviceGate({ name: "code", auth: { kind: "header", ref: "THEIR_KEY" } }), null);
});

test("the code service is given the identity key it verifies its callers with", () => {
  const compose = YAML.parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
  assert.ok(compose.services.code.volumes.some((volume) => volume.endsWith(":/run/vera/identity.key:ro")));
  assert.equal(compose.services.code.environment.VERA_IDENTITY_KEY_FILE, "/run/vera/identity.key");
});
