// The lease engine, one test per promise: a caller of each kind gets a lease, uses it and loses it (at its end, on revoke, when it runs out, when the grant goes), and a lease never
// outlives the run it was made for, nor opens for anyone but the caller that holds it.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { BrokerError } from "../../secrets/broker-client.mjs";
import { DEPLOY, KEEPER, MACHINE, MEMBER, OWNER, RUN, SSH, VALUE, makeBroker } from "./broker.fixture.mjs";
import { MAX_ACTIVE, TTL } from "./leases.mjs";

const fixture = (t) => {
  const f = makeBroker();
  t.after(() => f.cleanup());
  return f;
};
const refused = (status, code) => (err) => err instanceof BrokerError && err.status === status && (code === undefined || err.code === code);
const actions = (f) => f.auditText().trim().split("\n").map((line) => JSON.parse(line));

test("a run asks for a key it holds a grant on, gets a lease with no value in it, uses it, and loses it when its run ends", async (t) => {
  const f = fixture(t);
  const { lease, ...rest } = await f.broker.issue(RUN(), { secret: "deploy-token" });
  assert.deepEqual(rest, {}, "the lease carries no value");
  assert.equal(lease.state, "active");
  assert.equal(lease.holder.run, "ENG-1149");
  assert.equal(Date.parse(lease.expiresAt) - f.now(), TTL.run.default * 1000);
  const used = await f.broker.use(RUN(), lease.id);
  assert.equal(used.value, DEPLOY);
  assert.equal(used.lease.uses, 1);
  // The run ends: dispatch revokes what the run holds.
  assert.deepEqual(await f.broker.revoke({ run: "ENG-1149" }, { label: "run ended" }), { revoked: 1 });
  await assert.rejects(f.broker.use(RUN(), lease.id), refused(409, "lease_ended"));
  assert.equal((await f.broker.list({ run: "ENG-1149" })).leases[0].state, "revoked");
  const trail = actions(f).map((e) => e.action);
  assert.deepEqual(trail.filter((a) => a.startsWith("lease.")), ["lease.issue", "lease.use", "lease.revoke", "lease.use"]);
  assert.ok(!f.auditText().includes(VALUE), "no audit entry holds a value");
});

test("a lease does not outlive its run: the next run of the same assignment cannot use it, and a lease that ran out is refused and recorded", async (t) => {
  const f = fixture(t);
  const { lease } = await f.broker.issue(RUN({ runId: "run_1" }), { secret: "deploy-token", ttlSec: 30 });
  // The same issue dispatched again is another run: it is not the holder.
  await assert.rejects(f.broker.use(RUN({ runId: "run_2" }), lease.id), refused(404, "not_found"));
  assert.equal((await f.broker.use(RUN({ runId: "run_1" }), lease.id)).value, DEPLOY);
  // A run that died without anyone revoking: the clock ends the lease.
  f.tick(31_000);
  await assert.rejects(f.broker.use(RUN({ runId: "run_1" }), lease.id), refused(409, "lease_ended"));
  assert.equal((await f.broker.list({ run: "ENG-1149" })).leases[0].state, "expired");
  assert.ok(actions(f).some((e) => e.action === "lease.expire" && e.detail.lease === lease.id), "the end is an entry of the chain");
  // A run asks for what it cannot be granted at its longest.
  const long = (await f.broker.issue(RUN(), { secret: "deploy-token", ttlSec: 999_999 })).lease;
  assert.equal(Date.parse(long.expiresAt) - f.now(), TTL.run.max * 1000);
});

test("the sweep records the leases that ran out, once", async (t) => {
  const f = fixture(t);
  await f.broker.issue(RUN(), { secret: "deploy-token", ttlSec: 5 });
  await f.broker.issue(MACHINE(), { secret: "deploy-token", ttlSec: 5 });
  f.tick(6_000);
  assert.equal(f.broker.sweep(), 2);
  assert.equal(f.broker.sweep(), 0);
  assert.equal(actions(f).filter((e) => e.action === "lease.expire").length, 2);
});

