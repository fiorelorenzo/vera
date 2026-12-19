// The keys a run uses without holding them: an `aws` key is exchanged for STS credentials at each use and its own value never leaves the broker, the minting stops when the lease ends or the run does, and a
// connection string that can write is lent to a run only against the person's yes while a read-only one is lent at once.
import test from "node:test";
import assert from "node:assert/strict";
import { BrokerError } from "../../secrets/broker-client.mjs";
import { DSN_READ_ONLY, DSN_WRITABLE, LONG_KEY, OWNER, PEER, ROLE_ARN, addCloudSecrets, fakeSts, makeBroker, stsAnswer } from "./broker.fixture.mjs";

const refused = (status, code) => (err) => err instanceof BrokerError && err.status === status && err.code === code;
const JOB = (over = {}) => ({ kind: "job", job: "ws-000000000001", person: OWNER, allowed: ["aws-role", "aws-user", "aws-ask", "db-readonly", "db-writable"], ...over });
const ISSUE = { allowJob: true };
const HOST = "host:db.example.test";

function fixture(t, answer) {
  const sts = fakeSts(answer);
  const f = makeBroker({ fetch: sts.fetch });
  addCloudSecrets(f);
  t.after(() => f.cleanup());
  return { f, sts };
}
/** Everything the broker said or wrote, for the one question every test asks: where did the long key go. */
const heldKey = (f, ...answers) => [f.auditText(), JSON.stringify(answers)].some((text) => text.includes(LONG_KEY.secretAccessKey) || text.includes(LONG_KEY.accessKeyId));

test("a job leases an aws key and reads STS credentials made from it just then: the role, the policy and the session are the key's, and the key is in nothing the broker says", async (t) => {
  const { f, sts } = fixture(t);
  const got = await f.broker.issue(JOB(), { secret: "aws-role", reveal: true, ...ISSUE });
  assert.equal(got.type, "aws");
  assert.deepEqual(JSON.parse(got.value), { Version: 1, AccessKeyId: "ASIAFIXTURE1", SecretAccessKey: "fixture-session-secret-1", SessionToken: "fixture-session-token-1", Expiration: "2026-12-04T10:15:00Z" });
  assert.equal(sts.calls.length, 1);
  const { params, url } = sts.calls[0];
  assert.equal(url, "https://sts.eu-west-1.amazonaws.com/");
  assert.deepEqual([params.get("Action"), params.get("RoleArn"), params.get("RoleSessionName"), params.get("DurationSeconds")], ["AssumeRole", ROLE_ARN, `vera-${got.lease.id}`, "1800"]);
  assert.match(params.get("Policy"), /s3:ListBucket/);
  assert.equal(Date.parse(got.lease.expiresAt) - f.now(), 1_800_000, "the lease is as long as the credentials: the key's own duration when none is asked");
  // A second read of the same lease is a second exchange, so a long run refreshes within the lease.
  const again = await f.broker.use(JOB(), got.lease.id, ISSUE);
  assert.equal(JSON.parse(again.value).AccessKeyId, "ASIAFIXTURE2");
  assert.equal(sts.calls.length, 2);
  assert.ok(!heldKey(f, got, again, await f.broker.list(), await f.broker.grants(JOB(), ISSUE), await f.broker.access()), "neither the id nor the secret of the long key is in an answer or in the audit chain");
  const audit = f.auditText().trim().split("\n").map((line) => JSON.parse(line));
  const use = audit.filter((e) => e.action === "lease.use" && e.target === "aws-role");
  assert.equal(use.length, 2);
  assert.deepEqual(use[0].detail.sts, { mode: "assume-role", expiration: "2026-12-04T10:15:00Z" });
});

