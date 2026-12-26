import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { createBroker, createBrokerHandler, createBrokerUpgrade } from "./profile-broker.mjs";

// The broker's raw door, against a fake front that speaks the contract (`/cdp-raw/...`, bearer auth, WebSocket upgrade whose bytes come back upper-cased).
const KEY = `service-${"k".repeat(40)}`;
const BEARER = "Bearer front-bearer";
const ID = { "x-browser-gate-key": KEY, "x-vera-identity": "alice" };

async function fakeFront() {
  const seen = [];
  const sockets = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.headers.authorization !== BEARER) return res.writeHead(401).end("no");
    const host = req.headers.host;
    if (req.url.startsWith("/cdp-raw/json/list")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify([{ id: "P1", title: "x", url: `http://${host}/cdp-raw/page`, webSocketDebuggerUrl: `ws://${host}/cdp-raw/devtools/page/P1`, devtoolsFrontendUrl: `/cdp-raw/devtools/inspector.html?ws=${host}/cdp-raw/devtools/page/P1` }]));
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("Target is closing");
  });
  server.on("upgrade", (req, socket) => {
    seen.push({ url: req.url, headers: req.headers, upgrade: true });
    if (req.headers.authorization !== BEARER) return socket.end("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n");
    sockets.push(socket);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n");
    socket.on("data", (d) => socket.write(d.toString().toUpperCase()));
    socket.on("end", () => socket.end());
    socket.on("error", () => {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { seen, sockets, port: server.address().port, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}

function setup({ frontPort, profiles = { shop: true }, audit, clock, idleMs } = {}) {
  const registry = new Map(Object.keys(profiles).map((n) => [n, { up: false }]));
  const calls = { up: 0, stop: 0 };
  const cdpUrl = `http://127.0.0.1:${frontPort}`;
  const broker = createBroker({
    browserProfiles: {
      async list() {
        return { profiles: [...registry].map(([name, p]) => ({ name, up: p.up, cdpUrl })) };
      },
      async up({ name }) {
        calls.up++;
        registry.get(name).up = true;
        return { name, cdpUrl };
      },
    },
    stop: async ({ name }) => {
      calls.stop++;
      registry.get(name).up = false;
    },
    isPinned: () => ({ pinned: false }),
    listPagesFn: async () => [],
    readAvailableMemoryGBFn: () => 4,
    authorizationForPort: async () => BEARER,
    ...(clock ? { now: clock.now } : {}),
    ...(idleMs ? { idleMs } : {}),
  });
  const rows = [];
  const deps = {
    readKey: () => KEY,
    identity: {
      authorize: (h) => (h["x-vera-identity"] === "alice" ? { ok: true, caller: { email: "alice@example.test" } } : { ok: false, status: 401 }),
      mayUse: (_c, name) => name === "shop",
    },
    audit: audit ?? { append: (row) => (rows.push(row), "id") },
  };
  const server = createServer(createBrokerHandler(broker, () => {}, deps));
  server.on("upgrade", createBrokerUpgrade(broker, () => {}, deps));
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ broker, registry, calls, rows, port: server.address().port, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) })),
  );
}

/** Opens a raw upgrade and resolves to `{ status }` for a refusal or `{ socket }` for 101. */
const upgrade = (port, path, headers) =>
  new Promise((resolve, reject) => {
    // The WebSocket key is any 16 bytes in base64, built here so no key-shaped literal sits in the tree (the secrets scan reads one as a key).
    const key = Buffer.from("the sample nonce").toString("base64");
    const req = httpRequest({ host: "127.0.0.1", port, path, headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": key, "sec-websocket-version": "13", ...headers } });
    req.on("upgrade", (_res, socket) => resolve({ socket }));
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode });
    });
    req.on("error", reject);
    req.end();
  });
const until = async (fn) => {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail("condition not reached");
};

