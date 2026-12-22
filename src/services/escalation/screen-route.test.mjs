// The handoff's screen inside the head. The upgrade is refused before it happens unless the head's key, a signed
// identity that owns the handoff and an open handoff on that profile all hold; a closed handoff cuts the socket; nothing of
// the request that names the caller (key, identity, cookie) reaches the websockify.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { connect, createServer as createTcp } from "node:net";
import { createScreenRoute, CLOSE_ENDED } from "./screen-route.mjs";

// The handshake nonce from RFC 6455's own example, encoded here so no key-shaped literal is committed.
const WS_NONCE = Buffer.from("the sample nonce").toString("base64");

const KEY = "head-key";
const ALICE = { userId: "u-alice", email: "alice@example.com", isOwner: true };
const BOB = { userId: "u-bob", email: "bob@example.com", isOwner: false };
const MULTI = {
  tenant: {
    access: { owner: "alice@example.com" },
    servers: [
      { name: "browser-personal", owner: "alice@example.com" },
      { name: "browser-studio", owner: "bob@example.com" },
    ],
  },
};

/** A websockify stand-in: records the handshake it was sent, answers 101 and echoes what follows. */
async function fakeWebsockify(t) {
  const seen = { heads: [], connections: 0, sockets: new Set() };
  const server = createTcp((socket) => {
    seen.connections += 1;
    seen.sockets.add(socket);
    socket.on("close", () => seen.sockets.delete(socket));
    socket.on("error", () => {});
    let head = "";
    let upgraded = false;
    socket.on("data", (chunk) => {
      if (upgraded) return socket.write(chunk);
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      seen.heads.push(head);
      upgraded = true;
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc\r\nSec-WebSocket-Protocol: binary\r\n\r\n");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    for (const s of seen.sockets) s.destroy();
    server.close();
  });
  return { port: server.address().port, seen };
}

/** The escalation service's own part, around `createScreenRoute`: a plain http server with the upgrade wired. */
async function build(t, { ctx = MULTI, records = {}, key = KEY, authorize, openFlag = { open: true }, ...overrides } = {}) {
  const calls = { ended: [], answered: [], dialed: [] };
  const route = createScreenRoute({
    tenant: () => ctx.tenant,
    keyRefusal: (headers) => (headers["x-browser-gate-key"] === key ? null : { status: 403, code: "forbidden", reason: "missing or wrong key" }),
    authorize:
      authorize ??
      ((headers, capability) => {
        const who = { alice: ALICE, bob: BOB }[headers["x-test-user"]];
        if (!who) return { ok: false, status: 401 };
        if (headers["x-test-grants"] === "none" && capability === "browser.use") return { ok: false, status: 403 };
        return { ok: true, caller: who };
      }),
    openHandoffOn: (profile) => (openFlag.open ? records[profile] ?? null : null),
    isHandoffOpen: (id) => openFlag.open && Object.values(records).some((r) => r.id === id),
    endHandoff: async (a) => (calls.ended.push(a), { closed: true }),
    answerGate: async (record) => (calls.answered.push(record.gateId), "resolved"),
    dial: (port, host) => (calls.dialed.push([port, host]), connect(port, host)),
    sweepMs: 20,
    settleMs: 300,
    ...overrides,
  });
  const server = createServer((req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head) => route.upgrade(req, socket, head));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    route.close();
    server.closeAllConnections?.();
    server.close();
  });
  return { port: server.address().port, route, calls, openFlag };
}

const record = (screenPort, extra = {}) => ({ id: "11111111-1111-4111-8111-111111111111", profile: "personal", requestedBy: "person", userId: "u-alice", gateId: "gate-1", runId: null, deadline: new Date(Date.now() + 60_000).toISOString(), screen: { port: screenPort }, ...extra });

/** Opens a WebSocket handshake by hand and resolves with what the service answered first. */
function handshake(port, { path = "/head/screen/personal", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let raw = Buffer.alloc(0);
    const finish = () => resolve({ socket, raw: () => raw, status: Number(/^HTTP\/1\.1 (\d{3})/.exec(raw.toString("latin1"))?.[1]) });
    socket.on("connect", () => {
      const lines = [`GET ${path} HTTP/1.1`, `host: 127.0.0.1:${port}`, "connection: Upgrade", "upgrade: websocket", "sec-websocket-version: 13", `sec-websocket-key: ${WS_NONCE}`, "sec-websocket-protocol: binary"];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    socket.on("data", (d) => {
      raw = Buffer.concat([raw, d]);
      if (raw.includes("\r\n\r\n") && !socket.finished) {
        socket.finished = true;
        finish();
      }
    });
    socket.on("error", () => {});
    socket.once("close", () => {
      if (!socket.finished) {
        socket.finished = true;
        finish();
      }
    });
    setTimeout(() => reject(new Error("no answer")), 3000).unref();
  });
}

const good = { "x-browser-gate-key": KEY, "x-test-user": "alice" };
const waitFor = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
};

