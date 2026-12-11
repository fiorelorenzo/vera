// LOR-1149: the broker over HTTP, with the client the services use: the service key, a job's own token, what each may do, and that a value is only ever in the answer to its holder.
import test from "node:test";
import assert from "node:assert/strict";
import { createBrokerClient, BrokerError } from "@assistant/core/broker-client.mjs";
import { createBrokerServer } from "./http.mjs";
import { DEPLOY, MACHINE, OWNER, RUN, VALUE, makeBroker } from "./broker.fixture.mjs";

const KEY = `broker-key-${"k".repeat(40)}`;

async function start(t) {
  const f = makeBroker();
  const server = createBrokerServer({ broker: f.broker, key: () => KEY });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    f.cleanup();
  });
  return { f, url, client: createBrokerClient({ url, key: () => KEY }) };
}

const raw = (url, path, { method = "GET", token, body } = {}) =>
  fetch(`${url}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });

test("no key, a wrong key and a token that is not a job's are refused before anything is read", async (t) => {
  const { url } = await start(t);
  assert.equal((await raw(url, "/health")).status, 200);
  for (const token of [undefined, "wrong", `jt_${"0".repeat(64)}`]) {
    const res = await raw(url, "/v1/grants", { method: "POST", token, body: { caller: MACHINE() } });
    assert.equal(res.status, 401, String(token));
    assert.equal((await res.text()).includes(DEPLOY), false);
  }
});

test("a run, a machine and a job each lease, use and lose a key through the client, and the answers are never cached", async (t) => {
  const { f, url, client } = await start(t);
  const run = await client.issue(RUN(), { secret: "deploy-token" });
  assert.equal(run.value, undefined);
  const used = await client.use(RUN(), run.lease.id);
  assert.equal(used.value, DEPLOY);
  const machine = await client.issue(MACHINE(), { secret: "deploy-token", reveal: true });
  assert.equal(machine.value, DEPLOY);
  const minted = await client.mintJob({ person: OWNER, job: "job-1", secrets: ["deploy-token"] }, { label: "sandbox" });
  const job = client.asJob(minted.token);
  assert.deepEqual((await job.grants()).secrets.map((s) => s.name), ["deploy-token"]);
  const leased = await job.issue({ secret: "deploy-token" });
  assert.equal((await job.use(leased.lease.id)).value, DEPLOY);
  assert.equal((await client.list({ state: "active" })).leases.length, 3);
  const res = await raw(url, `/v1/leases/${run.lease.id}/value`, { method: "POST", token: KEY, body: { caller: RUN() } });
  assert.equal(res.headers.get("cache-control"), "no-store");
  // Ends: the run's, then the job's, then the machine gives its own back.
  assert.deepEqual(await client.revoke({ run: "LOR-1149" }, { label: "run ended" }), { revoked: 1 });
  await assert.rejects(client.use(RUN(), run.lease.id), (err) => err instanceof BrokerError && err.code === "lease_ended" && err.status === 409);
  assert.deepEqual(await client.revokeJob("job-1", { label: "job ended" }), { revoked: 1 });
  await assert.rejects(job.use(leased.lease.id), (err) => err.status === 401, "the job's token is gone with the job");
  await client.release(MACHINE(), machine.lease.id);
  assert.equal((await client.list({ state: "active" })).leases.length, 0);
  assert.ok(!f.auditText().includes(VALUE));
});

test("a job's token opens the lease routes for its own keys and nothing else: no list, no revoke, no minting, and the body cannot name another caller", async (t) => {
  const { url, client } = await start(t);
  const { token } = await client.mintJob({ person: OWNER, job: "job-2", secrets: ["deploy-token"] });
  for (const [path, method, body] of [["/v1/leases", "GET"], ["/v1/leases/revoke", "POST", { run: "LOR-1149" }], ["/v1/job-tokens", "POST", { person: OWNER, job: "x", secrets: ["deploy-token"] }], ["/v1/job-tokens/job-2/revoke", "POST", {}]]) {
    assert.equal((await raw(url, path, { method, token, body: body ?? undefined })).status, 403, `${method} ${path}`);
  }
  // It says it is a run of another person: the token decides who it is.
  const asOther = await raw(url, "/v1/leases", { method: "POST", token, body: { secret: "keeper-own", caller: RUN({ person: "keeper@example.com" }) } });
  assert.equal(asOther.status, 404);
  const own = await raw(url, "/v1/leases", { method: "POST", token, body: { secret: "deploy-token", caller: RUN({ person: "keeper@example.com" }) } });
  assert.equal(own.status, 201);
  assert.equal((await own.json()).lease.holder.person, OWNER);
});

test("a refusal carries a code and a sentence and never a value; an oversized or malformed body is refused", async (t) => {
  const { url, client } = await start(t);
  await assert.rejects(client.issue(MACHINE({ machine: "laptop" }), { secret: "deploy-token" }), (err) => err.status === 404 && err.code === "not_found" && !err.message.includes(DEPLOY));
  const big = await raw(url, "/v1/leases", { method: "POST", token: KEY, body: { caller: MACHINE(), secret: "x".repeat(70_000) } });
  assert.equal(big.status, 413);
  const bad = await fetch(`${url}/v1/leases`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: "[1]" });
  assert.equal(bad.status, 400);
  assert.equal((await raw(url, "/v1/nothing", { token: KEY })).status, 404);
});

test("a client that cannot reach the broker says so and never falls back to anything else", async () => {
  const client = createBrokerClient({ url: "http://127.0.0.1:9", key: () => KEY });
  await assert.rejects(client.grants(MACHINE()), (err) => err.status === 503 && err.code === "unavailable");
  const noKey = createBrokerClient({ url: "http://127.0.0.1:9", key: () => { throw new Error("no file"); } });
  await assert.rejects(noKey.grants(MACHINE()), (err) => err.status === 503);
});

test("approvals and the access record are the services' alone: a job's token neither records a yes nor reads who held what, and a yes the services record opens the lease", async (t) => {
  const { url, client } = await start(t);
  await assert.rejects(client.issue(RUN(), { secret: "ask-key" }), (err) => err.status === 409 && err.code === "approval_required");
  const { approval } = await client.approve({ person: OWNER, secret: "ask-key", kind: "standing", scope: "host:prod.example.com" }, { label: "task panel", email: OWNER });
  const minted = await client.mintJob({ person: OWNER, job: "job-2", secrets: ["ask-key"] }, { label: "sandbox" });
  const job = client.asJob(minted.token);
  assert.equal((await job.issue({ secret: "ask-key", scope: "host:prod.example.com" })).lease.approval.id, approval.id);
  for (const [path, method, body] of [["/v1/approvals", "POST", { person: OWNER, secret: "ask-key", kind: "standing", scope: "host:prod.example.com" }], ["/v1/approvals", "GET"], [`/v1/approvals/${approval.id}/withdraw`, "POST", {}], ["/v1/access", "GET"]]) {
    assert.equal((await raw(url, path, { method, token: minted.token, body })).status, 403, path);
  }
  assert.equal((await client.access({ secret: "ask-key" })).rows.length, 2);
  assert.equal((await client.approvals({ state: "active" })).approvals.length, 1);
  await client.withdraw(approval.id, { label: "settings" });
  await assert.rejects(job.issue({ secret: "ask-key", scope: "host:prod.example.com" }), (err) => err.status === 409 && err.code === "approval_required");
});
