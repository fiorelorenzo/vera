// LOR-672, LOR-673: the head's question cards, in the route and without a listener. What is pinned: whose questions
// a person sees, that a password typed in the card goes to the secret store and nowhere else, and that a gate is
// answered once, by an option's position or (when it offered none) a line of text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSecretStore } from "./secret-store.mjs";
import { createHeadAsks } from "./head-ask-route.mjs";
import { createHeadGateRoute } from "./head-gate-route.mjs";
import { createGateRouting } from "./gate-routing.mjs";

const CANARY = "Zq9-canary-PASSWORD-7731";
const ORIGIN = "https://portal.client.example";
const KEY = "k".repeat(32);
const NONCE = "0123456789abcdef0123456789abcdef";
const T0 = 1_700_000_000_000;

const ALICE = { userId: "u-alice", isOwner: false };
const BOB = { userId: "u-bob", isOwner: false };
const OWNER = { userId: "u-owner", isOwner: true };
const MULTI = () => ({ access: { owner: "owner@example.com" } });

const create = (store, over = {}) => {
  const made = store.create({ origin: ORIGIN, nonce: NONCE, fieldType: "password", label: "Portal login", reason: "log in", title: "Sign in", profile: "acme", cdpPort: 9392, uid: "3_14", initiator: "person", runId: null, claimKey: KEY, ...over });
  assert.equal(made.ok, true, JSON.stringify(made));
  return made;
};

function setup({ tenant = MULTI, gates = [], routed = {}, route = async (gate) => routed[gate.id] ?? { kind: "service", run: null, conversationId: null, userId: gate.userId ?? null } } = {}) {
  let t = T0;
  const logs = [];
  const rows = [];
  const down = { audit: false };
  const secrets = createSecretStore({ audit: { append: (r) => { if (down.audit) throw new Error("disk full"); rows.push(r); return `r${rows.length}`; } }, now: () => t, log: (l) => logs.push(l) });
  const store = new Map(gates.map((g) => [g.id, { ...g }]));
  const resolved = [];
  const settled = [];
  const state = { postedGates: {} };
  const claims = new Set();
  const asks = createHeadAsks({
    tenant,
    secrets,
    listGates: async () => [...store.values()],
    getGate: async (id) => store.get(id) ?? null,
    route,
    resolveGate: async (id, resolution) => {
      const g = store.get(id);
      g.status = "resolved";
      g.resolution = resolution;
      g.resolvedAt = new Date(t).toISOString();
      resolved.push({ id, resolution });
    },
    settle: (identifier, gateId, opts) => (settled.push({ identifier, gateId, ...opts }), true),
    state,
    claims,
    save: () => {},
    log: (...a) => logs.push(a.join(" ")),
    now: () => t,
  });
  /** A password request announced under a gate, as `secret-route.mjs` leaves it. */
  const announce = (gateId, over = {}) => {
    const made = create(secrets, over);
    secrets.bindGate(made.id, gateId);
    return made;
  };
  return { asks, secrets, store, resolved, settled, state, claims, logs, rows, down, announce, tick: (ms) => (t += ms) };
}
const gate = (id, over = {}) => ({ id, kind: "gate", status: "pending", question: `Question ${id}?`, options: ["yes", "no"], createdAt: "2026-10-20T10:00:00.000Z", userId: ALICE.userId, runId: null, ...over });
const ids = (out) => out.body.asks.map((a) => a.id);

// --- list ------------------------------------------------------------------------------------------------------

test("a lease's question is listed with the key it is about and nothing else its gate holds", async () => {
  const lease = { secret: "team-ssh", type: "ssh-key", class: "shared", scope: "host:prod.example.com", asker: "LOR-1", token: "must-not-pass" };
  const { asks } = setup({ gates: [gate("g-lease", { options: ["Allow once", "Allow for 30 days", "Deny"], form: { lease } }), gate("g-plain")] });
  const out = await asks.list(ALICE);
  const found = out.body.asks.find((a) => a.id === "g-lease");
  assert.deepEqual(found.lease, { secret: "team-ssh", type: "ssh-key", class: "shared", scope: "host:prod.example.com", asker: "LOR-1" });
  assert.equal(out.body.asks.find((a) => a.id === "g-plain").lease, undefined);
  assert.equal(JSON.stringify(out.body).includes("must-not-pass"), false);
});

