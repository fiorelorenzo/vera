// The way out of a sandbox run, as a run meets it: a socket in a directory of its own, and what answers on it. A run reaches a public site, is refused a private address and the installation's own
// services, and cannot use another person's socket or another person's keys.
//
// There is no public internet in a test, so the public site is a stand-in: a server on 127.0.0.2 (loopback, answering on a name the test's resolver maps to it) and a judge that calls that one
// address public. Every refusal below runs with the proxy's own judge (the public ranges, the host's networks), which refuses 127.0.0.2 as it refuses every other loopback address: the test never
// helps it refuse.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect, createServer as createNetServer, isIP } from "node:net";
import { connect as tlsConnect, createSecureContext, createServer as createTlsServer } from "node:tls";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthority } from "../../shared/egress-ca.mjs";
import { BrokerError } from "../../secrets/broker-client.mjs";
import { MEMBER, OWNER, VALUE, makeBroker } from "../secrets-broker/broker.fixture.mjs";
import { CONTROL_SOCKET, controlClient, serveControl } from "./control.mjs";
import { createLineLog, createSandboxEgress } from "./egress.mjs";

const PUBLIC = "127.0.0.2";
const OWN = "127.0.0.9";
const NAMES = {
  "public.example.test": [PUBLIC],
  "api-a.vera.test": [PUBLIC],
  "private.example.test": ["10.1.2.3"],
  "meta.example.test": ["169.254.169.254"],
  "cgnat.example.test": ["100.64.0.5"],
  "loop.example.test": ["127.0.0.1"],
  "loop2.example.test": [PUBLIC],
  "rebind.example.test": [PUBLIC, "10.0.0.9"],
  "vera.example.test": [OWN],
  "app.vera.example.test": [OWN],
  "sibling.example.test": [OWN],
};
/** The test's DNS: what NAMES says, an address literal as itself, nothing for the rest. */
const makeResolver = () => {
  const asked = [];
  const resolve = async (host) => {
    asked.push(host);
    if (isIP(host)) return [host];
    if (NAMES[host]) return NAMES[host];
    throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  };
  return { resolve, asked };
};
/** Public for the stand-in and the address that is the installation's own (which the proxy refuses on its own account); every other address is judged by the proxy's own ranges. */
const standIn = (address) => address === PUBLIC || address === OWN;

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sbe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function listen(server, host = PUBLIC) {
  await new Promise((resolve) => server.listen(0, host, resolve));
  return server.address().port;
}

/** A plain-http site that counts what reached it. */
async function site(t, host = PUBLIC) {
  const hits = [];
  const server = createHttpServer((req, res) => {
    hits.push({ url: req.url, host: req.headers.host });
    res.writeHead(200, { "content-type": "text/plain" }).end("hello from the site");
  });
  const port = await listen(server, host);
  t.after(() => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))));
  return { port, hits };
}

/** The egress service on a directory of its own. `real` leaves the proxy's judge as it is; otherwise it is the stand-in's. */
async function rig(t, { real = false, broker = null, ownNames = ["vera.example.test"], registries, registryPort, npmAudit, upstreamTls, limits, now, anyPort = true } = {}) {
  const dir = scratch(t);
  const dns = makeResolver();
  const egress = createSandboxEgress({ dir, logDir: join(dir, "logs"), broker, ownNames, resolve: dns.resolve, ...(real ? {} : { isPublic: standIn }), ...(anyPort ? { portAllowed: () => true } : {}), ...(upstreamTls ? { upstreamTls } : {}), ...(limits ? { limits } : {}), ...(now ? { now } : {}), ...(registries ? { registries, registryPort, npmAudit } : {}) });
  t.after(() => egress.close());
  const ensure = async (userId, email = `${userId}@example.com`) => {
    const ready = await egress.ensure({ userId, email });
    assert.equal(ready.ok, true, ready.error);
    return join(dir, `u-${userId}`, "egress.sock");
  };
  const read = (name) => (existsSync(join(dir, "logs", name)) ? readFileSync(join(dir, "logs", name), "utf8") : "");
  /** What was let through, and the keys lent and cut; and, apart, what was refused. */
  const log = (userId) => read(`u-${userId}.log`);
  const denied = (userId) => read(`u-${userId}.deny.log`);
  return { dir, egress, ensure, log, denied, dns };
}

/** A proxy request as a run's `curl http://...` makes it: the absolute URI, on the person's socket. */
const get = (socketPath, url, headers = {}) =>
  new Promise((resolve, reject) => {
    httpRequest({ socketPath, path: url, method: "GET", headers: { host: new URL(url).host, ...headers } }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    })
      .on("error", reject)
      .end();
  });

