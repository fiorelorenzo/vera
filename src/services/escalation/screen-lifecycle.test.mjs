// The handoff's life as the head drives it, with the real `requestHandoff`/`endHandoff` and the real screen route against a
// fake browser front (the container adapter's door and the screen's websocket, over real sockets): a person's take-control (started, screen opened, "Done", closed at once, the socket
// cut, the browser guard told SNAPSHOT_REQUIRED afterwards), and Vera's (its push path, "Done" answering its gate, the
// screen closed, the record resumed). Nothing touches a real profile: HOME and the gate store are throwaway.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBrowserSecret, writeTenant } from "../../shared/multi-user.fixture.mjs";
import { startFakeFront } from "./fake-front.fixture.mjs";

// The handshake nonce from RFC 6455's own example, encoded here so no key-shaped literal is committed.
const WS_NONCE = Buffer.from("the sample nonce").toString("base64");

const home = mkdtempSync(join(tmpdir(), "screen-lifecycle-"));
const front = await startFakeFront();
const screenPort = front.port;

const health = createServer((_, res) => res.end(JSON.stringify({ ok: true })));
await new Promise((r) => health.listen(0, "127.0.0.1", r));

const tenantDir = join(home, "tenant");
writeTenant(tenantDir, { browserPorts: { personal: front.port, studio: 59394 } });
writeBrowserSecret(join(home, "clients"));
Object.assign(process.env, { HOME: home, VERA_TENANT_DIR: tenantDir, VERA_CLIENTS_DIR: join(home, "clients"), ESCALATION_PORT: String(health.address().port), ESCALATION_GATES_DIR: join(home, "gates") });
const handoff = await import("./handoff.mjs");
const { createScreenRoute } = await import("./screen-route.mjs");
const { createGateBroker } = await import("./gate-store.mjs");
const { browserControl } = await import("./handoff-control.mjs");
const broker = createGateBroker({ dir: () => join(home, "gates") });

test.after(async () => {
  await front.close();
  health.close();
  rmSync(home, { recursive: true, force: true });
});

// The profile `personal` is Alice's: the served tenant, plus the mount that drives it.
const OWNER = { userId: "u-alice", email: "alice@example.com", isOwner: false };
const route = createScreenRoute({
  tenant: () => {
    const served = handoff.servedTenant();
    return { ...served, servers: [...served.servers, { name: "browser-personal", owner: OWNER.email }] };
  },
  // What the profile's own screen asks of its client (the container harness's `screenHeaders`): its bearer.
  screenHeaders: async () => ({ authorization: `Bearer ${front.bearer}` }),
  keyRefusal: () => null,
  authorize: () => ({ ok: true, caller: OWNER }),
  openHandoffOn: handoff.openHandoffOn,
  isHandoffOpen: handoff.isHandoffOpen,
  endHandoff: handoff.endHandoff,
  answerGate: async (record) => {
    await broker.resolve({ gateId: record.gateId, resolution: handoff.tenantText().s.handoffOptions[0] });
    return "resolved";
  },
  sweepMs: 20,
});
test.after(() => route.close());
const server = createServer((_, res) => res.writeHead(404).end());
server.on("upgrade", (req, socket, head) => route.upgrade(req, socket, head));
await new Promise((r) => server.listen(0, "127.0.0.1", r));
test.after(() => {
  server.closeAllConnections?.();
  server.close();
});

function openSocket() {
  return new Promise((resolve) => {
    const socket = connect(server.address().port, "127.0.0.1");
    let raw = Buffer.alloc(0);
    socket.on("connect", () => socket.write(`GET /head/screen/personal HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${WS_NONCE}\r\nsec-websocket-protocol: binary\r\n\r\n`));
    socket.on("error", () => {});
    socket.on("data", (d) => {
      raw = Buffer.concat([raw, d]);
      if (!socket.settled && raw.includes("\r\n\r\n")) {
        socket.settled = true;
        resolve({ socket, status: Number(/^HTTP\/1\.1 (\d{3})/.exec(raw.toString("latin1"))[1]), raw: () => raw });
      }
    });
  });
}
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
};
const record = () => handoff.handoffRecordFor("personal");

test("a person's take-control: opened from the head, closed at once by Done, the socket cut, a fresh snapshot demanded after", async () => {
  const granted = await handoff.requestHandoff({ profile: "personal", reason: "take control from the panel", requestedBy: "person", userId: OWNER.userId });
  assert.equal(granted.granted, true, granted.reason);
  assert.equal(granted.url, undefined, "no address of the screen is returned");
  assert.equal(JSON.stringify(granted).includes(front.bearer), false);
  assert.equal(record().screen.port, screenPort, "the record keeps the front's loopback port");
  assert.equal(handoff.openHandoffOn("personal").id, granted.id);
  assert.equal((await route.status({ profile: "personal" }, OWNER)).body.heldBy, "person");

  // The browser guard: a person holds the profile, so a click is refused.
  const during = await browserControl({ payload: { cdpPort: 9391, tool: "click", mutating: true }, profiles: { list: async () => ({ profiles: [{ name: "personal", cdpUrl: "http://127.0.0.1:9391" }] }) }, text: handoff.tenantText() });
  assert.equal(during.allowed, false);

  const screen = await openSocket();
  assert.equal(screen.status, 101);
  const closing = new Promise((r) => screen.socket.once("close", r));
  const done = await route.done({ profile: "personal" }, OWNER);
  assert.deepEqual(done.body, { ok: true, closed: true });
  await closing;
  assert.equal(front.calls.some((call) => call.action === "close"), true, "the browser's screen door was told to close the screen");
  assert.equal(record().status, "closed");
  assert.equal(record().screen, null, "the port is gone from the record");
  assert.equal(handoff.openHandoffOn("personal"), null);
  assert.equal((await openSocket()).status, 404, "a closed handoff serves nothing");
  assert.equal((await route.status({ profile: "personal" }, OWNER)).body.open, false);
  const after = await browserControl({ payload: { cdpPort: 9391, tool: "click", mutating: true, lastSnapshotAt: Date.now() - 60_000 }, profiles: { list: async () => ({ profiles: [{ name: "personal", cdpUrl: "http://127.0.0.1:9391" }] }) }, text: handoff.tenantText() });
  assert.equal(after.allowed, false, "after a handoff the page has to be read again before a click");
  assert.equal(after.code, "SNAPSHOT_REQUIRED");
});