test("a request with no key, a wrong key, or a browser's headers is refused before anything is dialed", async (t) => {
  const ws = await fakeWebsockify(t);
  const { port, calls } = await build(t, { records: { personal: record(ws.port) } });
  for (const headers of [{ "x-test-user": "alice" }, { ...good, "x-browser-gate-key": "other" }, { ...good, origin: "https://evil.example" }, { ...good, "sec-fetch-site": "cross-site" }]) {
    const answer = await handshake(port, { headers });
    assert.equal(answer.status, 403, JSON.stringify(headers));
  }
  assert.deepEqual(calls.dialed, [], "the websockify was never dialed");
  assert.equal(ws.seen.connections, 0);
});

test("no signed identity is a 401, no browser.use capability a 403, an unreadable identity a 503", async (t) => {
  const ws = await fakeWebsockify(t);
  const { port } = await build(t, { records: { personal: record(ws.port) } });
  assert.equal((await handshake(port, { headers: { "x-browser-gate-key": KEY } })).status, 401);
  assert.equal((await handshake(port, { headers: { ...good, "x-test-grants": "none" } })).status, 403);
  const broken = await build(t, { records: { personal: record(ws.port) }, authorize: () => { throw new Error("no key file"); } });
  assert.equal((await handshake(broken.port, { headers: good })).status, 503);
  assert.equal(ws.seen.connections, 0);
});

test("no open handoff, another profile's, and a malformed profile are all 404 and dial nothing", async (t) => {
  const ws = await fakeWebsockify(t);
  const { port, openFlag, calls } = await build(t, { records: { personal: record(ws.port) } });
  assert.equal((await handshake(port, { path: "/head/screen/seaview", headers: good })).status, 404);
  assert.equal((await handshake(port, { path: "/head/screen/Per%20sonal", headers: good })).status, 404);
  assert.equal((await handshake(port, { path: "/head/screen/../x", headers: good })).status, 404);
  openFlag.open = false;
  assert.equal((await handshake(port, { headers: good })).status, 404, "a closed handoff serves nothing");
  assert.deepEqual(calls.dialed, []);
});

test("another person's handoff, and a profile that is another person's, are not found", async (t) => {
  const ws = await fakeWebsockify(t);
  const records = { personal: record(ws.port, { userId: "u-alice" }), studio: record(ws.port, { profile: "studio", userId: "u-bob", id: "22222222-2222-4222-8222-222222222222" }) };
  const { port, calls } = await build(t, { records });
  assert.equal((await handshake(port, { path: "/head/screen/personal", headers: { ...good, "x-test-user": "bob" } })).status, 404, "Bob asks for Alice's handoff");
  assert.equal((await handshake(port, { path: "/head/screen/studio", headers: good })).status, 404, "Alice asks for Bob's");
  // The record is Alice's but the profile's mount is Bob's: the profile has to be the caller's too.
  const crossed = await build(t, { records: { studio: record(ws.port, { profile: "studio", userId: "u-alice" }) } });
  assert.equal((await handshake(crossed.port, { path: "/head/screen/studio", headers: good })).status, 404);
  assert.equal((await handshake(crossed.port, { path: "/head/screen/nomount", headers: good })).status, 404);
  assert.deepEqual(calls.dialed, []);
  const own = await handshake(port, { path: "/head/screen/personal", headers: good });
  assert.equal(own.status, 101, "and the owner of both is let in");
  own.socket.destroy();
});