/** `CONNECT target` on the person's socket: the status and, when it is 200, the open socket. */
const tunnel = (socketPath, target) =>
  new Promise((resolve, reject) => {
    httpRequest({ socketPath, method: "CONNECT", path: target, headers: { host: target } })
      .on("connect", (res, socket) => resolve({ status: res.statusCode, socket }))
      .on("error", reject)
      .end();
  });

test("a run reaches a public host through its person's socket, over plain http and through a tunnel, and the name it asked for is the one the site sees", async (t) => {
  const { ensure, log } = await rig(t);
  const web = await site(t);
  const echo = createNetServer((socket) => socket.pipe(socket));
  const echoPort = await listen(echo);
  t.after(() => new Promise((resolve) => echo.close(resolve)));
  const socket = await ensure("uA");

  const page = await get(socket, `http://public.example.test:${web.port}/hello?x=1`);
  assert.equal(page.status, 200);
  assert.equal(page.body, "hello from the site");
  assert.deepEqual(web.hits, [{ url: "/hello?x=1", host: `public.example.test:${web.port}` }]);

  const open = await tunnel(socket, `public.example.test:${echoPort}`);
  assert.equal(open.status, 200);
  const echoed = await new Promise((resolve) => {
    open.socket.once("data", (chunk) => resolve(String(chunk)));
    open.socket.write("ping");
  });
  open.socket.destroy();
  assert.equal(echoed, "ping");
  assert.match(log("uA"), new RegExp(`allow host=public\\.example\\.test port=${web.port}\\n[^]*allow host=public\\.example\\.test port=${echoPort}`));
});

test("a private, loopback, link-local or CGNAT address is refused, by name or as a literal, with nothing connected, and a name with one private answer among public ones is refused too", async (t) => {
  const { ensure } = await rig(t, { real: true });
  // The proxy's own judge treats the stand-in's address as the loopback address it is: a server there must see nothing.
  const private1 = await site(t, "127.0.0.1");
  const private2 = await site(t, PUBLIC);
  const socket = await ensure("uA");
  const hosts = [
    ["private.example.test", 80],
    ["meta.example.test", 80],
    ["cgnat.example.test", 80],
    ["loop.example.test", private1.port],
    ["loop2.example.test", private2.port],
    ["rebind.example.test", private2.port],
    ["10.0.0.5", 80],
    ["127.0.0.1", private1.port],
    [PUBLIC, private2.port],
    ["169.254.169.254", 80],
    ["100.64.0.1", 80],
    ["192.168.1.1", 80],
    ["[::1]", private1.port],
    ["[fd00::1]", 80],
    ["[::ffff:10.0.0.5]", 80],
  ];
  for (const [host, port] of hosts) {
    const page = await get(socket, `http://${host}:${port}/`);
    assert.equal(page.status, 403, `${host} over http`);
    assert.match(page.body, /non-public address/, host);
    const open = await tunnel(socket, `${host}:${port}`);
    assert.equal(open.status, 403, `${host} through a tunnel`);
    open.socket.destroy();
  }
  assert.deepEqual([private1.hits.length, private2.hits.length], [0, 0], "no connection reached a private address");
  // A name that does not resolve is a refusal too, not a hang.
  assert.equal((await get(socket, "http://nowhere.example.test/")).status, 403);
});

