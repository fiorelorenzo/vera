import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttp } from "node:http";
import { createServer as createNet } from "node:net";
import { createDecoder, createScreen, frame, xrandrAllowed } from "../../deploy/browser-container/screen.mjs";
import { createFront, createMultiplexer } from "../../deploy/browser-container/front.mjs";
import { startFakeChrome } from "./fake-cdp.fixture.mjs";

const TOKEN = "t".repeat(48);
const closers = [];
after(() => Promise.all(closers.map((c) => c())));

/** A VNC server stand-in: greets with the RFB banner and echoes what it is sent, upper-cased. */
async function fakeVnc() {
  const sockets = new Set();
  const server = createNet((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    // The screen can drop its side with an echo still in flight; the stand-in's socket then sees a reset, or a write to a socket that is gone. With no error listener either is an uncaught exception that fails whatever test is running.
    s.on("error", () => {});
    s.write("RFB 003.008\n");
    s.on("data", (d) => s.write(d.toString().toUpperCase()));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (sockets.forEach((s) => s.destroy()), server.close(r))));
  return server.address().port;
}

async function setup(opts = {}) {
  const vncPort = await fakeVnc();
  const screen = createScreen({ vncPort, refuseLoopback: false, ...opts });
  const http = createHttp((_, res) => res.writeHead(404).end());
  http.on("upgrade", (req, socket, head) => screen.upgrade(req, socket, head));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (screen.close(), http.closeAllConnections(), http.close(r))));
  return { screen, port: http.address().port };
}

