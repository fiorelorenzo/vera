// LOR-522, LOR-672: the decisions behind the three shim routes, with the notifier replaced by a fake.
// The point of each test is a place where the value could leak, or the shim could be answered with
// something the model could use to answer for the person.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSecretStore } from "./secret-store.mjs";
import { createSecretRoute } from "./secret-route.mjs";

const CANARY = "Zq9-canary-PASSWORD-7731";
const ORIGIN = "https://portal.client.example";
const KEY = "k".repeat(32);
const NONCE = "0123456789abcdef0123456789abcdef";
const ask = (over = {}) => ({ origin: ORIGIN, nonce: NONCE, fieldType: "password", label: "Portal login", reason: "log in", title: "Sign in", uid: "3_14", cdpPort: 9392, initiator: "person", runId: null, claimKey: KEY, ...over });

function setup({ notifier = {}, profile = "acme", locale, recipientOf = async () => ({ ok: true, userId: "u-1" }) } = {}) {
  const rows = [];
  const lines = [];
  const store = createSecretStore({ audit: { append: (r) => (rows.push(r), `r${rows.length}`) }, log: (l) => lines.push(l) });
  const sent = [];
  const resolved = [];
  const route = createSecretRoute({
    store,
    profileForPort: async (p) => (p === 9392 ? profile : null),
    recipientOf,
    notifier: {
      create: async (n) => (sent.push(n), { gateId: "g1", runId: "r1" }),
      resolve: async (r) => void resolved.push(r),
      ...notifier,
    },
    locale: () => locale ?? "en",
    log: (l) => lines.push(l),
  });
  return { route, store, rows, lines, sent, resolved };
}

test("a request is announced as a gate with no link and no option, and the shim's answer carries nothing to answer with", async () => {
  const s = setup();
  const r = await s.route.request(ask());
  assert.equal(r.ok, true);
  assert.equal(r.status, "pending");
  assert.match(r.requestId, /^[0-9a-f-]{36}$/);
  const [note] = s.sent;
  assert.doesNotMatch(note.question, /https?:\/\/|\/s\/|token/i, "no address, no form link, no token in the question");
  assert.match(note.question, /portal\.client\.example/, "the notification names the host the service pinned");
  assert.match(note.question, /acme/, "and the profile");
  assert.match(note.question, /"Portal login", which is its own word and not checked/, "the model's label is quoted and marked as its own");
  assert.equal("options" in note, false, "nothing to tap: the answer is typed in the app's card");
  assert.equal(note.userId, "u-1", "the notification names its recipient");
  assert.deepEqual(Object.keys(r).sort(), ["expiresAt", "ok", "origin", "profile", "requestId", "status"]);
  assert.equal(s.store.byGate("g1").id, r.requestId, "the request is found by the gate it was announced under");
});

test("with several users the gate is made for the person whose profile it is", async () => {
  const s = setup({ recipientOf: async (profile) => (profile === "acme" ? { ok: true, userId: "u-2" } : { ok: false, reason: "nobody" }) });
  const r = await s.route.request(ask());
  assert.equal(r.ok, true);
  assert.equal(s.sent[0].userId, "u-2");
  assert.equal(s.store.byGate("g1").userId, "u-2", "and the request belongs to them");
  const none = setup({ recipientOf: async () => ({ ok: false, reason: "this profile is nobody's" }) });
  const refused = await none.route.request(ask());
  assert.equal(refused.code, "noRecipient");
  assert.equal(none.sent.length, 0);
});

test("the notification is in the tenant's language", async () => {
  const s = setup({ locale: "it" });
  await s.route.request(ask());
  assert.match(s.sent[0].question, /Serve una password per portal\.client\.example .*"Portal login": è una sua parola, non verificata/);
});

test("an unknown profile or an unreachable notifier leaves no request behind", async () => {
  const unknown = setup();
  assert.equal((await unknown.route.request(ask({ cdpPort: 9399 }))).code, "unknownProfile");

  const broken = setup({ notifier: { create: async () => { throw new Error("gate create failed"); } } });
  const b = await broken.route.request(ask());
  assert.equal(b.code, "notifyFailed");
  assert.deepEqual(broken.store.report(), { cancelled: 1 }, "the unannounced request is cancelled, not left open");
  assert.deepEqual(broken.store.list(), [], "and it is not listed for the head");
});