test("a key with no role is a session token of its user, and the length asked is kept between the 15 minutes STS cannot go under and the key's own limit", async (t) => {
  const { f, sts } = fixture(t);
  const lasts = async (secret, ttlSec) => {
    const { lease } = await f.broker.issue(JOB(), { secret, ttlSec, ...ISSUE });
    return Date.parse(lease.expiresAt) - f.now();
  };
  assert.equal(await lasts("aws-user", undefined), 900_000, "a key that says no duration lives the 15 minutes");
  assert.equal(await lasts("aws-role", 60), 900_000, "less than STS can make is the least it can make");
  assert.equal(await lasts("aws-role", 1200), 1_200_000);
  assert.equal(await lasts("aws-role", 999_999), 1_800_000, "more than the key allows is what it allows");
  await f.broker.use(JOB(), (await f.broker.issue(JOB(), { secret: "aws-user", ...ISSUE })).lease.id, ISSUE);
  assert.deepEqual([...sts.calls.at(-1).params.keys()].sort(), ["Action", "DurationSeconds", "Version"]);
  assert.equal(sts.calls.at(-1).params.get("Action"), "GetSessionToken");
});

test("a lease that was given back, ran out or was revoked with its run mints nothing more, and neither does a key whose grant was taken away", async (t) => {
  const { f, sts } = fixture(t);
  const minted = () => sts.calls.length;
  const token = (await f.broker.mintJob({ person: OWNER, job: "ws-0000000000a1", secrets: ["aws-role", "aws-user"] })).token;
  const job = f.broker.jobCaller(token, OWNER);
  const { lease: released } = await f.broker.issue(job, { secret: "aws-role", allowJob: true });
  const { lease: running } = await f.broker.issue(job, { secret: "aws-role", allowJob: true });
  const { lease: shortLived } = await f.broker.issue(job, { secret: "aws-user", ttlSec: 900, allowJob: true });
  assert.equal(minted(), 0, "a lease alone makes nothing: the exchange is at a use");
  await f.broker.use(job, running.id, ISSUE);
  assert.equal(minted(), 1);
  // Given back: its holder is done with it.
  await f.broker.release(job, released.id, ISSUE);
  await assert.rejects(f.broker.use(job, released.id, ISSUE), refused(409, "lease_ended"));
  // Ran out: the clock ends it before anything is asked of AWS.
  f.tick(901_000);
  await assert.rejects(f.broker.use(job, shortLived.id, ISSUE), refused(409, "lease_ended"));
  assert.equal(minted(), 1, "not one request to AWS for a lease that was over");
  // The run ends: the token and every lease it holds go, and the lease that was still alive cannot be refreshed.
  const { lease: last } = await f.broker.issue(job, { secret: "aws-role", allowJob: true });
  assert.deepEqual(await f.broker.revokeJob("ws-0000000000a1", { label: "workspace run" }), { revoked: 2 });
  await assert.rejects(f.broker.use(job, last.id, ISSUE), refused(409, "lease_ended"));
  await assert.rejects(f.broker.use(job, running.id, ISSUE), refused(409, "lease_ended"));
  assert.equal(f.broker.jobCaller(token, OWNER), null, "the token is over too, so there is no new lease either");
  assert.equal(minted(), 1);
  // A grant taken away ends the lease at its next use, before the exchange.
  const other = JOB({ job: "ws-0000000000a2" });
  const { lease: kept } = await f.broker.issue(other, { secret: "aws-role", ...ISSUE });
  f.edit((text) => text.replace("  aws-role:\n    file: secrets/aws-role.secret\n    type: aws\n    owner: admin@example.com\n    grants:\n      - { person: admin@example.com, surface: sandbox }\n", "  aws-role:\n    file: secrets/aws-role.secret\n    type: aws\n    owner: admin@example.com\n    grants:\n      - { person: admin@example.com, surface: machine:ci-9 }\n"));
  await assert.rejects(f.broker.use(other, kept.id, ISSUE), refused(404, "not_found"));
  assert.equal(minted(), 1);
});

test("an aws key a machine reads is the credentials too, so no surface is ever given the key itself", async (t) => {
  const { f } = fixture(t);
  const got = await f.broker.issue(PEER(), { secret: "aws-role", reveal: true });
  assert.equal(JSON.parse(got.value).AccessKeyId, "ASIAFIXTURE1");
  assert.ok(!heldKey(f, got));
});

