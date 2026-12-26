// A gate belongs to the person whose request raised it. Two accounts, Alice and Bob, on one installation: a gate made for
// Alice is invisible to Bob through the broker's own filter and through `/head/ask/gate` (answered exactly like a gate that
// does not exist), answerable by Alice, and its push and its close go to Alice's devices only. An unauthenticated request is
// a 401 and a member with no capability a 403. A handoff Alice opened is Alice's: Bob is told the slot is busy and nothing of
// it, and cannot close it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, USERS, writeBrowserSecret, writeTenant, identityHeader } from "../../shared/multi-user.fixture.mjs";
import { startFakeFront } from "./fake-front.fixture.mjs";
import { createGateBroker } from "./gate-store.mjs";
import { BROWSER_GATE_KEY_HEADER } from "../../secrets/browser-gate-key.mjs";
import { escalationText } from "../../render/chat-strings.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "escalation-multi-"));
const tenantDir = join(home, "tenant");
writeTenant(tenantDir);
const gatesDir = join(home, "gates");
const keyFile = join(home, "identity.key");
const gateKeyFile = join(home, "browser-gate.key");
const GATE_KEY = "g".repeat(48);
writeFileSync(keyFile, `${KEY}\n`);
writeFileSync(gateKeyFile, `${GATE_KEY}\n`);
Object.assign(process.env, { HOME: home, VERA_TENANT_DIR: tenantDir, ESCALATION_GATES_DIR: gatesDir, VERA_IDENTITY_KEY_FILE: keyFile });
const { createGateDelivery } = await import("./gate-delivery.mjs");
const { closeGates } = await import("./gate-close.mjs");

const caller = (who, isOwner = false) => ({ userId: who.uid, email: who.email, isOwner, via: "identity" });
const alice = caller(USERS.alice);
const bob = caller(USERS.bob);
const broker = createGateBroker({ dir: () => gatesDir });

after(() => rmSync(home, { recursive: true, force: true }));

// --- the broker: the stamp, the filter, the unchanged file -----------------------------------------------

test("broker: a gate made with a user carries it, and list({ userId }) keeps that person's gates only", async () => {
  const a = await broker.create({ runId: "task-a", question: "Ship it?", options: ["ship", "hold"], userId: USERS.alice.uid });
  const b = await broker.create({ runId: "task-b", question: "Merge it?", options: ["merge", "hold"], userId: USERS.bob.uid });
  const old = await broker.create({ runId: "task-old", question: "Old?", options: ["yes", "no"] });
  const ids = async (filter) => (await broker.list({ status: "pending", ...filter })).gates.map((g) => g.id).sort();

  assert.deepEqual(await ids({ userId: USERS.alice.uid }), [a.gateId]);
  assert.deepEqual(await ids({ userId: USERS.bob.uid }), [b.gateId]);
  assert.deepEqual(await ids({ userId: null }), [old.gateId], "null asks for the unstamped ones");
  assert.deepEqual(await ids({}), [a.gateId, b.gateId, old.gateId].sort(), "no filter is the service's own view of everything");
  const listed = (await broker.list({ gateId: a.gateId })).gates[0];
  assert.equal(listed.userId, USERS.alice.uid);
  assert.equal("userId" in (await broker.list({ gateId: old.gateId })).gates[0], false);
});

test("broker: a gate made with no user is written exactly as before, with no userId in the file", async () => {
  const made = await broker.create({ runId: null, kind: "password", question: "Type it", options: ["Cancel"] });
  const record = JSON.parse(readFileSync(join(gatesDir, `${made.gateId}.json`), "utf8"));
  assert.deepEqual(Object.keys(record).sort(), ["createdAt", "id", "kind", "options", "question", "runId"]);
  const stamped = await broker.create({ runId: null, kind: "handoff", question: "Take over", options: ["Done"], userId: USERS.bob.uid });
  assert.equal(JSON.parse(readFileSync(join(gatesDir, `${stamped.gateId}.json`), "utf8")).userId, USERS.bob.uid);
  await assert.rejects(() => broker.create({ question: "x", userId: "  " }), /userId/);
});

// --- delivery: whose devices ------------------------------------------------------------------------------

function delivery() {
  const pushes = [];
  const deliver = createGateDelivery({
    push: async (...args) => { pushes.push(args); return { sent: 1 }; },
    from: () => "Vera",
    askOf: () => ({ profile: "main" }),
    handoffPath: (gate) => `/c/5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10?browser=outpost&control=1&gate=${gate.id}`,
  });
  return { deliver, pushes };
}
const gateOf = (extra = {}) => ({ id: "gate-1", runId: null, kind: "gate", question: "Ship it?", options: ["ship", "hold"], ...extra });

