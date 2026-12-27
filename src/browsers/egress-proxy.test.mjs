import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { BlockList, createServer as createNetServer, connect } from "node:net";
import { createEgressProxy, createForwarder, isAllowed, isPublicAddress, ownNetworks, parseAllowlist, publicOutsideOf } from "../../deploy/browser-container/egress-proxy.mjs";

let origin, originPort, proxy, proxyPort, logs;

before(async () => {
  origin = createServer((req, res) => res.end(`origin saw host=${req.headers.host} path=${req.url}`));
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  originPort = origin.address().port;
});
after(() => origin.close());

/** A proxy whose resolver sends every listed name to the local origin and treats loopback as public. */
async function startProxy(entries, over = {}) {
  logs = [];
  const p = createEgressProxy({ rules: parseAllowlist(entries), resolve: async () => ["127.0.0.1"], isPublic: () => true, log: (l) => logs.push(l), ...over });
  await new Promise((r) => p.server.listen(0, "127.0.0.1", r));
  proxy = p.server;
  proxyPort = p.server.address().port;
  return p;
}
const stopProxy = () => new Promise((r) => proxy.close(r));

/** Raw socket CONNECT, the way a process that ignores proxy variables would try: returns the status line and, when tunnelled, the origin's answer. */
function rawConnect(target, { send = "" } = {}) {
  return new Promise((resolve, reject) => {
    const s = connect(proxyPort, "127.0.0.1");
    let buf = "";
    s.on("connect", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.on("data", (d) => {
      buf += d;
      if (buf.includes("\r\n\r\n") && send && buf.startsWith("HTTP/1.1 200") && !s.sent) {
        s.sent = true;
        s.write(send);
      }
    });
    s.on("close", () => resolve(buf));
    // Cut with bytes of ours unread, a connection is reset: as empty as one that was closed.
    s.on("error", (err) => (err.code === "ECONNRESET" ? resolve(buf) : reject(err)));
    setTimeout(() => s.end(), 400);
  });
}

test("parseAllowlist reads host, *.suffix and :port, and refuses an address literal or a bare wildcard", () => {
  assert.deepEqual(parseAllowlist(["Example.com", "*.example.org", "api.example.net:8443"]), [
    { wildcard: false, host: "example.com", port: null },
    { wildcard: true, host: "example.org", port: null },
    { wildcard: false, host: "api.example.net", port: 8443 },
  ]);
  for (const bad of ["*", "*.com", "1.2.3.4", "localhost", "a b.com", "http://x.com", "x.com:99999x"]) assert.throws(() => parseAllowlist([bad]), /not a hostname/, bad);
});

test("isAllowed: exact host, wildcard subdomains but not the apex, and the port rule", () => {
  const rules = parseAllowlist(["example.com", "*.corp.example", "api.example.net:8443"]);
  assert.equal(isAllowed(rules, "example.com", 443), true);
  assert.equal(isAllowed(rules, "EXAMPLE.com.", 80), true, "case and a trailing dot do not change the host");
  assert.equal(isAllowed(rules, "example.com", 22), false, "a bare host allows 80 and 443 only");
  assert.equal(isAllowed(rules, "evilexample.com", 443), false);
  assert.equal(isAllowed(rules, "example.com.evil.io", 443), false);
  assert.equal(isAllowed(rules, "a.b.corp.example", 443), true);
  assert.equal(isAllowed(rules, "corp.example", 443), false, "a wildcard does not match its apex");
  assert.equal(isAllowed(rules, "api.example.net", 8443), true);
  assert.equal(isAllowed(rules, "api.example.net", 443), false, "a host with a port allows exactly that port");
});

test("isPublicAddress refuses loopback, private, link-local, metadata, CGNAT, multicast, v4-mapped and NAT64/6to4/IPv4-compatible embeddings, documentation, and accepts public ones", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fc00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::1", "2002:7f00:1::", "::7f00:1", "::", "2001:db8::1", "not-an-ip"]) {
    assert.equal(isPublicAddress(a), false, a);
  }
  for (const a of ["93.184.216.34", "1.1.1.1", "172.32.0.1", "2606:2800:220:1:248:1893:25c8:1946", "2001:4860:4860::8888", "::ffff:93.184.216.34"]) assert.equal(isPublicAddress(a), true, a);
});

