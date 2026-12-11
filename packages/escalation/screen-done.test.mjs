// LOR-749: the browser panel's "Ho finito" on a handoff the assistant pushed answers the handoff's own gate, through the real
// server. The route's `answerGate` once named a claim set that did not exist, and the unit suite (which serves the route from a
// fake) stayed green: this boots the real escalation service, plants the open handoff and its gate, and taps "done".
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { USERS, KEY, writeTenant, identityHeader } from "../dispatch-mcp/multi-user.fixture.mjs";
import { createGateBroker } from "../harness-local/gate-broker.mjs";
import { ownerIdentity } from "./handoff-state.mjs";
import { BROWSER_GATE_KEY_HEADER } from "@assistant/core/browser-gate-key.mjs";
import { escalationText } from "@assistant/core/chat-strings.mjs";
import { startListeningServer } from "../core/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "escalation-done-"));
const tenantDir = join(home, "tenant");
const gatesDir = join(home, "gates");
const handoffDir = join(home, ".local/state/agent-handoff");
const GATE_KEY = "g".repeat(48);
writeTenant(tenantDir);
mkdirSync(handoffDir, { recursive: true });
writeFileSync(join(home, "identity.key"), `${KEY}\n`);
writeFileSync(join(home, "browser-gate.key"), `${GATE_KEY}\n`);

const { child, base, output } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { NODE_TEST_CONTEXT: "", HOME: home, ASSISTANT_TENANT_DIR: tenantDir, ESCALATION_GATES_DIR: gatesDir, ASSISTANT_IDENTITY_KEY_FILE: join(home, "identity.key"), BROWSER_GATE_KEY_FILE: join(home, "browser-gate.key") } });
after(() => {
  child.kill("SIGTERM");
  rmSync(home, { recursive: true, force: true });
});

const broker = createGateBroker({ dir: () => gatesDir });
const done = async (profile, who) => {
  const res = await fetch(`${base}/head/screen/done`, { method: "POST", headers: { "content-type": "application/json", [BROWSER_GATE_KEY_HEADER]: GATE_KEY, ...identityHeader(who, "escalation") }, body: JSON.stringify({ profile }) });
  return { status: res.status, body: await res.json() };
};

test("'Ho finito' on a handoff the assistant pushed resolves its gate through the real service", async () => {
  const words = escalationText("it");
  const { gateId } = await broker.create({ runId: null, kind: "handoff", question: "Take over", options: words.s.handoffOptions, userId: USERS.alice.uid });
  writeFileSync(join(handoffDir, "current.json"), JSON.stringify({
    id: "33333333-3333-4333-8333-333333333333", profile: "personal", reason: "Login", requestedBy: "assistant", status: "open", gateId, userId: USERS.alice.uid,
    pid: process.pid, owner: ownerIdentity(process.pid), requestedAt: new Date().toISOString(), deadline: new Date(Date.now() + 600_000).toISOString(), screen: { port: 6999 },
  }));

  const bob = await done("personal", USERS.bob);
  assert.equal(bob.status, 404, "another person's handoff is not there");
  assert.equal((await broker.list({ gateId })).gates[0].status, "pending");

  const alice = await done("personal", USERS.alice);
  assert.deepEqual([alice.status, alice.body.ok, alice.body.closed], [200, true, true], output());
  const gate = (await broker.list({ gateId })).gates[0];
  assert.equal(gate.status, "resolved");
  assert.equal(gate.resolution, words.s.handoffOptions[0]);
  assert.doesNotMatch(output(), /ReferenceError|decisionClaims/);
});
