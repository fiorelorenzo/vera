// LOR-1149, LOR-1152: a run's side of the leases, without a service around it: which requests are a run's lease routes, what a run is given to ask with, and how a refusal of the broker or of the
// run itself is answered.
import test from "node:test";
import assert from "node:assert/strict";
import { BrokerError } from "@assistant/core/broker-client.mjs";
import { createRunLeases, leaseRoute } from "./run-lease.mjs";
import { egressKeyFor, egressKeyMatches, runKeyFor, runKeyMatches } from "./run-key.mjs";

const BEARER = "dispatch-bearer-".padEnd(48, "d");
const TENANT = { access: { owner: "owner@example.com" }, inbox: { senders: [{ userId: "u-bob", email: "bob@example.com" }] } };
const RUNS = {
  "LOR-1": { identifier: "LOR-1", runId: "run_1", state: "running", userId: "u-bob" },
  "LOR-2": { identifier: "LOR-2", runId: "run_2", state: "running" },
  "LOR-3": { identifier: "LOR-3", runId: "run_3", state: "failed" },
};

function make(broker = {}) {
  const asked = [];
  const fake = new Proxy({}, { get: (_, name) => async (...args) => { asked.push([name, ...args]); if (!broker[name]) throw new Error(`unexpected ${String(name)}`); return broker[name](...args); } });
  return { asked, leases: createRunLeases({ broker: fake, tenant: () => TENANT, bearer: () => BEARER, readRun: (id) => RUNS[id] ?? null }) };
}
const keyOf = (id) => runKeyFor(BEARER, RUNS[id]);

test("the routes of a run's leases, and only those: a method that is not the route's is flagged, anything else is not one", () => {
  assert.deepEqual(leaseRoute("GET", "/worker/LOR-1/secrets"), { identifier: "LOR-1", action: "grants" });
  assert.deepEqual(leaseRoute("POST", "/worker/LOR-1/leases"), { identifier: "LOR-1", action: "issue" });
  const id = `ls_${"a".repeat(24)}`;
  assert.deepEqual(leaseRoute("POST", `/worker/LOR-1/leases/${id}/value`), { identifier: "LOR-1", action: "use", id });
  assert.deepEqual(leaseRoute("POST", `/worker/LOR-1/leases/${id}/release`), { identifier: "LOR-1", action: "release", id });
  assert.equal(leaseRoute("PUT", "/worker/LOR-1/leases").method, "bad");
  assert.equal(leaseRoute("POST", "/worker/LOR-1/secrets").method, "bad");
  for (const path of ["/worker/LOR-1", "/worker/LOR-1/github-token", "/worker/LOR-1/leases/x/value", `/worker/LOR-1/leases/${id}`, "/worker/LOR-1/leases/", "/mcp", "/worker//leases"]) assert.equal(leaseRoute("POST", path), null, path);
});

test("a run is given its channel and a key that is its own and no other run's", () => {
  const { leases } = make();
  const handle = leases.handleFor(RUNS["LOR-1"], { channel: "http://127.0.0.1:8319/worker/LOR-1" });
  assert.deepEqual(Object.keys(handle), ["channel", "key", "egressKey"]);
  assert.equal(runKeyMatches(BEARER, RUNS["LOR-1"], handle.key), true);
  assert.equal(runKeyMatches(BEARER, RUNS["LOR-2"], handle.key), false);
  assert.equal(runKeyMatches(BEARER, { ...RUNS["LOR-1"], runId: "run_9" }, handle.key), false, "the same assignment dispatched again is another run");
});

test("the broker is asked as the run, for the person on its record or the owner, and never before the key and the run's life are checked", async () => {
  const { leases, asked } = make({ issue: async () => ({ lease: { id: `ls_${"b".repeat(24)}` } }), grants: async () => ({ secrets: [] }) });
  assert.equal((await leases.handle("LOR-1", "wrong", "issue", { body: { secret: "k" } })).status, 401);
  assert.equal((await leases.handle("NOPE", keyOf("LOR-1"), "grants")).status, 401);
  assert.equal((await leases.handle("LOR-1", keyOf("LOR-2"), "grants")).status, 401, "another run's key");
  assert.equal((await leases.handle("LOR-3", keyOf("LOR-3"), "grants")).status, 410, "a run that is not live");
  assert.deepEqual(asked, []);
  assert.equal((await leases.handle("LOR-1", keyOf("LOR-1"), "issue", { body: { secret: "k", ttlSec: 30, person: "x@example.com", kind: "machine" } })).status, 201);
  assert.deepEqual(asked.at(-1), ["issue", { kind: "run", run: "LOR-1", runId: "run_1", person: "bob@example.com" }, { secret: "k", ttlSec: 30 }], "what the agent says of who it is is not read");
  await leases.handle("LOR-2", keyOf("LOR-2"), "grants");
  assert.deepEqual(asked.at(-1), ["grants", { kind: "run", run: "LOR-2", runId: "run_2", person: "owner@example.com" }]);
});

