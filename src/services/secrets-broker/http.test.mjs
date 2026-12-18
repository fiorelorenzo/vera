// The broker over HTTP, with the client the services use: the service key, a job's own token, what each may do, and that a value is only ever in the answer to its holder.
import test from "node:test";
import assert from "node:assert/strict";
import { createBrokerClient, BrokerError } from "../../secrets/broker-client.mjs";
import { createBrokerServer } from "./http.mjs";
import { DEPLOY, MACHINE, MEMBER, OWNER, PEER, VALUE, makeBroker } from "./broker.fixture.mjs";

const KEY = `broker-key-${"k".repeat(40)}`;
const EGRESS_KEY = `egress-key-${"e".repeat(40)}`;
const JOBS_KEY = `jobs-key-${"j".repeat(40)}`;

async function start(t) {
  const f = makeBroker();
  const server = createBrokerServer({ broker: f.broker, key: () => KEY, egressKey: () => EGRESS_KEY, jobsKey: () => JOBS_KEY });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    f.cleanup();
  });
  const relay = (token, person = OWNER) => createBrokerClient({ url, key: () => EGRESS_KEY }).asRelayedJob(token, person);
  return { f, url, client: createBrokerClient({ url, key: () => KEY }), relay };
}

const raw = (url, path, { method = "GET", token, body, headers } = {}) =>
  fetch(`${url}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
/** How the relay of a person's sandbox presents a job's token: its own key, the token and the person of the socket. */
const relayed = (token, person = OWNER) => ({ token: EGRESS_KEY, headers: { "x-vera-job-token": token, "x-vera-person": person } });

test("no key, a wrong key and a token that is not a job's are refused before anything is read", async (t) => {
  const { url } = await start(t);
  assert.equal((await raw(url, "/health")).status, 200);
  for (const token of [undefined, "wrong", `jt_${"0".repeat(64)}`]) {
    const res = await raw(url, "/v1/grants", { method: "POST", token, body: { caller: MACHINE() } });
    assert.equal(res.status, 401, String(token));
    assert.equal((await res.text()).includes(DEPLOY), false);
  }
});

test("two machines and a job each lease, use and lose a key through the client, and the answers are never cached", async (t) => {
  const { f, url, client, relay } = await start(t);
  const run = await client.issue(PEER(), { secret: "deploy-token" });
  assert.equal(run.value, undefined);
  const used = await client.use(PEER(), run.lease.id);
  assert.equal(used.value, DEPLOY);
  const machine = await client.issue(MACHINE(), { secret: "deploy-token", reveal: true });
  assert.equal(machine.value, DEPLOY);
  const minted = await client.mintJob({ person: OWNER, job: "job-1", secrets: ["deploy-token"] }, { label: "sandbox" });
  const job = relay(minted.token);
  assert.deepEqual((await job.grants()).secrets.map((s) => s.name), ["deploy-token"]);
  const leased = await job.issue({ secret: "deploy-token" });
  assert.equal((await job.use(leased.lease.id)).value, DEPLOY);
  assert.equal((await client.list({ state: "active" })).leases.length, 3);
  const res = await raw(url, `/v1/leases/${run.lease.id}/value`, { method: "POST", token: KEY, body: { caller: PEER() } });
  assert.equal(res.headers.get("cache-control"), "no-store");
  // Ends: the first machine's, then the job's, then the machine gives its own back.
  assert.deepEqual(await client.revoke({ machine: "ci-1" }, { label: "machine removed" }), { revoked: 1 });
  await assert.rejects(client.use(PEER(), run.lease.id), (err) => err instanceof BrokerError && err.code === "lease_ended" && err.status === 409);
  assert.deepEqual(await client.revokeJob("job-1", { label: "job ended" }), { revoked: 1 });
  await assert.rejects(job.use(leased.lease.id), (err) => err.status === 401, "the job's token is gone with the job");
  await client.release(MACHINE(), machine.lease.id);
  assert.equal((await client.list({ state: "active" })).leases.length, 0);
  assert.ok(!f.auditText().includes(VALUE));
});

test("a job's token opens the lease routes for its own keys and nothing else: no list, no revoke, no minting, and the body cannot name another caller", async (t) => {
  const { url, client } = await start(t);
  const { token } = await client.mintJob({ person: OWNER, job: "job-2", secrets: ["deploy-token"] });
  for (const [path, method, body] of [["/v1/leases", "GET"], ["/v1/leases/revoke", "POST", { machine: "ci-1" }], ["/v1/job-tokens", "POST", { person: OWNER, job: "x", secrets: ["deploy-token"] }], ["/v1/job-tokens/job-2/revoke", "POST", {}], ["/v1/job-tokens/revoke", "POST", { prefix: "job-" }]]) {
    assert.equal((await raw(url, path, { method, ...relayed(token), body: body ?? undefined })).status, 403, `${method} ${path}`);
  }
  // It says it is a machine of another person: the token decides who it is.
  const asOther = await raw(url, "/v1/leases", { method: "POST", ...relayed(token), body: { secret: "keeper-own", caller: PEER({ person: "keeper@example.com" }) } });
  assert.equal(asOther.status, 404);
  const own = await raw(url, "/v1/leases", { method: "POST", ...relayed(token), body: { secret: "deploy-token", caller: PEER({ person: "keeper@example.com" }) } });
  assert.equal(own.status, 201);
  assert.equal((await own.json()).lease.holder.person, OWNER);
});

test("a job's token is no credential alone: presented as the bearer by anyone it is a 401 on every route, and through the relay it is the person of the socket's or nobody's", async (t) => {
  const { url, client, relay } = await start(t);
  const { token } = await client.mintJob({ person: OWNER, job: "job-alone", secrets: ["deploy-token"] });
  for (const [path, method, body] of [["/v1/grants", "POST", {}], ["/v1/leases", "POST", { secret: "deploy-token" }], ["/v1/leases", "POST", { secret: "deploy-token", reveal: true }], ["/v1/leases", "GET"], ["/v1/job-tokens/job-alone/revoke", "POST", {}]]) {
    assert.equal((await raw(url, path, { method, token, body: body ?? undefined })).status, 401, `${method} ${path} with the token as the bearer`);
  }
  // Nor with the token in the relay's header under any other key: the header counts only with the egress key's own.
  for (const key of [KEY, JOBS_KEY, token]) {
    const res = await raw(url, "/v1/leases", { method: "POST", token: key, headers: { "x-vera-job-token": token, "x-vera-person": OWNER }, body: { secret: "deploy-token" } });
    assert.ok(res.status >= 400, `the header opens nothing under ${key === KEY ? "the service key" : key === JOBS_KEY ? "the minting key" : "the token"}`);
    assert.equal((await res.text()).includes(DEPLOY), false);
  }
  // Through the relay: the person of the socket must be the token's.
  assert.equal((await relay(token).issue({ secret: "deploy-token" })).lease.holder.person, OWNER);
  for (const person of [MEMBER, "", "nobody"]) {
    await assert.rejects(relay(token, person).issue({ secret: "deploy-token" }), (err) => err.status === 401, JSON.stringify(person));
    await assert.rejects(relay(token, person).grants(), (err) => err.status === 401);
  }
  // A header that names a token that is not one is a 401, not the egress key's own (narrower) authority.
  assert.equal((await raw(url, "/v1/grants", { method: "POST", token: EGRESS_KEY, headers: { "x-vera-job-token": "jt_nope", "x-vera-person": OWNER }, body: { caller: SANDBOX() } })).status, 401);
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
  const { url, client, relay } = await start(t);
  await assert.rejects(client.issue(PEER(), { secret: "ask-key" }), (err) => err.status === 409 && err.code === "approval_required");
  const { approval } = await client.approve({ person: OWNER, secret: "ask-key", kind: "standing", scope: "host:prod.example.com" }, { label: "task panel", email: OWNER });
  const minted = await client.mintJob({ person: OWNER, job: "job-2", secrets: ["ask-key"] }, { label: "sandbox" });
  const job = relay(minted.token);
  assert.equal((await job.issue({ secret: "ask-key", scope: "host:prod.example.com" })).lease.approval.id, approval.id);
  for (const [path, method, body] of [["/v1/approvals", "POST", { person: OWNER, secret: "ask-key", kind: "standing", scope: "host:prod.example.com" }], ["/v1/approvals", "GET"], [`/v1/approvals/${approval.id}/withdraw`, "POST", {}], ["/v1/access", "GET"]]) {
    assert.equal((await raw(url, path, { method, ...relayed(minted.token), body })).status, 403, path);
  }
  assert.equal((await client.access({ secret: "ask-key" })).rows.length, 2);
  assert.equal((await client.approvals({ state: "active" })).approvals.length, 1);
  await client.withdraw(approval.id, { label: "settings" });
  await assert.rejects(job.issue({ secret: "ask-key", scope: "host:prod.example.com" }), (err) => err.status === 409 && err.code === "approval_required");
});

// --- the sandbox egress service's own key -----------------------------------------------------------------------------------------------------------------------------------------

const SANDBOX = (over = {}) => ({ kind: "job", job: "sandbox-u1", person: OWNER, via: "egress", ...over });
const injectedFixture = (f) => {
  f.seal("sandbox-api", `${VALUE}-sandbox`);
  f.edit((text) => `${text}
  sandbox-api:
    file: secrets/sandbox-api.secret
    owner: ${OWNER}
    inject: { hosts: ["api.sandbox.test"], header: Authorization }
    grants:
      - { person: ${OWNER}, surface: sandbox }
`);
};

test("the sandbox egress key leases an injected key for a person's sandbox and reads it, and opens no other route and no other caller", async (t) => {
  const { f, url } = await start(t);
  injectedFixture(f);
  const egress = createBrokerClient({ url, key: () => EGRESS_KEY });
  assert.deepEqual((await egress.grants(SANDBOX())).secrets.map((s) => s.name), ["sandbox-api"]);
  const { lease } = await egress.issue(SANDBOX(), { secret: "sandbox-api", scope: "host:api.sandbox.test" });
  assert.equal((await egress.use(SANDBOX(), lease.id)).value, `${VALUE}-sandbox`);
  const forbidden = (err) => err instanceof BrokerError && err.status === 403 && err.code === "forbidden";
  // Another caller, whatever it is: a machine's, a job's.
  await assert.rejects(egress.grants(MACHINE()), forbidden);
  await assert.rejects(egress.issue(PEER(), { secret: "deploy-token" }), forbidden);
  await assert.rejects(egress.issue({ kind: "job", job: "j", person: OWNER, allowed: ["deploy-token"] }, { secret: "deploy-token" }), forbidden);
  await assert.rejects(egress.issue(MACHINE(), { secret: "deploy-token", reveal: true }), forbidden);
  // Every other route, with the right caller too.
  const key = (path, method = "POST", body = { caller: SANDBOX() }) => raw(url, path, { method, token: EGRESS_KEY, ...(method === "GET" ? {} : { body }) });
  for (const [path, method, body] of [
    ["/v1/leases", "GET"],
    [`/v1/leases/${lease.id}/release`, "POST"],
    ["/v1/leases/revoke", "POST", { person: OWNER }],
    ["/v1/approvals", "POST", { person: OWNER, secret: "ask-key", kind: "standing", scope: "host:api.sandbox.test", caller: SANDBOX() }],
    ["/v1/approvals", "GET"],
    ["/v1/access", "GET"],
    ["/v1/job-tokens", "POST", { person: OWNER, job: "j-9", secrets: ["deploy-token"], caller: SANDBOX() }],
    ["/v1/job-tokens/sandbox-u1/revoke", "POST"],
  ]) assert.equal((await key(path, method, body)).status, 403, `${method} ${path}`);
});

test("the service key cannot speak for a person's sandbox, so neither Settings nor dispatch can; and the egress key is no service key", async (t) => {
  const { f, url, client } = await start(t);
  injectedFixture(f);
  const forbidden = (err) => err instanceof BrokerError && err.status === 403;
  await assert.rejects(client.grants(SANDBOX()), forbidden);
  await assert.rejects(client.issue(SANDBOX(), { secret: "sandbox-api", scope: "host:api.sandbox.test" }), forbidden);
  assert.equal((await raw(url, "/v1/approvals", { method: "POST", token: KEY, body: { person: OWNER, secret: "ask-key", kind: "once", caller: SANDBOX() } })).status, 403);
  // What the service key does for everyone else is as before, and the egress key opens none of it.
  assert.ok((await client.grants(MACHINE())).secrets.length > 0);
  assert.equal((await raw(url, "/v1/grants", { method: "POST", token: EGRESS_KEY, body: { caller: MACHINE() } })).status, 403);
  // A broker started with no egress key has no such door: nothing matches an empty key.
  const bare = createBrokerServer({ broker: f.broker, key: () => KEY });
  await new Promise((resolve) => bare.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => bare.close(resolve)));
  assert.equal((await raw(`http://127.0.0.1:${bare.address().port}`, "/v1/grants", { method: "POST", token: EGRESS_KEY, body: { caller: SANDBOX() } })).status, 401);
});

