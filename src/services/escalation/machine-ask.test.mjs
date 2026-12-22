import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateBroker } from "./gate-store.mjs";
import { createMachineAsks, MAX_PENDING } from "./machine-ask.mjs";

const ADA = { userId: "u-ada" };
const SAM = { userId: "u-sam" };

function setup() {
  const root = mkdtempSync(join(tmpdir(), "machine-ask-"));
  const clock = { at: Date.parse("2026-01-01T00:00:00Z") };
  const now = () => clock.at;
  const gates = createGateBroker({ dir: () => root, now });
  const asks = createMachineAsks({ gates, tenant: () => ({}), now });
  return { root, clock, gates, asks, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("a machine's question is a gate of its person, and only that machine reads the answer", async () => {
  const { gates, asks, done } = setup();
  try {
    const made = await asks.create({ machine: "laptop", name: "Work laptop", question: "Ship it?", options: ["Yes", "No"], context: "Two tests are skipped." }, ADA);
    assert.equal(made.status, 200);
    const { id } = made.body;
    const [gate] = (await gates.list({})).gates;
    assert.equal(gate.userId, "u-ada");
    assert.equal(gate.kind, "gate");
    assert.equal(gate.question, "Ship it?\n\nTwo tests are skipped.\n\n(Work laptop)");
    assert.deepEqual(gate.options, ["Yes", "No"]);

    assert.equal((await asks.read({ machine: "laptop", id }, ADA)).body.status, "pending");
    await gates.resolve({ gateId: id, resolution: "Yes" });
    assert.deepEqual((await asks.read({ machine: "laptop", id }, ADA)).body.answer, "Yes");
    assert.equal((await asks.read({ machine: "desktop", id }, ADA)).status, 404);
    assert.equal((await asks.read({ machine: "laptop", id }, SAM)).status, 404);
  } finally {
    done();
  }
});

test("a question past its window is closed as expired, whether read or passed over", async () => {
  const { clock, gates, asks, done } = setup();
  try {
    const first = (await asks.create({ machine: "laptop", question: "A?", expiresMin: 5 }, ADA)).body.id;
    const second = (await asks.create({ machine: "laptop", question: "B?", expiresMin: 5 }, ADA)).body.id;
    clock.at += 6 * 60_000;
    assert.deepEqual((await asks.read({ machine: "laptop", id: first }, ADA)).body.status, "expired");
    assert.deepEqual([...(await asks.expireDue((await gates.list({ status: "pending" })).gates))], [second]);
    assert.equal((await gates.list({ status: "pending" })).gates.length, 0);
  } finally {
    done();
  }
});

test("a machine has a limit of questions waiting, and a malformed one is refused", async () => {
  const { asks, done } = setup();
  try {
    for (const bad of [{ question: "" }, { question: "a", options: [""] }, { question: "a", expiresMin: 0 }]) {
      assert.equal((await asks.create({ machine: "laptop", ...bad }, ADA)).status, 400);
    }
    for (let i = 0; i < MAX_PENDING; i += 1) assert.equal((await asks.create({ machine: "laptop", question: `${i}?` }, ADA)).status, 200);
    assert.equal((await asks.create({ machine: "laptop", question: "one more?" }, ADA)).status, 429);
    assert.equal((await asks.create({ machine: "desktop", question: "mine?" }, ADA)).status, 200);
  } finally {
    done();
  }
});

test("the delivery ledger is written once per surface and leaves the gate readable", async () => {
  const { root, gates, asks, done } = setup();
  try {
    const { id } = (await asks.create({ machine: "laptop", question: "A?" }, ADA)).body;
    assert.equal(await gates.recordDelivery({ gateId: id, surface: "push", ref: "tag" }), true);
    assert.equal(await gates.recordDelivery({ gateId: id, surface: "push", ref: "other" }), false);
    assert.equal((await gates.deliveries({ gateId: id })).push.ref, "tag");
    const listed = await gates.list({});
    assert.deepEqual([listed.gates.length, listed.unreadable], [1, []]);
    await gates.resolve({ gateId: id, resolution: "ok" });
    await gates.prune({ resolvedTtlMs: -1 });
    assert.deepEqual(readdirSync(root), []);
  } finally {
    done();
  }
});
