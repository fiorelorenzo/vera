// A handoff opened for a person (by their agent on a connected machine, Vera, a worker) is the person's to take. Their
// "take control" on the profile is attached to it, not a second handoff the first one refuses; answering it ends the agent's wait; a profile
// held by somebody else, or by anyone but the person, still refuses and says who holds it. Drives the real `requestHandoff` in a child process
// against a fake browser front (the container adapter's own door, over a real socket), a fake health endpoint and a real gate store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { USERS, writeBrowserSecret, writeTenant } from "../../shared/multi-user.fixture.mjs";
import { escalationText } from "../../render/chat-strings.mjs";
import { startFakeFront } from "./fake-front.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

async function runChild(t, script) {
  const home = mkdtempSync(join(tmpdir(), "handoff-attach-"));
  const front = await startFakeFront();
  const tenantDir = join(home, "tenant");
  writeTenant(tenantDir, { browserPorts: { personal: front.port, studio: 59394 } });
  writeBrowserSecret(join(home, "clients"));
  const health = createServer((_, res) => res.end(JSON.stringify({ ok: true })));
  await new Promise((r) => health.listen(0, "127.0.0.1", r));
  t.after(async () => {
    await front.close();
    health.close();
    rmSync(home, { recursive: true, force: true });
  });
  const gates = join(home, "gates");
  const out = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, HOME: home, VERA_TENANT_DIR: tenantDir, VERA_CLIENTS_DIR: join(home, "clients"), ESCALATION_PORT: String(health.address().port), ESCALATION_GATES_DIR: gates, NODE_TEST_CONTEXT: "", LIBRECHAT_INBOX_URL: "http://127.0.0.1:1/api/tenant/inbox", LIBRECHAT_PUSH_FILE: join(home, "push.json") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}\n${stderr}`))));
  });
  const files = readdirSync(gates).filter((f) => /^gate-.*\.json$/.test(f));
  return { result: JSON.parse(out.trim().split("\n").pop()), front, gates: files.map((f) => JSON.parse(readFileSync(join(gates, f), "utf8"))), state: join(home, ".local/state/agent-handoff") };
}

const alice = USERS.alice.uid;
const bob = USERS.bob.uid;

test("the person's take-control attaches to the handoff their agent opened; nobody else's, and nobody but the person, can", async (t) => {
  const script = `
    const { requestHandoff } = await import(${JSON.stringify(join(HERE, "handoff.mjs"))});
    const ask = (over) => requestHandoff({ userId: "u-owner", profile: "personal", reason: "Sign in to Buffer", ...over });
    const strip = ({ outcome, ...rest }) => rest;
    const agent = await ask({ requestedBy: "machine:ada-laptop", userId: ${JSON.stringify(alice)} });
    const taken = await ask({ requestedBy: "person", userId: ${JSON.stringify(alice)} });
    const takenAgain = await ask({ requestedBy: "person", userId: ${JSON.stringify(alice)} });
    const byBob = await ask({ requestedBy: "person", userId: ${JSON.stringify(bob)} });
    const elsewhere = await requestHandoff({ userId: "u-owner", profile: "studio", reason: "Mine", requestedBy: "person", userId: ${JSON.stringify(alice)} });
    const byAssistant = await ask({ requestedBy: "vera", userId: ${JSON.stringify(alice)} });
    process.stdout.write(JSON.stringify({ agent: strip(agent), taken, takenAgain, byBob, elsewhere, byAssistant }));
    process.exit(0);
  `;
  const { result, front, gates, state } = await runChild(t, script);
  const words = escalationText("it");
  const { agent } = result;
  assert.equal(agent.granted, true, JSON.stringify(agent));

  for (const taken of [result.taken, result.takenAgain]) {
    assert.deepEqual(
      [taken.granted, taken.attached, taken.id, taken.gateId, taken.deadline],
      [true, true, agent.id, agent.gateId, agent.deadline],
      "the person is attached to the handoff their agent opened, whose gate and deadline stay",
    );
  }
  assert.equal(gates.length, 1, "no second gate was made for the person");
  assert.equal(front.calls.filter((c) => c.action === "open").length, 1, "the browser's screen was opened once");
  const record = JSON.parse(readFileSync(join(state, "by-profile/personal.json"), "utf8"));
  assert.deepEqual([record.id, record.status, record.requestedBy, record.userId], [agent.id, "open", "machine:ada-laptop", alice], "the record is still the agent's");

  assert.deepEqual([result.byBob.granted, result.byBob.reason], [false, words.s.slotBusy], "another person's handoff is not theirs to take, and is not described to them");
  assert.equal(result.elsewhere.granted, false, "the fixture runs one front: the other profile's browser is not running");
  assert.ok(!result.elsewhere.reason.includes("Sign in to Buffer"), `another profile's handoff does not hold this one: ${result.elsewhere.reason}`);
  assert.deepEqual(
    [result.byAssistant.granted, result.byAssistant.reason],
    [false, words.s.alreadyOpen("personal", "machine:ada-laptop", agent.deadline, "Sign in to Buffer")],
    "only the person's own take-control attaches: another agent asking for the same profile is refused",
  );
});

test("answering the handoff the person attached to ends the agent's wait", async (t) => {
  const script = `
    const { requestHandoff } = await import(${JSON.stringify(join(HERE, "handoff.mjs"))});
    const { served } = await import(${JSON.stringify(join(HERE, "served.mjs"))});
    const agent = await requestHandoff({ userId: "u-owner", profile: "personal", reason: "Sign in to Buffer", requestedBy: "machine:ada-laptop", userId: ${JSON.stringify(alice)} });
    const taken = await requestHandoff({ userId: "u-owner", profile: "personal", reason: "panel", requestedBy: "person", userId: ${JSON.stringify(alice)} });
    // What the screen's "I'm done" does for a handoff somebody else asked for: it answers the handoff's own gate.
    await served().gateBroker.resolve({ gateId: taken.gateId, resolution: "I'm done" });
    const outcome = await agent.outcome;
    process.stdout.write(JSON.stringify({ attached: taken.attached, outcome }));
    process.exit(0);
  `;
  const { result, state } = await runChild(t, script);
  assert.equal(result.attached, true);
  assert.equal(result.outcome.resumed, true, "the agent's wait ended with the person's answer");
  const record = JSON.parse(readFileSync(join(state, "by-profile/personal.json"), "utf8"));
  assert.deepEqual([record.status, record.requestedBy, record.screen], ["resumed", "machine:ada-laptop", null]);
});

test("a handoff with no stamp (an install that has no user ids) is the owner's: the owner attaches to it and nobody else does", async (t) => {
  const script = `
    const { requestHandoff } = await import(${JSON.stringify(join(HERE, "handoff.mjs"))});
    const ask = (over) => requestHandoff({ userId: "u-owner", profile: "personal", reason: "Sign in to Buffer", ...over });
    const agent = await ask({ requestedBy: "vera" });
    const byOwner = await ask({ requestedBy: "person", userId: ${JSON.stringify(USERS.owner.uid)} });
    const byAlice = await ask({ requestedBy: "person", userId: ${JSON.stringify(alice)} });
    process.stdout.write(JSON.stringify({ agent: agent.id, byOwner, byAlice }));
    process.exit(0);
  `;
  const { result } = await runChild(t, script);
  assert.deepEqual([result.byOwner.granted, result.byOwner.attached, result.byOwner.id], [true, true, result.agent]);
  assert.deepEqual([result.byAlice.granted, result.byAlice.reason], [false, escalationText("it").s.slotBusy]);
});
