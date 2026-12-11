import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSocketForward, listenForwards, parseSocketForwards } from "./socket-forward.mjs";

const dir = mkdtempSync(join(tmpdir(), "socket-forward-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const listen = (server, ...args) => new Promise((resolve) => server.listen(...args, () => resolve(server)));
const close = (server) => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });

/** Everything `socket` sends until it ends, or until `ms` pass (then the text so far and `timedOut`). */
function readAll(socket, ms = 3000) {
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve({ data: Buffer.concat(chunks), timedOut: true }), ms);
    socket.on("data", (c) => chunks.push(c));
    socket.on("close", () => { clearTimeout(timer); resolve({ data: Buffer.concat(chunks), timedOut: false }); });
    socket.on("error", () => {});
  });
}

test("bytes go both ways, whole, through the forward to a socket, and a connection that ends on one side ends on the other", async () => {
  const path = join(dir, "echo.sock");
  const upstream = await listen(createServer((c) => { c.on("error", () => {}); c.on("data", (d) => c.write(Buffer.concat([Buffer.from("echo:"), d]))); c.on("end", () => c.end()); }), path);
  const { ports, close: stop } = await listenForwards([{ port: 0, socketPath: path }], { host: "127.0.0.1" });
  try {
    const client = connect(ports[0], "127.0.0.1");
    const body = Buffer.alloc(2 * 1024 * 1024, "x");
    client.write(body);
    client.end();
    const { data, timedOut } = await readAll(client, 8000);
    assert.equal(timedOut, false);
    assert.ok(data.toString("latin1").replaceAll("echo:", "").length === body.length && /^echo:/.test(data.subarray(0, 5).toString()), "every byte came back, each chunk as the service answered it");
    assert.ok(!data.toString("latin1").replaceAll("echo:", "").split("").some((ch) => ch !== "x"));
    // The service side ending ends the client.
    const gone = await listen(createServer((c) => { c.on("error", () => {}); c.end("bye"); }), join(dir, "bye.sock"));
    const second = await listenForwards([{ port: 0, socketPath: join(dir, "bye.sock") }], { host: "127.0.0.1" });
    const got = await readAll(connect(second.ports[0], "127.0.0.1"));
    assert.deepEqual([got.data.toString(), got.timedOut], ["bye", false]);
    await second.close();
    await close(gone);
  } finally {
    await stop();
    await close(upstream);
  }
});

test("a socket that is not there, and one nobody listens on, are errors the caller sees at once: the connection is closed, never left to hang, and the cause is named", async () => {
  const seen = [];
  const missing = join(dir, "missing.sock");
  // A socket file with no listener behind it: made by a process that was killed.
  const stale = join(dir, "stale.sock");
  const owner = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(stale)}, () => console.log("up"))`], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => owner.stdout.once("data", resolve));
  owner.kill("SIGKILL");
  await new Promise((resolve) => owner.once("close", resolve));
  const { ports, close: stop } = await listenForwards([{ port: 0, socketPath: missing }, { port: 0, socketPath: stale }], { host: "127.0.0.1", onError: (err) => seen.push(err.message) });
  try {
    const started = Date.now();
    for (const port of ports) {
      const got = await readAll(connect(port, "127.0.0.1"), 3000);
      assert.equal(got.timedOut, false, "the client was let go, not kept waiting");
      assert.equal(got.data.length, 0);
    }
    assert.ok(Date.now() - started < 2500);
    assert.deepEqual(seen, [`${missing}: no such socket`, `${stale}: nothing listens on it`]);
  } finally {
    await stop();
  }
});

test("the forward's own listener failing (a port in use) is a rejection that names the port and leaves nothing listening", async () => {
  const taken = await listen(createServer(), 0, "127.0.0.1");
  const port = taken.address().port;
  const first = createSocketForward({ socketPath: join(dir, "x.sock") });
  await assert.rejects(listenForwards([{ port: 0, socketPath: join(dir, "x.sock") }, { port, socketPath: join(dir, "x.sock") }], { host: "127.0.0.1" }), new RegExp(`cannot listen on 127\\.0\\.0\\.1:${port}`));
  first.close?.();
  await close(taken);
});

test("FORWARD is a list of <port>=<absolute socket path>, and anything else is refused with the entry named", () => {
  assert.deepEqual(parseSocketForwards("8334=/run/a.sock, 8335=/run/b.sock"), [{ port: 8334, socketPath: "/run/a.sock" }, { port: 8335, socketPath: "/run/b.sock" }]);
  assert.deepEqual(parseSocketForwards(""), []);
  assert.deepEqual(parseSocketForwards(undefined), []);
  for (const bad of ["8334", "8334=relative.sock", "x=/a.sock", "0=/a.sock", "70000=/a.sock", "8334=/a b.sock"]) assert.throws(() => parseSocketForwards(bad), /is not <port>=<absolute socket path>/, bad);
  writeFileSync(join(dir, "keep"), "");
});