test("a refusal of the broker is its status and sentence, and a broker that does not answer is a 502; an error that is not the broker's is not hidden", async () => {
  const refuse = (status, code, message) => async () => { throw new BrokerError(status, code, message); };
  for (const [status, expected] of [[404, 404], [409, 409], [429, 429], [403, 403], [503, 502]]) {
    const { leases } = make({ use: refuse(status, "x", "a sentence") });
    const answer = await leases.handle("LOR-1", keyOf("LOR-1"), "use", { id: `ls_${"c".repeat(24)}` });
    assert.deepEqual([answer.status, answer.body.error], [expected, "a sentence"]);
  }
  const { leases } = make({ release: async () => { throw new TypeError("a bug"); } });
  await assert.rejects(leases.handle("LOR-1", keyOf("LOR-1"), "release", { id: `ls_${"c".repeat(24)}` }), /a bug/);
});

test("the end of a run revokes what it holds, and a broker that does not answer is not an error of the run's end", async () => {
  const { leases, asked } = make({ revoke: async () => ({ revoked: 2 }) });
  assert.equal(await leases.endRun("LOR-1"), 2);
  assert.deepEqual(asked[0], ["revoke", { run: "LOR-1" }, { label: "run ended" }]);
  const down = make({ revoke: async () => { throw new BrokerError(503, "unavailable", "down"); } });
  assert.equal(await down.leases.endRun("LOR-1"), 0);
});

// LOR-1151: a key that asks first. The run's gate is the question; the agent asks again with its id until it is answered.
function makeAsking({ resolution = null, repoName } = {}) {
  const opened = [];
  const closed = [];
  const gate = { status: "pending", resolution: null };
  let approved = null;
  let allowed = false;
  const broker = {
    issue: async (caller, { secret, scope }) => {
      if (!allowed) throw new BrokerError(409, "approval_required", "asks first");
      return { lease: { id: `ls_${"d".repeat(24)}`, name: secret, scope } };
    },
    approve: async (what) => {
      approved = what;
      allowed = true;
      return { approval: { id: `ap_${"e".repeat(24)}` } };
    },
  };
  const fake = new Proxy({}, { get: (_, name) => async (...args) => { if (!broker[name]) throw new Error(`unexpected ${String(name)}`); return broker[name](...args); } });
  const gates = {
    open: async (args) => { opened.push(args); return "gate-1"; },
    read: async () => gate,
    close: async (...args) => { closed.push(args); },
  };
  const runs = { ...RUNS, "LOR-1": { ...RUNS["LOR-1"], ...(repoName ? { repoName } : {}) } };
  const leases = createRunLeases({ broker: fake, tenant: () => TENANT, bearer: () => BEARER, readRun: (id) => runs[id] ?? null, gates });
  return { leases, opened, closed, answer: (text) => { gate.status = "resolved"; gate.resolution = text; }, approved: () => approved, withoutGates: () => createRunLeases({ broker: fake, tenant: () => TENANT, bearer: () => BEARER, readRun: (id) => runs[id] ?? null }) };
}
const issue = (leases, body) => leases.handle("LOR-1", keyOf("LOR-1"), "issue", { body });

test("a key that asks first opens one gate on the run, the same one for the same key and scope, and the agent waits on it", async () => {
  const { leases, opened } = makeAsking({ repoName: "site" });
  const first = await issue(leases, { secret: "deploy-token" });
  assert.deepEqual([first.status, first.body.ask], [202, "gate-1"]);
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0].options, ["Allow once", "Allow for 30 days", "Deny"]);
  assert.equal(opened[0].userId, "u-bob");
  assert.deepEqual(opened[0].form, { lease: { secret: "deploy-token", scope: "repo:site", asker: "LOR-1" } }, "the gate says which key it is about, so a card can draw it");
  assert.match(opened[0].question, /"deploy-token".*the repository site/);
  assert.equal((await issue(leases, { secret: "deploy-token" })).body.ask, "gate-1");
  assert.equal((await issue(leases, { secret: "deploy-token", ask: "gate-1" })).status, 202);
  assert.equal(opened.length, 1, "the same question is not asked twice");
  // Another host is another question.
  assert.equal((await issue(leases, { secret: "deploy-token", host: "Prod.Example.com" })).status, 202);
  assert.equal(opened.length, 2);
  assert.match(opened[1].question, /the host prod\.example\.com/);
});