test("CONNECT to a listed host:port is tunnelled to the address the proxy resolved itself, and the origin's bytes come back", async () => {
  await startProxy([`site.example:${originPort}`]);
  const out = await rawConnect(`site.example:${originPort}`, { send: "GET /x HTTP/1.1\r\nHost: site.example\r\nConnection: close\r\n\r\n" });
  assert.match(out, /^HTTP\/1.1 200 Connection Established/);
  assert.match(out, /origin saw host=site.example path=\/x/);
  await stopProxy();
});

test("CONNECT to an unlisted host, an unlisted port, or an address literal is a 403 that names the reason and is logged", async () => {
  await startProxy(["site.example"]);
  for (const [target, reason] of [
    ["other.example:443", /host not on this voice's allowlist/],
    ["site.example:22", /host not on this voice's allowlist/],
    ["93.184.216.34:443", /address literal is never on the allowlist/],
    ["127.0.0.1:" + originPort, /address literal/],
  ]) {
    const out = await rawConnect(target);
    assert.match(out, /^HTTP\/1.1 403/, target);
    assert.match(out, reason, target);
  }
  assert.ok(logs.some((l) => l.includes("deny host=other.example port=443")));
  await stopProxy();
});

test("a listed name that resolves to a private or loopback address is refused, however it got there", async () => {
  await startProxy(["site.example"], { isPublic: isPublicAddress, resolve: async () => ["127.0.0.1"] });
  assert.match(await rawConnect("site.example:443"), /403[\s\S]*non-public address/);
  await stopProxy();
  await startProxy(["site.example"], { isPublic: isPublicAddress, resolve: async () => ["93.184.216.34", "10.0.0.5"] });
  assert.match(await rawConnect("site.example:443"), /403[\s\S]*non-public address/, "one private answer among public ones is a rebinding shape, refused");
  await stopProxy();
});

test("a listed name that does not resolve is a 403, not a hang", async () => {
  await startProxy(["site.example"], { resolve: async () => { throw new Error("ENOTFOUND"); } });
  assert.match(await rawConnect("site.example:443"), /403[\s\S]*does not resolve/);
  await stopProxy();
});

test("plain http through the proxy: listed host is forwarded with the right Host header, unlisted is 403", async () => {
  await startProxy([`site.example:${originPort}`]);
  const get = (host) => new Promise((resolve, reject) => {
    const r = httpRequest({ host: "127.0.0.1", port: proxyPort, method: "GET", path: `http://${host}:${originPort}/hello?a=1`, headers: { host: `${host}:${originPort}` } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    r.on("error", reject);
    r.end();
  });
  const ok = await get("site.example");
  assert.equal(ok.status, 200);
  assert.match(ok.body, /path=\/hello\?a=1/);
  const no = await get("other.example");
  assert.equal(no.status, 403);
  await stopProxy();
});

test("plain http forwards the allowlisted host as Host, never the one the client wrote", async () => {
  await startProxy([`site.example:${originPort}`]);
  const body = await new Promise((resolve, reject) => {
    const r = httpRequest({ host: "127.0.0.1", port: proxyPort, method: "GET", path: `http://site.example:${originPort}/p`, headers: { host: "evil.test" } }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve(b));
    });
    r.on("error", reject);
    r.end();
  });
  assert.equal(body, `origin saw host=site.example:${originPort} path=/p`);
  await stopProxy();
});

test("a request addressed to the proxy as a web server is a 400, and https is only through CONNECT", async () => {
  await startProxy(["site.example"]);
  const status = (path) => new Promise((resolve, reject) => {
    httpRequest({ host: "127.0.0.1", port: proxyPort, path }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject).end();
  });
  assert.equal(await status("/"), 400);
  assert.equal(await status("https://site.example/"), 400);
  await stopProxy();
});

test("the forwarder pipes bytes both ways to the upstream and closes the client when the upstream is gone", async () => {
  const echo = createNetServer((s) => s.on("data", (d) => s.write(`echo:${d}`)));
  await new Promise((r) => echo.listen(0, "127.0.0.1", r));
  const fwd = createForwarder({ host: "127.0.0.1", port: echo.address().port });
  await new Promise((r) => fwd.listen(0, "127.0.0.1", r));
  const got = await new Promise((resolve) => {
    const c = connect(fwd.address().port, "127.0.0.1", () => c.write("ping"));
    c.on("data", (d) => { resolve(String(d)); c.end(); });
  });
  assert.equal(got, "echo:ping");

  await new Promise((r) => echo.close(r));
  const closed = await new Promise((resolve) => {
    const c = connect(fwd.address().port, "127.0.0.1");
    c.on("close", () => resolve(true));
    c.on("error", () => {});
  });
  assert.equal(closed, true);
  fwd.close();
});

// ---- `egress: public`: any host, judged by the address it resolves to ---------------------------------------------------------------------------

/** A public-mode proxy whose names resolve through `answers` (name -> addresses). `loopbackIsPublic` lets a tunnelled request reach the local origin. */
async function startPublic(answers, { loopbackIsPublic = false, ...over } = {}) {
  const calls = [];
  const resolve = over.resolve ?? (async (host) => { calls.push(host); return answers[host] ?? [host]; });
  const p = await startProxy([], { mode: "public", resolve, isPublic: loopbackIsPublic ? (a) => a === "127.0.0.1" : publicOutsideOf(new BlockList()), ...over });
  return { ...p, calls };
}

test("the address rules of a public-egress sidecar: public ranges pass; private, loopback, link-local, CGNAT, multicast and the container's own networks are refused", () => {
  const own = ownNetworks({
    lo: [{ address: "127.0.0.1", cidr: "127.0.0.1/8", family: "IPv4" }],
    eth0: [{ address: "198.51.100.7", cidr: "198.51.100.7/24", family: "IPv4" }, { address: "2606:4700::7", cidr: "2606:4700::7/64", family: "IPv6" }],
    down: [],
  });
  const isPublic = publicOutsideOf(own);
  for (const a of ["93.184.216.34", "1.1.1.1", "2001:4860:4860::8888"]) assert.equal(isPublic(a), true, a);
  for (const a of ["172.17.0.1", "10.0.0.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "100.127.255.254", "224.0.0.251", "::1", "fe80::1", "fc00::1"]) assert.equal(isPublic(a), false, a);
  assert.equal(isPublic("100.128.0.1"), true, "100.64.0.0/10 ends at 100.127.255.255");
  // An install that gave its docker networks a public-looking range still cannot be reached through the proxy.
  for (const a of ["198.51.100.1", "198.51.100.254", "::ffff:198.51.100.9", "2606:4700::99"]) assert.equal(isPublic(a), false, `own network: ${a}`);
  assert.equal(isPublic("198.51.101.1"), true, "the next /24 is not ours");
});

test("public mode: a name is resolved once, judged on what it resolved to, and tunnelled to that very address, with no list asked", async () => {
  const { calls } = await startPublic({ "anything.example": ["127.0.0.1"] }, { loopbackIsPublic: true });
  const out = await rawConnect(`anything.example:${originPort}`, { send: "GET /x HTTP/1.1\r\nHost: anything.example\r\nConnection: close\r\n\r\n" });
  assert.match(out, /^HTTP\/1.1 200 Connection Established/);
  assert.match(out, /origin saw host=anything.example path=\/x/);
  assert.deepEqual(calls, ["anything.example"], "one resolution per connection");
  await stopProxy();
});

test("public mode refuses a name that resolves to a non-public address, whichever way it is spelled, and an address literal in a non-public range", async () => {
  await startPublic({
    "internal.example": ["10.1.2.3"],
    "meta.example": ["169.254.169.254"],
    "cgnat.example": ["100.64.0.1"],
    "loop.example": ["127.0.0.1"],
    "mixed.example": ["93.184.216.34", "172.17.0.1"],
    "v6.example": ["fe80::1"],
    "mapped.example": ["::ffff:10.0.0.1"],
    "2130706433": ["127.0.0.1"], // what a resolver makes of the decimal spelling of 127.0.0.1
  });
  for (const target of ["internal.example:443", "meta.example:80", "cgnat.example:443", "loop.example:8080", "mixed.example:443", "v6.example:443", "mapped.example:443", "2130706433:80", "172.17.0.1:80", "100.64.0.1:80", "10.0.0.1:443", "[::1]:443", "[fe80::1]:443"]) {
    const out = await rawConnect(target);
    assert.match(out, /^HTTP\/1.1 403/, target);
    assert.match(out, /non-public address/, target);
  }
  assert.ok(logs.some((l) => l.includes("deny host=172.17.0.1 port=80")));
  await stopProxy();
});

test("public mode judges every connection: a name that turns private after the first is refused on the second (no DNS rebinding)", async () => {
  let n = 0;
  await startPublic({}, { loopbackIsPublic: true, resolve: async () => (++n === 1 ? ["127.0.0.1"] : ["10.9.9.9"]) });
  assert.match(await rawConnect(`rebind.example:${originPort}`), /^HTTP\/1.1 200/);
  assert.match(await rawConnect(`rebind.example:${originPort}`), /^HTTP\/1.1 403[\s\S]*non-public/);
  assert.equal(n, 2);
  await stopProxy();
});

test("public mode over plain http: a public host is forwarded, a private address is a 403", async () => {
  await startPublic({ "open.example": ["127.0.0.1"] }, { loopbackIsPublic: true });
  const get = (url) => new Promise((resolve, reject) => {
    const r = httpRequest({ host: "127.0.0.1", port: proxyPort, method: "GET", path: url }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    r.on("error", reject);
    r.end();
  });
  const ok = await get(`http://open.example:${originPort}/hello`);
  assert.equal(ok.status, 200);
  assert.equal(ok.body, `origin saw host=open.example:${originPort} path=/hello`);
  assert.equal((await get("http://10.0.0.5/")).status, 403);
  await stopProxy();
});

test("public mode with the real resolver: a literal public address is let through to the check, localhost and the docker host's address are not", async () => {
  const p = createEgressProxy({ mode: "public", isPublic: publicOutsideOf(ownNetworks({})) });
  assert.deepEqual(await p.admit("93.184.216.34", 443), { ok: true, address: "93.184.216.34" });
  for (const host of ["localhost", "172.17.0.1", "100.64.0.1", "[::1]", "0.0.0.0"]) assert.equal((await p.admit(host, 80)).ok, false, host);
  assert.equal((await p.admit("93.184.216.34", 0)).ok, false, "port 0 is not a port");
});

test("the default is still the allowlist: no mode and no list reaches nothing, and an unknown mode is refused outright", async () => {
  await startProxy([]);
  assert.match(await rawConnect("example.com:443"), /^HTTP\/1.1 403[\s\S]*allowlist/);
  await stopProxy();
  assert.throws(() => createEgressProxy({ mode: "everything" }), /neither allowlist nor public/);
});

test("the proxy answers only the browser it serves: a peer that is not that browser is cut before a byte is read, even for a host on the allowlist", async () => {
  const asked = [];
  // Every test peer is on loopback: the browser's address is the one `allowPeer` is told to accept.
  await startProxy([`allowed.example:${originPort}`], { allowPeer: async (remote) => (asked.push(remote), remote === "10.9.9.9") });
  try {
    const refused = await rawConnect(`allowed.example:${originPort}`);
    assert.equal(refused, "", "no status line: the connection was cut");
    assert.ok(asked.length >= 1 && asked.every((r) => r.replace(/^::ffff:/, "") === "127.0.0.1"));
  } finally {
    await stopProxy();
  }
  // Who the peer is takes a lookup, and the peer does not wait for it: its request is there before the answer.
  let asks = 0;
  const slowly = (answer) => ({ allowPeer: () => new Promise((resolve) => setTimeout(resolve, 100, answer)), resolve: async () => (asks++, ["127.0.0.1"]) });
  await startProxy([`allowed.example:${originPort}`], slowly(false));
  try {
    assert.equal(await rawConnect(`allowed.example:${originPort}`), "");
    assert.equal(asks, 0, "nothing was done for it");
  } finally {
    await stopProxy();
  }
  await startProxy([`allowed.example:${originPort}`], slowly(true));
  try {
    assert.match(await rawConnect(`allowed.example:${originPort}`), /^HTTP\/1\.1 200/, "the browser's request, sent while it was being asked about, is served");
  } finally {
    await stopProxy();
  }
  await startProxy([`allowed.example:${originPort}`], { allowPeer: async (remote) => remote.replace(/^::ffff:/, "") === "127.0.0.1" });
  try {
    assert.match(await rawConnect(`allowed.example:${originPort}`), /^HTTP\/1\.1 200/, "the browser's own address is served as before");
  } finally {
    await stopProxy();
  }
});