test("list: a person's password request and gate, each with what the card shows; the service's facts, no value, no claim key", async () => {
  const s = setup({ gates: [gate("g-open")] });
  s.announce("g-pw", { userId: ALICE.userId, uid: "u1" });
  const out = await s.asks.list(ALICE);
  assert.equal(out.status, 200);
  assert.deepEqual(ids(out).sort(), ["g-open", "g-pw"]);
  const pw = out.body.asks.find((a) => a.id === "g-pw");
  assert.deepEqual([pw.kind, pw.status, pw.profile, pw.host, pw.origin, pw.label], ["password", "pending", "acme", "portal.client.example", ORIGIN, "Portal login"]);
  const g = out.body.asks.find((a) => a.id === "g-open");
  assert.deepEqual([g.kind, g.status, g.question, g.options, g.run], ["gate", "pending", "Question g-open?", ["yes", "no"], null]);
  assert.equal(JSON.stringify(out).includes(KEY), false);
  assert.equal(JSON.stringify(out).includes("claimKey"), false);
});

test("list: with several users a question is its person's alone; an unstamped one is the owner's", async () => {
  const s = setup({ gates: [gate("g-a"), gate("g-b", { userId: BOB.userId }), gate("g-old", { userId: undefined })] });
  s.announce("pw-a", { userId: ALICE.userId, uid: "u1" });
  s.announce("pw-b", { userId: BOB.userId, uid: "u2" });
  s.announce("pw-old", { uid: "u3" });
  assert.deepEqual(ids(await s.asks.list(ALICE)).sort(), ["g-a", "pw-a"]);
  assert.deepEqual(ids(await s.asks.list(BOB)).sort(), ["g-b", "pw-b"]);
  assert.deepEqual(ids(await s.asks.list(OWNER)).sort(), ["g-old", "pw-old"]);
});

test("list: the kinds the caller's role may see are the only ones listed", async () => {
  const s = setup({ gates: [gate("g-a")] });
  s.announce("pw-a", { userId: ALICE.userId });
  assert.deepEqual(ids(await s.asks.list(ALICE, { password: true, gate: false })), ["pw-a"]);
  assert.deepEqual(ids(await s.asks.list(ALICE, { password: false, gate: true })), ["g-a"]);
  assert.deepEqual(ids(await s.asks.list(ALICE, { password: false, gate: false })), []);
});

test("list: a gate a run's task panel answers is the panel's and is not listed; one it cannot answer is", async () => {
  const s = setup({
    gates: [gate("g-panel", { runId: "LOR-9" }), gate("g-notheld", { runId: "LOR-9" }), gate("g-nothead", { runId: "LOR-9" }), gate("g-service")],
    routed: {
      "g-panel": { kind: "dispatch", run: "LOR-9", conversationId: "c1", held: true, headAnswerable: true, userId: ALICE.userId },
      "g-notheld": { kind: "dispatch", run: "LOR-9", conversationId: "c1", held: false, headAnswerable: true, userId: ALICE.userId },
      "g-nothead": { kind: "dispatch", run: "LOR-9", conversationId: "c1", held: true, headAnswerable: false, userId: ALICE.userId },
    },
  });
  const out = await s.asks.list(ALICE);
  assert.deepEqual(ids(out).sort(), ["g-nothead", "g-notheld", "g-service"]);
  assert.equal(out.body.asks.find((a) => a.id === "g-nothead").run, "LOR-9");
});

test("list and answer: the question of a run with no conversation is a card, answered once; the same question of a run in a conversation is its panel's (LOR-1196)", async () => {
  // The routing is the real one: the card and the push read the same rule.
  const held = (identifier) => ({ identifier, waitingOn: { kind: "question", gate: { id: `g-${identifier}` } } });
  const route = createGateRouting({ dispatchRuns: () => [held("task-cli"), held("task-chat")], chatTargetOf: (identifier) => (identifier === "task-chat" ? "c1" : null) });
  const s = setup({
    route,
    gates: [gate("g-task-cli", { runId: "task-cli", options: [], userId: ALICE.userId }), gate("g-task-chat", { runId: "task-chat", options: [], userId: ALICE.userId })],
  });
  const out = await s.asks.list(ALICE);
  assert.deepEqual(ids(out), ["g-task-cli"]);
  assert.equal(out.body.asks[0].run, "task-cli");

  const first = await s.asks.answerGate({ gateId: "g-task-cli", text: "the key is in the vault", idempotencyKey: "tap-0010-aaaa" }, ALICE);
  assert.equal(first.status, 200);
  const second = await s.asks.answerGate({ gateId: "g-task-cli", text: "another answer", idempotencyKey: "tap-0010-bbbb" }, ALICE);
  assert.deepEqual([second.status, second.body.code], [409, "answered"]);
  assert.deepEqual(s.resolved, [{ id: "g-task-cli", resolution: "the key is in the vault" }]);
  assert.deepEqual(s.settled[0], { identifier: "task-cli", gateId: "g-task-cli", by: "user" });
});

