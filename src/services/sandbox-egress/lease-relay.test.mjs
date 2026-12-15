// The lease socket of a person's sandbox, with the real broker behind its real door and the real `vera-lease` of the image in front of it: a job that holds a token leases a key and reads it as a
// value, a file or a variable; it cannot lease what its token does not name, what the grants do not give its person, or a key the egress proxy adds to requests; and when the run ends the token and the
// leases are over. Only the pipe that the container's entry makes between a loopback port and the socket is a stand-in here (the container itself is `sandbox-lease-docker.test.mjs`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { DEPLOY, MEMBER, OWNER, VALUE, makeBroker } from "../secrets-broker/broker.fixture.mjs";
import { createBrokerServer } from "../secrets-broker/http.mjs";
import { serveLeaseRelay } from "./lease-relay.mjs";

const VERA_LEASE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "deploy", "lease", "vera-lease");
const SERVICE_KEY = `broker-key-${"k".repeat(40)}`;
const JOBS_KEY = `jobs-key-${"j".repeat(40)}`;
const INJECTED = `${VALUE}-injected`;

/** The broker over HTTP, the relay on a socket, and a loopback port piped to it as the container's entry does: `{ run(token, args), mint(person, job, names), service }`. */
async function stack(t) {
  const f = makeBroker();
  f.seal("sandbox-api", INJECTED);
  f.edit((text) => `${text}
  sandbox-api:
    file: secrets/sandbox-api.secret
    owner: ${OWNER}
    inject: { hosts: ["api.sandbox.test"], header: Authorization }
    grants:
      - { person: ${OWNER}, surface: sandbox }
`);
  const server = createBrokerServer({ broker: f.broker, key: () => SERVICE_KEY, jobsKey: () => JOBS_KEY });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "lr-"));
  const socket = join(dir, "lease.sock");
  const relay = await serveLeaseRelay({ socket, broker: createBrokerClient({ url, key: () => "" }), mode: 0o600 });
  const pipe = createNetServer((client) => {
    const upstream = connect({ path: socket });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise((resolve) => pipe.listen(0, "127.0.0.1", resolve));
  const channel = `http://127.0.0.1:${pipe.address().port}`;
  t.after(async () => {
    pipe.close();
    relay.closeAllConnections();
    await new Promise((resolve) => relay.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    f.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  const service = createBrokerClient({ url, key: () => SERVICE_KEY });
  const jobs = createBrokerClient({ url, key: () => JOBS_KEY });
  return {
    f,
    dir,
    socket,
    channel,
    service,
    jobs,
    mint: async (person, job, names) => (await jobs.mintJob({ person, job, secrets: names }, { label: "workspace run" })).token,
    /** `vera-lease` as a run's code runs it: the channel and the token in the environment, nothing else of the installation. */
    run: (token, args, { channelUrl = channel } = {}) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [VERA_LEASE, ...args], { env: { PATH: process.env.PATH, HOME: dir, ...(token ? { VERA_RUN_KEY: token } : {}), VERA_RUN_CHANNEL: channelUrl, VERA_LEASE_ASK_POLL_MS: "50" } });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      }),
    /** One request to the socket itself, as a client of the container would make it. */
    ask: (method, path, { token, body } = {}) =>
      new Promise((resolve, reject) => {
        const text = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
        const req = request({ socketPath: socket, method, path, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(text === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(text) }) } }, (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => resolve({ status: res.statusCode, body: data === "" ? null : JSON.parse(data) }));
        });
        req.on("error", reject);
        req.end(text);
      }),
  };
}

test("a job leases a granted key through the socket with vera-lease, as a value, a file and a variable, and each lease is given back", async (t) => {
  const s = await stack(t);
  const token = await s.mint(OWNER, "job-1", ["deploy-token", "sandbox-api"]);
  const listed = await s.run(token, ["list"]);
  assert.equal(listed.code, 0);
  assert.match(listed.stdout, /^deploy-token\s+token/m);
  assert.match(listed.stdout, /sandbox-api\s+token\s+added by the egress proxy to requests for api\.sandbox\.test; never given to the run/);
  const value = await s.run(token, ["get", "deploy-token", "--show"]);
  assert.deepEqual([value.code, value.stdout.trim()], [0, DEPLOY]);
  const file = join(s.dir, "sdk", "key.txt");
  const filed = await s.run(token, ["file", "deploy-token", file, "--", "sh", "-c", `cat ${file}; stat -c %a ${file}`]);
  assert.deepEqual([filed.code, filed.stdout.trim().split("\n")], [0, [DEPLOY, "600"]]);
  assert.equal(existsSync(file), false, "removed when the command ends");
  const variable = await s.run(token, ["env", "deploy-token", "--", "sh", "-c", 'printf %s "$DEPLOY_TOKEN"']);
  assert.deepEqual([variable.code, variable.stdout], [0, DEPLOY]);
  // Each use was its own lease, given back as soon as the value had been handed on; the audit names the key and the job, never the value.
  const leases = (await s.service.list({ secret: "deploy-token" })).leases;
  assert.deepEqual(leases.map((lease) => lease.state), ["released", "released", "released"]);
  assert.deepEqual([...new Set(leases.map((lease) => `${lease.holder.kind}:${lease.holder.job}:${lease.holder.person}`))], [`job:job-1:${OWNER}`]);
  assert.equal(s.f.auditText().includes(DEPLOY), false);
  // The socket is the person's alone to open.
  assert.equal(statSync(s.socket).mode & 0o777, 0o600);
});