test("delivery: a gate is pushed to the devices of the person it is for only, and the result says who", async () => {
  const head = delivery();
  const outcome = await head.deliver(gateOf({ userId: USERS.alice.uid }));
  assert.equal(head.pushes.length, 1);
  assert.deepEqual(head.pushes[0][1], { userId: USERS.alice.uid });
  assert.equal(outcome.userId, USERS.alice.uid, "the poller records the recipient to close the notification there");
});

test("delivery: a screen handoff is pushed as a head path (no link), to the person it is for only", async () => {
  const hand = delivery();
  const outcome = await hand.deliver(gateOf({ kind: "handoff", userId: USERS.bob.uid }));
  assert.equal(hand.pushes.length, 1);
  assert.match(hand.pushes[0][0].path, /^\/c\/.*browser=outpost&control=1/);
  assert.equal(hand.pushes[0][0].url, undefined, "no link, no decision page");
  assert.deepEqual(hand.pushes[0][1], { userId: USERS.bob.uid });
  assert.deepEqual([outcome.decisionId, outcome.userId], ["head", USERS.bob.uid]);
});

test("delivery: an unstamped gate is pushed with no recipient argument", async () => {
  const solo = delivery();
  await solo.deliver(gateOf());
  assert.equal(solo.pushes[0].length, 1);
  const none = delivery();
  await none.deliver(gateOf({ kind: "password" }));
  assert.equal(none.pushes[0].length, 1);
});

test("closing: each person's answered gates are closed on that person's devices", async () => {
  const calls = [];
  const entries = [["gate-a", { decisionId: "d", userId: USERS.alice.uid, tag: "gate-a" }], ["gate-b", { decisionId: "d", userId: USERS.bob.uid, tag: "gate-b" }], ["gate-c", { decisionId: "d", tag: "gate-c" }]];
  await closeGates(entries, { close: async (...args) => { calls.push(args); }, save: () => {} });
  assert.deepEqual(calls, [[["gate-a"], { userId: USERS.alice.uid }], [["gate-b"], { userId: USERS.bob.uid }], [["gate-c"]]]);
  assert.ok(entries.every(([, rec]) => rec.closedAt));
});

// --- a handoff is its opener's -----------------------------------------------------------------------------