const connectWs = (port, authorization) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/websockify`, { protocols: "binary", ...(authorization ? { headers: { authorization } } : {}) });
    ws.binaryType = "arraybuffer";
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("refused"));
  });
const nextMessage = (ws) => new Promise((resolve) => (ws.onmessage = (e) => resolve(Buffer.from(e.data).toString())));

test("no socket reaches the display while no handoff has opened the screen, and one does once it is open", async () => {
  const { screen, port } = await setup();
  await assert.rejects(connectWs(port), /refused/);
  await screen.control({ action: "open" });
  const ws = await connectWs(port);
  assert.equal(ws.protocol, "binary");
  assert.equal(await nextMessage(ws), "RFB 003.008\n", "the display's own greeting comes through as a binary message");
  const echoed = nextMessage(ws);
  ws.send(new TextEncoder().encode("click"));
  assert.equal(await echoed, "CLICK", "what the person sends reaches the display");
  ws.close();
});

test("closing cuts every open socket at once, and nothing connects after", async () => {
  const { screen, port } = await setup();
  await screen.control({ action: "open" });
  const a = await connectWs(port);
  const b = await connectWs(port);
  const gone = Promise.all([a, b].map((ws) => new Promise((r) => (ws.onclose = r))));
  const started = Date.now();
  assert.deepEqual((await screen.control({ action: "close" })).body, { ok: true, open: false });
  await gone;
  assert.ok(Date.now() - started < 1000, "cut within a second, far inside the service's two");
  assert.equal(screen.clients(), 0);
  await assert.rejects(connectWs(port), /refused/);
});

test("a handoff nobody closes shuts itself at its deadline", async () => {
  const { screen, port } = await setup({ maxOpenMs: 80 });
  await screen.control({ action: "open" });
  const ws = await connectWs(port);
  await new Promise((r) => (ws.onclose = r));
  assert.equal(screen.isOpen(), false);
  await assert.rejects(connectWs(port), /refused/);
});

test("a connection from the container's own loopback is refused even while the screen is open: that is where Chrome and its pages live", async () => {
  const { screen, port } = await setup({ refuseLoopback: true });
  await screen.control({ action: "open" });
  await assert.rejects(connectWs(port), /refused/);
});

test("a fourth socket is refused", async () => {
  const { screen, port } = await setup();
  await screen.control({ action: "open" });
  for (let i = 0; i < 3; i++) await connectWs(port);
  await assert.rejects(connectWs(port), /refused/);
});

test("the xrandr door carries the fit's six calls and refuses anything else", async () => {
  const seen = [];
  const screen = createScreen({ xrandr: async (display, args) => (seen.push([display, args]), "out") });
  const fit = [[], ["--newmode", "fit-1x", "60", "1", "2", "3", "4", "5", "6", "7", "8"], ["--addmode", "VNC-0", "fit-1x"], ["--output", "VNC-0", "--mode", "fit-1x"], ["--delmode", "VNC-0", "fit-1x"], ["--rmmode", "fit-1x"]];
  for (const args of fit) assert.deepEqual((await screen.control({ action: "xrandr", args })).body, { ok: true, stdout: "out" });
  assert.equal(seen.length, 6);
  for (const args of [["--fb", "1x1"], ["--output", "VNC-0", "--rotate", "left"], ["--newmode", "$(id)", "60", "1", "2", "3", "4", "5", "6", "7", "8"], ["--output", "-d", "--mode", "x"], "--q", [1]]) {
    assert.equal(xrandrAllowed(args), false, JSON.stringify(args));
  }
  assert.equal((await screen.control({ action: "xrandr", args: ["--fb", "9x9"] })).status, 403);
  assert.equal(seen.length, 6, "a refused call never ran");
});

test("the decoder joins fragments, answers nothing for a partial frame, and refuses a client frame that is not masked", () => {
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = (opcode, text, fin = true) => {
    const payload = Buffer.from(text);
    return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | payload.length]), mask, Buffer.from(payload.map((b, i) => b ^ mask[i & 3]))]);
  };
  const d = createDecoder();
  const whole = Buffer.concat([masked(0x2, "he", false), masked(0x0, "llo")]);
  assert.deepEqual(d.push(whole.subarray(0, 5)), [], "half a frame is not a message");
  const [message] = d.push(whole.subarray(5));
  assert.equal(message.opcode, 0x2);
  assert.equal(message.payload.toString(), "hello");
  assert.throws(() => createDecoder().push(frame(0x2, Buffer.from("x"))), /not masked/);
});

test("the front serves the screen only to the bearer, opens it for a page, and hands the upgrade to the screen", async () => {
  const chrome = await startFakeChrome();
  closers.push(() => chrome.close());
  const vncPort = await fakeVnc();
  const screen = createScreen({ vncPort, refuseLoopback: false });
  const mcp = createMultiplexer({ command: process.execPath, args: ["-e", "setInterval(()=>{},1e6)"], env: process.env });
  closers.push(async () => mcp.close());
  const front = createFront({ token: TOKEN, cdpUrl: chrome.url, mcp, screen });
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (screen.close(), front.closeAllConnections(), front.close(r))));
  const port = front.address().port;
  const post = (body, authorization = `Bearer ${TOKEN}`) => fetch(`http://127.0.0.1:${port}/screen`, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify(body) });

  assert.equal((await post({ action: "open" }, "Bearer nope")).status, 401);
  assert.equal(screen.isOpen(), false, "a call without the bearer opened nothing");
  assert.equal((await fetch(`http://127.0.0.1:${port}/screen`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
  assert.equal((await post({ action: "nope" })).status, 400);
  assert.equal("navigated" in (await (await post({ action: "open", url: "file:///etc/passwd" })).json()), false, "a page that is not http(s) is never opened");
  assert.equal("navigated" in (await (await post({ action: "open", url: "https://example.com/login" })).json()), true, "an http(s) page is asked of the browser");
  const ws = await connectWs(port, `Bearer ${TOKEN}`);
  assert.equal(await nextMessage(ws), "RFB 003.008\n");
  assert.deepEqual(await (await post({ action: "status" })).json(), { ok: true, open: true, clients: 1 });
  await post({ action: "close" });
  await new Promise((r) => (ws.onclose = r));
});

test("the screen's upgrade needs the profile's bearer: an open screen is no reason for another caller to take it", async () => {
  const chrome = await startFakeChrome();
  closers.push(() => chrome.close());
  const vncPort = await fakeVnc();
  const screen = createScreen({ vncPort, refuseLoopback: false });
  const mcp = createMultiplexer({ command: process.execPath, args: ["-e", "setInterval(()=>{},1e6)"], env: process.env });
  closers.push(async () => mcp.close());
  const front = createFront({ token: TOKEN, cdpUrl: chrome.url, mcp, screen });
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (screen.close(), front.closeAllConnections(), front.close(r))));
  const port = front.address().port;
  await screen.control({ action: "open" });
  const otherProfilesBearer = `Bearer ${"u".repeat(48)}`;
  for (const authorization of [undefined, otherProfilesBearer, "Bearer ", TOKEN]) {
    await assert.rejects(connectWs(port, authorization), /refused/, String(authorization));
  }
  assert.equal(screen.clients(), 0, "no refused caller reached the display");
  const ws = await connectWs(port, `Bearer ${TOKEN}`);
  assert.equal(await nextMessage(ws), "RFB 003.008\n");
  ws.close();
});