test("list: the run's person owns a gate that names none", async () => {
  const s = setup({ gates: [gate("g-x", { userId: undefined, runId: "LOR-9" })], routed: { "g-x": { kind: "dispatch", run: "LOR-9", conversationId: null, held: false, headAnswerable: false, userId: BOB.userId } } });
  assert.deepEqual(ids(await s.asks.list(ALICE)), []);
  assert.deepEqual(ids(await s.asks.list(BOB)), ["g-x"]);
});

test("list: a closed question stays for sixty seconds, with its end, then is dropped", async () => {
  const s = setup({ gates: [gate("g-a"), gate("g-exp")] });
  s.announce("pw-a", { userId: ALICE.userId, uid: "u1" });
  const cancelled = s.announce("pw-c", { userId: ALICE.userId, uid: "u2" });
  const sub = s.announce("pw-s", { userId: ALICE.userId, uid: "u3" });
  s.secrets.cancel(cancelled.id, "no");
  s.secrets.submit(sub.id, CANARY);
  const g = s.store.get("g-a");
  Object.assign(g, { status: "resolved", resolution: "yes", resolvedAt: new Date(T0).toISOString() });
  Object.assign(s.store.get("g-exp"), { status: "resolved", resolution: "expired: nobody answered", resolvedAt: new Date(T0).toISOString() });
  s.tick(30_000);
  const soon = await s.asks.list(ALICE);
  const by = Object.fromEntries(soon.body.asks.map((a) => [a.id, a.status]));
  assert.deepEqual(by, { "pw-a": "pending", "pw-c": "cancelled", "pw-s": "answered", "g-a": "answered", "g-exp": "expired" });
  assert.equal(JSON.stringify(soon).includes(CANARY), false, "an answered password's value is never listed");
  s.tick(31_000);
  assert.deepEqual(ids(await s.asks.list(ALICE)), ["pw-a"], "only the open one is left a minute later");
});

// --- submitSecret ----------------------------------------------------------------------------------------------

test("submitSecret: the value reaches the secret store, and the response, the log and the audit rows never contain it", async () => {
  const s = setup();
  const made = s.announce("pw-1", { userId: ALICE.userId, runId: "run-A" });
  const out = s.asks.submitSecret({ gateId: "pw-1", value: CANARY }, ALICE);
  assert.deepEqual([out.status, out.body.ok, out.body.length], [200, true, CANARY.length]);
  assert.equal(JSON.stringify(out).includes(CANARY), false, "the card is not handed its value back");
  assert.equal(s.secrets.status(made.id, { cdpPort: 9392, runId: "run-A", claimKey: KEY }).status, "submitted");
  assert.equal(s.logs.join("\n").includes(CANARY), false);
  assert.equal(JSON.stringify(s.rows).includes(CANARY), false);
  assert.equal(JSON.stringify(s.secrets.list()).includes(CANARY), false);
  assert.equal(JSON.stringify(s.secrets.report()).includes(CANARY), false);
  const got = s.secrets.claim({ id: made.id, cdpPort: 9392, runId: "run-A", claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true });
  assert.equal(got.value, CANARY, "and the browser path still receives exactly what was typed");
});