test("a machine leases the keys granted to it for its person, and no other machine or person does", async (t) => {
  const f = fixture(t);
  assert.deepEqual((await f.broker.grants(MACHINE())).secrets.map((s) => s.name), ["deploy-token", "unset-key"], "the keys granted to this machine and person: not another's, not the installation's own credential");
  const got = await f.broker.issue(MACHINE(), { secret: "deploy-token", reveal: true });
  assert.equal(got.value, DEPLOY);
  assert.equal(Date.parse(got.lease.expiresAt) - f.now(), TTL.machine.default * 1000);
  await assert.rejects(f.broker.issue(MACHINE({ machine: "laptop" }), { secret: "deploy-token" }), refused(404, "not_found"));
  await assert.rejects(f.broker.issue(MACHINE({ person: KEEPER }), { secret: "deploy-token" }), refused(404, "not_found"));
  // The machine gives it back, and cannot use it again.
  await f.broker.release(MACHINE(), got.lease.id);
  await assert.rejects(f.broker.use(MACHINE(), got.lease.id), refused(409, "lease_ended"));
  // A lease is its holder's: another caller learns only that there is none.
  const other = (await f.broker.issue(MACHINE(), { secret: "deploy-token" })).lease;
  await assert.rejects(f.broker.use(RUN(), other.id), refused(404, "not_found"));
  await assert.rejects(f.broker.use(MACHINE({ machine: "laptop", person: KEEPER }), other.id), refused(404, "not_found"));
  await assert.rejects(f.broker.release(RUN(), other.id), refused(404, "not_found"));
});

test("a sandbox job holds a token naming the keys it may ask for: it gets those and nothing else, and loses them when the token is revoked", async (t) => {
  const f = fixture(t);
  const minted = await f.broker.mintJob({ person: OWNER, job: "job-7", secrets: ["deploy-token", "run-only"], ttlSec: 120 }, { label: "sandbox" });
  assert.match(minted.token, /^jt_[0-9a-f]{64}$/);
  // What the mint says, so the minter never has to redeem the token to find out: granted names are on the token, and the rest are told apart.
  assert.deepEqual([minted.granted, minted.refused, minted.injected, minted.secrets], [["deploy-token"], ["run-only"], [], ["deploy-token"]]);
  const job = f.broker.jobCaller(minted.token, OWNER);
  assert.deepEqual([job.kind, job.job, job.person], ["job", "job-7", OWNER]);
  assert.equal(f.broker.jobCaller(`${minted.token.slice(0, -1)}${minted.token.endsWith("0") ? "1" : "0"}`, OWNER), null, "a token that is not the one minted is nobody");
  assert.equal(f.broker.jobCaller(minted.token, MEMBER), null, "the token of one person is nobody on another person's socket");
  assert.equal(f.broker.jobCaller(minted.token), null, "and nobody when no person's socket vouches for it");
  assert.deepEqual((await f.broker.grants(job, { allowJob: true })).secrets.map((s) => s.name), ["deploy-token"], "named by the token and granted to the sandbox");
  const { lease } = await f.broker.issue(job, { secret: "deploy-token", allowJob: true });
  assert.equal((await f.broker.use(job, lease.id, { allowJob: true })).value, DEPLOY);
  await assert.rejects(f.broker.issue(job, { secret: "team-ssh", allowJob: true }), refused(404, "not_found"), "granted to the sandbox but not named by the token");
  await assert.rejects(f.broker.issue(job, { secret: "run-only", allowJob: true }), refused(404, "not_found"), "named but granted to one run, not the sandbox");
  // The job ends: its token and its leases go.
  assert.deepEqual(await f.broker.revokeJob("job-7", { label: "job ended" }), { revoked: 1 });
  assert.equal(f.broker.jobCaller(minted.token, OWNER), null);
  await assert.rejects(f.broker.use(job, lease.id, { allowJob: true }), refused(409, "lease_ended"));
  assert.ok(!f.auditText().includes(minted.token), "the token is not in the trail");
  // A token that ran out is nobody either.
  const short = await f.broker.mintJob({ person: OWNER, job: "job-8", secrets: ["deploy-token"], ttlSec: 10 });
  f.tick(11_000);
  assert.equal(f.broker.jobCaller(short.token, OWNER), null);
});