test("AWS refusing to make credentials is a recorded failure with no lease behind it and no key in it, and the next try is made again", async (t) => {
  let down = true;
  const { f, sts } = fixture(t, (n) => (down ? { status: 403, text: "<ErrorResponse><Error><Code>AccessDenied</Code><Message>no</Message></Error></ErrorResponse>" } : { status: 200, text: stsAnswer(n) }));
  await assert.rejects(f.broker.issue(JOB(), { secret: "aws-role", reveal: true, ...ISSUE }), refused(502, "mint_failed"));
  assert.deepEqual((await f.broker.list({ secret: "aws-role" })).leases.map((lease) => lease.state), ["revoked"], "a lease whose first use failed is ended: nothing is left alive");
  const failed = f.auditText().trim().split("\n").map((line) => JSON.parse(line)).find((e) => e.outcome === "failed");
  assert.match(failed.detail.reason, /AccessDenied/);
  // A lease made without reveal whose use fails stays usable: the next use asks AWS again.
  const { lease } = await f.broker.issue(JOB(), { secret: "aws-role", ...ISSUE });
  await assert.rejects(f.broker.use(JOB(), lease.id, ISSUE), refused(502, "mint_failed"));
  down = false;
  assert.equal(JSON.parse((await f.broker.use(JOB(), lease.id, ISSUE)).value).AccessKeyId, `ASIAFIXTURE${sts.calls.length}`);
  assert.ok(!heldKey(f));
});

/** An STS that holds each answer until `open()` is called, so a test has requests in flight. */
function held() {
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  return { gate, open, answer: async (n) => (await gate, { status: 200, text: stsAnswer(n) }) };
}

test("one yes to one lease lends one lease even when several asks are in flight while STS answers, and the cap counts them", async (t) => {
  const h = held();
  const { f, sts } = fixture(t, h.answer);
  await f.broker.approve({ person: OWNER, caller: JOB(), secret: "aws-ask", kind: "once" }, { label: "task panel" });
  const asks = [1, 2, 3].map(() => f.broker.issue(JOB(), { secret: "aws-ask", reveal: true, ...ISSUE }));
  const pending = Promise.allSettled(asks);
  await new Promise((resolve) => setImmediate(resolve));
  h.open();
  const results = await pending;
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "exactly one lease for the one yes");
  for (const r of results.filter((x) => x.status === "rejected")) assert.ok(refused(409, "approval_required")(r.reason));
  assert.equal(sts.calls.length, 1, "AWS was asked once");
  // The cap is on leases made, not on leases whose credentials have arrived.
  const h2 = held();
  const second = fixture(t, h2.answer);
  const burst = Promise.allSettled(Array.from({ length: 40 }, () => second.f.broker.issue(JOB(), { secret: "aws-user", reveal: true, ...ISSUE })));
  await new Promise((resolve) => setImmediate(resolve));
  h2.open();
  const done = await burst;
  assert.equal(done.filter((r) => r.status === "fulfilled").length, 32);
  assert.equal(second.sts.calls.length, 32);
});