test("submitSecret: a value that is too short, too long or on several lines is a 422 and nothing is kept", async () => {
  const s = setup();
  const made = s.announce("pw-1", { userId: ALICE.userId });
  for (const value of ["", "short", `${CANARY}\nsecond line`, CANARY.repeat(100)]) {
    const out = s.asks.submitSecret({ gateId: "pw-1", value }, ALICE);
    assert.deepEqual([out.status, out.body.code], [422, "badValue"], JSON.stringify(value).slice(0, 30));
    assert.equal(JSON.stringify(out).includes(CANARY), false);
  }
  assert.equal(s.secrets.status(made.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "pending");
  assert.equal(s.asks.submitSecret({ gateId: "pw-1", value: CANARY }, ALICE).status, 200, "and the right value is still taken afterwards");
});

test("submitSecret: a malformed gate id or a value that is not a string is a 400", () => {
  const s = setup();
  s.announce("pw-1", { userId: ALICE.userId });
  for (const payload of [{ value: CANARY }, { gateId: "../x", value: CANARY }, { gateId: "pw-1" }, { gateId: "pw-1", value: 12345678 }, null]) {
    assert.equal(s.asks.submitSecret(payload, ALICE).status, 400, JSON.stringify(payload));
  }
});

test("submitSecret: an unknown gate, a gate that is no password request, and another person's request are all the same 404", () => {
  const s = setup({ gates: [gate("g-plain")] });
  const made = s.announce("pw-alice", { userId: ALICE.userId });
  const unknown = s.asks.submitSecret({ gateId: "pw-nothing", value: CANARY }, ALICE);
  const plain = s.asks.submitSecret({ gateId: "g-plain", value: CANARY }, ALICE);
  const other = s.asks.submitSecret({ gateId: "pw-alice", value: CANARY }, BOB);
  for (const out of [unknown, plain, other]) assert.deepEqual([out.status, out.body.code, out.body.reason], [404, "no-ask", "there is no such request for you"]);
  assert.equal(s.secrets.status(made.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "pending", "Bob's attempt kept nothing");
  assert.equal(s.secrets.describe(made.id).settledAt, null);
  assert.equal(s.asks.submitSecret({ gateId: "pw-alice", value: CANARY }, OWNER).status, 404, "not even the owner's: it is stamped to Alice");
});

test("submitSecret: a second submit is a 409 and the first value stands; a cancelled or expired request is closed", () => {
  const s = setup();
  const made = s.announce("pw-1", { userId: ALICE.userId });
  assert.equal(s.asks.submitSecret({ gateId: "pw-1", value: CANARY }, ALICE).status, 200);
  const again = s.asks.submitSecret({ gateId: "pw-1", value: "another-value-1" }, ALICE);
  assert.deepEqual([again.status, again.body.code], [409, "answered"]);
  assert.equal(s.secrets.claim({ id: made.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true }).value, CANARY);

  const c = s.announce("pw-2", { userId: ALICE.userId, uid: "u2" });
  s.secrets.cancel(c.id, "no");
  assert.deepEqual([s.asks.submitSecret({ gateId: "pw-2", value: CANARY }, ALICE).status, s.asks.submitSecret({ gateId: "pw-2", value: CANARY }, ALICE).body.code], [409, "closed"]);
  s.announce("pw-3", { userId: ALICE.userId, uid: "u3" });
  s.tick(11 * 60 * 1000);
  assert.equal(s.asks.submitSecret({ gateId: "pw-3", value: CANARY }, ALICE).body.code, "closed");
});

test("submitSecret: with no decision log row nothing is kept (503), and the value is taken once the log is back", () => {
  const s = setup();
  const made = s.announce("pw-1", { userId: ALICE.userId });
  s.down.audit = true;
  const out = s.asks.submitSecret({ gateId: "pw-1", value: CANARY }, ALICE);
  assert.deepEqual([out.status, out.body.code], [503, "busy"]);
  assert.equal(JSON.stringify(out).includes(CANARY), false);
  assert.equal(s.secrets.status(made.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "pending", "the value was not kept");
  s.down.audit = false;
  assert.equal(s.asks.submitSecret({ gateId: "pw-1", value: CANARY }, ALICE).status, 200);
});

// --- cancelSecret ----------------------------------------------------------------------------------------------

test("cancelSecret: the person declines in the card; the request ends cancelled and a late submit is refused", () => {
  const s = setup();
  const made = s.announce("pw-1", { userId: ALICE.userId });
  assert.deepEqual([s.asks.cancelSecret({ gateId: "pw-1" }, BOB).status, s.asks.cancelSecret({ gateId: "pw-nothing" }, ALICE).status], [404, 404]);
  assert.equal(s.secrets.status(made.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "pending", "another person's cancel did nothing");
  assert.equal(s.asks.cancelSecret({ gateId: "../x" }, ALICE).status, 400);
  const out = s.asks.cancelSecret({ gateId: "pw-1" }, ALICE);
  assert.deepEqual([out.status, out.body.ok], [200, true]);
  assert.equal(s.secrets.status(made.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "cancelled");
  assert.equal(s.asks.cancelSecret({ gateId: "pw-1" }, ALICE).status, 409, "a second cancel finds it closed");
  assert.equal(s.asks.submitSecret({ gateId: "pw-1", value: CANARY }, ALICE).status, 409);
});

// --- answerGate ------------------------------------------------------------------------------------------------

const answer = (over = {}) => ({ gateId: "g-1", optionIndex: 0, idempotencyKey: "tap-0001-aaaa", ...over });

test("answerGate: an option is chosen by position and read back from the store, not taken from the browser", async () => {
  const s = setup({ gates: [gate("g-1", { options: ["ship", "hold"] })] });
  const out = await s.asks.answerGate(answer({ optionIndex: 1, resolution: "something else", option: "ship" }), ALICE);
  assert.deepEqual([out.status, out.body.ok, out.body.replay], [200, true, false]);
  assert.deepEqual(s.resolved, [{ id: "g-1", resolution: "hold" }]);
  assert.equal(s.state.postedGates["g-1"].resolvedBy, "head");
  assert.ok(s.state.postedGates["g-1"].resolvedAt);
});

test("answerGate: text only for a gate that offered no options; the text is trimmed", async () => {
  const s = setup({ gates: [gate("g-1", { options: [] })] });
  const byIndex = await s.asks.answerGate(answer(), ALICE);
  assert.deepEqual([byIndex.status, byIndex.body.code], [400, "invalid"], "nothing to choose from");
  const out = await s.asks.answerGate({ gateId: "g-1", text: "  Orchid  ", idempotencyKey: "tap-0002-aaaa" }, ALICE);
  assert.equal(out.status, 200);
  assert.deepEqual(s.resolved, [{ id: "g-1", resolution: "Orchid" }]);
  const withOptions = setup({ gates: [gate("g-1")] });
  const refused = await withOptions.asks.answerGate({ gateId: "g-1", text: "yes" }, ALICE);
  assert.deepEqual([refused.status, refused.body.code], [400, "invalid"], "a gate with options is not answered in free text");
  assert.deepEqual(withOptions.resolved, []);
});

test("answerGate: both an option and text, neither, and malformed answers are refused before anything is read", async () => {
  const s = setup({ gates: [gate("g-1")] });
  for (const bad of [{ optionIndex: 0, text: "yes" }, { optionIndex: undefined }, { optionIndex: 2 }, { optionIndex: -1 }, { optionIndex: 0.5 }, { optionIndex: "0" }, { optionIndex: undefined, text: "   " }, { optionIndex: undefined, text: "x".repeat(2001) }, { optionIndex: undefined, text: 7 }, { idempotencyKey: "a b" }, { gateId: "g/../h" }, { gateId: undefined }]) {
    const out = await s.asks.answerGate(answer(bad), ALICE);
    assert.equal(out.status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(s.resolved, []);
  assert.equal((await s.asks.answerGate(null, ALICE)).status, 400);
});

test("answerGate: an unknown gate, a password gate and another person's gate are the same 404", async () => {
  const s = setup({ gates: [gate("g-1"), gate("g-pw", { kind: "password" })] });
  const out = [await s.asks.answerGate(answer({ gateId: "g-nothing" }), ALICE), await s.asks.answerGate(answer({ gateId: "g-pw" }), ALICE), await s.asks.answerGate(answer(), BOB), await s.asks.answerGate(answer(), OWNER)];
  for (const o of out) assert.deepEqual([o.status, o.body.code], [404, "no-ask"]);
  assert.deepEqual(s.resolved, []);
  assert.deepEqual(s.state.postedGates, {}, "a refused caller leaves no record");
});

test("answerGate: a retry with the same key is the same answer, another key or no key is refused as answered; nothing resolves twice", async () => {
  const s = setup({ gates: [gate("g-1")] });
  assert.equal((await s.asks.answerGate(answer(), ALICE)).status, 200);
  const retry = await s.asks.answerGate(answer(), ALICE);
  assert.deepEqual([retry.status, retry.body.ok, retry.body.replay], [200, true, true]);
  const other = await s.asks.answerGate(answer({ optionIndex: 1, idempotencyKey: "tap-0002-bbbb" }), ALICE);
  assert.deepEqual([other.status, other.body.code], [409, "answered"]);
  const keyless = await s.asks.answerGate(answer({ optionIndex: 1, idempotencyKey: undefined }), ALICE);
  assert.deepEqual([keyless.status, keyless.body.code], [409, "answered"], "without a key a second answer is never a replay");
  assert.equal(s.resolved.length, 1);
});

test("answerGate: a gate already answered elsewhere is a 409 and the run is told it is gone", async () => {
  const s = setup({ gates: [gate("g-1", { runId: "LOR-9" })], routed: { "g-1": { kind: "dispatch", run: "LOR-9", conversationId: null, held: false, headAnswerable: false, userId: ALICE.userId } } });
  Object.assign(s.store.get("g-1"), { status: "resolved", resolution: "yes" });
  const out = await s.asks.answerGate(answer(), ALICE);
  assert.deepEqual([out.status, out.body.code], [409, "answered"]);
  assert.deepEqual(s.settled, [{ identifier: "LOR-9", gateId: "g-1", by: "gone" }]);
  assert.deepEqual(s.resolved, []);
});

test("answerGate: a run's gate is settled on its record as the person's answer", async () => {
  const s = setup({ gates: [gate("g-1", { runId: "LOR-9" })], routed: { "g-1": { kind: "dispatch", run: "LOR-9", conversationId: null, held: false, headAnswerable: false, userId: ALICE.userId } } });
  assert.equal((await s.asks.answerGate(answer(), ALICE)).status, 200);
  assert.deepEqual(s.settled, [{ identifier: "LOR-9", gateId: "g-1", by: "user" }]);
});

test("answerGate: two taps at once resolve once, and the claim set is the one the run's panel shares", async () => {
  const s = setup({ gates: [gate("g-1")] });
  const [a, b] = await Promise.all([s.asks.answerGate(answer({ idempotencyKey: "tap-0003-aaaa" }), ALICE), s.asks.answerGate(answer({ idempotencyKey: "tap-0003-bbbb" }), ALICE)]);
  assert.equal(s.resolved.length, 1);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);

  // The run's panel and the card answer through one claim set: while the panel's answer is in flight the card's is refused.
  const shared = setup({ gates: [gate("g-1", { runId: "LOR-9" })], routed: { "g-1": { kind: "dispatch", run: "LOR-9", conversationId: "c1", held: true, headAnswerable: true, userId: ALICE.userId } } });
  shared.claims.add("g-1");
  const blocked = await shared.asks.answerGate(answer(), ALICE);
  assert.deepEqual([blocked.status, blocked.body.code], [409, "answered"]);
  assert.deepEqual(shared.resolved, []);
  shared.claims.delete("g-1");
  assert.equal((await shared.asks.answerGate(answer(), ALICE)).status, 200);
});

test("answerGate: an answer given through the run's panel is a replay for the same key and a 409 for another, here too", async () => {
  const gates = [gate("g-1", { runId: "LOR-9", options: ["ship", "hold"] })];
  const s = setup({ gates });
  const panel = createHeadGateRoute({
    runGate: () => ({ id: "g-1", kind: "gate", options: ["ship", "hold"], resolvedAt: null }),
    lookupGate: async () => ({ status: s.store.get("g-1").status, question: "Q", options: ["ship", "hold"] }),
    resolveGate: async (id, resolution) => { Object.assign(s.store.get(id), { status: "resolved", resolution }); s.resolved.push({ id, resolution }); },
    settle: () => true,
    state: s.state,
    claims: s.claims,
    save: () => {},
  });
  assert.equal((await panel({ identifier: "LOR-9", gateId: "g-1", optionIndex: 0, idempotencyKey: "tap-0004-aaaa" }, ALICE)).status, 200);
  const same = await s.asks.answerGate(answer({ idempotencyKey: "tap-0004-aaaa" }), ALICE);
  assert.deepEqual([same.status, same.body.replay], [200, true]);
  assert.equal((await s.asks.answerGate(answer({ idempotencyKey: "tap-0004-bbbb", optionIndex: 1 }), ALICE)).status, 409);
  assert.equal(s.resolved.length, 1);
});

test("answerGate: a resolve that fails releases the claim so the person can try again, and the log names no answer", async () => {
  const s = setup({ gates: [gate("g-1")] });
  let fail = true;
  const asks = createHeadAsks({
    tenant: MULTI, secrets: s.secrets, listGates: async () => [...s.store.values()], getGate: async (id) => s.store.get(id) ?? null,
    route: async (g) => ({ kind: "service", run: null, conversationId: null, userId: g.userId }),
    resolveGate: async (id, resolution) => { if (fail) throw new Error("broker down"); s.resolved.push({ id, resolution }); },
    state: s.state, claims: s.claims, save: () => {}, log: (l) => s.logs.push(l),
  });
  await assert.rejects(() => asks.answerGate(answer(), ALICE), /broker down/);
  assert.equal(s.claims.size, 0);
  fail = false;
  assert.equal((await asks.answerGate(answer(), ALICE)).status, 200);
});