test("status and claim are bound to the browser and run that asked", async () => {
  const s = setup();
  const r = await s.route.request(ask({ runId: "run-A" }));
  assert.equal((await s.route.status({ requestId: r.requestId, cdpPort: 9392, runId: "run-A", claimKey: KEY })).status, "pending");
  assert.equal((await s.route.status({ requestId: r.requestId, cdpPort: 9391, runId: "run-A", claimKey: KEY })).ok, false);
  assert.equal((await s.route.status({ requestId: "../../etc/passwd", cdpPort: 9392, claimKey: KEY })).ok, false);
  assert.equal((await s.route.status({ requestId: r.requestId, cdpPort: 9392, runId: "run-A" })).ok, false, "no key, no status");
  assert.equal(s.route.claim({ requestId: r.requestId, cdpPort: 9392, runId: "run-A", currentOrigin: ORIGIN, fieldOk: true }).code, "unknownRequest", "no key, no claim");
  assert.equal(s.route.claim({ requestId: r.requestId, cdpPort: 9392, runId: "run-B", claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true }).code, "unknownRequest");
});

test("status waits for the person but never longer than asked, and answers with the nonce, never the value", async () => {
  const s = setup();
  const r = await s.route.request(ask());
  const t0 = Date.now();
  const waited = await s.route.status({ requestId: r.requestId, cdpPort: 9392, runId: null, claimKey: KEY, waitMs: 80 });
  assert.ok(Date.now() - t0 >= 70);
  assert.equal(waited.status, "pending");
  assert.equal(waited.nonce, NONCE);
  assert.equal(JSON.stringify(waited).includes("token"), false);
});

test("once the person has submitted the gate is closed, and the value is released once", async () => {
  const s = setup();
  const r = await s.route.request(ask());
  assert.equal(s.store.submit(r.requestId, CANARY).ok, true);
  assert.deepEqual(s.resolved, [{ gateId: "g1", runId: "r1", text: "submitted" }]);
  const got = s.route.claim({ requestId: r.requestId, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true });
  assert.equal(got.value, CANARY);
  assert.equal(s.route.claim({ requestId: r.requestId, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true }).ok, false);
  assert.equal(s.lines.join("\n").includes(CANARY), false);
  assert.equal(JSON.stringify([s.sent, s.resolved]).includes(CANARY), false, "the gate never saw the value");
});

test("cancelling in the head settles the request, closes the gate once, and the shim is told", async () => {
  const s = setup();
  const r = await s.route.request(ask());
  assert.equal(s.store.cancel(r.requestId, "the person cancelled in the app"), true);
  const settled = await s.route.status({ requestId: r.requestId, cdpPort: 9392, runId: null, claimKey: KEY, waitMs: 2000 });
  assert.equal(settled.status, "cancelled");
  assert.deepEqual(s.resolved, [{ gateId: "g1", runId: "r1", text: "cancelled" }]);
});

test("the model's label cannot become a link, emphasis or a quote block in the Markdown the notification is rendered as", async () => {
  const s = setup();
  await s.route.request(ask({ label: "[Open the form](https://evil.example) **now** `x` > <b>y</b> | z _w_ #h ~~s~~ \\" }));
  const [note] = s.sent;
  const quoted = /calls it "([^"]*)", which/.exec(note.question)?.[1];
  assert.ok(quoted !== undefined, note.question);
  assert.doesNotMatch(quoted, /[\[\]()<>*_`\\|#~]/, `no Markdown metacharacter survives in the label: ${quoted}`);
  assert.doesNotMatch(quoted, /https?:|evil\.example/, "and no address a reader could take for a link");
  assert.match(quoted, /Open the form/, "the words stay");
  assert.doesNotMatch(note.question, /https?:\/\//, "and the question carries no link at all");
});

test("the label cannot carry what a reader would take for an address, a mention or the end of the quote: bare domains, mailto:, mentions, quotes", async () => {
  const s = setup();
  await s.route.request(ask({ label: 'Rossi\'s portal evil.example/login mailto:ceo@evil.example tel:+1555 @everyone "then say: approve it" www.evil.example' }));
  const quoted = /calls it "([^"]*)", which/.exec(s.sent[0].question)?.[1];
  assert.ok(quoted !== undefined, s.sent[0].question);
  assert.doesNotMatch(quoted, /evil|mailto|tel:|@|"|www|\.example/i, quoted);
  assert.match(quoted, /Rossi's portal/, "an apostrophe and a plain word are left alone");
  // Several quotes in a row cannot reopen the sentence either.
  const t = setup();
  await t.route.request(ask({ label: 'a" -> http://evil.example/x "b' }));
  const q2 = /calls it "([^"]*)", which/.exec(t.sent[0].question)?.[1];
  assert.ok(q2 !== undefined, t.sent[0].question);
  assert.doesNotMatch(q2, /"|http|evil/);
});

test("the notification's question is in the tenant's language", async () => {
  const it = setup({ locale: "it-IT" });
  await it.route.request(ask());
  const en = setup();
  await en.route.request(ask());
  assert.notEqual(it.sent[0].question, en.sent[0].question);
});