test("an open handoff of the caller is passed through to loopback, and nothing that names the caller reaches the websockify", async (t) => {
  const ws = await fakeWebsockify(t);
  const { port, calls } = await build(t, { records: { personal: record(ws.port) } });
  const answer = await handshake(port, { headers: { ...good, cookie: "refreshToken=secret", authorization: "Bearer secret", "x-vera-identity": "v1.signed.value", "sec-websocket-extensions": "permessage-deflate" } });
  assert.equal(answer.status, 101);
  assert.match(answer.raw().toString(), /sec-websocket-protocol: binary/i, "the websockify's own answer is relayed");
  assert.deepEqual(calls.dialed, [[ws.port, "127.0.0.1"]], "only loopback, only the port the record names");
  await waitFor(() => ws.seen.heads.length === 1);
  const sent = ws.seen.heads[0];
  assert.match(sent, /^GET \/websockify HTTP\/1\.1/);
  assert.ok(sent.toLowerCase().includes(`sec-websocket-key: ${WS_NONCE.toLowerCase()}`), "the client's handshake nonce reaches the websockify");
  for (const leaked of ["head-key", "secret", "x-vera-identity", "v1.signed", "cookie", "authorization", "permessage-deflate", "x-test-user"]) assert.equal(sent.toLowerCase().includes(leaked), false, `${leaked} reached the websockify`);
  // Bytes round trip through the pipe.
  const echoed = new Promise((r) => answer.socket.once("data", r));
  answer.socket.write("RFB 003.008\n");
  assert.equal((await echoed).toString(), "RFB 003.008\n");
  answer.socket.destroy();
  assert.equal(await waitFor(() => ws.seen.sockets.size === 0), true, "the client leaving closes the websockify's connection");
});

test("what the profile's own screen asks of its client (a container browser's bearer) is sent to it, and the caller's own authorization still is not", async (t) => {
  const ws = await fakeWebsockify(t);
  const profileBearer = `Bearer ${"p".repeat(40)}`;
  const asked = [];
  const { port } = await build(t, { records: { personal: record(ws.port) }, screenHeaders: async (profile) => (asked.push(profile), { authorization: profileBearer }) });
  const answer = await handshake(port, { headers: { ...good, authorization: "Bearer from-the-caller" } });
  assert.equal(answer.status, 101);
  await waitFor(() => ws.seen.heads.length === 1);
  const sent = ws.seen.heads[0].toLowerCase();
  assert.ok(sent.includes(`authorization: ${profileBearer}`.toLowerCase()), "the profile's bearer reaches its screen");
  assert.equal(sent.includes("from-the-caller"), false);
  assert.deepEqual(asked, ["personal"]);
  answer.socket.destroy();
});

test("a handoff that closes cuts the socket within the sweep, with the 'ended' close code", async (t) => {
  const ws = await fakeWebsockify(t);
  const { port, openFlag, route } = await build(t, { records: { personal: record(ws.port) } });
  const answer = await handshake(port, { headers: good });
  assert.equal(answer.status, 101);
  assert.equal(route.sockets(record(0).id), 1);
  const frames = [];
  answer.socket.on("data", (d) => frames.push(d));
  const closed = new Promise((r) => answer.socket.once("close", r));
  openFlag.open = false;
  await closed;
  const frame = Buffer.concat(frames);
  assert.equal(frame[0], 0x88, "a close frame");
  assert.equal(frame.readUInt16BE(2), CLOSE_ENDED);
  assert.equal(frame.subarray(4).toString(), "ended");
  assert.equal(await waitFor(() => ws.seen.sockets.size === 0), true, "and the websockify's connection with it");
});

test("the websockify going away is told as 'ended' when the record says the handoff closed, and as a plain drop when it did not", async (t) => {
  const ws = await fakeWebsockify(t);
  const { port, openFlag } = await build(t, { records: { personal: record(ws.port) }, sweepMs: 60_000 });
  // handoff-end stops the websockify first and marks the record a moment later.
  const ended = await handshake(port, { headers: good });
  const got = [];
  ended.socket.on("data", (d) => got.push(d));
  for (const s of ws.seen.sockets) s.destroy();
  setTimeout(() => (openFlag.open = false), 80);
  await new Promise((r) => ended.socket.once("close", r));
  assert.equal(Buffer.concat(got).readUInt16BE(2), CLOSE_ENDED);

  openFlag.open = true;
  const dropped = await handshake(port, { headers: good });
  const bytes = [];
  dropped.socket.on("data", (d) => bytes.push(d));
  for (const s of ws.seen.sockets) s.destroy();
  await new Promise((r) => dropped.socket.once("close", r));
  assert.equal(Buffer.concat(bytes).length, 0, "no 'ended' frame for a connection that merely dropped: the head may retry");
});

test("one person holds at most three sockets on a screen", async (t) => {
  const ws = await fakeWebsockify(t);
  const { port } = await build(t, { records: { personal: record(ws.port) } });
  const open = [];
  for (let i = 0; i < 3; i += 1) open.push(await handshake(port, { headers: good }));
  assert.deepEqual(open.map((o) => o.status), [101, 101, 101]);
  assert.equal((await handshake(port, { headers: good })).status, 429);
  for (const o of open) o.socket.destroy();
});

