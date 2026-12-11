// LOR-1170: a run calls an API with a key it never sees, the same call to another host goes out without it, and the lease ending cuts it off mid-run.
//
// The real dispatch service and the real broker (`lease-stack.fixture.mjs`) behind the real egress proxy of a run (`egress-sidecar.mjs`, in this process on a port of its own), a fake API that answers two host
// names on one port over TLS, and the run's own tools as they would call it: `curl` through the proxy with the run's proxy address and the run's authority's certificate. Only the address of the proxy is the run's;
// the key's value is built at run time, and the test looks for it in everything the run was given and everything it printed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:https";
import { connect as tlsConnect, createSecureContext } from "node:tls";
import { request as httpRequest } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listenForwards } from "../core/socket-forward.mjs";
import { createGateBroker } from "../harness-local/gate-broker.mjs";
import { createAuthority } from "../harness-local/egress-ca.mjs";
import { startEgressSidecar } from "../harness-local/egress-sidecar.mjs";
import { proxyAuthorization } from "../harness-local/egress-proxy.mjs";
import { VALUE } from "../broker/broker.fixture.mjs";
import { OWNER, startLeaseStack } from "./lease-stack.fixture.mjs";

const RUN = "LOR-1170";
const KEY = `${VALUE}-linear`;
const A = "api-a.vera.test";
const B = "api-b.vera.test";
const C = "ask.vera.test";
const PROXY_TOKEN = `t${"4".repeat(47)}`.slice(0, 48).replace(/[^0-9a-f]/g, "a");

let stack;
let forward;
let api;
let upstream;
let sidecar;
let sidecarLog;
/** What the fake API was asked, per host name: the request line and the header the run's key travels in. */
const seen = [];
let bundle;
let apiPort;

/** The API: one TLS server for both names, which records what each request carried. */
async function startApi() {
  const authority = createAuthority(["vera.test"], { commonName: "Test public CA" });
  const contexts = new Map([A, B, C].map((host) => [host, createSecureContext(authority.issue(host))]));
  const server = createServer({ SNICallback: (name, cb) => cb(null, contexts.get(name) ?? contexts.get(A)) }, (req, res) => {
    seen.push({ host: String(req.headers.host).split(":")[0], path: req.url, authorization: req.headers.authorization ?? null, apiKey: req.headers["x-api-key"] ?? null });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, host: req.headers.host }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, authority, port: server.address().port };
}

before(async () => {
  stack = await startLeaseStack();
  stack.writeRun(RUN);
  forward = await listenForwards([{ port: 0, socketPath: stack.server.socket }], { host: "127.0.0.1" });
  api = await startApi();
  apiPort = api.port;
  // The key, bound to host A on the API's port, granted to the owner's runs; B is not named.
  stack.broker.seal("linear-api", KEY);
  stack.broker.seal("ask-api", `${KEY}-ask`);
  stack.broker.edit((text) => `${text}
  linear-api:
    file: secrets/linear-api.secret
    owner: ${OWNER.email}
    inject: { hosts: ["${A}:${apiPort}"], header: Authorization, prefix: "Bearer " }
    grants:
      - { person: ${OWNER.email}, surface: run }
  ask-api:
    file: secrets/ask-api.secret
    owner: ${OWNER.email}
    inject: { hosts: ["${C}:${apiPort}"], header: X-Api-Key }
    grants:
      - { person: ${OWNER.email}, surface: run, mode: ask }
`);
  sidecarLog = [];
  sidecar = await startEgressSidecar({
    token: PROXY_TOKEN,
    run: RUN,
    key: stack.egressKeyOf(RUN),
    channel: `http://127.0.0.1:${forward.ports[0]}`,
    port: 0,
    log: (line) => sidecarLog.push(line),
    // The API is on this machine: its names resolve here, and its certificate is made by a test authority the proxy trusts, as it would trust a public one.
    resolve: async () => ["127.0.0.1"],
    isPublic: () => true,
    upstreamTls: { ca: api.authority.certPem },
    pollMs: 50,
    now: stack.broker.now,
  });
  // The run's own: what the entry fetches from the proxy (`GET /ca.pem`) and the certificates a tool trusts, the API's own authority included for the host the proxy only tunnels.
  const ca = await new Promise((resolve, reject) => httpRequest(`http://127.0.0.1:${sidecar.port}/ca.pem`, (res) => { let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => resolve(body)); }).on("error", reject).end());
  bundle = join(stack.home, "bundle.pem");
  writeFileSync(bundle, `${ca}${api.authority.certPem}`);
});