test("the person's yes is recorded as theirs, once or standing for the key and the scope, and then the lease is made", async () => {
  for (const [text, kind] of [["Allow once", "once"], ["Allow for 30 days", "standing"]]) {
    const f = makeAsking({ repoName: "site" });
    await issue(f.leases, { secret: "deploy-token" });
    f.answer(text);
    const done = await issue(f.leases, { secret: "deploy-token", ask: "gate-1" });
    assert.deepEqual([done.status, done.body.lease.scope], [201, "repo:site"]);
    const { person, secret, scope, caller } = f.approved();
    assert.deepEqual({ person, secret, scope, kind: f.approved().kind, run: caller.run }, { person: "bob@example.com", secret: "deploy-token", scope: "repo:site", kind, run: "LOR-1" });
    assert.deepEqual(f.closed.map((c) => [c[0], c[1]]), [["LOR-1", "gate-1"]]);
  }
});

test("a no, a gate that is gone and a run that cannot ask lease nothing and approve nothing", async () => {
  const f = makeAsking();
  await issue(f.leases, { secret: "deploy-token" });
  f.answer("Deny");
  const denied = await issue(f.leases, { secret: "deploy-token", ask: "gate-1" });
  assert.deepEqual([denied.status, denied.body.code], [403, "declined"]);
  assert.equal(f.approved(), null);
  // With no scope a standing approval is not offered, and a reply that is no option's label is a no.
  const g = makeAsking();
  await issue(g.leases, { secret: "deploy-token" });
  assert.deepEqual(g.opened[0].options, ["Allow once", "Deny"]);
  g.answer("Allow for 30 days");
  assert.equal((await issue(g.leases, { secret: "deploy-token", ask: "gate-1" })).status, 403);
  assert.equal(g.approved(), null);
  const h = makeAsking();
  const cannot = await issue(h.withoutGates(), { secret: "deploy-token" });
  assert.deepEqual([cannot.status, cannot.body.code], [409, "approval_required"]);
  assert.equal((await issue(h.leases, { secret: "deploy-token", host: "not a host!" })).status, 400);
});

test("the end of a run closes its open questions", async () => {
  const f = makeAsking();
  await issue(f.leases, { secret: "deploy-token" });
  await f.leases.endRun("LOR-1");
  assert.deepEqual(f.closed.map((c) => [c[0], c[1], c[2]]), [["LOR-1", "gate-1", "expired: the run ended"]]);
});

test("a run's egress proxy asks with a key of its own, and then the broker is told it is the proxy; the run's own key is not the proxy's and the proxy's is not the run's (LOR-1170)", async () => {
  const { leases, asked } = make({ issue: async () => ({ lease: { id: `ls_${"b".repeat(24)}` } }), grants: async () => ({ secrets: [] }) });
  const egressKey = egressKeyFor(BEARER, RUNS["LOR-1"]);
  assert.notEqual(egressKey, keyOf("LOR-1"));
  assert.equal(egressKeyMatches(BEARER, RUNS["LOR-1"], egressKey), true);
  assert.equal(egressKeyMatches(BEARER, RUNS["LOR-1"], keyOf("LOR-1")), false);
  assert.equal(egressKeyMatches(BEARER, RUNS["LOR-2"], egressKey), false, "another run's");
  assert.equal(egressKeyMatches(BEARER, { ...RUNS["LOR-1"], runId: "run_9" }, egressKey), false, "an earlier run's of the same assignment");
  assert.equal((await leases.handle("LOR-1", egressKey, "issue", { body: { secret: "k", host: "api.example.com" } })).status, 201);
  assert.deepEqual(asked.at(-1), ["issue", { kind: "run", run: "LOR-1", runId: "run_1", person: "bob@example.com", via: "egress" }, { secret: "k", scope: "host:api.example.com" }]);
  await leases.handle("LOR-1", keyOf("LOR-1"), "issue", { body: { secret: "k" } });
  assert.equal(asked.at(-1)[1].via, undefined, "the run itself is never the proxy, whatever it says");
});
