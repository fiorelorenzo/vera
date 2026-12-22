import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateBroker } from "./gate-store.mjs";
import { createMachineAsks, MAX_PENDING, MAX_PER_HOUR } from "./machine-ask.mjs";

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
    assert.equal(gate.question, "Ship it?\n\nTwo tests are skipped.");
    assert.equal(gate.form.ask.name, "Work laptop");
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

test("questions asked at once are counted one by one, and an hour has its own limit however fast they expire", async () => {
  const { clock, asks, done } = setup();
  try {
    const burst = await Promise.all(Array.from({ length: MAX_PENDING + 5 }, (_, i) => asks.create({ machine: "laptop", question: `${i}?`, expiresMin: 1 }, ADA)));
    assert.equal(burst.filter((answer) => answer.status === 200).length, MAX_PENDING);
    let sent = MAX_PENDING;
    for (;;) {
      clock.at += 2 * 60_000;
      if ((await asks.create({ machine: "laptop", question: "again?", expiresMin: 1 }, ADA)).status !== 200) break;
      sent += 1;
    }
    assert.equal(sent, MAX_PER_HOUR);
    clock.at += 60 * 60_000;
    assert.equal((await asks.create({ machine: "laptop", question: "later?" }, ADA)).status, 200);
  } finally {
    done();
  }
});

test("a machine that may no longer ask has its questions closed, and an answer that says expired is still an answer", async () => {
  const { gates, asks, done } = setup();
  try {
    const waiting = (await asks.create({ machine: "laptop", question: "A?" }, ADA)).body.id;
    const answered = (await asks.create({ machine: "laptop", question: "B?" }, ADA)).body.id;
    await gates.resolve({ gateId: answered, resolution: "expired ones can go" });
    assert.equal((await asks.close({ machine: "laptop" }, ADA)).body.closed, 1);
    assert.equal((await asks.read({ machine: "laptop", id: waiting }, ADA)).body.status, "expired");
    assert.deepEqual((await asks.read({ machine: "laptop", id: answered }, ADA)).body.answer, "expired ones can go");
  } finally {
    done();
  }
});

test("a key that asks first: one question while it waits, one lease per yes, a no that stands, and only the machine's own", async () => {
  const { clock, gates, asks, done } = setup();
  try {
    const want = { machine: "laptop", name: "Work laptop", secret: "deploy-key" };
    const first = (await asks.lease(want, ADA)).body;
    assert.equal(first.status, "pending");
    assert.equal((await asks.lease(want, ADA)).body.id, first.id, "asked once");
    const [gate] = (await gates.list({})).gates;
    assert.deepEqual([gate.userId, gate.options, gate.form.lease.asker], ["u-ada", ["Allow once", "Deny"], "Work laptop"]);
    assert.equal((await asks.read({ machine: "desktop", id: first.id }, ADA)).status, 404);

    await gates.resolve({ gateId: first.id, resolution: "Allow once" });
    assert.equal((await asks.read({ machine: "laptop", id: first.id }, ADA)).body.status, "answered");
    assert.equal((await asks.lease(want, ADA)).body.status, "approved");
    const again = (await asks.lease(want, ADA)).body;
    assert.equal(again.status, "pending", "the yes was for one lease");

    await gates.resolve({ gateId: again.id, resolution: "Deny" });
    assert.equal((await asks.lease(want, ADA)).body.status, "denied");
    clock.at += 11 * 60_000;
    assert.equal((await asks.lease(want, ADA)).body.status, "pending");
  } finally {
    done();
  }
});