// --- the workspace service's key, and a job's own lease --------------------------------------------------------------------------------------------------------------------------

const WS = "ws-0a1b2c3d4e5f";

test("the workspace service's key mints a job's token and ends it, and opens nothing else: it cannot lease, read, list, approve, name a caller or redeem the token it minted", async (t) => {
  const { url, relay } = await start(t);
  const workspace = createBrokerClient({ url, key: () => JOBS_KEY });
  const minted = await workspace.mintJob({ person: OWNER, job: WS, secrets: ["deploy-token", "keeper-own"] }, { label: "workspace run" });
  assert.match(minted.token, /^jt_[0-9a-f]{64}$/);
  assert.deepEqual([minted.granted, minted.refused], [["deploy-token"], ["keeper-own"]], "the mint says what the minter needs to know, so it never has to redeem the token");
  // It cannot redeem what it minted: the token alone is a 401, under the minting key it is nothing (403), and the header counts under the egress key only.
  for (const [path, body] of [["/v1/grants", {}], ["/v1/leases", { secret: "deploy-token" }], ["/v1/leases", { secret: "deploy-token", reveal: true }]]) {
    assert.equal((await raw(url, path, { method: "POST", token: minted.token, body })).status, 401, `${path} with the token as the bearer`);
    assert.equal((await raw(url, path, { method: "POST", token: JOBS_KEY, headers: { "x-vera-job-token": minted.token, "x-vera-person": OWNER }, body })).status, 403, `${path} with the token in the header, under the minting key`);
  }
  // The relay's way works, for the person.
  const job = relay(minted.token);
  assert.equal((await job.use((await job.issue({ secret: "deploy-token" })).lease.id)).value, DEPLOY);
  const forbidden = (err) => err instanceof BrokerError && err.status === 403 && err.code === "forbidden";
  await assert.rejects(workspace.grants(MACHINE()), forbidden);
  await assert.rejects(workspace.issue(MACHINE(), { secret: "deploy-token", reveal: true }), forbidden);
  await assert.rejects(workspace.issue(PEER(), { secret: "deploy-token" }), forbidden);
  for (const [path, method, body] of [
    ["/v1/grants", "POST", { caller: MACHINE() }],
    ["/v1/leases", "GET"],
    ["/v1/leases", "POST", { secret: "deploy-token", caller: SANDBOX() }],
    ["/v1/leases/revoke", "POST", { person: OWNER }],
    ["/v1/approvals", "POST", { person: OWNER, secret: "ask-key", kind: "standing", scope: "host:prod.example.com" }],
    ["/v1/approvals", "GET"],
    ["/v1/access", "GET"],
  ]) assert.equal((await raw(url, path, { method, token: JOBS_KEY, body })).status, 403, `${method} ${path}`);
  // It ends what it minted, with every lease under it.
  assert.deepEqual(await workspace.revokeJob(WS, { label: "workspace run ended" }), { revoked: 1 });
  await assert.rejects(job.grants(), (err) => err.status === 401);
});