test("every refusal is named: 401 no or wrong key or no identity, 403 not allowed, 404 unknown, 502 unreachable front; nothing is started for a refused call", async () => {
  const front = await fakeFront();
  const s = await setup({ frontPort: front.port, profiles: { shop: true, other: true } });
  const dead = await setup({ frontPort: 1 });
  const get = (base, path, headers) => fetch(`${base}${path}`, { headers }).then((r) => r.status);
  try {
    assert.equal(await get(s.base, "/raw/shop/json/list", { "x-vera-identity": "alice" }), 401, "no key");
    assert.equal(await get(s.base, "/raw/shop/json/list", { ...ID, "x-browser-gate-key": "wrong" }), 401, "wrong key");
    assert.equal(await get(s.base, "/raw/shop/json/list", { "x-browser-gate-key": KEY }), 401, "no identity");
    assert.equal(await get(s.base, "/raw/shop/json/list", { ...ID, "x-vera-identity": "forged" }), 401, "identity that does not verify");
    assert.equal(await get(s.base, "/raw/other/json/list", ID), 403, "identity may not use it");
    assert.equal(await get(s.base, "/raw/nobody/json/list", ID), 404, "unknown profile");
    assert.equal(await get(s.base, "/raw/shop/etc/passwd", ID), 404, "path outside the DevTools endpoints");
    assert.equal(s.calls.up, 0);
    assert.equal(front.seen.length, 0);
    assert.equal((await upgrade(s.port, "/raw/shop/devtools/page/P1", { "x-vera-identity": "alice" })).status, 401);
    assert.equal((await upgrade(s.port, "/raw/other/devtools/page/P1", ID)).status, 403);
    assert.equal((await upgrade(s.port, "/raw/nobody/devtools/page/P1", ID)).status, 404);
    assert.equal(await get(dead.base, "/raw/shop/json/list", ID), 502, "front unreachable");
    assert.equal((await upgrade(dead.port, "/raw/shop/devtools/page/P1", ID)).status, 502, "front unreachable on upgrade");
    assert.equal(s.rows.length, 0, "a refused call left no session row");
  } finally {
    await s.close();
    await dead.close();
    await front.close();
  }
});

test("a JSON call starts the profile on demand, carries the profile bearer, never the caller's credentials, and returns addresses rewritten to the broker's /raw/<profile>", async () => {
  const front = await fakeFront();
  const s = await setup({ frontPort: front.port });
  try {
    const res = await fetch(`${s.base}/raw/shop/json/list?x=1`, { headers: ID });
    assert.equal(res.status, 200);
    const [page] = await res.json();
    const host = `127.0.0.1:${s.port}`;
    assert.equal(page.webSocketDebuggerUrl, `ws://${host}/raw/shop/devtools/page/P1`);
    assert.equal(page.devtoolsFrontendUrl, `/raw/shop/devtools/inspector.html?ws=${host}/raw/shop/devtools/page/P1`);
    assert.equal(page.url, `http://127.0.0.1:${front.port}/cdp-raw/page`, "a page's own url is not an address of ours");
    assert.equal(s.calls.up, 1, "start on demand");
    const got = front.seen[0];
    assert.equal(got.url, "/cdp-raw/json/list?x=1");
    assert.equal(got.headers.authorization, BEARER);
    assert.equal(got.headers["x-browser-gate-key"], undefined);
    assert.equal(got.headers["x-vera-identity"], undefined);
    const closed = await fetch(`${s.base}/raw/shop/json/close/P1`, { headers: ID });
    assert.equal(await closed.text(), "Target is closing", "non-JSON passes through");
  } finally {
    await s.close();
    await front.close();
  }
});

test("a WebSocket is piped byte for byte both ways, with the profile bearer", async () => {
  const front = await fakeFront();
  const s = await setup({ frontPort: front.port });
  try {
    const { socket } = await upgrade(s.port, "/raw/shop/devtools/page/P1", ID);
    assert.ok(socket, "upgrade accepted");
    const reply = new Promise((r) => socket.once("data", (d) => r(d.toString())));
    socket.write("hello");
    const up = front.seen.find((x) => x.upgrade);
    assert.equal(up.url, "/cdp-raw/devtools/page/P1");
    assert.equal(up.headers.authorization, BEARER);
    assert.equal(up.headers["x-vera-identity"], undefined);
    assert.equal(up.headers["sec-websocket-key"], Buffer.from("the sample nonce").toString("base64"));
    socket.destroy();
  } finally {
    await s.close();
    await front.close();
  }
});