test("a job token cannot be asked for in a body: a request that says it is a job without a token is refused", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.broker.issue({ kind: "job", job: "job-9", person: OWNER, allowed: ["deploy-token"] }, { secret: "deploy-token" }), refused(400, "invalid"));
});

test("a personal key is its owner's alone, a shared key belongs to its roles, and a key that is withheld or not set is refused for what it is", async (t) => {
  const f = fixture(t);
  // The owner is an administrator; a personal key of another person is not theirs to lease, from any surface.
  await assert.rejects(f.broker.issue(RUN(), { secret: "keeper-own" }), refused(404, "not_found"));
  assert.equal((await f.broker.issue(RUN({ person: KEEPER }), { secret: "keeper-own" })).lease.holder.person, KEEPER);
  // A shared key: its roles hold it; the administrator holds the admin role, which it does not name.
  assert.equal((await f.broker.issue(RUN({ person: MEMBER }), { secret: "team-ssh", reveal: true })).value, SSH);
  await assert.rejects(f.broker.issue(RUN(), { secret: "team-ssh" }), refused(404, "not_found"));
  // The installation's own credential is not given out whoever names it.
  await assert.rejects(f.broker.issue(MACHINE(), { secret: "operators-own" }), refused(403, "forbidden"));
  await assert.rejects(f.broker.issue(MACHINE(), { secret: "unset-key" }), refused(409, "not_set"));
  // An envelope that does not open is a failure, not a missing value.
  f.seal("unset-key", "x");
  writeFileSync(`${f.clients}/homebase/secrets/unset-key.secret`, "vera-vault:v2:0123456789abcdef:AAAA\n");
  await assert.rejects(f.broker.issue(MACHINE(), { secret: "unset-key" }), refused(500, "unreadable"));
  // A grant to one run is that run's.
  assert.equal((await f.broker.issue(RUN({ run: "ENG-1149" }), { secret: "run-only" })).lease.name, "run-only");
  await assert.rejects(f.broker.issue(RUN({ run: "ENG-9" }), { secret: "run-only" }), refused(404, "not_found"));
});

test("a grant taken away from the tenant file ends the lease at its next use", async (t) => {
  const f = fixture(t);
  const { lease } = await f.broker.issue(RUN(), { secret: "deploy-token" });
  assert.equal((await f.broker.use(RUN(), lease.id)).value, DEPLOY);
  f.edit((text) => text.replace("      - { person: admin@example.com, surface: run }\n", ""));
  await assert.rejects(f.broker.use(RUN(), lease.id), refused(404, "not_found"));
  assert.equal((await f.broker.list({ run: "ENG-1149" })).leases[0].state, "revoked");
  await assert.rejects(f.broker.use(RUN(), lease.id), refused(409, "lease_ended"));
});

test("a restart of the broker keeps every lease alive and every revocation revoked", async (t) => {
  const f = fixture(t);
  const live = (await f.broker.issue(RUN(), { secret: "deploy-token" })).lease;
  const gone = (await f.broker.issue(RUN({ runId: "run_9" }), { secret: "deploy-token" })).lease;
  await f.broker.revoke({ id: gone.id });
  const again = f.reopen();
  assert.equal((await again.use(RUN(), live.id)).value, DEPLOY);
  await assert.rejects(again.use(RUN({ runId: "run_9" }), gone.id), refused(409, "lease_ended"));
});

test("a caller holds at most so many leases at once, and ending one makes room", async (t) => {
  const f = fixture(t);
  const held = [];
  for (let i = 0; i < MAX_ACTIVE; i += 1) held.push((await f.broker.issue(RUN(), { secret: "deploy-token" })).lease);
  await assert.rejects(f.broker.issue(RUN(), { secret: "deploy-token" }), refused(429, "too_many"));
  assert.ok((await f.broker.issue(RUN({ runId: "run_2" }), { secret: "deploy-token" })).lease, "another run holds its own");
  await f.broker.release(RUN(), held[0].id);
  assert.ok((await f.broker.issue(RUN(), { secret: "deploy-token" })).lease);
});

