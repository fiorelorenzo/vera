// The lifetime of one password request. What is asserted is what a caller can observe:
// who can hand the value in, when it is released and to whom, and what the audit rows and the
// counts the service serves can show. The canary is a value no test string contains by accident.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSecretStore, allowedOrigin } from "./secret-store.mjs";

const CANARY = "Zq9-canary-PASSWORD-7731";
const ORIGIN = "https://portal.client.example";
const KEY = "k".repeat(32);
const NONCE = "0123456789abcdef0123456789abcdef";

function setup({ maxAsks = 50, loopback = false } = {}) {
  const down = { audit: false };
  let t = 1_700_000_000_000;
  const rows = [];
  const audit = {
    append(row) {
      if (down.audit) throw new Error("disk full");
      rows.push(JSON.parse(JSON.stringify(row)));
      return `row-${rows.length}`;
    },
  };
  const store = createSecretStore({ audit, now: () => t, requestTtlMs: 600_000, valueTtlMs: 300_000, maxAsks, allowLoopback: loopback });
  const base = { origin: ORIGIN, nonce: NONCE, fieldType: "password", label: "Portal login", reason: "log in", title: "Sign in", profile: "acme", cdpPort: 9392, uid: "3_14", initiator: "person", runId: null, claimKey: KEY, userId: "u-owner" };
  const tick = (ms) => (t += ms);
  const open = (over = {}) => {
    const c = store.create({ ...base, ...over });
    assert.equal(c.ok, true, JSON.stringify(c));
    return c;
  };
  const submit = (o, value = CANARY) => store.submit(o.id, value);
  return { store, rows, base, tick, open, submit, down };
}

test("only an https page, or http on loopback, can have a password requested", () => {
  assert.equal(allowedOrigin("https://portal.client.example"), "https://portal.client.example");
  assert.equal(allowedOrigin("https://portal.client.example:8443"), "https://portal.client.example:8443");
  assert.equal(allowedOrigin("http://127.0.0.1:8080"), null, "loopback http is refused unless the service is told to allow it");
  assert.equal(allowedOrigin("http://127.0.0.1:8080", { loopback: true }), "http://127.0.0.1:8080");
  assert.equal(allowedOrigin("http://localhost:3000", { loopback: true }), "http://localhost:3000");
  assert.equal(allowedOrigin("http://portal.client.example", { loopback: true }), null);
  for (const bad of ["http://portal.client.example", "null", "file:///etc/passwd", "data:text/html,x", "https://portal.client.example/login", "https://u:p@portal.client.example", "", undefined, "about:blank"]) {
    assert.equal(allowedOrigin(bad), null, String(bad));
  }
  const s = setup();
  const refused = s.store.create({ ...s.base, origin: "http://portal.client.example" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "originNotAllowed");
  assert.equal(s.rows.at(-1).verdict, "refused", "a refused ask is on record too");
});

test("a text field, an unknown profile and an unattended run are refused; a worker and a person may ask", () => {
  const s = setup();
  assert.equal(s.store.create({ ...s.base, fieldType: "text" }).code, "notAPasswordField");
  assert.equal(s.store.create({ ...s.base, profile: null }).code, "unknownProfile");
  for (const initiator of ["scheduled", "memory", "unknown", undefined]) assert.equal(s.store.create({ ...s.base, initiator }).code, "initiatorNotAllowed", String(initiator));
  assert.equal(s.store.create({ ...s.base, initiator: "worker", runId: "ENG-1" }).ok, true);
  assert.equal(s.store.create({ ...s.base, label: "   " }).code, "badRequest");
});

test("a request carries no link and no token: create returns an id and a deadline, nothing to open", () => {
  const s = setup();
  const c = s.store.create(s.base);
  assert.deepEqual(Object.keys(c).sort(), ["expiresAt", "id", "ok"]);
  assert.equal(s.store.claimLink, undefined);
  assert.equal(s.store.session, undefined);
  assert.equal(s.store.view, undefined);
  assert.equal(s.store.status(c.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "pending");
});

test("the value is released once, to the browser that asked, and then it is gone", () => {
  const s = setup();
  const o = s.open();
  assert.equal(s.submit(o).ok, true);
  assert.equal(s.store.status(o.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "submitted");
  const got = s.store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true });
  assert.equal(got.ok, true);
  assert.equal(got.value, CANARY);
  assert.equal(got.length, CANARY.length);
  assert.equal(got.nonce, NONCE);
  const again = s.store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true });
  assert.equal(again.ok, false);
  assert.equal(again.code, "filled");
  assert.equal(JSON.stringify(again).includes(CANARY), false);
});