test("a lease given back, or a run ended, while STS is answering delivers no credentials and leaves nothing alive", async (t) => {
  const h = held();
  const { f, sts } = fixture(t, h.answer);
  const token = (await f.broker.mintJob({ person: OWNER, job: "ws-0000000000b1", secrets: ["aws-user", "aws-role"] })).token;
  const job = f.broker.jobCaller(token, OWNER);
  // A use in flight when its holder gives the lease back.
  const { lease } = await f.broker.issue(job, { secret: "aws-user", allowJob: true });
  const use = f.broker.use(job, lease.id, ISSUE).catch((err) => err);
  await new Promise((resolve) => setImmediate(resolve));
  await f.broker.release(job, lease.id, ISSUE);
  h.open();
  assert.ok(refused(409, "lease_ended")(await use), "the credentials STS made are not delivered");
  assert.equal((await f.broker.list({ secret: "aws-user" })).leases[0].uses, 0);
  // A first use of an issue in flight when the run ends.
  const h2 = held();
  const other = fixture(t, h2.answer);
  const token2 = (await other.f.broker.mintJob({ person: OWNER, job: "ws-0000000000b2", secrets: ["aws-role"] })).token;
  const job2 = other.f.broker.jobCaller(token2, OWNER);
  const issue = other.f.broker.issue(job2, { secret: "aws-role", reveal: true, allowJob: true }).catch((err) => err);
  await new Promise((resolve) => setImmediate(resolve));
  await other.f.broker.revokeJob("ws-0000000000b2", { label: "workspace run" });
  h2.open();
  assert.ok(refused(409, "lease_ended")(await issue));
  assert.deepEqual((await other.f.broker.list({ state: "active" })).leases, []);
  assert.deepEqual([sts.calls.length, other.sts.calls.length], [1, 1], "each exchange was made, and neither answer was delivered");
});

test("an aws key whose grant asks first is lent to a run against an approval and no other way", async (t) => {
  const { f, sts } = fixture(t);
  await assert.rejects(f.broker.issue(JOB(), { secret: "aws-ask", ...ISSUE }), refused(409, "approval_required"));
  await f.broker.approve({ person: OWNER, secret: "aws-ask", kind: "standing", scope: "host:sts.eu-west-1.amazonaws.com" }, { label: "task panel", email: OWNER });
  const { lease } = await f.broker.issue(JOB(), { secret: "aws-ask", scope: "host:sts.eu-west-1.amazonaws.com", ...ISSUE });
  assert.equal(lease.approval.kind, "standing");
  assert.equal(sts.calls.length, 0);
});

test("a connection string marked read-only is lent to a run at once, and one that can write only against the person's yes, whatever its grant says", async (t) => {
  const { f } = fixture(t);
  const ro = await f.broker.issue(JOB(), { secret: "db-readonly", reveal: true, ...ISSUE });
  assert.deepEqual([ro.type, ro.value], ["dsn", DSN_READ_ONLY]);
  await assert.rejects(f.broker.issue(JOB(), { secret: "db-writable", ...ISSUE }), refused(409, "approval_required"));
  // The yes is for one host, for 30 days, and lends the string to a run that names that host.
  await assert.rejects(f.broker.approve({ person: OWNER, secret: "db-writable", kind: "standing" }), refused(400, "invalid"));
  await f.broker.approve({ person: OWNER, secret: "db-writable", kind: "standing", scope: HOST }, { label: "task panel", email: OWNER });
  await assert.rejects(f.broker.issue(JOB(), { secret: "db-writable", scope: "host:other.example.test", ...ISSUE }), refused(409, "approval_required"));
  const rw = await f.broker.issue(JOB(), { secret: "db-writable", scope: HOST, reveal: true, ...ISSUE });
  assert.equal(rw.value, DSN_WRITABLE);
  assert.equal(rw.lease.scope, HOST);
  // Withdrawn, it asks again and the lease it served is over.
  const [approval] = (await f.broker.approvals({ secret: "db-writable" })).approvals;
  await f.broker.withdraw(approval.id, { label: "settings", email: OWNER });
  await assert.rejects(f.broker.use(JOB(), rw.lease.id, ISSUE), refused(409, "lease_ended"));
  await assert.rejects(f.broker.issue(JOB(), { secret: "db-writable", scope: HOST, ...ISSUE }), refused(409, "approval_required"));
});

test("the rule about writable connection strings is for a run: a paired machine reads either as it always did", async (t) => {
  const { f } = fixture(t);
  assert.equal((await f.broker.issue(PEER(), { secret: "db-writable", reveal: true })).value, DSN_WRITABLE);
  assert.equal((await f.broker.issue(PEER(), { secret: "db-readonly", reveal: true })).value, DSN_READ_ONLY);
});