test("a key the token does not name, one that is not granted, one the proxy adds to requests and one that asks first are not leased, and say why without a value", async (t) => {
  const s = await stack(t);
  const token = await s.mint(OWNER, "job-2", ["deploy-token", "sandbox-api", "ask-key", "keeper-own", "run-only"]);
  const refused = async (args) => {
    const out = await s.run(token, args);
    assert.equal(out.code, 1, args.join(" "));
    assert.equal(out.stdout, "", "nothing on standard output");
    for (const secret of [DEPLOY, INJECTED, `${VALUE}-keeper`, `${VALUE}-run-only`, `${VALUE}-ask`]) assert.equal((out.stdout + out.stderr).includes(secret), false, "no value in a refusal");
    return out.stderr;
  };
  // Not named by the token (the owner is granted it, the job did not ask for it), not granted to the sandbox at all, someone else's, and one that does not exist: one sentence each.
  assert.match(await refused(["get", "team-ssh", "--show"]), /no key named "team-ssh" is granted to this run/);
  assert.match(await refused(["get", "keeper-own", "--show"]), /no key named "keeper-own" is granted to this run/);
  assert.match(await refused(["get", "run-only", "--show"]), /no key named "run-only" is granted to this run/);
  assert.match(await refused(["get", "there-is-none", "--show"]), /no key named "there-is-none" is granted to this run/);
  assert.match(await refused(["get", "sandbox-api", "--show"]), /"sandbox-api" is not leased to a run: .*api\.sandbox\.test/);
  assert.match(await refused(["get", "ask-key", "--host", "prod.example.com", "--show"]), /"ask-key" asks the person first, and this run has no way to ask/);
  // A standing yes of the person, for that host, is what lends it: the run still asks for it the same way.
  await s.service.approve({ person: OWNER, secret: "ask-key", kind: "standing", scope: "host:prod.example.com" }, { label: "settings", email: OWNER });
  const lent = await s.run(token, ["get", "ask-key", "--host", "prod.example.com", "--show"]);
  assert.deepEqual([lent.code, lent.stdout.trim()], [0, `${VALUE}-ask`]);
  assert.match(await refused(["get", "ask-key", "--host", "other.example.com", "--show"]), /asks the person first/);
  // What was refused is in the broker's record as refused, and the ledger holds no lease for it.
  assert.deepEqual((await s.service.list({ secret: "sandbox-api" })).leases, []);
  assert.deepEqual((await s.service.list({ secret: "keeper-own" })).leases, []);
});

test("another person's token leases that person's keys only, and a token cannot reach a lease of another job of the same person", async (t) => {
  const s = await stack(t);
  const own = await s.mint(OWNER, "job-own", ["deploy-token", "team-ssh"]);
  const member = await s.mint(MEMBER, "job-member", ["deploy-token", "team-ssh"]);
  // The member names the owner's personal key: the token is the member's, the grants are the member's.
  const stolen = await s.run(member, ["get", "deploy-token", "--show"]);
  assert.equal(stolen.code, 1);
  assert.match(stolen.stderr, /no key named "deploy-token" is granted to this run/);
  assert.equal(stolen.stdout.includes(DEPLOY), false);
  const team = await s.run(member, ["get", "team-ssh", "--show"]);
  assert.equal(team.code, 0);
  assert.deepEqual((await s.service.list({ secret: "team-ssh" })).leases.map((lease) => lease.holder.person), [MEMBER]);
  // The owner's lease, held by the owner's job, is not the member's to read or end: a lease id is not a credential.
  const held = await s.ask("POST", "/leases", { token: own, body: { secret: "deploy-token" } });
  assert.equal(held.status, 201);
  for (const verb of ["value", "release"]) assert.equal((await s.ask("POST", `/leases/${held.body.lease.id}/${verb}`, { token: member, body: {} })).status, 404, verb);
  // Nor another job of the owner's own.
  const sibling = await s.mint(OWNER, "job-sibling", ["deploy-token"]);
  assert.equal((await s.ask("POST", `/leases/${held.body.lease.id}/value`, { token: sibling, body: {} })).status, 404);
  assert.equal((await s.ask("POST", `/leases/${held.body.lease.id}/value`, { token: own, body: {} })).status, 200);
});