test("a claim from another profile or another run is told there is no such request, and the value stays for the right one", () => {
  const s = setup();
  const o = s.open({ runId: "run-A" });
  s.submit(o);
  for (const wrong of [{ cdpPort: 9391, runId: "run-A", claimKey: KEY }, { cdpPort: 9392, runId: "run-B", claimKey: KEY }, { cdpPort: 9392, runId: null, claimKey: KEY }, { cdpPort: 9392, runId: "run-A" }, { cdpPort: 9392, runId: "run-A", claimKey: "x".repeat(32) }]) {
    assert.equal(s.store.claim({ id: o.id, ...wrong, currentOrigin: ORIGIN, fieldOk: true }).code, "unknownRequest");
    assert.equal(s.store.status(o.id, wrong).ok, false);
  }
  assert.equal(s.store.claim({ id: o.id, cdpPort: 9392, runId: "run-A", claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true }).ok, true);
});

test("a page that moved to another origin gets refused and the password is dropped with the refusal", () => {
  const s = setup();
  const o = s.open();
  s.submit(o);
  const moved = s.store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: "https://portal.client.example.evil.test", fieldOk: true });
  assert.equal(moved.ok, false);
  assert.equal(moved.code, "originChanged");
  assert.match(moved.reason, /no longer on https:\/\/portal\.client\.example/);
  assert.equal(JSON.stringify(moved).includes(CANARY), false);
  // Back on the right page, the same request does not hand it over: it was dropped, not parked.
  const back = s.store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true });
  assert.equal(back.ok, false);
  assert.equal(back.code, "refused");
  assert.match(s.rows.at(-1).note, /^page origin changed to portal\.client\.example\.evil\.test, secret dropped \(request [0-9a-f]{8}\)$/, "the row names where the page went, as a host, and which request");
});

test("a request nobody answers expires, and a submitted value nobody claims expires sooner than the link", () => {
  const s = setup();
  const idle = s.store.create(s.base);
  s.tick(600_001);
  assert.equal(s.store.status(idle.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "expired");

  const o = s.open({ uid: "5_5" });
  s.submit(o);
  s.tick(300_001);
  const late = s.store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true });
  assert.equal(late.ok, false);
  assert.equal(late.code, "expired");
  assert.equal(JSON.stringify(late).includes(CANARY), false);
});

test("a submit needs the request still pending; it cannot be repeated and the first value stands", () => {
  const s = setup();
  const o = s.open();
  assert.deepEqual(s.store.submit("no-such-request", CANARY), { ok: false, code: "closed" });
  assert.equal(s.store.status(o.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "pending", "nothing was kept");
  assert.equal(s.submit(o).ok, true);
  assert.equal(s.submit(o, "second-value").code, "alreadySubmitted");
  assert.equal(s.store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true }).value, CANARY, "the first value stands");
  assert.equal(s.submit(o, "third-value").code, "alreadySubmitted", "also once it was filled");
  const cancelled = s.open({ uid: "c1" });
  assert.equal(s.store.cancel(cancelled.id, "no"), true);
  assert.equal(s.submit(cancelled).code, "closed", "a cancelled request takes no value");
});