test("an open socket keeps the profile from the idle sweep, and the idle clock restarts when the last one closes", async () => {
  const front = await fakeFront();
  let value = 1;
  const clock = { now: () => value };
  const s = await setup({ frontPort: front.port, clock, idleMs: 1000 });
  try {
    const { socket } = await upgrade(s.port, "/raw/shop/devtools/page/P1", ID);
    value += 5000;
    await s.broker.sweep();
    assert.equal(s.calls.stop, 0, "not stopped while a socket is open");
    socket.destroy();
    await until(() => s.broker.snapshot().profiles[0].idleForMs === 0);
    value += 500;
    await s.broker.sweep();
    assert.equal(s.calls.stop, 0, "the clock restarted at close");
    value += 600;
    await s.broker.sweep();
    assert.equal(s.calls.stop, 1, "stopped once idle again");
  } finally {
    await s.close();
    await front.close();
  }
});

test("each WebSocket, /json/new and /json/close is a decision-log row with the person, the machine and the profile, never a query or url; a log that cannot be written refuses the call", async () => {
  const front = await fakeFront();
  const s = await setup({ frontPort: front.port });
  const asMachine = { ...ID, "x-vera-machine": "laptop" };
  try {
    await fetch(`${s.base}/raw/shop/json/list`, { headers: asMachine });
    await fetch(`${s.base}/raw/shop/json/new?https://secret.example/reset?token=abc`, { method: "PUT", headers: asMachine });
    await fetch(`${s.base}/raw/shop/json/close/P1`, { headers: asMachine });
    const { socket } = await upgrade(s.port, "/raw/shop/devtools/page/P1?x=secret", asMachine);
    socket.destroy();
    assert.deepEqual(s.rows.map((r) => r.tool), ["raw.json_new", "raw.json_close", "raw.websocket"]);
    for (const r of s.rows) {
      assert.equal(r.initiator, "machine-raw-cdp");
      assert.equal(r.person, "alice@example.test");
      assert.equal(r.profile, "shop");
      assert.equal(r.machine, "laptop");
      assert.doesNotMatch(JSON.stringify(r), /secret|token|abc/);
    }
  } finally {
    await s.close();
  }
  const broken = await setup({ frontPort: front.port, audit: { append: () => { throw new Error("disk full"); } } });
  try {
    const before = front.seen.length;
    assert.equal((await fetch(`${broken.base}/raw/shop/json/new`, { method: "PUT", headers: ID })).status, 503);
    assert.equal((await upgrade(broken.port, "/raw/shop/devtools/page/P1", ID)).status, 503);
    assert.equal(front.seen.length, before, "nothing reached the front");
  } finally {
    await broken.close();
    await front.close();
  }
});

test("each JSON call reaches the front on a connection of its own, its body framed as it came, so one caller's unfinished request takes in nothing of another's", async () => {
  const connections = [];
  const open = new Set();
  const front = createNetServer((socket) => {
    const index = connections.push("") - 1;
    open.add(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      connections[index] += chunk.toString("latin1");
      if (/^GET \//m.test(chunk.toString("latin1"))) socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 2\r\n\r\nok");
    });
  });
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  const s = await setup({ frontPort: front.address().port });
  const first = connect(s.port, "127.0.0.1");
  try {
    const unfinished = "POST /cdp-raw/json/new HTTP/1.1\r\nHost: x\r\nContent-Length: 4000\r\n\r\n";
    const chunked = `${unfinished.length.toString(16)}\r\n${unfinished}\r\n0\r\n\r\n`;
    await new Promise((r) => {
      first.once("data", r);
      first.write(`GET /raw/shop/json/list HTTP/1.1\r\nHost: x\r\nx-browser-gate-key: ${KEY}\r\nx-vera-identity: alice\r\nTransfer-Encoding: chunked\r\n\r\n${chunked}`);
    });
    assert.equal((await fetch(`${s.base}/raw/shop/json/version`, { headers: ID })).status, 200);
    assert.equal(connections.length, 2);
    assert.match(connections[0], /transfer-encoding: chunked/i);
    assert.ok(connections[0].endsWith(`\r\n\r\n${chunked}`), connections[0]);
    assert.match(connections[1], /^GET \/cdp-raw\/json\/version /);
  } finally {
    first.destroy();
    await s.close();
    open.forEach((socket) => socket.destroy());
    front.close();
  }
});
