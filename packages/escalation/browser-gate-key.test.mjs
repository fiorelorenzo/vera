// The two chat routes need the head's key: without the file the service answers nobody, with it only
// a request that presents it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { IDENTITY_HEADER, signIdentity } from "@assistant/core/identity.mjs";
import { writeTenant } from "../dispatch-mcp/multi-user.fixture.mjs";
import { startListeningServer } from "../core/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("preflight and chat-decision refuse a request with no key, a wrong key, and every request while the key file is missing", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "gate-key-srv-"));
  const keyFile = join(home, "browser-gate.key");
  const idKeyFile = join(home, "identity.key");
  const ID_KEY = "i".repeat(64);
  writeFileSync(idKeyFile, `${ID_KEY}\n`, { mode: 0o600 });
  writeTenant(join(home, "tenant"));
  const { child, base } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { HOME: home, ASSISTANT_TENANT_DIR: join(home, "tenant"), ASSISTANT_IDENTITY_KEY_FILE: idKeyFile, BROWSER_GATE_KEY_FILE: keyFile, BROWSER_DECISION_LOG: join(home, "d.jsonl") } });
  t.after(() => { child.kill("SIGTERM"); rmSync(home, { recursive: true, force: true }); });
  const post = async (path, key) => {
    const identity = signIdentity({ uid: "u-owner", email: "owner@example.com", aud: "escalation" }, ID_KEY);
    const res = await fetch(`${base}/browser-gate/${path}`, { method: "POST", headers: { "content-type": "application/json", [IDENTITY_HEADER]: identity, ...(key ? { "x-browser-gate-key": key } : {}) }, body: JSON.stringify({}) });
    return { status: res.status, body: await res.json() };
  };
  const KEY = "c".repeat(64);

  assert.match((await (await fetch(`${base}/health`)).json()).browserGateKey, /^missing/);
  for (const path of ["preflight", "chat-decision", "secret/request", "secret/status", "secret/claim", "challenge"]) {
    const out = await post(path, KEY);
    assert.equal(out.status, 503, `${path} with no key file`);
    assert.notEqual(out.body.decision, "allow");
  }

  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  assert.equal((await (await fetch(`${base}/health`)).json()).browserGateKey, "present");
  for (const path of ["preflight", "chat-decision"]) {
    assert.equal((await post(path)).status, 403, `${path} without the key`);
    assert.equal((await post(path, "d".repeat(64))).status, 403, `${path} with another key`);
    const ok = await post(path, KEY);
    assert.equal(ok.status, 200, `${path} with the key reaches the route`);
    assert.notEqual(ok.body.decision, "allow", "an empty body is malformed, never allowed");
  }
  // LOR-658: the secret routes and the challenge route answer to the same key, never to a bare loopback caller.
  for (const path of ["secret/request", "secret/status", "secret/claim", "challenge"]) {
    assert.equal((await post(path)).status, 403, `${path} without the key`);
    assert.equal((await post(path, "d".repeat(64))).status, 403, `${path} with another key`);
    assert.equal((await post(path, KEY)).status, 200, `${path} with the key reaches the route`);
  }
});
