// LOR-811: what the dispatch service decides about a run's way to the pool: whose accounts, whether the install serves agents from it, the synchronous route question a
// reservation asks (the Settings service is another process, here a child of the test, so the waiting thread does not hold the server it waits for), and the token a run gets.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyIdentity } from "@assistant/core/identity.mjs";
import { createPoolRoute, fetchJsonSync } from "./pool-route.mjs";
import { issueRunRelay, personOfRecord, plansHeld, plansHeldSync, poolServed, relayOrigin, revokeRunRelay } from "./run-relay.mjs";
import { lookupRelayToken } from "./relay-tokens.mjs";

const KEY = "i".repeat(40);
const dir = mkdtempSync(join(tmpdir(), "run-relay-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const tenant = { id: "t", features: { dispatch: true, subscriptionProxy: true, settings: true }, access: { owner: "owner@example.com", ownerUserId: "u-owner" } };

test("a run's person is the one its record carries, or the owner for a run with no stamp; a stamp with no email, or an owner with no id, is nobody's", () => {
  assert.deepEqual(personOfRecord(tenant, { userId: "u-ann", userEmail: "ann@example.com" }), { userId: "u-ann", email: "ann@example.com" });
  assert.deepEqual(personOfRecord(tenant, {}), { userId: "u-owner", email: "owner@example.com" }, "a record with no stamp is the owner's");
  assert.deepEqual(personOfRecord(tenant, { userId: "u-owner" }), { userId: "u-owner", email: "owner@example.com" });
  assert.equal(personOfRecord(tenant, { userId: "u-ann" }), null, "someone else's run with no email recorded is not served by the pool, and is never the owner's");
  assert.equal(personOfRecord({ ...tenant, access: { owner: "owner@example.com" } }, {}), null, "an owner the head never gave an id cannot be signed for");
});

test("an installation serves its agents from the pool when delegation, the proxy and Settings are on, and the agents' socket directory is known", () => {
  const env = { ASSISTANT_AGENT_SOCKETS: "/srv/assistant/run/sockets/agents" };
  assert.equal(poolServed(tenant, env), true);
  assert.equal(poolServed(tenant, {}), false, "no socket directory, no relay to point an agent at");
  assert.equal(poolServed({ ...tenant, features: { ...tenant.features, dispatch: false } }, env), false);
  assert.equal(poolServed({ ...tenant, features: { ...tenant.features, settings: false } }, env), false, "no Settings, no one to say which accounts a person holds");
  assert.equal(poolServed({ ...tenant, features: { ...tenant.features, subscriptionProxy: false } }, env), false);
  assert.equal(relayOrigin(), "http://127.0.0.1:8335", "the forwarder at the container's own loopback, whatever the host's addresses are");
});

test("the reservation's question is the Settings route's own answer, asked as the person, by a thread that waits while another process answers", async () => {
  const lines = [];
  const code = `
    const { createServer } = require("node:http");
    const table = { "u-ann": { claude: ["a1"] }, "u-bob": { codex: ["b1"] } };
    const server = createServer((req, res) => {
      const url = new URL(req.url, "http://x");
      process.stdout.write(JSON.stringify({ identity: req.headers["x-assistant-identity"], service: url.searchParams.get("service"), auth: req.headers.authorization }) + "\\n");
      let who; try { who = JSON.parse(Buffer.from(String(req.headers["x-assistant-identity"]).split(".")[1], "base64url")).uid; } catch {}
      const accounts = ((table[who] || {})[url.searchParams.get("service")] || []).map((prefix) => ({ id: prefix, prefix }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ service: url.searchParams.get("service"), accounts, autoSwitch: true }));
    });
    server.listen(0, "127.0.0.1", () => process.stdout.write("PORT " + server.address().port + "\\n"));
  `;
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = await new Promise((resolve, reject) => {
      let text = "";
      child.stdout.on("data", (chunk) => {
        text += chunk;
        for (const line of text.split("\n")) if (line.startsWith("PORT ")) resolve(Number(line.slice(5)));
      });
      child.on("error", reject);
      child.on("exit", () => reject(new Error("the stand-in Settings exited")));
    });
    child.stdout.on("data", (chunk) => lines.push(...String(chunk).split("\n").filter((line) => line.startsWith("{"))));
    const route = createPoolRoute({ settingsUrl: () => `http://127.0.0.1:${port}`, bearer: () => "settings-bearer", identityKey: () => KEY });
    const ann = { userId: "u-ann", email: "ann@example.com" };
    const bob = { userId: "u-bob", email: "bob@example.com" };
    assert.deepEqual(plansHeldSync({ route, person: ann }), ["claude"], "omp spends either plan");
    assert.deepEqual(plansHeldSync({ route, person: bob }), ["codex"]);
    assert.deepEqual(plansHeldSync({ route, person: { userId: "u-cat", email: "cat@example.com" } }), []);
    assert.deepEqual(await plansHeld({ route, person: bob }), ["codex"], "the same question from where waiting is allowed");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(lines.length >= 7);
    for (const line of lines) {
      const verified = verifyIdentity(JSON.parse(line).identity, KEY, { aud: "settings" });
      assert.ok(verified.ok && ["u-ann", "u-bob", "u-cat"].includes(verified.identity.userId), line);
      assert.equal(JSON.parse(line).auth, "Bearer settings-bearer");
    }
  } finally { child.kill(); }
});

test("a Settings service that does not answer holds no account for the reservation, in the time it is given", () => {
  const started = Date.now();
  assert.equal(fetchJsonSync("http://127.0.0.1:9/v1/accounts/route?service=claude", {}, 500), null);
  assert.ok(Date.now() - started < 4_000);
  const route = createPoolRoute({ settingsUrl: () => "http://127.0.0.1:9", bearer: () => "b", identityKey: () => KEY });
  assert.equal(route.holdsSync({ userId: "u-ann", email: "ann@example.com", service: "claude", timeoutMs: 500 }), false);
});

test("a run is given a token bound to its person and the plans they hold, and none when they hold none; the end of the run takes it away", () => {
  const record = { userId: "u-ann", userEmail: "ann@example.com" };
  const relay = issueRunRelay({ tenant, record, identifier: "LOR-9", services: ["claude"], dir, env: { ASSISTANT_AGENT_SOCKETS: "/srv/assistant/run/sockets/agents" } });
  assert.deepEqual([relay.origin, relay.services], ["http://127.0.0.1:8335", ["claude"]]);
  assert.deepEqual(lookupRelayToken({ dir, token: relay.token }), { runId: "LOR-9", userId: "u-ann", email: "ann@example.com" });
  assert.equal(issueRunRelay({ tenant, record, identifier: "LOR-10", services: [], dir, env: { ASSISTANT_AGENT_SOCKETS: "/srv/assistant/run/sockets/agents" } }), null, "no account, no token");
  assert.equal(issueRunRelay({ tenant, record: { userId: "u-ann" }, identifier: "LOR-11", services: ["claude"], dir, env: { ASSISTANT_AGENT_SOCKETS: "/srv/assistant/run/sockets/agents" } }), null, "no email to sign for, no token");
  assert.equal(revokeRunRelay({ tenantId: "t", identifier: "LOR-9", dir }), 1);
  assert.equal(lookupRelayToken({ dir, token: relay.token }), null);
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".json")), []);
});