test("the workspace service's key names its own jobs only: a job id that is not ws-<12 hex> is refused to mint and to end, a job id is minted once, and a prefix end reaches ws- alone", async (t) => {
  const { url, client } = await start(t);
  const workspace = createBrokerClient({ url, key: () => JOBS_KEY });
  const forbidden = (err) => err instanceof BrokerError && err.status === 403 && err.code === "forbidden";
  // Another caller's job (here one the service key minted, such as a person's own tooling) is not the workspace service's to end, nor its id to take.
  await client.mintJob({ person: OWNER, job: "job-elsewhere", secrets: ["deploy-token"] });
  await assert.rejects(workspace.revokeJob("job-elsewhere", { label: "x" }), forbidden);
  await assert.rejects(workspace.mintJob({ person: OWNER, job: "job-elsewhere", secrets: ["deploy-token"] }), forbidden);
  for (const job of ["ws-", "ws-0A1B2C3D4E5F", "ws-0a1b2c3d4e5", "ws-0a1b2c3d4e5f0", "WS-0a1b2c3d4e5f", "other"]) await assert.rejects(workspace.mintJob({ person: OWNER, job, secrets: ["deploy-token"] }), forbidden, job);
  await assert.rejects(workspace.revokeJobs({ prefix: "job-" }), forbidden);
  await assert.rejects(workspace.revokeJobs({ prefix: "" }), forbidden);
  // A job id is used once, even after its token ended: the record is not written over.
  await workspace.mintJob({ person: OWNER, job: WS, secrets: ["deploy-token"] });
  await assert.rejects(workspace.mintJob({ person: OWNER, job: WS, secrets: ["deploy-token"] }), (err) => err.status === 409);
  await workspace.revokeJob(WS, { label: "x" });
  await assert.rejects(workspace.mintJob({ person: OWNER, job: WS, secrets: ["deploy-token"] }), (err) => err.status === 409);
  // The prefix end reaches the workspace service's live tokens and nobody else's.
  const live = await workspace.mintJob({ person: OWNER, job: "ws-111111111111", secrets: ["deploy-token"] });
  const theirs = await client.mintJob({ person: OWNER, job: "job-theirs", secrets: ["deploy-token"] });
  assert.deepEqual(await workspace.revokeJobs({ prefix: "ws-", except: [] }, { label: "sweep" }), { revoked: 1 });
  const egress = (token) => createBrokerClient({ url, key: () => EGRESS_KEY }).asRelayedJob(token, OWNER);
  await assert.rejects(egress(live.token).grants(), (err) => err.status === 401);
  assert.equal((await egress(theirs.token).grants()).secrets.length, 1);
});