test("Vera's handoff: its push opens the panel in control mode, Done answers its gate, and the screen closes with the record resumed", async () => {
  const conversationId = "0b1c2d3e-0000-4000-8000-123456789abc";
  const granted = await handoff.requestHandoff({ profile: "personal", reason: "log in", requestedBy: "vera", conversationId, userId: OWNER.userId });
  assert.equal(granted.granted, true, granted.reason);
  assert.equal(granted.url, undefined);
  assert.equal(handoff.handoffPathFor({ id: granted.gateId }), `/c/${conversationId}?browser=personal&control=1`, "an in-app path, never an address");
  assert.equal(handoff.handoffPathFor({ id: "some-other-gate" }), null);
  assert.equal((await route.status({ profile: "personal" }, OWNER)).body.heldBy, "vera");

  const screen = await openSocket();
  assert.equal(screen.status, 101);
  const closing = new Promise((r) => screen.socket.once("close", r));
  assert.deepEqual((await route.done({ profile: "personal" }, OWNER)).body, { ok: true, closed: true });
  // Vera's poller sees the answered gate within its 3 s tick, ends the handoff and resumes whoever waits.
  assert.equal(await waitFor(() => record().status === "resumed"), true, JSON.stringify(record()));
  await closing;
  assert.equal(record().screen, null);
  assert.equal((await openSocket()).status, 404);
  await granted.outcome;
});

test("end_handoff by Vera closes a screen that is open, and the socket with it", async () => {
  const granted = await handoff.requestHandoff({ profile: "personal", reason: "log in", requestedBy: "vera", userId: OWNER.userId });
  assert.equal(granted.granted, true, granted.reason);
  // No conversation to name (a service's handoff): the tap still opens an in-app route, the new chat, with the screen on it.
  assert.equal(handoff.handoffPathFor({ id: granted.gateId }), "/c/new?browser=personal&control=1");
  const screen = await openSocket();
  assert.equal(screen.status, 101);
  const closing = new Promise((r) => screen.socket.once("close", r));
  assert.deepEqual(await handoff.endHandoff({ profile: "personal", requester: "vera" }), { closed: true, profile: "personal" });
  await closing;
  assert.equal(handoff.openHandoffOn("personal"), null);
  await broker.resolve({ gateId: granted.gateId, resolution: "x" }).catch(() => {});
});

test("a handoff that reaches its deadline is reaped, and its screen is cut", async () => {
  const granted = await handoff.requestHandoff({ profile: "personal", reason: "log in", requestedBy: "vera", timeoutMs: 1500, userId: OWNER.userId });
  assert.equal(granted.granted, true, granted.reason);
  const screen = await openSocket();
  assert.equal(screen.status, 101);
  const closing = new Promise((r) => screen.socket.once("close", r));
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(handoff.isHandoffOpen(granted.id), false, "past its deadline the record no longer counts as open");
  await closing;
  const [reaped] = await handoff.reapHandoffs();
  assert.equal(reaped.revoked, true);
  assert.equal(record().status, "expired");
  assert.equal(record().screen, null);
  await granted.outcome.catch(() => {});
});

test("taking the profile leaves this service's event loop free, and the grant is logged with where its time went", async () => {
  // The profile is taken in a child under `flock` (a lock every process that can ask shares). Waiting for it must not stop the loop that serves the screen sockets and the live stream:
  // a loop held for the child's start would let none of these timers run.
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  let granted;
  try {
    granted = await handoff.requestHandoff({ profile: "personal", reason: "take control from the panel", requestedBy: "person", userId: OWNER.userId });
  } finally {
    clearInterval(timer);
  }
  assert.equal(granted.granted, true, granted.reason);
  try {
    assert.ok(ticks >= 3, `the loop ran ${ticks} timer ticks while the profile was taken`);
    const log = readFileSync(join(home, ".local/state/agent-handoff/handoff.log"), "utf8");
    assert.match(log, new RegExp(`handoff ${granted.id} \\(personal\\) granted in \\d+ ms \\(slot \\d+, screen \\d+, gate \\d+\\)`));
  } finally {
    await handoff.endHandoff({ profile: "personal", requester: "person" });
  }
});
