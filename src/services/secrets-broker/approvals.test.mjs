// A grant that asks first lends only against an approval (once, or standing for one key and one scope for 30 days), and a withdrawn standing approval makes the next lease ask again.
import test from "node:test";
import assert from "node:assert/strict";
import { BrokerError } from "../../secrets/broker-client.mjs";
import { OWNER, PEER, VALUE, makeBroker } from "./broker.fixture.mjs";
import { ONCE_MS, STANDING_MS } from "./leases.mjs";

const fixture = (t) => {
  const f = makeBroker();
  t.after(() => f.cleanup());
  return f;
};
const refused = (status, code) => (err) => err instanceof BrokerError && err.status === status && err.code === code;
const JOB = (over = {}) => ({ kind: "job", job: "scheduled-1", person: OWNER, allowed: ["ask-key", "deploy-token"], ...over });
const HOST = "host:prod.example.com";

test("a key whose grant asks is not lent without an approval, and a key that does not ask is lent as before", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.broker.issue(PEER(), { secret: "ask-key" }), refused(409, "approval_required"));
  assert.equal((await f.broker.issue(PEER(), { secret: "deploy-token" })).lease.state, "active");
  assert.equal(f.auditText().includes(VALUE), false);
  const entry = f.auditText().trim().split("\n").map((line) => JSON.parse(line)).find((e) => e.target === "ask-key");
  assert.equal(entry.outcome, "denied");
  assert.equal(entry.detail.reason, "asks first");
});

test("a yes to one lease is used by the caller that was asked, once, and not by another machine or later than five minutes", async (t) => {
  const f = fixture(t);
  const { approval } = await f.broker.approve({ person: OWNER, caller: PEER(), secret: "ask-key", kind: "once" }, { label: "task panel" });
  assert.equal(approval.kind, "once");
  assert.equal(Date.parse(approval.expiresAt) - f.now(), ONCE_MS);
  await assert.rejects(f.broker.issue(PEER({ machine: "ci-2" }), { secret: "ask-key" }), refused(409, "approval_required"));
  const { lease } = await f.broker.issue(PEER(), { secret: "ask-key" });
  assert.deepEqual(lease.approval, { kind: "once", id: approval.id });
  assert.equal((await f.broker.use(PEER(), lease.id)).value, `${VALUE}-ask`);
  await assert.rejects(f.broker.issue(PEER(), { secret: "ask-key" }), refused(409, "approval_required"));
  await f.broker.approve({ person: OWNER, caller: PEER(), secret: "ask-key", kind: "once" });
  f.tick(ONCE_MS + 1000);
  await assert.rejects(f.broker.issue(PEER(), { secret: "ask-key" }), refused(409, "approval_required"));
  assert.equal((await f.broker.approvals({ state: "active" })).approvals.length, 0);
});

test("a standing approval for one key and one scope lets a scheduled chat lease it unattended for 30 days, and a withdrawn one makes the next lease ask", async (t) => {
  const f = fixture(t);
  const { approval } = await f.broker.approve({ person: OWNER, secret: "ask-key", kind: "standing", scope: HOST }, { label: "task panel", email: OWNER });
  assert.equal(Date.parse(approval.expiresAt) - f.now(), STANDING_MS);
  // The scheduled chat is a sandbox job; it names the host it is for.
  const first = await f.broker.issue(JOB(), { secret: "ask-key", scope: HOST, allowJob: true });
  assert.deepEqual(first.lease.approval, { kind: "standing", id: approval.id });
  assert.equal(first.lease.scope, HOST);
  // The same approval serves the next run of the schedule, another holder of the same person.
  await f.broker.issue(JOB({ job: "scheduled-2" }), { secret: "ask-key", scope: HOST, allowJob: true });
  // Another host, or none, is not what was approved.
  await assert.rejects(f.broker.issue(JOB(), { secret: "ask-key", scope: "host:staging.example.com", allowJob: true }), refused(409, "approval_required"));
  await assert.rejects(f.broker.issue(JOB(), { secret: "ask-key", allowJob: true }), refused(409, "approval_required"));
  assert.equal((await f.broker.approvals({ person: OWNER })).approvals[0].uses, 2);
  // Withdrawn: the lease lent under it ends and the next one asks.
  await f.broker.withdraw(approval.id, { label: "settings", email: OWNER });
  assert.equal((await f.broker.list({ job: "scheduled-1" })).leases[0].state, "revoked");
  await assert.rejects(f.broker.issue(JOB(), { secret: "ask-key", scope: HOST, allowJob: true }), refused(409, "approval_required"));
  assert.equal((await f.broker.approvals()).approvals[0].state, "withdrawn");
});

test("there is nothing to approve on a key that does not ask", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.broker.approve({ person: OWNER, caller: PEER(), secret: "deploy-token", kind: "once" }), refused(409, "not_asked"));
  await assert.rejects(f.broker.approve({ person: OWNER, secret: "deploy-token", kind: "standing", scope: HOST }), refused(409, "not_asked"));
});

test("a standing approval ends by its clock after 30 days, is renewed by asking again, is for one scope, and is the person's own", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.broker.approve({ person: OWNER, secret: "ask-key", kind: "standing" }), refused(400, "invalid"));
  await assert.rejects(f.broker.approve({ person: OWNER, secret: "ask-key", kind: "standing", scope: "elsewhere" }), refused(400, "invalid"));
  // A personal key of another person is not there for this one, an administrator included.
  await assert.rejects(f.broker.approve({ person: OWNER, secret: "keeper-own", kind: "standing", scope: HOST }), refused(404, "not_found"));
  const { approval } = await f.broker.approve({ person: OWNER, secret: "ask-key", kind: "standing", scope: HOST });
  f.tick(STANDING_MS - 1000);
  const renewed = (await f.broker.approve({ person: OWNER, secret: "ask-key", kind: "standing", scope: HOST })).approval;
  assert.equal(renewed.id, approval.id);
  f.tick(STANDING_MS - 1000);
  assert.equal((await f.broker.issue(JOB(), { secret: "ask-key", scope: HOST, allowJob: true })).lease.state, "active");
  f.tick(2000 + STANDING_MS);
  await assert.rejects(f.broker.issue(JOB(), { secret: "ask-key", scope: HOST, allowJob: true }), refused(409, "approval_required"));
  assert.ok(f.auditText().includes('"approval.expire"'));
});

test("a standing approval survives a restart of the broker", async (t) => {
  const f = fixture(t);
  const { approval } = await f.broker.approve({ person: OWNER, secret: "ask-key", kind: "standing", scope: HOST });
  const again = f.reopen();
  assert.equal((await again.issue(JOB(), { secret: "ask-key", scope: HOST, allowJob: true })).lease.approval.id, approval.id);
});