test("the service key mints tokens of any id as before, a broker started with no jobs key has no such door, and a token cannot mint or revoke", async (t) => {
  const { f, url, client } = await start(t);
  const minted = await client.mintJob({ person: OWNER, job: "job-svc", secrets: ["deploy-token"] });
  assert.match(minted.token, /^jt_/);
  assert.equal((await raw(url, "/v1/job-tokens", { method: "POST", token: EGRESS_KEY, body: { person: OWNER, job: "job-eg", secrets: ["deploy-token"] } })).status, 403, "the egress key still mints nothing");
  assert.equal((await raw(url, "/v1/job-tokens", { method: "POST", token: minted.token, body: { person: OWNER, job: "job-by-token", secrets: ["deploy-token"] } })).status, 401);
  assert.equal((await raw(url, "/v1/job-tokens/job-svc/revoke", { method: "POST", token: minted.token, body: {} })).status, 401);
  const bare = createBrokerServer({ broker: f.broker, key: () => KEY });
  await new Promise((resolve) => bare.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => bare.close(resolve)));
  assert.equal((await raw(`http://127.0.0.1:${bare.address().port}`, "/v1/job-tokens", { method: "POST", token: JOBS_KEY, body: { person: OWNER, job: WS, secrets: ["deploy-token"] } })).status, 401);
});

test("a job gives its own lease back and nobody else's, and the lease it gave back is over", async (t) => {
  const { url, client, relay } = await start(t);
  const { token } = await client.mintJob({ person: OWNER, job: "job-3", secrets: ["deploy-token"] });
  const other = await client.mintJob({ person: OWNER, job: "job-4", secrets: ["deploy-token"] });
  const job = relay(token);
  const lease = (await job.issue({ secret: "deploy-token" })).lease;
  await assert.rejects(relay(other.token).release(lease.id), (err) => err.status === 404, "another job's lease is not found, though it is the same person's");
  assert.equal((await job.release(lease.id)).lease.state, "released");
  await assert.rejects(job.use(lease.id), (err) => err.status === 409 && err.code === "lease_ended");
  assert.equal((await raw(url, `/v1/leases/${lease.id}/release`, { method: "POST", token: EGRESS_KEY, body: { caller: SANDBOX() } })).status, 403, "the egress key still gives nothing back");
});