test("a front with no screen says so, and refuses an upgrade", async () => {
  const chrome = await startFakeChrome();
  closers.push(() => chrome.close());
  const mcp = createMultiplexer({ command: process.execPath, args: ["-e", "setInterval(()=>{},1e6)"], env: process.env });
  closers.push(async () => mcp.close());
  const front = createFront({ token: TOKEN, cdpUrl: chrome.url, mcp });
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (front.closeAllConnections(), front.close(r))));
  const res = await fetch(`http://127.0.0.1:${front.address().port}/screen`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{}" });
  assert.equal(res.status, 404);
  await assert.rejects(connectWs(front.address().port, `Bearer ${TOKEN}`), /refused/);
});

/** A runtime stand-in that counts who holds the browser and can be made to fail. */
function fakeRuntime() {
  const rt = {
    held: 0,
    shown: [],
    fail: null,
    mode: () => (rt.held ? "headed" : "headless"),
    use: async () => {
      if (rt.fail) throw new Error(rt.fail);
      rt.held++;
      let held = true;
      return () => {
        if (held) rt.held--;
        held = false;
      };
    },
    bringForward: async (url) => {
      rt.shown.push(url);
      return url ? { navigated: true } : {};
    },
  };
  return rt;
}

test("an open screen holds the browser and shows the page that was asked for; closing cuts the sockets and lets go", async () => {
  const runtime = fakeRuntime();
  const { screen, port } = await setup({ runtime });
  assert.deepEqual((await screen.control({ action: "status" })).body, { ok: true, open: false, clients: 0, mode: "headless" });
  await assert.rejects(connectWs(port), /refused/, "no socket before the handoff");

  const opened = await screen.control({ action: "open", url: "https://example.test/login" });
  assert.deepEqual(opened, { status: 200, body: { ok: true, open: true, navigated: true } });
  assert.deepEqual(runtime.shown, ["https://example.test/login"]);
  assert.equal(runtime.held, 1);
  const ws = await connectWs(port);
  assert.ok(ws, "a socket reaches the display once the screen is open");
  ws.close();
  await screen.control({ action: "open" });
  assert.equal(runtime.held, 1, "opened again, it is held once");

  const closed = await screen.control({ action: "close" });
  assert.deepEqual(closed, { status: 200, body: { ok: true, open: false } });
  assert.equal(runtime.held, 0);
  assert.equal(screen.isOpen(), false);
});

test("a browser that cannot be given a window is a 502 and leaves no screen open", async () => {
  const runtime = fakeRuntime();
  runtime.fail = "no display";
  const { screen } = await setup({ runtime });
  const out = await screen.control({ action: "open" });
  assert.equal(out.status, 502);
  assert.match(out.body.error, /no display/);
  assert.equal(screen.isOpen(), false);
});

test("a handoff nobody closes lets go of the browser at its deadline", async () => {
  const runtime = fakeRuntime();
  const { screen } = await setup({ runtime, maxOpenMs: 30 });
  await screen.control({ action: "open" });
  for (let i = 0; i < 100 && runtime.held; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(runtime.held, 0);
  assert.equal(screen.isOpen(), false);
});

test("a close that overtakes a slow open leaves no screen open and nothing held: the open is refused when it ends", async () => {
  const runtime = fakeRuntime();
  let start;
  const gate = new Promise((r) => (start = r));
  const use = runtime.use;
  runtime.use = async () => {
    await gate;
    return use();
  };
  const { screen, port } = await setup({ runtime });
  const slowOpen = screen.control({ action: "open" });
  assert.equal((await screen.control({ action: "status" })).body.open, true, "a screen being started counts as open until it is closed");
  const closing = screen.control({ action: "close" }); // the caller's door timed out and the handoff was ended
  start();
  const [opened] = await Promise.all([slowOpen, closing]);
  assert.equal(opened.status, 409);
  assert.equal(runtime.held, 0);
  assert.equal(screen.isOpen(), false);
  assert.equal((await screen.control({ action: "status" })).body.open, false);
  await assert.rejects(connectWs(port), /refused/, "no socket reaches the display");
});