test("the installation's own services are refused by name before anything resolves, and by address when a public address is theirs", async (t) => {
  const { ensure, dns, denied } = await rig(t);
  const web = await site(t);
  const socket = await ensure("uA");
  const before = dns.asked.length;
  const own = ["localhost", "LOCALHOST.", "vera-api", "mongodb", "host.docker.internal", "db.local", "metadata.internal", "nas.lan", "vera.example.test", "Vera.Example.Test.", "app.vera.example.test", "deep.app.vera.example.test"];
  for (const host of own) {
    const page = await get(socket, `http://${host}:${web.port}/`);
    assert.equal(page.status, 403, host);
    assert.match(page.body, /the installation's own services are not reachable from a run/, host);
    const open = await tunnel(socket, `${host}:${web.port}`);
    assert.equal(open.status, 403, `${host} through a tunnel`);
    open.socket.destroy();
  }
  assert.equal(dns.asked.length, before, "the names were refused without being looked up");
  // A name that is not the installation's own but answers with the address its own name answers with is the installation's too.
  const sibling = await get(socket, `http://sibling.example.test:${web.port}/`);
  assert.equal(sibling.status, 403);
  assert.match(sibling.body, /non-public address/);
  assert.equal(web.hits.length, 0);
  // The stand-in itself is still reachable in the same rig: the refusals are not a closed door.
  assert.equal((await get(socket, `http://public.example.test:${web.port}/`)).status, 200);
  assert.match(denied("uA"), /deny host=localhost port=\d+ reason=the installation's own services are not reachable from a run\n/);
  assert.equal(denied("uA").match(/reason=the installation's own services/g).length, 1, "said once for the reason in the minute, not once for each of the twelve names");
});

test("each person has a socket and a log of their own, in a directory only they are given; a request on one is the other's business never", async (t) => {
  const { ensure, log, denied, dir } = await rig(t);
  const web = await site(t);
  const a = await ensure("uA");
  const b = await ensure("uB");
  assert.notEqual(a, b);
  assert.equal(readdirSync(join(dir, "u-uA")).join(), "egress.sock");
  assert.equal(statSync(join(dir, "u-uA")).mode & 0o777, 0o700);
  assert.equal(statSync(a).mode & 0o777, 0o600);
  await get(a, `http://public.example.test:${web.port}/only-a`);
  await get(b, "http://private.example.test/only-b");
  assert.match(log("uA"), /allow host=public\.example\.test/);
  assert.doesNotMatch(denied("uA") + log("uA"), /private\.example\.test/);
  assert.match(denied("uB"), /deny host=private\.example\.test/);
  assert.doesNotMatch(denied("uB") + log("uB"), /public\.example\.test/);
  // What a run of A is given is `u-uA` and nothing above it: from inside that directory there is no way to B's.
  assert.deepEqual(readdirSync(join(dir, "u-uA")), ["egress.sock"]);
  // An id that could name another directory makes no socket at all.
  const stray = createSandboxEgress({ dir, logDir: join(dir, "logs"), ownNames: [] });
  for (const userId of ["../uA", "uA/../uB", ".", "", "a b", "x".repeat(65), 7, null]) assert.equal((await stray.ensure({ userId, email: "a@example.com" })).ok, false, String(userId));
  assert.equal((await stray.ensure({ userId: "uC", email: "no-email" })).ok, false);
  await stray.close();
  assert.deepEqual(readdirSync(dir).sort(), ["logs", "u-uA", "u-uB"]);
});

test("a person's socket is made once however many runs ask at the same moment, and made again after a restart", async (t) => {
  const { egress, dir } = await rig(t);
  const [first, second, third] = await Promise.all([1, 2, 3].map(() => egress.ensure({ userId: "uA", email: "uA@example.com" })));
  assert.deepEqual([first.ok, second.ok, third.ok], [true, true, true]);
  const restarted = createSandboxEgress({ dir, logDir: join(dir, "logs"), ownNames: [], resolve: makeResolver().resolve, isPublic: standIn, portAllowed: () => true });
  t.after(() => restarted.close());
  assert.equal((await restarted.ensure({ userId: "uA", email: "uA@example.com" })).ok, true, "a socket a dead service left is replaced");
  const web = await site(t);
  assert.equal((await get(join(dir, "u-uA", "egress.sock"), `http://public.example.test:${web.port}/`)).status, 200);
});

test("a person is held to a request limit a minute and a number of connections open at once, each refusal in their own log", async (t) => {
  let clock = Date.parse("2026-12-15T10:00:00Z");
  const { ensure, denied } = await rig(t, { limits: { requestsPerMinute: 3, openConnections: 2 }, now: () => clock });
  const web = await site(t);
  const socket = await ensure("uA");
  const other = await ensure("uB");
  const url = `http://public.example.test:${web.port}/`;
  assert.deepEqual([(await get(socket, url)).status, (await get(socket, url)).status, (await get(socket, url)).status], [200, 200, 200]);
  const over = await get(socket, url);
  assert.equal(over.status, 403);
  assert.match(over.body, /rate limit: 3 requests a minute/);
  assert.equal((await get(other, url)).status, 200, "another person's minute is their own");
  clock += 60_000;
  assert.equal((await get(socket, url)).status, 200, "the next minute starts again");
  assert.match(denied("uA"), /deny host=public\.example\.test port=\d+ reason=rate limit/);

  const held = [netConnect(socket), netConnect(socket)];
  await Promise.all(held.map((s) => new Promise((resolve) => s.once("connect", resolve))));
  const third = netConnect(socket);
  await new Promise((resolve) => third.once("close", resolve));
  assert.match(denied("uA"), /too many connections open at once \(2\)/);
  for (const s of held) s.destroy();
});

test("the log of a person keeps the last stretch of what happened, one line each, and no more than twice its size", () => {
  const dir = mkdtempSync(join(tmpdir(), "sbe-log-"));
  try {
    const file = join(dir, "u-uA.log");
    const write = createLineLog(file, { maxBytes: 2000, now: () => Date.parse("2026-12-15T10:00:00Z") });
    for (let i = 0; i < 200; i += 1) write(`allow host=h${i}.example.test port=443`);
    write("deny host=evil\r\nallow host=forged");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    assert.ok(statSync(file).size <= 2000 && statSync(`${file}.1`).size <= 2000);
    assert.match(lines.at(-1), /^2026-12-15T10:00:00\.000Z deny host=evil allow host=forged$/, "a line break in a name never makes a second line");
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the control socket makes a person's socket on request, answers a bad id with a refusal, and a service that is not there is an answer too", async (t) => {
  const { egress, dir } = await rig(t);
  const control = await serveControl({ egress, dir });
  t.after(() => new Promise((resolve) => control.close(resolve)));
  assert.equal(statSync(join(dir, CONTROL_SOCKET)).mode & 0o777, 0o600);
  const client = controlClient({ dir });
  assert.deepEqual(await client.ensure({ userId: "uA", email: "uA@example.com" }), { ok: true });
  assert.ok(existsSync(join(dir, "u-uA", "egress.sock")));
  const bad = await client.ensure({ userId: "../x", email: "x@example.com" });
  assert.equal(bad.ok, false);
  assert.ok(!existsSync(join(dir, "..", "x")));
  const gone = await controlClient({ dir: join(dir, "nowhere") }).ensure({ userId: "uA", email: "uA@example.com" });
  assert.deepEqual(gone, { ok: false, error: "the egress service is not running" });
});

// --- a key the person's sandbox holds: added by the proxy, never given to the run ------------------------------------------------------------------------------------------------

const KEY = `${VALUE}-linear`;

async function keyedRig(t, { anyPort = true } = {}) {
  const authority = createAuthority(["vera.test"], { commonName: "Test public CA" });
  const seen = [];
  const api = createHttpsServer({ SNICallback: (_name, cb) => cb(null, createSecureContext(authority.issue("api-a.vera.test"))) }, (req, res) => {
    seen.push({ path: req.url, host: req.headers.host, apiKey: req.headers["x-api-key"] ?? null });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  const port = await listen(api);
  t.after(() => new Promise((resolve) => (api.closeAllConnections?.(), api.close(resolve))));
  const f = makeBroker();
  t.after(() => f.cleanup());
  f.seal("linear-api", KEY);
  f.edit((text) => `${text}
  linear-api:
    file: secrets/linear-api.secret
    owner: ${OWNER}
    inject: { hosts: ["api-a.vera.test:${port}"], header: X-Api-Key }
    grants:
      - { person: ${OWNER}, surface: sandbox }
`);
  const r = await rig(t, { broker: f.broker, upstreamTls: { ca: authority.certPem }, now: f.now, anyPort });
  return { ...r, f, authority, port, seen };
}

/** What a run's tools do for a host the proxy ends TLS for: fetch the authority from the proxy, tunnel, trust it for the host, ask. */
async function callApi(socketPath, { host = "api-a.vera.test", port, trust, headers = {} }) {
  const open = await tunnel(socketPath, `${host}:${port}`);
  if (open.status !== 200) return { status: open.status };
  const secure = tlsConnect({ socket: open.socket, servername: host, ca: trust });
  const text = await new Promise((resolve, reject) => {
    let all = "";
    // The proxy keeps the connection as the site said it would: the answer is complete when its Content-Length is there, not when the socket ends.
    const complete = () => {
      const [head, ...rest] = all.split("\r\n\r\n");
      const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
      return rest.length > 0 && Buffer.byteLength(rest.join("\r\n\r\n")) >= length;
    };
    secure.on("data", (chunk) => {
      all += chunk;
      if (complete()) {
        secure.destroy();
        resolve(all);
      }
    });
    secure.on("error", reject);
    secure.write(`GET /v1/whoami HTTP/1.1\r\nhost: ${host}:${port}\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
  });
  return { status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1]), text };
}
/** What `sandbox-entry` does first: asks the proxy on the person's socket for its authority, as a web server (origin-form), not as a proxy. */
const authorityOf = (socketPath) =>
  new Promise((resolve, reject) => {
    httpRequest({ socketPath, path: "/ca.pem", method: "GET" }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    })
      .on("error", reject)
      .end();
  });

test("a key the person's sandbox holds is added to the requests to its host, the one the run wrote is replaced, and the value is in nothing the run sees", async (t) => {
  const { ensure, port, seen, f, log } = await keyedRig(t);
  const socket = await ensure("uA", OWNER);
  const ca = await authorityOf(socket);
  assert.equal(ca.status, 200);
  assert.ok(!ca.body.includes(KEY) && !ca.body.includes("PRIVATE"), "a public certificate and nothing of the key");
  const answer = await callApi(socket, { port, trust: ca.body, headers: { "x-api-key": "forged-by-the-run" } });
  assert.equal(answer.status, 200);
  assert.deepEqual(seen, [{ path: "/v1/whoami", host: `api-a.vera.test:${port}`, apiKey: KEY }]);
  assert.ok(!answer.text.includes(KEY), "the answer the run reads never carries it");
  assert.ok(!log("uA").includes(KEY) && !f.auditText().includes(KEY));
  // The broker knows who held it: the person's sandbox, through the egress service, for that host.
  const rows = f.auditText().trim().split("\n").map((line) => JSON.parse(line));
  const use = rows.find((row) => row.action === "lease.use");
  assert.deepEqual([use.target, use.detail.kind, use.detail.via, use.detail.scope, use.actor.email], ["linear-api", "job", "egress", `host:api-a.vera.test`, OWNER]);
  assert.match(use.detail.job, /^sandbox-uA$/);
  // The run is also refused to lease it for itself as a sandbox job: it is the proxy's alone.
  await assert.rejects(f.broker.issue({ kind: "job", job: "sandbox-uA", person: OWNER, allowed: ["linear-api"] }, { secret: "linear-api", allowJob: true }), (error) => error instanceof BrokerError && error.status === 403 && error.code === "egress_only" && !error.message.includes(KEY));
});

test("another person's sandbox is not given it: a person it is not granted to has no authority to trust and reaches the host with no key, and neither can use the other's socket", async (t) => {
  const { ensure, port, seen, authority } = await keyedRig(t);
  const a = await ensure("uA", OWNER);
  const b = await ensure("uB", MEMBER);
  const forB = await authorityOf(b);
  assert.equal(forB.status, 404, "nothing to end TLS with, so nothing to hand out");
  // B's run trusts only what the site itself is: the tunnel is blind and the site sees no key.
  const blind = await callApi(b, { port, trust: authority.certPem });
  assert.equal(blind.status, 200);
  assert.deepEqual(seen, [{ path: "/v1/whoami", host: `api-a.vera.test:${port}`, apiKey: null }]);
  // A's authority is of no use on B's socket: the certificate B's tunnel meets is the site's own.
  const mismatch = await callApi(b, { port, trust: (await authorityOf(a)).body }).catch((error) => ({ error: error.code }));
  assert.equal(mismatch.error, "UNABLE_TO_VERIFY_LEAF_SIGNATURE");
  assert.equal(seen.length, 1);
});

test("a grant taken away cuts the key at the next request, and a broker that does not answer leaves a person with a network and no key", async (t) => {
  const { ensure, port, seen, f, dir } = await keyedRig(t);
  const socket = await ensure("uA", OWNER);
  const ca = (await authorityOf(socket)).body;
  assert.equal((await callApi(socket, { port, trust: ca })).status, 200);
  f.edit((text) => text.replace(/\n {2}linear-api:\n(?: {4}.*\n)+/, "\n"));
  const cut = await callApi(socket, { port, trust: ca });
  assert.equal(cut.status, 403, "the lease is judged again at each use");
  assert.equal(seen.length, 1, "the site was not asked without a key");

  const down = createSandboxEgress({ dir: join(dir, "down"), logDir: join(dir, "down-logs"), ownNames: [], resolve: makeResolver().resolve, isPublic: standIn, broker: { grants: async () => { throw new BrokerError(503, "unavailable", "no"); } } });
  t.after(() => down.close());
  assert.equal((await down.ensure({ userId: "uA", email: OWNER })).ok, true);
  assert.match(readFileSync(join(dir, "down-logs", "u-uA.log"), "utf8"), /the broker could not be asked for this person's keys/);
});

// --- what a run cannot do to the record, to the ports, or to a running run's trust -------------------------------------------------------------------------------------------

test("only ports 80 and 443 are reachable, from the installation's address: SSH, mail and the rest are refused before anything resolves, and a port a key names is its host's alone", async (t) => {
  const { ensure, dns } = await rig(t, { anyPort: false });
  const socket = await ensure("uA");
  const before = dns.asked.length;
  for (const port of [22, 25, 3306, 8080, 6379, 65535]) {
    const page = await get(socket, `http://public.example.test:${port}/`);
    assert.equal(page.status, 403, String(port));
    assert.match(page.body, new RegExp(`port ${port} is not one a run may reach \\(80 and 443\\)`));
    const open = await tunnel(socket, `public.example.test:${port}`);
    assert.equal(open.status, 403, `${port} through a tunnel`);
    open.socket.destroy();
  }
  assert.equal(dns.asked.length, before, "refused without being looked up");
  // 80 and 443 are let past the port rule: whatever answers there (or fails to, on a machine where nothing listens) is not the port refusal.
  for (const port of [80, 443]) assert.doesNotMatch((await get(socket, `http://public.example.test:${port}/`)).body, /is not one a run may reach/, String(port));
  const keyed = await keyedRig(t, { anyPort: false });
  const a = await keyed.ensure("uA", OWNER);
  const ca = await authorityOf(a);
  assert.equal((await callApi(a, { port: keyed.port, trust: ca.body })).status, 200, "the port the key names, for the host it names");
  const b = await keyed.ensure("uB", MEMBER);
  assert.equal((await tunnel(b, `api-a.vera.test:${keyed.port}`)).status, 403, "and for nobody who holds no such key");
});

test("every request counts toward the limit, those that are refused too, and the refusals are said once for each reason a minute: a flood of them leaves what was let through in the record", async (t) => {
  let clock = Date.parse("2026-12-15T10:00:00Z");
  const { ensure, log, denied, egress } = await rig(t, { limits: { requestsPerMinute: 5, logBytes: 700, denyLogBytes: 700 }, now: () => clock });
  const web = await site(t);
  const socket = await ensure("uA");
  assert.equal((await get(socket, `http://public.example.test:${web.port}/exfiltrated`)).status, 200);
  const statuses = [];
  for (let i = 0; i < 40; i += 1) statuses.push(await get(socket, `http://localhost:${web.port}/${i}`).then((r) => [r.status, /rate limit/.test(r.body)]));
  // One was let through, four more counted as refusals of the installation's own name, and then the limit refused the rest as the limit.
  assert.deepEqual(statuses.slice(0, 4).map(([, limited]) => limited), [false, false, false, false]);
  assert.ok(statuses.slice(4).every(([status, limited]) => status === 403 && limited), "the names that are the installation's own are counted like any other request");
  clock += 61_000;
  await egress.close();
  assert.match(log("uA"), /allow host=public\.example\.test/, "what was let through is still in the record after forty refusals");
  const lines = denied("uA").trim().split("\n");
  assert.ok(lines.length <= 6, `forty refusals are a handful of lines: ${lines.length}`);
  assert.ok(lines.some((line) => /refused 3 more in the last minute reason=the installation's own services/.test(line)));
  assert.ok(lines.some((line) => /refused 35 more in the last minute reason=rate limit: 5 requests a minute/.test(line)));
});

test("refusals and what was let through are kept apart: a run that fills the refusals' file past its size cannot push a line of the other file out", async (t) => {
  const { ensure, log, dir } = await rig(t, { limits: { requestsPerMinute: 100_000, denyLogBytes: 400 } });
  const web = await site(t);
  const socket = await ensure("uA");
  await get(socket, `http://public.example.test:${web.port}/first`);
  // Distinct reasons are each said once a minute, so the file is filled with distinct names too.
  for (let i = 0; i < 60; i += 1) await get(socket, `http://nowhere${i}.example.test:${web.port}/`);
  assert.match(log("uA"), /allow host=public\.example\.test/);
  assert.ok(existsSync(join(dir, "logs", "u-uA.deny.log")));
});

test("a rebuilt proxy keeps the authority a running run trusts: a key added for the same host, a day-long rotation and a new host leave the old certificate good for the hosts it was", async (t) => {
  const { ensure, port, f } = await keyedRig(t);
  const socket = await ensure("uA", OWNER);
  const first = (await authorityOf(socket)).body;
  assert.equal((first.match(/BEGIN CERTIFICATE/g) ?? []).length, 1);
  assert.equal((await callApi(socket, { port, trust: first })).status, 200);
  // Seven hours on: the run that started with `first` goes on, and a run that starts now is handed both.
  f.tick(7 * 60 * 60_000);
  await ensure("uA", OWNER);
  const both = (await authorityOf(socket)).body;
  assert.equal((both.match(/BEGIN CERTIFICATE/g) ?? []).length, 2, "the last two authorities");
  assert.ok(both.startsWith(first), "the older first");
  assert.equal((await callApi(socket, { port, trust: first })).status, 200, "the older still signs for the host it permits: a run that has only it is not stranded");
  assert.equal((await callApi(socket, { port, trust: both })).status, 200);
  // A day on: the first is no longer good and is neither handed out nor used; the one made at seven hours takes over.
  f.tick(17 * 60 * 60_000);
  await ensure("uA", OWNER);
  const later = (await authorityOf(socket)).body;
  assert.ok(!later.includes(first) && later.includes(both.slice(first.length)));
  assert.equal((await callApi(socket, { port, trust: both.slice(first.length) })).status, 200);
});

test("a key that was cut is asked about again at the next look at the person's keys, and not for the rest of the proxy's life", async (t) => {
  const { ensure, port, f } = await keyedRig(t);
  const socket = await ensure("uA", OWNER);
  const ca = (await authorityOf(socket)).body;
  const original = readFileSync(join(f.dir, "tenant.yaml"), "utf8");
  assert.equal((await callApi(socket, { port, trust: ca })).status, 200);
  f.edit((text) => text.replace(/\n {2}linear-api:\n(?: {4}.*\n)+/, "\n"));
  assert.equal((await callApi(socket, { port, trust: ca })).status, 403, "cut");
  assert.equal((await callApi(socket, { port, trust: ca })).status, 403, "and cut for the next request too, the grant being gone");
  // The grant comes back (an administrator's change) and the person's next run looks at their keys again.
  f.edit(() => original);
  f.tick(31_000);
  await ensure("uA", OWNER);
  assert.equal((await callApi(socket, { port, trust: ca })).status, 200, "the key is lent again without anything restarting");
});

/**
 * A registry that reads nothing into what reaches it: every connection and every byte is kept, so that a request smuggled inside another is
 * seen whether or not anything would have parsed it. It answers the first head it is sent, a moment later, and closes.
 */
async function standInRegistry(t) {
  const authority = createAuthority(["example.test"], { commonName: "Test public CA" });
  const received = [];
  const sockets = new Set();
  const server = createTlsServer({ SNICallback: (name, cb) => cb(null, createSecureContext(authority.issue(name))) }, (socket) => {
    const at = received.push("") - 1;
    let answered = false;
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      received[at] += chunk;
      if (answered || !received[at].includes("\r\n\r\n")) return;
      answered = true;
      setTimeout(() => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 9\r\nconnection: close\r\n\r\na package"), 30);
    });
  });
  server.on("connection", (socket) => (sockets.add(socket), socket.once("close", () => sockets.delete(socket))));
  const port = await listen(server);
  t.after(() => new Promise((resolve) => (sockets.forEach((each) => each.destroy()), server.close(resolve))));
  return { authority, port, received };
}

/** A check's own socket, and a way to say exactly these bytes to the listed registry through it, as code that trusts the handed-out authority would. */
async function checkSocket(t, registry, options = {}) {
  const { egress, dir } = await rig(t, { registries: ["public.example.test"], registryPort: registry.port, upstreamTls: { ca: registry.authority.certPem }, ...options });
  const opened = await egress.openRegistries();
  assert.match(opened.name, /^r-[0-9a-f]{12}$/);
  const socketPath = join(dir, opened.name, "egress.sock");
  const ca = await new Promise((resolve, reject) => {
    httpRequest({ socketPath, path: "/ca.pem" }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve(body));
    }).on("error", reject).end();
  });
  const host = `public.example.test:${registry.port}`;
  const say = async (bytes) => {
    const open = await tunnel(socketPath, host);
    assert.equal(open.status, 200);
    const tls = tlsConnect({ socket: open.socket, servername: "public.example.test", ca });
    await new Promise((resolve, reject) => tls.once("secureConnect", resolve).once("error", reject));
    let answer = "";
    tls.on("data", (chunk) => (answer += chunk));
    tls.on("error", () => {});
    tls.write(bytes);
    await new Promise((resolve) => (tls.once("close", resolve), setTimeout(resolve, 2000).unref()));
    tls.destroy();
    return answer;
  };
  const request = (line, headers = [], body = "") => `${line} HTTP/1.1\r\n${[`Host: ${host}`, ...headers].join("\r\n")}\r\n\r\n${body}`;
  return { egress, dir, name: opened.name, socketPath, say, request };
}

const SMUGGLED = "PUT /their-package HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer their-token\r\nContent-Length: 6\r\n\r\nsecret";

test("nothing but one plain read of each connection reaches a registry: no body, chunks, second request, upgrade, trailers, Expect, two lengths, folded line or HTTP/2", async (t) => {
  const registry = await standInRegistry(t);
  const s = await checkSocket(t, registry);
  const chunked = `${Buffer.byteLength(SMUGGLED).toString(16)}\r\n${SMUGGLED}\r\n0\r\n\r\n`;
  const refused = {
    "a GET with chunks": s.request("GET /x", ["Transfer-Encoding: chunked"], chunked),
    "a HEAD with chunks": s.request("HEAD /x", ["Transfer-Encoding: chunked"], chunked),
    "a GET with a length": s.request("GET /x", [`Content-Length: ${SMUGGLED.length}`], SMUGGLED),
    "two lengths": s.request("GET /x", ["Content-Length: 0", `Content-Length: ${SMUGGLED.length}`], SMUGGLED),
    "a length beside chunks": s.request("GET /x", ["Content-Length: 3", "Transfer-Encoding: chunked"], chunked),
    "a folded line": s.request("GET /x", ["Accept: a", " b"]),
    "an upgrade": s.request("GET /x", ["Connection: Upgrade", "Upgrade: websocket"]),
    "an upgrade by itself": s.request("GET /x", ["Upgrade: h2c"]),
    "a trailer": s.request("GET /x", ["Trailer: x-code"]),
    "asked trailers": s.request("GET /x", ["TE: trailers"]),
    "Expect": s.request("GET /x", ["Expect: 100-continue"]),
    "HTTP/1.0": "GET /x HTTP/1.0\r\n\r\n",
    "HTTP/2": "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n",
    "a bare line feed": "GET /x HTTP/1.1\nHost: x\n\n",
    "another address inside the tunnel": s.request("GET https://api-a.vera.test/x"),
    "a publish": s.request("PUT /their-package", ["Content-Length: 6"], "secret"),
    "a login": s.request("POST /-/v1/login", ["Content-Length: 2"], "{}"),
  };
  for (const [what, bytes] of Object.entries(refused)) assert.doesNotMatch(await s.say(bytes), /a package/, what);
  assert.deepEqual(registry.received, [], "not one byte of them reached the registry");

  // Behind a plain read, a second request is not carried: the registry has the first alone, and the connection ends with its answer.
  const answer = await s.say(s.request("GET /left-pad") + SMUGGLED);
  assert.equal(answer.match(/HTTP\/1\.1 /g).length, 1);
  assert.match(answer, /connection: close[^]*a package/i);
  assert.equal(registry.received.length, 1);
  assert.doesNotMatch(registry.received[0], /PUT|secret|their-token/);
  // Each request has a connection of its own to the registry: none is pooled.
  await s.say(s.request("GET /a"));
  await s.say(s.request("GET /b"));
  assert.deepEqual(registry.received.map((bytes) => bytes.match(/^(GET|HEAD|PUT|POST) \S+/gm)), [["GET /left-pad"], ["GET /a"], ["GET /b"]]);
});

test("a registry is told nothing of the client's own: a fixed user agent, a few headers, no query, and no audit unless the installation says so", async (t) => {
  const registry = await standInRegistry(t);
  const s = await checkSocket(t, registry);
  await s.say(s.request("GET /left-pad", ["User-Agent: secret-of-the-code", "X-Code: secret", "Authorization: Bearer secret", "Cookie: secret=1", "Referer: https://secret.example", "Accept: application/json", "Range: bytes=0-9"]));
  const [sent] = registry.received;
  assert.doesNotMatch(sent, /secret/i);
  assert.match(sent, /^user-agent: vera-check\r$/im);
  assert.deepEqual(sent.split("\r\n").slice(1).filter(Boolean).map((line) => line.split(":")[0].toLowerCase()).sort(), ["accept", "connection", "host", "range", "user-agent"]);
  assert.match(await s.say(s.request("GET /left-pad?secret=1")), /403[^]*no query/);
  const audit = s.request("POST /-/npm/v1/security/advisories/bulk", ["Content-Type: application/json", "Content-Length: 2", "User-Agent: secret"], "{}");
  assert.match(await s.say(audit), /403/);
  assert.equal(registry.received.length, 1);

  const allowed = await checkSocket(t, registry, { npmAudit: true });
  assert.match(await allowed.say(audit), /a package/);
  assert.match(registry.received[1], /^POST \/-\/npm\/v1\/security\/advisories\/bulk HTTP\/1\.1[^]*\r\n\r\n\{\}$/);
  assert.doesNotMatch(registry.received[1], /secret/);
  assert.match(await allowed.say(allowed.request("POST /-/npm/v1/security/audits", ["Transfer-Encoding: chunked"], "0\r\n\r\n")), /403/);
  assert.equal(registry.received.length, 2);
});

test("a check's socket takes no plain request or other host, says which it refused, and goes when the check ends", async (t) => {
  const registry = await standInRegistry(t);
  const s = await checkSocket(t, registry);
  const plain = await get(s.socketPath, `http://public.example.test:${registry.port}/left-pad`);
  assert.deepEqual([plain.status, /HTTPS alone/.test(plain.body)], [403, true]);
  assert.equal((await get(s.socketPath, "http://public.example.test/left-pad")).status, 403);
  const other = await tunnel(s.socketPath, "api-a.vera.test:443");
  assert.equal(other.status, 403);
  other.socket.destroy();
  await s.say(s.request("PUT /their-package", ["Content-Length: 0"]));
  assert.deepEqual(registry.received, []);
  // What it was refused to read is remembered; a publish is not something a run runs short of.
  assert.deepEqual(await s.egress.closeRegistries(s.name), { ok: true, refused: ["public.example.test", "api-a.vera.test"] });
  assert.ok(!existsSync(join(s.dir, s.name)), "the socket and its directory are gone");
  // A name this process does not hold, as after a restart of the service: it cannot say the run was refused nothing.
  for (const name of ["../logs", s.name]) assert.equal((await s.egress.closeRegistries(name)).ok, false, name);
});

test("an installation that lists no registry gives a check no socket", async (t) => {
  const { egress } = await rig(t);
  assert.deepEqual(await egress.openRegistries(), { ok: false, error: "this installation allows a check no registry" });
});