test("what a request says is checked: names, times and callers", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.broker.issue(RUN(), { secret: "Not A Name" }), refused(400, "invalid"));
  await assert.rejects(f.broker.issue(RUN(), { secret: "deploy-token", ttlSec: 0 }), refused(400, "invalid"));
  await assert.rejects(f.broker.issue({ kind: "machine", machine: "x y", person: OWNER }, { secret: "deploy-token" }), refused(400, "invalid"));
  await assert.rejects(f.broker.issue(RUN({ person: "nobody" }), { secret: "deploy-token" }), refused(400, "invalid"));
  await assert.rejects(f.broker.revoke({}), refused(400, "invalid"));
  await assert.rejects(f.broker.mintJob({ person: OWNER, job: "j", secrets: [], ttlSec: 10 }), refused(400, "invalid"));
  await assert.rejects(f.broker.mintJob({ person: OWNER, job: "j", secrets: ["deploy-token"], ttlSec: 99_999 }), refused(400, "invalid"));
  const first = await f.broker.mintJob({ person: OWNER, job: "dup", secrets: ["deploy-token"] });
  assert.ok(first.token);
  await assert.rejects(f.broker.mintJob({ person: OWNER, job: "dup", secrets: ["deploy-token"] }), refused(409, "conflict"));
  // A job id is used once: an ended token's record, or an expired one's, is not written over either, so a token cannot be re-minted under an id whose end was recorded.
  await f.broker.revokeJob("dup", { label: "test" });
  await assert.rejects(f.broker.mintJob({ person: OWNER, job: "dup", secrets: ["deploy-token"] }), refused(409, "conflict"));
});

test("a mint tells the injected keys and the refused ones apart from the granted, and a prefix revoke ends the live tokens under it bar the ones named", async (t) => {
  const f = fixture(t);
  f.seal("sandbox-api", `${VALUE}-injected`);
  f.edit((text) => `${text}
  sandbox-api:
    file: secrets/sandbox-api.secret
    owner: ${OWNER}
    inject: { hosts: ["api.sandbox.test"], header: Authorization }
    grants:
      - { person: ${OWNER}, surface: sandbox }
`);
  const minted = await f.broker.mintJob({ person: OWNER, job: "ws-aaaaaaaaaaaa", secrets: ["deploy-token", "sandbox-api", "keeper-own", "there-is-none", "ask-key"] });
  assert.deepEqual(minted.granted, ["ask-key", "deploy-token"]);
  assert.deepEqual(minted.injected, [{ name: "sandbox-api", hosts: ["api.sandbox.test"] }]);
  assert.deepEqual(minted.refused, ["keeper-own", "there-is-none"]);
  assert.deepEqual(f.broker.jobCaller(minted.token, OWNER).allowed, ["ask-key", "deploy-token"], "the token names only what may be leased");
  const kept = await f.broker.mintJob({ person: OWNER, job: "ws-bbbbbbbbbbbb", secrets: ["deploy-token"] });
  const other = await f.broker.mintJob({ person: OWNER, job: "job-other", secrets: ["deploy-token"] });
  assert.deepEqual(await f.broker.revokeJobs({ prefix: "ws-", except: ["ws-bbbbbbbbbbbb"] }, { label: "sweep" }), { revoked: 1 });
  assert.equal(f.broker.jobCaller(minted.token, OWNER), null);
  assert.ok(f.broker.jobCaller(kept.token, OWNER) && f.broker.jobCaller(other.token, OWNER), "the one excepted and the one with another prefix stay");
  await assert.rejects(f.broker.revokeJobs({ prefix: "" }), refused(400, "invalid"));
});

test("every attempt is in the audit chain, refusals included, and the chain verifies without ever holding a value", async (t) => {
  const f = fixture(t);
  await f.broker.issue(RUN(), { secret: "deploy-token", reveal: true });
  await f.broker.issue(RUN(), { secret: "keeper-own" }).catch(() => {});
  await f.broker.issue(MACHINE({ machine: "laptop" }), { secret: "deploy-token" }).catch(() => {});
  const entries = actions(f);
  assert.deepEqual(entries.map((e) => [e.action, e.outcome]), [["lease.issue", "ok"], ["lease.use", "ok"], ["lease.issue", "denied"], ["lease.issue", "denied"]]);
  assert.ok(entries.every((e) => !JSON.stringify(e).includes(VALUE)));
  assert.equal(entries[2].detail.reason, "not granted");
});