after(async () => {
  await sidecar.close();
  await new Promise((resolve) => api.server.close(resolve));
  await forward.close();
  await stack.stop();
});

/** The run's `curl`: the proxy's address (with its token) and the bundle are all it was given. */
const curl = (host, extra = []) =>
  new Promise((resolve, reject) => {
    const child = spawn("curl", ["-sS", "--max-time", "20", "--proxy", `http://run:${PROXY_TOKEN}@127.0.0.1:${sidecar.port}`, "--cacert", bundle, "-w", "\n%{http_code}", ...extra, `https://${host}:${apiPort}/v1/whoami`], { env: { PATH: process.env.PATH } });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, body: out.slice(0, out.lastIndexOf("\n")), status: Number(out.slice(out.lastIndexOf("\n") + 1)), err }));
  });

const leasesOf = async () => (await stack.client.list({ run: RUN })).leases;

test("the run calls the API with a key it never sees: curl sends nothing, the API receives the key", async () => {
  seen.length = 0;
  const answer = await curl(A);
  assert.equal(answer.code, 0, answer.err);
  assert.equal(answer.status, 200);
  assert.deepEqual(seen, [{ host: A, path: "/v1/whoami", authorization: `Bearer ${KEY}`, apiKey: null }], "the API got the bearer the proxy put there");
  assert.ok(!answer.body.includes(KEY) && !answer.err.includes(KEY), "nothing the run reads carries the key");
});

test("a header the run wrote under the name the key travels in is replaced, not sent beside it", async () => {
  seen.length = 0;
  const answer = await curl(A, ["-H", "Authorization: Bearer the-runs-own"]);
  assert.equal(answer.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].authorization, `Bearer ${KEY}`);
});

test("the same call to another host goes out without it, and the run's own header there is its own", async () => {
  seen.length = 0;
  const plain = await curl(B);
  assert.equal(plain.code, 0, plain.err);
  assert.equal(plain.status, 200);
  assert.deepEqual(seen, [{ host: B, path: "/v1/whoami", authorization: null, apiKey: null }], "a blind tunnel: nothing was added");
  seen.length = 0;
  await curl(B, ["-H", "Authorization: Bearer the-runs-own"]);
  assert.equal(seen[0].authorization, "Bearer the-runs-own", "and nothing was taken away");
});

test("the key goes only where it is named: a Host header naming the other site on the first one's connection is not a way to the key's other uses", async () => {
  seen.length = 0;
  // The request line says one thing and Host another: the proxy asks the API for the host CONNECT named.
  const answer = await curl(A, ["-H", `Host: ${B}:${apiPort}`]);
  assert.equal(answer.status, 200);
  assert.equal(seen[0].host, A, "the upstream was asked for the host the key is bound to");
});

test("an address that is not the run's token is refused before anything else", async () => {
  const refused = await new Promise((resolve) => {
    httpRequest({ host: "127.0.0.1", port: sidecar.port, method: "CONNECT", path: `${A}:${apiPort}`, headers: { "proxy-authorization": proxyAuthorization("another-runs-token") } }).on("connect", (res) => resolve(res.statusCode)).on("response", (res) => resolve(res.statusCode)).end();
  });
  assert.equal(refused, 407);
});