test("when the run ends its token is refused and so is every lease it made, and a token that never was gets the same answer", async (t) => {
  const s = await stack(t);
  const token = await s.mint(OWNER, "job-end", ["deploy-token"]);
  const kept = await s.ask("POST", "/leases", { token, body: { secret: "deploy-token", ttlSec: 600 } });
  assert.equal(kept.status, 201);
  assert.equal((await s.ask("POST", `/leases/${kept.body.lease.id}/value`, { token, body: {} })).body.value, DEPLOY);
  assert.deepEqual(await s.jobs.revokeJob("job-end", { label: "workspace run ended" }), { revoked: 1 });
  const after = await s.run(token, ["get", "deploy-token", "--show"]);
  assert.equal(after.code, 1);
  assert.match(after.stderr, /the run's key was refused/);
  assert.equal(after.stdout, "");
  assert.equal((await s.ask("POST", `/leases/${kept.body.lease.id}/value`, { token, body: {} })).status, 401, "the lease it held is not readable with the token either");
  assert.equal((await s.ask("POST", "/leases", { token: `jt_${"0".repeat(64)}`, body: { secret: "deploy-token" } })).status, 401);
  assert.deepEqual((await s.service.list({ secret: "deploy-token" })).leases.map((lease) => lease.state), ["revoked"]);
  // A run with no token, or a channel nobody listens on, leases nothing.
  const none = await s.run(null, ["get", "deploy-token", "--show"]);
  assert.match(none.stderr, /this run has no channel to lease keys through/);
  const dead = createHttpServer();
  await new Promise((resolve) => dead.listen(0, "127.0.0.1", resolve));
  const closed = `http://127.0.0.1:${dead.address().port}`;
  await new Promise((resolve) => dead.close(resolve));
  const nobody = await s.run(token, ["get", "deploy-token", "--show"], { channelUrl: closed });
  assert.match(nobody.stderr, /the run's channel does not answer/);
});

test("the socket carries four routes and the job's own words, and nothing that reveals, lists, ends or approves", async (t) => {
  const s = await stack(t);
  const token = await s.mint(OWNER, "job-door", ["deploy-token"]);
  // No token, a body that is not JSON, one that is too large, a lease id that is not one, and a route that is not the job's.
  assert.equal((await s.ask("GET", "/secrets")).status, 401);
  assert.equal((await s.ask("GET", "/secrets", { token })).status, 200);
  assert.equal((await s.ask("POST", "/leases", { token, body: "not json" })).status, 400);
  assert.equal((await s.ask("POST", "/leases", { token, body: { secret: "deploy-token", pad: "x".repeat(5000) } })).status, 413);
  assert.equal((await s.ask("POST", "/leases/not-a-lease/value", { token, body: {} })).status, 404);
  for (const [method, path] of [["GET", "/leases"], ["POST", "/leases/revoke"], ["GET", "/approvals"], ["POST", "/approvals"], ["GET", "/access"], ["POST", "/job-tokens"], ["POST", "/v1/leases"], ["POST", "/grants"], ["DELETE", "/leases"], ["GET", "/"]]) {
    assert.equal((await s.ask(method, path, { token, ...(method === "POST" ? { body: {} } : {}) })).status, 404, `${method} ${path}`);
  }
  // `reveal` and a caller of its own are not carried: the lease comes back with no value, and it is the token's job's, whatever the body says.
  const issued = await s.ask("POST", "/leases", { token, body: { secret: "deploy-token", reveal: true, caller: { kind: "run", run: "ENG-1149", runId: "run_1", person: OWNER } } });
  assert.equal(issued.status, 201);
  assert.equal(JSON.stringify(issued.body).includes(DEPLOY), false);
  assert.equal(issued.body.lease.holder.kind, "job");
  assert.equal(issued.body.value, undefined);
  // A refusal is the dialect of a run's channel: a sentence under `error` and the broker's code.
  const missing = await s.ask("POST", "/leases", { token, body: { secret: "keeper-own" } });
  assert.deepEqual([missing.status, missing.body.code, typeof missing.body.error], [404, "not_found", "string"]);
});