test("handoff: Alice's open handoff is Alice's gate, and Bob's own profile is free while Alice's is held, and cannot close it", async (t) => {
  const handoffHome = mkdtempSync(join(tmpdir(), "handoff-multi-"));
  // Two browsers of the container harness, each answering at its own port with its own bearer: Alice's `personal` and Bob's `studio`.
  const personal = await startFakeFront({ profile: "personal" });
  const studio = await startFakeFront({ profile: "studio" });
  writeTenant(join(handoffHome, "tenant"), { browserPorts: { personal: personal.port, studio: studio.port } });
  writeBrowserSecret(join(handoffHome, "clients"));
  const health = createHttpServer((_, res) => res.end(JSON.stringify({ ok: true })));
  await new Promise((r) => health.listen(0, "127.0.0.1", r));
  t.after(async () => { await personal.close(); await studio.close(); health.close(); rmSync(handoffHome, { recursive: true, force: true }); });
  const handoffGates = join(handoffHome, "gates");

  const script = `
    const { requestHandoff, endHandoff } = await import(${JSON.stringify(join(HERE, "handoff.mjs"))});
    const alice = ${JSON.stringify(alice)};
    const bob = ${JSON.stringify(bob)};
    const first = await requestHandoff({ profile: "personal", reason: "Login", requestedBy: "vera", userId: alice.userId });
    const own = await requestHandoff({ profile: "studio", reason: "Mine", requestedBy: "vera", userId: bob.userId });
    const busy = await requestHandoff({ profile: "personal", reason: "Mine", requestedBy: "vera", userId: bob.userId });
    const again = await requestHandoff({ profile: "personal", reason: "Login again", requestedBy: "vera", userId: alice.userId });
    const byBob = await endHandoff({ caller: bob });
    const byAlice = await endHandoff({ caller: alice });
    process.stdout.write(JSON.stringify({ granted: first.granted, gateId: first.gateId, deadline: first.deadline, own, busy, again, byBob, byAlice }));
    process.exit(0);
  `;
  const out = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, HOME: handoffHome, VERA_TENANT_DIR: join(handoffHome, "tenant"), VERA_CLIENTS_DIR: join(handoffHome, "clients"), ESCALATION_PORT: String(health.address().port), ESCALATION_GATES_DIR: handoffGates, NODE_TEST_CONTEXT: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}\n${stderr}`))));
  });
  const result = JSON.parse(out.trim().split("\n").pop());
  assert.equal(result.granted, true, JSON.stringify(result));
  const stored = JSON.parse(readFileSync(join(handoffGates, `${result.gateId}.json`), "utf8"));
  assert.equal(stored.userId, USERS.alice.uid, "the handoff's gate is stamped with the person who asked");
  assert.equal(result.own.granted, true, "Alice's handoff does not block Bob's profile");
  assert.equal(result.busy.granted, false);
  // The fixture's tenant speaks Italian: the words are the phrasebook's, whichever language it is.
  const words = escalationText("it");
  assert.equal(result.busy.reason, words.s.slotBusy);
  assert.doesNotMatch(result.busy.reason, /Login|personal|vera|expires|scade/, "nothing of Alice's handoff is told to Bob");
  assert.equal(result.again.reason, words.s.alreadyOpen("personal", "vera", result.deadline, "Login"), "its own person is told what they were told before");
  assert.deepEqual(result.byBob, { closed: true, profile: "studio" }, "Bob closes his own, the only one he can see");
  assert.equal(result.byAlice.closed, true);
});

// --- the service's HTTP door -------------------------------------------------------------------------------

let child;
let base;
before(async () => {
  const started = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { NODE_TEST_CONTEXT: "", BROWSER_GATE_KEY_FILE: gateKeyFile } });
  child = started.child;
  base = started.base;
});
after(() => child?.kill("SIGTERM"));

const post = async (path, body, { who, aud = "escalation", key = GATE_KEY } = {}) => {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", [BROWSER_GATE_KEY_HEADER]: key, ...(who ? identityHeader(who, aud) : {}) }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

test("HTTP /head/ask/secret: a password request is answered with browser.use, not settings.write", async () => {
  const body = { gateId: "gate-00000000-0000-4000-8000-000000000001", value: "correct horse battery" };
  assert.equal((await post("/head/ask/secret", body, { who: USERS.carol })).status, 403, "no capability");
  assert.equal((await post("/head/ask/secret", body, { who: USERS.erin })).status, 403, "settings.write alone");
  const past = await post("/head/ask/secret", body, { who: USERS.dan });
  assert.deepEqual([past.status, past.body.code], [404, "no-ask"], "browser.use alone passes the door and finds no such request");
});

// --- the head's question cards: /head/asks, /head/ask/gate ---------------------------------

const asksOf = async (who, over = {}) => (await post("/head/asks", {}, { who, ...over }));
const idsOf = (out) => out.body.asks.map((a) => a.id);

test("HTTP /head/asks: the key, then the person; a member lists their own questions only, by the kinds their role holds", async () => {
  const mine = (await broker.create({ runId: null, question: "Alice's own question?", options: ["yes", "no"], userId: USERS.alice.uid })).gateId;
  const noRun = (await broker.create({ runId: null, question: "Anything else?", options: [], userId: USERS.bob.uid })).gateId;
  assert.equal((await post("/head/asks", {}, { who: USERS.alice, key: "w".repeat(48) })).status, 403, "wrong key");
  assert.equal((await post("/head/asks", {}, { who: USERS.alice, key: "" })).status, 403, "no key");
  assert.equal((await post("/head/asks", {})).status, 401, "the key alone is not a person");
  assert.equal((await asksOf(USERS.alice, { aud: "dispatch" })).status, 401, "an identity signed for another service");
  const carol = await asksOf(USERS.carol);
  assert.deepEqual([carol.status, carol.body.asks], [200, []], "a member with no role holds neither kind: an empty list, not another's");

  const alice = await asksOf(USERS.alice);
  assert.equal(alice.status, 200);
  assert.deepEqual(idsOf(alice).filter((id) => [mine, noRun].includes(id)), [mine]);
  const row = alice.body.asks.find((a) => a.id === mine);
  assert.deepEqual([row.kind, row.status, row.question, row.options], ["gate", "pending", "Alice's own question?", ["yes", "no"]]);
  const bob = await asksOf(USERS.bob);
  assert.deepEqual(idsOf(bob).filter((id) => [mine, noRun].includes(id)), [noRun], "each sees theirs, and not the other's");
  const dan = await asksOf(USERS.dan);
  assert.equal(dan.status, 200);
  assert.deepEqual(idsOf(dan).filter((id) => [mine, noRun].includes(id)), [], "browser.use alone lists no gate");
  assert.deepEqual(idsOf(await asksOf(USERS.owner)).filter((id) => [mine, noRun].includes(id)), [], "the owner does not see a stamped question that is another's");
});

test("HTTP /head/ask/gate: another person's question is a 404, an option by position resolves once, a retry with the key replays, another key is a 409", async () => {
  const gateId = (await broker.create({ runId: null, question: "Ship it?", options: ["ship", "hold"], userId: USERS.alice.uid })).gateId;
  const tap = (over = {}) => ({ gateId, optionIndex: 0, idempotencyKey: "ask-0001-aaaa", ...over });
  assert.equal((await post("/head/ask/gate", tap())).status, 401);
  assert.equal((await post("/head/ask/gate", tap(), { who: USERS.alice, key: "w".repeat(48) })).status, 403);
  const others = await post("/head/ask/gate", tap(), { who: USERS.dan });
  assert.deepEqual([others.status, others.body.code], [404, "no-ask"], "without settings.write only a machine's question of their own can be answered");
  const own = (await broker.create({ runId: null, question: "Mine?", options: ["yes"], userId: USERS.dan.uid })).gateId;
  assert.equal((await post("/head/ask/gate", tap({ gateId: own }), { who: USERS.dan })).status, 404, "not even their own gate, unless a machine of theirs asked it");
  const machine = (await broker.create({ runId: null, question: "Ship?", options: ["yes"], userId: USERS.dan.uid, form: { ask: { machine: "laptop", name: "Laptop", expiresAt: "2100-01-01T00:00:00.000Z" } } })).gateId;
  assert.equal((await post("/head/ask/gate", tap({ gateId: machine }), { who: USERS.dan })).status, 200);
  const refused = await post("/head/ask/gate", tap(), { who: USERS.bob });
  const nothing = await post("/head/ask/gate", tap({ gateId: "gate-00000000-0000-4000-8000-000000000000" }), { who: USERS.bob });
  assert.deepEqual([refused.status, refused.body.code], [404, "no-ask"]);
  assert.deepEqual([nothing.status, nothing.body.code], [404, "no-ask"], "the same answer as a gate that is not there");
  assert.equal((await broker.list({ gateId })).gates[0].status, "pending", "Bob's tap resolved nothing");
  assert.equal((await post("/head/ask/gate", tap({ optionIndex: undefined, text: "ship" }), { who: USERS.alice })).status, 400, "a gate with options is not answered with text");

  const done = await post("/head/ask/gate", tap(), { who: USERS.alice });
  assert.deepEqual([done.status, done.body.ok, done.body.replay], [200, true, false]);
  assert.equal((await broker.list({ gateId })).gates[0].resolution, "ship");
  const replay = await post("/head/ask/gate", tap(), { who: USERS.alice });
  assert.deepEqual([replay.status, replay.body.replay], [200, true]);
  const other = await post("/head/ask/gate", tap({ optionIndex: 1, idempotencyKey: "ask-0002-bbbb" }), { who: USERS.alice });
  assert.deepEqual([other.status, other.body.code], [409, "answered"]);
  const listed = (await asksOf(USERS.alice)).body.asks.find((a) => a.id === gateId);
  assert.equal(listed?.status, "answered", "an answered question stays in the list for a minute, closed");
});

test("HTTP /head/ask/gate: a gate that offered no options is answered with a line of text", async () => {
  const gateId = (await broker.create({ runId: null, question: "What name?", options: [], userId: USERS.bob.uid })).gateId;
  assert.equal((await post("/head/ask/gate", { gateId, optionIndex: 0 }, { who: USERS.bob })).status, 400);
  assert.equal((await post("/head/ask/gate", { gateId, text: "  Orchid  " }, { who: USERS.alice })).status, 404);
  const done = await post("/head/ask/gate", { gateId, text: "  Orchid  " }, { who: USERS.bob });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await broker.list({ gateId })).gates[0].resolution, "Orchid");
});

// --- an open head learns that its questions changed from a stream, not from its next poll ----------------

/** Opens `GET /head/asks/stream` and gathers what it says; `until(text)` resolves once it is true, `close()` ends it. */
async function openAsksStream({ who, aud = "escalation", key = GATE_KEY, at = base } = {}) {
  const controller = new AbortController();
  const res = await fetch(`${at}/head/asks/stream`, { headers: { [BROWSER_GATE_KEY_HEADER]: key, ...(who ? identityHeader(who, aud) : {}) }, signal: controller.signal });
  if (res.status !== 200) {
    await res.body?.cancel();
    return { status: res.status, close: () => controller.abort() };
  }
  let text = "";
  const events = [];
  (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of res.body) {
        text += decoder.decode(chunk, { stream: true });
        for (const m of text.matchAll(/event: asks\ndata: \{\}\n\n/g)) if (!events.includes(m.index)) events.push(m.index);
      }
    } catch {
      // closed by the test
    }
  })();
  const waitFor = async (count, ms) => {
    const at = Date.now();
    while (events.length < count && Date.now() - at < ms) await new Promise((r) => setTimeout(r, 5));
    return events.length >= count;
  };
  return { status: 200, events, waitFor, close: () => controller.abort() };
}

test("HTTP /head/asks/stream: the key, then a person who can have questions", async (t) => {
  assert.equal((await openAsksStream({ who: USERS.alice, key: "w".repeat(48) })).status, 403, "wrong key");
  assert.equal((await openAsksStream({})).status, 401, "the key alone is not a person");
  assert.equal((await openAsksStream({ who: USERS.alice, aud: "dispatch" })).status, 401, "an identity signed for another service");
  const carol = await openAsksStream({ who: USERS.carol });
  t.after(() => carol.close());
  assert.equal(carol.status, 200, "a member with neither role may still have a question of their machine");
  const alice = await openAsksStream({ who: USERS.alice });
  const dan = await openAsksStream({ who: USERS.dan });
  t.after(() => {
    alice.close();
    dan.close();
  });
  assert.deepEqual([alice.status, dan.status], [200, 200], "a password request alone is a question too");
});

test("HTTP /head/asks/stream: a question another process puts in the gate store reaches the open stream in under a second", async () => {
  mkdirSync(gatesDir, { recursive: true, mode: 0o700 });
  const stream = await openAsksStream({ who: USERS.alice });
  assert.equal(stream.status, 200);
  try {
    // The service takes its baseline a moment after the stream opens.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(stream.events.length, 0, "nothing changed yet: nothing is sent");
    const created = Date.now();
    await broker.create({ runId: null, question: "Which host?", options: ["wait", "switch"], userId: USERS.alice.uid });
    assert.equal(await stream.waitFor(1, 1000), true, "the stream said nothing within a second of the gate");
    assert.ok(Date.now() - created < 1000, `took ${Date.now() - created} ms`);
  } finally {
    stream.close();
  }
});

test("HTTP /head/asks/stream: the stream says nothing while the questions do not change", async (t) => {
  // A service of its own, on an empty store with no runs: the shared one carries what every earlier test left (gates, runs, password requests),
  // and the service's own later passes over them are real changes the stream says, at times a loaded runner cannot predict.
  const quietHome = mkdtempSync(join(tmpdir(), "asks-quiet-"));
  const quietGates = join(quietHome, "gates");
  mkdirSync(quietGates, { recursive: true, mode: 0o700 });
  const quiet = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { NODE_TEST_CONTEXT: "", BROWSER_GATE_KEY_FILE: gateKeyFile, HOME: quietHome, ESCALATION_GATES_DIR: quietGates } });
  t.after(() => {
    quiet.child.kill("SIGTERM");
    rmSync(quietHome, { recursive: true, force: true });
  });
  const stream = await openAsksStream({ who: USERS.bob, at: quiet.base });
  // Closed even when an assertion fails: an open stream keeps the file's process alive until the suite's own timeout.
  t.after(() => stream.close());
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(stream.events.length, 0);
  await createGateBroker({ dir: () => quietGates }).create({ runId: null, question: "A new one?", options: ["yes", "no"], userId: USERS.bob.uid });
  assert.equal(await stream.waitFor(1, 1000), true);
});

test("HTTP /initiative/urgent: a person with no browser capability is answered, like any other of the tenant", async () => {
  const body = { key: "a".repeat(64), voice: "chat", title: "Sign the form", deadline: "2026-12-26T23:59:00Z", timeZone: "UTC" };
  assert.equal((await post("/initiative/urgent", body, { who: USERS.carol })).status, 200);
  assert.equal((await post("/initiative/urgent", body, {})).status, 401, "nobody");
});

for (const [path, body] of [
  ["/connection/sign-in", { server: "post", name: "Post", state: "ended" }],
  ["/connection/outside", { kind: "connected", name: "An app", id: "app-1" }],
]) {
  test(`HTTP ${path}: a person with no browser capability is told about their own account`, async () => {
    const out = await post(path, body, { who: USERS.carol });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal((await post(path, body, {})).status, 401, "nobody");
  });
}