test("status says whether the caller's own handoff is open, and who holds it, and nothing about anybody else's", async (t) => {
  const { route } = await build(t, { records: { personal: record(1234, { requestedBy: "vera" }), studio: record(1234, { profile: "studio", userId: "u-bob", requestedBy: "worker:ENG-9", id: "22222222-2222-4222-8222-222222222222" }) } });
  const own = await route.status({ profile: "personal" }, ALICE);
  assert.equal(own.status, 200);
  assert.deepEqual([own.body.open, own.body.heldBy], [true, "vera"]);
  assert.ok(own.body.deadline);
  assert.deepEqual((await route.status({ profile: "studio" }, BOB)).body.heldBy, "worker");
  assert.deepEqual((await route.status({ profile: "personal" }, BOB)).body, { ok: true, open: false, heldBy: null, deadline: null }, "another person's is not open for you");
  assert.equal((await route.status({ profile: "seaview" }, ALICE)).body.open, false);
  assert.equal((await route.status({ profile: "../x" }, ALICE)).status, 400);
  assert.equal((await route.status({}, ALICE)).status, 400);
});

test("a handoff a connected machine's agent asked for is held by a machine, and done answers its gate", async (t) => {
  const { route, calls } = await build(t, { records: { personal: record(1234, { requestedBy: "machine:ada-laptop" }) } });
  assert.equal((await route.status({ profile: "personal" }, ALICE)).body.heldBy, "machine");
  assert.deepEqual((await route.done({ profile: "personal" }, ALICE)).body, { ok: true, closed: true });
  assert.deepEqual(calls.ended, [], "it is answered as its gate says, not closed on the spot");
  assert.equal(calls.answered.length, 1);
});

test("done closes a handoff the person started at once, and answers the gate of one anybody else asked for", async (t) => {
  const own = await build(t, { records: { personal: record(1234, { requestedBy: "person" }) } });
  assert.deepEqual((await own.route.done({ profile: "personal" }, ALICE)).body, { ok: true, closed: true });
  assert.deepEqual(own.calls.ended, [{ profile: "personal", requester: "person", caller: ALICE }]);
  assert.deepEqual(own.calls.answered, []);

  const assistants = await build(t, { records: { personal: record(1234, { requestedBy: "vera" }) } });
  assert.deepEqual((await assistants.route.done({ profile: "personal" }, ALICE)).body, { ok: true, closed: true });
  assert.deepEqual(assistants.calls.answered, ["gate-1"]);
  assert.deepEqual(assistants.calls.ended, [], "Vera's own end_handoff path is not used for the person's answer");

  const noGate = await build(t, { records: { personal: record(1234, { requestedBy: "vera", gateId: null }) } });
  assert.deepEqual((await noGate.route.done({ profile: "personal" }, ALICE)).body, { ok: true, closed: true });
  assert.deepEqual(noGate.calls.ended, [{ profile: "personal", requester: "owner", caller: ALICE }], "a handoff with no question yet is ended all the same");
});

test("done on a handoff that is not the caller's, is closed, or names a bad profile is refused and closes nothing", async (t) => {
  const { route, calls, openFlag } = await build(t, { records: { personal: record(1234) } });
  assert.equal((await route.done({ profile: "personal" }, BOB)).status, 404);
  assert.equal((await route.done({ profile: "../personal" }, ALICE)).status, 400);
  openFlag.open = false;
  assert.equal((await route.done({ profile: "personal" }, ALICE)).status, 404);
  assert.deepEqual([calls.ended, calls.answered], [[], []]);
  const failing = await build(t, { records: { personal: record(1234) }, endHandoff: async () => ({ closed: false, reason: "teardown failed" }) });
  const refused = await failing.route.done({ profile: "personal" }, ALICE);
  assert.deepEqual([refused.status, refused.body.ok, refused.body.reason], [409, false, "teardown failed"]);
});

test("nothing it answers names the websockify's address", async (t) => {
  const { route } = await build(t, { records: { personal: record(6091) } });
  const text = JSON.stringify([await route.status({ profile: "personal" }, ALICE), await route.done({ profile: "personal" }, ALICE)]);
  assert.equal(/6091|127\.0\.0\.1|websockify/.test(text), false);
});

