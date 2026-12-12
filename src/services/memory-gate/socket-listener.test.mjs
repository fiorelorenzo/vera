import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenOnSocket } from "./socket-listener.mjs";

const dir = mkdtempSync(join(tmpdir(), "socket-listener-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const answer = () => createServer((req, res) => res.end("here"));
const get = (socketPath) => new Promise((resolve, reject) => {
  const req = request({ socketPath, path: "/" }, (res) => { const chunks = []; res.on("data", (c) => chunks.push(c)); res.on("end", () => resolve(Buffer.concat(chunks).toString())); });
  req.on("error", reject);
  req.end();
});

test("the service is reachable on its socket, which only the owner and group may use, and closing it takes the file away", async () => {
  const path = join(dir, "a.sock");
  const listener = await listenOnSocket({ create: answer, path });
  assert.equal(await get(path), "here");
  assert.equal(statSync(path).mode & 0o777, 0o660);
  await listener.close();
  assert.equal(existsSync(path), false);
});

test("a socket a killed service left behind is replaced, and a file that is not a socket is never touched", async () => {
  const stale = join(dir, "stale.sock");
  await new Promise((resolve) => { const s = netServer().listen(stale, () => { s.unref(); resolve(); }); });
  // The process that made it is the test's own: its server is closed without the file going (the server object is dropped, the path stays).
  assert.equal(existsSync(stale), true);
  const listener = await listenOnSocket({ create: answer, path: stale });
  assert.equal(await get(stale), "here");
  await listener.close();

  const regular = join(dir, "regular");
  writeFileSync(regular, "mine");
  await assert.rejects(listenOnSocket({ create: answer, path: regular }), (err) => err.message.includes(regular));
  assert.equal(existsSync(regular), true, "left as it was");
});

test("a directory that is not there says so, with the path and who makes it", async () => {
  const path = join(dir, "nope", "a.sock");
  await assert.rejects(listenOnSocket({ create: answer, path }), (err) => err.message.includes(path) && /directory does not exist \(the installer and `assistant up` make it\)/.test(err.message));
});
