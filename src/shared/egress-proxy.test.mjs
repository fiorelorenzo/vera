// The proxy's own rules, without the broker or a real API: who may use it, what it hands out, what it refuses before it asks a key for anything. The whole path with a key is `src/services/dispatch/egress-injection.test.mjs`.
import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { createRunCa } from "./egress-ca.mjs";
import { createInjectingProxy, proxyAuthorization } from "./egress-proxy.mjs";
import { Denied } from "./egress-leases.mjs";

const TOKEN = "e".repeat(48);
const BINDING = { secret: "linear-api", host: "api.example.com", port: 443, header: "Authorization", prefix: "Bearer " };

async function start({ ca = createRunCa(["api.example.com"]), keeper = { ensure: async () => {}, value: async () => "v" }, bindings = [BINDING], resolve, isPublic } = {}) {
  const proxy = createInjectingProxy({ token: TOKEN, bindings, keeper, ca, resolve, isPublic });
  await new Promise((done) => proxy.server.listen(0, "127.0.0.1", done));
  return { proxy, port: proxy.server.address().port, ca };
}
const get = (port, path, headers = {}) => new Promise((resolve, reject) => httpRequest({ host: "127.0.0.1", port, path, headers }, (res) => { let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body })); }).on("error", reject).end());
const connect = (port, target, headers = {}) => new Promise((resolve) => httpRequest({ host: "127.0.0.1", port, method: "CONNECT", path: target, headers }).on("connect", (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, headers: res.headers }); }).on("response", (res) => { let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body })); }).end());
const auth = { "proxy-authorization": proxyAuthorization(TOKEN) };

test("the run's authority is handed to anyone who asks, since it is a public certificate; a run with no key has none to hand out", async (t) => {
  const { proxy, port, ca } = await start();
  t.after(() => proxy.close());
  const answer = await get(port, "/ca.pem");
  assert.equal(answer.status, 200);
  assert.equal(answer.body, ca.certPem);
  assert.ok(!answer.body.includes("PRIVATE"), "never a key");
  const none = await start({ ca: null, bindings: [] });
  t.after(() => none.proxy.close());
  assert.equal((await get(none.port, "/ca.pem")).status, 404);
});

test("any other request needs the run's token: another run's container on the same network is answered 407 before the proxy does anything for it", async (t) => {
  const { proxy, port } = await start();
  t.after(() => proxy.close());
  assert.equal((await get(port, "http://example.com/")).status, 407);
  assert.equal((await get(port, "http://example.com/", { "proxy-authorization": proxyAuthorization("another-token") })).status, 407);
  assert.equal((await connect(port, "example.com:443")).status, 407);
  assert.equal((await connect(port, "api.example.com:443", { "proxy-authorization": proxyAuthorization("x".repeat(48)) })).status, 407);
});

test("a CONNECT to an injected host asks the key first: a key that is not lent, or waits for a person, is refused before the connection opens, with the reason and a retry hint", async (t) => {
  const asked = [];
  const keeper = { ensure: async (b) => { asked.push(b.host); throw new Denied(503, "waits for the person", { retryAfter: 5 }); }, value: async () => assert.fail("no value is read for a CONNECT") };
  const { proxy, port } = await start({ keeper });
  t.after(() => proxy.close());
  const waiting = await connect(port, "api.example.com:443", auth);
  assert.equal(waiting.status, 503);
  assert.equal(waiting.headers["retry-after"], "5");
  assert.deepEqual(asked, ["api.example.com"]);
  const cut = await start({ keeper: { ensure: async () => { throw new Denied(403, "no longer lent", { cut: true }); } } });
  t.after(() => cut.proxy.close());
  assert.equal((await connect(cut.port, "api.example.com:443", auth)).status, 403);
  // The same host on another port is not the key's: a tunnel, which is refused here only because the name resolves to nothing public.
  const tunnel = await start({ keeper, resolve: async () => ["10.0.0.5"] });
  t.after(() => tunnel.proxy.close());
  assert.equal((await connect(tunnel.port, "api.example.com:8443", auth)).status, 403, "judged as any other host: a private address is refused");
});

test("a host that no key names is a tunnel to a public address and nothing else: a private or link-local answer is refused, and no key is asked about it", async (t) => {
  const keeper = { ensure: async () => assert.fail("not injected"), value: async () => assert.fail("not injected") };
  const { proxy, port } = await start({ keeper, resolve: async (host) => (host === "metadata.example.com" ? ["169.254.169.254"] : host === "rebind.example.com" ? ["93.184.216.34", "10.0.0.2"] : ["93.184.216.34"]) });
  t.after(() => proxy.close());
  const refused = await connect(port, "metadata.example.com:443", auth);
  assert.equal(refused.status, 403);
  assert.equal((await connect(port, "rebind.example.com:443", auth)).status, 403);
  const plain = await get(port, "http://metadata.example.com/latest", auth);
  assert.equal(plain.status, 403);
  assert.match(plain.body, /non-public/);
});

test("without any authority there is nothing to end TLS with: a bound host is refused rather than tunnelled with no key", async (t) => {
  const { proxy, port } = await start({ ca: null });
  t.after(() => proxy.close());
  assert.equal((await connect(port, "api.example.com:443", auth)).status, 502);
});

test("a host written with a trailing dot or capitals is the same keyed host, whose certificate is made for the one spelling: the connection is carried, and no spelling can end the process", async (t) => {
  const { proxy, port } = await start();
  t.after(() => proxy.close());
  for (const target of ["api.example.com.:443", "API.Example.COM:443", "Api.Example.Com.:443"]) assert.equal((await connect(port, target, auth)).status, 200, target);
});

test("a handler that throws ends its own connection and is logged: a request or a CONNECT the proxy cannot carry never becomes an unhandled rejection", async (t) => {
  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));
  const lines = [];
  // An authority that cannot make a certificate for the name, as a name outside its constraint would.
  const broken = { certPem: "x", hosts: ["api.example.com"], context: () => { throw new Error("no certificate for this name"); } };
  const proxy = createInjectingProxy({ token: TOKEN, bindings: [BINDING], keeper: { ensure: async () => {}, value: async () => "v" }, ca: broken, log: (line) => lines.push(line) });
  await new Promise((done) => proxy.server.listen(0, "127.0.0.1", done));
  t.after(() => proxy.close());
  const answer = await connect(proxy.server.address().port, "api.example.com:443", auth);
  assert.equal(answer.status, 502);
  assert.ok(lines.some((line) => /deny host=api\.example\.com port=443 reason=no certificate can be made/.test(line)));
  // A path the runtime refuses to send is a 502 for that request, and the proxy answers the next one.
  const odd = await get(proxy.server.address().port, "http://metadata.example.com/\u0001", auth).catch(() => ({ status: 0 }));
  assert.ok([0, 400, 403, 502].includes(odd.status));
  assert.equal((await get(proxy.server.address().port, "/ca.pem")).status, 200);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(rejections, []);
});
