// The head's chat routes need the signed identity as well as the key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const { parse: parseYaml, stringify: stringifyYaml } = createRequire(join(HERE, "..", "..", "..", "package.json"))("yaml");
const KEY = "c".repeat(64);
const ID_KEY = "i".repeat(64);

async function start(t, mutate) {
  const home = mkdtempSync(join(tmpdir(), "gate-identity-"));
  const tenant = parseYaml(readFileSync(join(HERE, "..", "..", "tenant", "tenant.example.yaml"), "utf8"));
  mutate(tenant);
  const tenantDir = join(home, "tenant");
  mkdirSync(tenantDir);
  writeFileSync(join(tenantDir, "tenant.yaml"), stringifyYaml(tenant), "utf8");
  writeFileSync(join(home, "browser-gate.key"), `${KEY}\n`, { mode: 0o600 });
  writeFileSync(join(home, "identity.key"), `${ID_KEY}\n`, { mode: 0o600 });
  const { child, base } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { HOME: home, VERA_TENANT_DIR: tenantDir, VERA_TENANT: "t", BROWSER_GATE_KEY_FILE: join(home, "browser-gate.key"), VERA_IDENTITY_KEY_FILE: join(home, "identity.key"), BROWSER_DECISION_LOG: join(home, "d.jsonl") } });
  t.after(() => { child.kill("SIGTERM"); rmSync(home, { recursive: true, force: true }); });
  return async (path, identity) => {
    const res = await fetch(`${base}/browser-gate/${path}`, { method: "POST", headers: { "content-type": "application/json", "x-browser-gate-key": KEY, ...(identity ? { [IDENTITY_HEADER]: identity } : {}) }, body: JSON.stringify({}) });
    return { status: res.status, body: await res.json() };
  };
}
const sign = (uid, email, aud = "escalation") => signIdentity({ uid, email, aud }, ID_KEY);

test("no identity, another audience, a forged signature and an account without browser.use are refused; the owner reaches the route", async (t) => {
  const post = await start(t, (tenant) => { tenant.access = { owner: "owner@example.com", member: { notAllowed: ["browser"] } }; });
  for (const path of ["preflight", "chat-decision"]) {
    assert.equal((await post(path)).status, 401, `${path} with no identity`);
    assert.equal((await post(path, sign("u1", "owner@example.com", "dispatch"))).status, 401, `${path} with another audience`);
    assert.equal((await post(path, signIdentity({ uid: "u1", email: "owner@example.com", aud: "escalation" }, "z".repeat(64)))).status, 401, `${path} with a forged signature`);
    assert.equal((await post(path, sign("u2", "member@example.com"))).status, 403, `${path} for a member without browser.use`);
    const ok = await post(path, sign("u1", "owner@example.com"));
    assert.equal(ok.status, 200, `${path} for the owner reaches the route`);
    assert.notEqual(ok.body.decision, "allow");
  }
});