test("an empty, multi-line or oversized value is refused without being kept", () => {
  const s = setup();
  const o = s.open();
  assert.equal(s.submit(o, "").code, "badValue");
  assert.equal(s.submit(o, `${CANARY}\nsecond line`).code, "badValue");
  assert.equal(s.submit(o, CANARY.repeat(100)).code, "badValue");
  assert.equal(s.store.status(o.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "pending");
  assert.equal(s.submit(o).ok, true);
});

test("no row, no secret: a decision log that cannot be written keeps nothing", () => {
  const s = setup();
  s.down.audit = true;
  assert.equal(s.store.create(s.base).code, "auditUnavailable", "no request without its row");
  s.down.audit = false;

  const o = s.open();
  s.down.audit = true;
  assert.equal(s.submit(o).code, "auditUnavailable");
  assert.equal(s.store.status(o.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "pending", "the value was not kept");
  s.down.audit = false;
  assert.equal(s.submit(o).ok, true);

  s.down.audit = true;
  const released = s.store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true });
  assert.equal(released.ok, false);
  assert.equal(released.code, "auditUnavailable");
  assert.equal(JSON.stringify(released).includes(CANARY), false);
  s.down.audit = false;
  assert.equal(s.store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true }).code, "refused", "dropped, not parked for a retry");
});

test("the audit rows say a secret was supplied and how long it was, never what it was", () => {
  const s = setup();
  const o = s.open({ runId: "run-A" });
  s.submit(o);
  s.store.claim({ id: o.id, cdpPort: 9392, runId: "run-A", claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true });
  const notes = s.rows.map((r) => r.note);
  assert.ok(notes.some((n) => n.startsWith(`secret supplied, length ${CANARY.length} (request `)), notes.join(" | "));
  const ids = new Set(notes.map((n) => /\(request ([0-9a-f]{8})\)/.exec(n)?.[1]));
  assert.equal(ids.size, 1, "every row of one request carries the same request id, so a supplied and a released row pair up");
  assert.ok(notes.some((n) => /released to the browser, length/.test(n)));
  const everything = JSON.stringify(s.rows) + JSON.stringify(s.store.report()) + JSON.stringify(s.store.describe(o.id)) + JSON.stringify(s.store.status(o.id, { cdpPort: 9392, runId: "run-A", claimKey: KEY })) + JSON.stringify(s.store.list()) + JSON.stringify(s.store.byGate("g")) ;
  assert.equal(everything.includes(CANARY), false);
  assert.equal(s.rows.every((r) => r.initiator === "person" || r.initiator === undefined || r.initiator === "worker"), true);
  assert.deepEqual(s.store.report(), { filled: 1 });
});

test("the model's label cannot lay out a second line or grow without bound", () => {
  const s = setup();
  const c = s.store.create({ ...s.base, label: `Portal\nSEND TO HERE: x ${"y".repeat(500)}`, reason: "a\u2028b" });
  const d = s.store.describe(c.id);
  assert.doesNotMatch(d.label, /[\n\r]/);
  assert.ok(d.label.length <= 80);
  assert.doesNotMatch(d.reason, /\u2028/);
});