test("each injected request is one use in the broker's audit: the key, the host and the lease, never the value", async () => {
  const audit = stack.broker.auditText();
  const uses = audit.trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.action === "lease.use" && row.target === "linear-api");
  assert.ok(uses.length >= 3, "the injected requests above are uses");
  for (const row of uses) {
    assert.equal(row.detail.scope, `host:${A}`);
    assert.equal(row.detail.via, "egress");
    assert.match(row.detail.lease, /^ls_[0-9a-f]{24}$/);
  }
  assert.ok(!audit.includes(KEY), "the chain holds no value");
  assert.ok(!sidecarLog.join("\n").includes(KEY), "the proxy's log holds no value");
  const leases = await leasesOf();
  assert.ok(leases.every((lease) => lease.holder.via === "egress"), "the leases are the proxy's, not the run's");
});

test("the run itself cannot lease the key: it is the proxy's", async () => {
  const asRun = await fetch(`${stack.server.base}/worker/${RUN}/leases`, { method: "POST", headers: { authorization: `Bearer ${stack.keyOf(RUN)}`, "content-type": "application/json" }, body: JSON.stringify({ secret: "linear-api", host: A }) });
  assert.equal(asRun.status, 403);
  assert.equal((await asRun.json()).code, "egress_only");
  const list = await (await fetch(`${stack.server.base}/worker/${RUN}/secrets`, { headers: { authorization: `Bearer ${stack.keyOf(RUN)}` } })).json();
  const row = list.secrets.find((secret) => secret.name === "linear-api");
  assert.deepEqual(row.inject.hosts, [`${A}:${apiPort}`], "it is told where the proxy adds it");
  // The proxy's key is not the run's: it cannot reach the run's other routes.
  const git = await fetch(`${stack.server.base}/worker/${RUN}/github-token`, { headers: { authorization: `Bearer ${stack.egressKeyOf(RUN)}` } });
  assert.equal(git.status, 401);
});

test("a key that asks first: the request is refused with a retry hint while the person's gate is open, and goes out with the key once they say yes (standing, for the host)", async () => {
  const gates = createGateBroker({ dir: () => join(stack.home, ".local/state/agent-escalation/gates") });
  seen.length = 0;
  const waiting = await curl(C);
  assert.notEqual(waiting.code, 0, "the CONNECT is refused while nobody answered");
  assert.match(waiting.err, /503|CONNECT/);
  assert.equal(seen.length, 0);
  const [gate] = (await gates.list({ runId: RUN, status: "pending" })).gates;
  assert.ok(gate, "the person's gate is open");
  assert.deepEqual(gate.options, ["Allow once", "Allow for 30 days", "Deny"]);
  assert.match(gate.question, /egress proxy asks to add the key "ask-api".*the host ask\.vera\.test.*the run never holds it/);
  assert.equal((await curl(C)).code !== 0, true, "asking again is the same question, not a second one");
  assert.equal((await gates.list({ runId: RUN, status: "pending" })).gates.length, 1);
  await gates.resolve({ gateId: gate.id, resolution: "Allow for 30 days" });
  const allowed = await curl(C);
  assert.equal(allowed.status, 200, allowed.err);
  assert.deepEqual(seen.map((r) => [r.host, r.apiKey, r.authorization]), [[C, `${KEY}-ask`, null]], "the key went in the header the key names, with no prefix");
  assert.deepEqual((await stack.client.approvals({ state: "active", secret: "ask-api" })).approvals.map((a) => [a.kind, a.scope]), [["standing", `host:${C}`]]);
});