test("plain http to the upgrade path is not served (only a WebSocket upgrade reaches the route)", async (t) => {
  const ws = await fakeWebsockify(t);
  const { port } = await build(t, { records: { personal: record(ws.port) } });
  const status = await new Promise((resolve) => {
    const req = httpRequest({ port, host: "127.0.0.1", path: "/head/screen/personal", headers: good }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.end();
  });
  assert.equal(status, 404);
  assert.equal(ws.seen.connections, 0);
});

test("a screen on a profile Settings made is its owner's alone, found through the records", async (t) => {
  const ws = await fakeWebsockify(t);
  const records = { "a-work": record(ws.port, { profile: "a-work", userId: "u-alice" }) };
  const made = { "a-work": { createdBy: "alice@example.com", owner: "alice@example.com" } };
  const mine = await build(t, { records, profileRecords: () => made });
  const ok = await handshake(mine.port, { path: "/head/screen/a-work", headers: good });
  assert.equal(ok.status, 101, "Alice's own made profile is let in");
  ok.socket.destroy();
  const bobs = await build(t, { records, profileRecords: () => ({ "a-work": { createdBy: "bob@example.com", owner: "bob@example.com" } }) });
  assert.equal((await handshake(bobs.port, { path: "/head/screen/a-work", headers: good })).status, 404, "a profile made for somebody else is not found");
});

/** A `screen-fit` stand-in: what the route asks of it, and which handoffs it says hold a resized window. */
function fakeFit(active = []) {
  const calls = { fit: [], restore: [] };
  return { calls, active: () => active, fit: async (profile, id, size) => (calls.fit.push([profile, id, size]), size.width > 0 ? { ok: true, ...size } : { ok: false, code: "invalid", reason: "size out of range" }), restore: async (profile) => (calls.restore.push(profile), { restored: true }) };
}

test("fit and unfit act only on the caller's own open handoff, and say nothing of the window's address", async (t) => {
  const fit = fakeFit();
  const { route } = await build(t, { fit, records: { personal: record(1234) } });
  const ok = await route.fit({ profile: "personal", width: 1440, height: 800 }, ALICE);
  assert.deepEqual([ok.status, ok.body], [200, { ok: true, width: 1440, height: 800 }]);
  assert.deepEqual(fit.calls.fit, [["personal", "11111111-1111-4111-8111-111111111111", { width: 1440, height: 800 }]]);
  assert.equal((await route.fit({ profile: "personal", width: 1440, height: 800 }, BOB)).status, 404);
  assert.equal((await route.fit({ profile: "../x", width: 1440, height: 800 }, ALICE)).status, 400);
  assert.equal((await route.fit({ profile: "personal", width: 0, height: 800 }, ALICE)).status, 400);
  assert.equal(fit.calls.fit.length, 2, "only the caller's reached the resizer");

  assert.deepEqual((await route.unfit({ profile: "personal" }, ALICE)).body, { ok: true });
  assert.deepEqual(fit.calls.restore, ["personal"]);
  assert.equal((await route.unfit({ profile: "personal" }, BOB)).status, 404);
  assert.deepEqual(fit.calls.restore, ["personal"]);
});

test("a host with no resizer says so, and 'I'm done' on the person's own handoff puts the window back", async (t) => {
  const bare = await build(t, { records: { personal: record(1234) } });
  assert.equal((await bare.route.fit({ profile: "personal", width: 1440, height: 800 }, ALICE)).status, 501);
  const fit = fakeFit();
  const own = await build(t, { fit, records: { personal: record(1234, { requestedBy: "person" }) } });
  assert.equal((await own.route.done({ profile: "personal" }, ALICE)).body.closed, true);
  assert.deepEqual(fit.calls.restore, ["personal"]);
});

test("the sweep puts a resized window back when its handoff ended or its sockets are gone, and leaves a held one alone", async (t) => {
  const ws = await fakeWebsockify(t);
  const open = fakeFit([{ profile: "personal", handoffId: "11111111-1111-4111-8111-111111111111" }]);
  const held = await build(t, { fit: open, idleMs: 60, records: { personal: record(ws.port) } });
  const client = await handshake(held.port, { headers: good });
  assert.equal(client.status, 101);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(open.calls.restore, [], "a handoff with a socket on it keeps its window");
  client.socket.destroy();
  assert.equal(await waitFor(() => open.calls.restore.includes("personal")), true, "once the socket is gone for idleMs it is put back");

  const ended = fakeFit([{ profile: "personal", handoffId: "11111111-1111-4111-8111-111111111111" }]);
  const gone = await build(t, { fit: ended, idleMs: 60000, records: { personal: record(1234) } });
  gone.openFlag.open = false;
  assert.equal(await waitFor(() => ended.calls.restore.includes("personal")), true, "a closed handoff restores within a sweep");

  const idle = fakeFit([{ profile: "personal", handoffId: "11111111-1111-4111-8111-111111111111" }]);
  await build(t, { fit: idle, idleMs: 60, records: { personal: record(1234) } });
  assert.equal(await waitFor(() => idle.calls.restore.includes("personal")), true, "no socket for idleMs restores");
});