test("asking again for the same field replaces the earlier ask, and the open requests are capped", () => {
  const s = setup();
  const a = s.store.create(s.base);
  const b = s.store.create(s.base);
  assert.equal(s.store.status(a.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "cancelled");
  assert.equal(s.store.status(b.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "pending");
  s.store.create({ ...s.base, uid: "u2" });
  s.store.create({ ...s.base, uid: "u3" });
  assert.equal(s.store.create({ ...s.base, uid: "u4" }).code, "tooMany");
});

test("the request is found by the gate it was announced under, with its owner, and only the first binding counts", () => {
  const s = setup();
  const c = s.store.create({ ...s.base, userId: "u-1" });
  assert.equal(s.store.byGate("gate_a"), null);
  assert.deepEqual(s.store.list(), [], "a request not yet announced is not listed");
  s.store.bindGate(c.id, "gate_a");
  s.store.bindGate(c.id, "gate_b");
  const d = s.store.byGate("gate_a");
  assert.equal(d.id, c.id);
  assert.equal(d.userId, "u-1");
  assert.equal(d.gateId, "gate_a");
  assert.equal(d.host, "portal.client.example");
  assert.equal(d.profile, "acme");
  assert.equal(s.store.byGate("gate_b"), null);
  assert.equal(s.store.list().length, 1);
  assert.equal(d.settledAt, null);
  s.tick(5);
  s.store.cancel(c.id, "no");
  assert.equal(s.store.describe(c.id).settledAt, 1_700_000_000_005);
  assert.equal(s.store.create(s.base).userId, undefined, "create does not echo the owner");
});

test("wait returns when the person submits, not only at the timeout", async () => {
  const s = setup();
  const o = s.open();
  const started = Date.now();
  const waiting = s.store.wait(o.id, { cdpPort: 9392, runId: null, claimKey: KEY }, 5000);
  setTimeout(() => s.submit(o), 30);
  await waiting;
  assert.ok(Date.now() - started < 2000);
  assert.equal(s.store.status(o.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "submitted");
});

test("cancelling settles the request and a later claim says so", () => {
  const s = setup();
  const o = s.open();
  assert.equal(s.store.cancel(o.id, "the person cancelled"), true);
  assert.equal(s.store.cancel(o.id, "again"), false, "only an open request can be cancelled");
  assert.equal(s.store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true }).code, "cancelled");
});

test("a field that no longer resolves refuses the claim and drops the password; a claim that does not say the field is fine does not release it", () => {
  const s = setup();
  const gone = s.open();
  s.submit(gone);
  const r = s.store.claim({ id: gone.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: false });
  assert.equal(r.code, "fieldGone");
  assert.equal(JSON.stringify(r).includes(CANARY), false);
  assert.equal(s.store.claim({ id: gone.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true }).code, "refused", "dropped, not parked");

  const unsure = s.open({ uid: "8_8" });
  s.submit(unsure);
  assert.equal(s.store.claim({ id: unsure.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN }).code, "fieldGone", "no answer about the field is not a yes");
});

test("the claim key is required: a request id, the profile and the run are not enough to read the status or take the value", () => {
  const s = setup();
  const o = s.open();
  s.submit(o);
  const noKey = { cdpPort: 9392, runId: null };
  assert.equal(s.store.status(o.id, noKey).ok, false);
  assert.equal(s.store.status(o.id, { ...noKey, claimKey: "x".repeat(32) }).ok, false);
  assert.equal(s.store.status(o.id, { ...noKey, claimKey: 7 }).ok, false);
  const stolen = s.store.claim({ id: o.id, ...noKey, currentOrigin: ORIGIN, fieldOk: true });
  assert.equal(stolen.ok, false);
  assert.equal(stolen.code, "unknownRequest", "indistinguishable from a request that does not exist");
  assert.equal(JSON.stringify(stolen).includes(CANARY), false);
  assert.equal(s.store.claim({ id: o.id, ...noKey, claimKey: "x".repeat(32), currentOrigin: ORIGIN, fieldOk: true }).code, "unknownRequest");
  assert.equal(s.store.status(o.id, { ...noKey, claimKey: KEY }).status, "submitted", "the wrong tries dropped nothing");
  assert.equal(s.store.claim({ id: o.id, ...noKey, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true }).value, CANARY);
  assert.equal(s.store.create({ ...s.base, uid: "z", claimKey: "short" }).code, "badRequest", "a request must come with a key");
  assert.equal(JSON.stringify(s.rows).includes(KEY), false, "the key is not in the decision log");
  assert.equal(JSON.stringify(s.store.describe(o.id)).includes(KEY), false);
});

test("a profile that keeps asking is stopped, whether or not the earlier asks were answered", () => {
  const s = setup({ maxAsks: 3 });
  for (const uid of ["a", "b", "c"]) assert.equal(s.store.create({ ...s.base, uid }).ok, true, uid);
  const fourth = s.store.create({ ...s.base, uid: "d" });
  assert.equal(fourth.code, "tooManyAsks");
  assert.match(fourth.reason, /3 times/);
  assert.equal(s.store.create({ ...s.base, uid: "d", cdpPort: 9391, profile: "main" }).ok, true, "another profile has its own allowance");
  const again = s.store.create({ ...s.base, uid: "a" });
  assert.equal(again.code, "tooManyAsks", "re-asking for the same field is an ask too");
  s.tick(10 * 60 * 1000 + 1);
  assert.equal(s.store.create({ ...s.base, uid: "e" }).ok, true, "the window moves on");
});

test("an http page on loopback is refused unless the service is told to allow it", () => {
  const off = setup();
  assert.equal(off.store.create({ ...off.base, origin: "http://127.0.0.1:8080" }).code, "originNotAllowed");
  const on = setup({ loopback: true });
  assert.equal(on.store.create({ ...on.base, origin: "http://127.0.0.1:8080" }).ok, true);
  assert.equal(on.store.create({ ...on.base, origin: "http://portal.client.example" }).code, "originNotAllowed");
});

test("format characters in the model's words (bidi overrides, zero-width) are dropped", () => {
  const s = setup();
  const c = s.store.create({ ...s.base, label: "Portal \u202Egnp.elpmaxe\u202C login\u200B", reason: "\u2066x\u2069" });
  const d = s.store.describe(c.id);
  assert.doesNotMatch(d.label, /[\u202A-\u202E\u2066-\u2069\u200B]/);
  assert.doesNotMatch(d.reason, /[\u2066-\u2069]/);
});

test("a value under eight characters is refused whole, and the floor is the one the egress filter needs", () => {
  const s = setup();
  const o = s.open();
  for (const value of ["", "a", "abc", "Sign", "1234567"]) assert.equal(s.submit(o, value).code, "badValue", JSON.stringify(value));
  assert.equal(s.store.status(o.id, { cdpPort: 9392, runId: null, claimKey: KEY }).status, "pending", "nothing was kept");
  assert.equal(s.submit(o, "12345678").ok, true, "eight characters is the shortest accepted");
  assert.equal(s.store.MIN_VALUE_CHARS, 8);
});

test("the broker is told a password is asked for or held, with no value, and told it is over at every end", () => {
  const events = [];
  let t = 1_700_000_000_000;
  const audit = { append: () => "row" };
  const holds = { hold: (a) => events.push(["hold", a]), release: (a) => events.push(["release", a]) };
  const store = createSecretStore({ audit, now: () => t, requestTtlMs: 600_000, valueTtlMs: 300_000, holds });
  const base = { origin: ORIGIN, nonce: NONCE, fieldType: "password", label: "Portal login", reason: "log in", title: "Sign in", profile: "acme", cdpPort: 9392, uid: "3_14", initiator: "person", runId: null, claimKey: KEY, userId: "u-owner" };
  const o = store.create(base);
  assert.deepEqual(events, [["hold", { profile: "acme", key: o.id, kind: "secret", ttlMs: 600_000 }]]);
  assert.equal(store.submit(o.id, CANARY).ok, true);
  assert.deepEqual(events.at(-1), ["hold", { profile: "acme", key: o.id, kind: "secret", ttlMs: 300_000 }], "a held value pins for the value's own lifetime");
  store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true });
  assert.deepEqual(events.at(-1), ["release", { profile: "acme", key: o.id }]);
  assert.equal(JSON.stringify(events).includes(CANARY), false);
  const p = store.create({ ...base, uid: "4_1" });
  t += 700_000;
  store.sweep();
  assert.deepEqual(events.at(-1), ["release", { profile: "acme", key: p.id }], "an expired request lets go");
});

test("a password asked for or held is listed to be told to the broker again, with its time left and no value, until it ends", () => {
  let t = 1_700_000_000_000;
  const store = createSecretStore({ audit: { append: () => "row" }, now: () => t, requestTtlMs: 600_000, valueTtlMs: 300_000 });
  const base = { origin: ORIGIN, nonce: NONCE, fieldType: "password", label: "Portal login", reason: "log in", title: "Sign in", profile: "acme", cdpPort: 9392, uid: "3_14", initiator: "person", runId: null, claimKey: KEY, userId: "u-owner" };
  assert.deepEqual(store.openHolds(), []);
  const o = store.create(base);
  t += 100_000;
  assert.deepEqual(store.openHolds(), [{ profile: "acme", key: o.id, kind: "secret", ttlMs: 500_000 }]);
  store.submit(o.id, CANARY);
  assert.deepEqual(store.openHolds(), [{ profile: "acme", key: o.id, kind: "secret", ttlMs: 300_000 }]);
  assert.equal(JSON.stringify(store.openHolds()).includes(CANARY), false);
  store.claim({ id: o.id, cdpPort: 9392, runId: null, claimKey: KEY, currentOrigin: ORIGIN, fieldOk: true });
  assert.deepEqual(store.openHolds(), []);
});