test("the lease ending cuts it off mid-run: a connection already open is refused its next request, a new CONNECT is refused, and the other host is untouched", async () => {
  // One TLS connection to A through the proxy, kept open: two requests on it, the lease ended between them.
  const tunnel = await new Promise((resolve, reject) => {
    httpRequest({ host: "127.0.0.1", port: sidecar.port, method: "CONNECT", path: `${A}:${apiPort}`, headers: { "proxy-authorization": proxyAuthorization(PROXY_TOKEN) } }).on("connect", (res, socket) => (res.statusCode === 200 ? resolve(socket) : reject(new Error(`CONNECT ${res.statusCode}`)))).on("error", reject).end();
  });
  const secure = tlsConnect({ socket: tunnel, servername: A, ca: readFileSync(bundle, "utf8") });
  await new Promise((resolve, reject) => secure.once("secureConnect", resolve).once("error", reject));
  const ask = () =>
    new Promise((resolve) => {
      const req = httpRequest({ createConnection: () => secure, host: A, method: "GET", path: "/v1/whoami", headers: { connection: "keep-alive" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", () => resolve(0));
      req.end();
    });
  seen.length = 0;
  assert.equal(await ask(), 200, "while the lease lives the request goes out with the key");
  assert.equal(seen.length, 1);

  const ended = await stack.client.revoke({ run: RUN, secret: "linear-api" }, { label: "operator" });
  assert.ok(ended.revoked >= 1);

  seen.length = 0;
  assert.equal(await ask(), 403, "the next request on the same connection is refused, and never reaches the API");
  assert.equal(seen.length, 0);
  secure.destroy();

  const reopened = await curl(A);
  assert.notEqual(reopened.status, 200, "a new connection to the host is refused too");
  assert.notEqual(reopened.code, 0);
  assert.equal(seen.length, 0);

  const other = await curl(B);
  assert.equal(other.status, 200, "the other host is not the key's and is not affected");
  const [lease] = (await leasesOf()).filter((l) => l.state === "revoked");
  assert.ok(lease, "the lease is recorded as revoked");
});

test("a lease that ran out is made again quietly, and a run that has ended takes the proxy with it", async (t) => {
  // A fresh run, so the cut of the one above is not what is measured: its lease is asked for, runs out by the broker's clock, and the next request makes another.
  stack.writeRun("LOR-1171");
  const second = await startEgressSidecar({
    token: PROXY_TOKEN, run: "LOR-1171", key: stack.egressKeyOf("LOR-1171"), channel: `http://127.0.0.1:${forward.ports[0]}`, port: 0, log: () => {},
    resolve: async () => ["127.0.0.1"], isPublic: () => true, upstreamTls: { ca: api.authority.certPem }, pollMs: 50, now: stack.broker.now,
    onEnded: () => { ended = true; },
  });
  let ended = false;
  t.after(() => second.close());
  const viaSecond = (host) => new Promise((resolve, reject) => {
    const child = spawn("curl", ["-sS", "--max-time", "20", "--proxy", `http://run:${PROXY_TOKEN}@127.0.0.1:${second.port}`, "--cacert", bundle, "-o", "/dev/null", "-w", "%{http_code}", `https://${host}:${apiPort}/v1/whoami`], { env: { PATH: process.env.PATH } });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.on("error", reject);
    child.on("close", () => resolve(Number(out)));
  });
  // The bundle holds the first run's authority, not this one's: the second run fetches its own.
  const ca = await new Promise((resolve, reject) => httpRequest(`http://127.0.0.1:${second.port}/ca.pem`, (res) => { let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => resolve(body)); }).on("error", reject).end());
  writeFileSync(bundle, `${ca}${api.authority.certPem}`);
  assert.equal(await viaSecond(A), 200);
  stack.broker.tick(60 * 60 * 1000);
  assert.equal(await viaSecond(A), 200, "after its clock ran out the proxy asked for another lease");
  const leases = (await stack.client.list({ run: "LOR-1171" })).leases;
  assert.deepEqual(leases.map((l) => l.state).sort(), ["active", "expired"]);
  stack.writeRun("LOR-1171", { state: "done" });
  const until = Date.now() + 5000;
  while (!ended && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ended, "the proxy sees the run end");
});
