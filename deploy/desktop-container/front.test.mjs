// The front of a desktop container against a fake controller, over plain http (the real one is TLS, which container.test.mjs exercises).
// The front listens on a Unix socket, as it does in the container.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { controllerAt, createFront, ROUTES } from "./front.mjs";

const TOKEN = "desktop-token-".padEnd(32, "x");
const CONTROLLER_TOKEN = "controller-token";

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const seen = [];
let readyStatus = 200;
const controller = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
  const status = req.url === "/health/ready" ? readyStatus : req.url === "/actions" ? 409 : 200;
  res.writeHead(status, { "content-type": "application/json", "x-internal": "detail" });
  res.end(JSON.stringify({ path: req.url, secret: "of the controller's health" }));
});
const sockets = mkdtempSync(join(tmpdir(), "front-"));
const at = (name) => join(sockets, name);
const listening = (server, path) => new Promise((resolve) => server.listen(path, () => resolve(path)));
const front = createFront({ token: TOKEN, controller: controllerAt({ port: await listen(controller), token: CONTROLLER_TOKEN, request }) });
const socketPath = await listening(front, at("front.sock"));
after(() => {
  front.close();
  controller.close();
  rmSync(sockets, { recursive: true, force: true });
});

/** One request over the front's socket: what `fetch` answers, as far as these tests read it. */
const over = (socket, path, { method = "GET", headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method, path, headers: { ...headers, ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }) }, agent: false }, async (res) => {
      let text = "";
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, headers: { get: (name) => res.headers[name] ?? null }, json: async () => JSON.parse(text) });
    });
    req.on("error", reject);
    req.end(body);
  });
const call = (path, { token = TOKEN, ...options } = {}) => over(socketPath, path, { ...options, headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...options.headers } });

test("health takes no bearer and says ready or not, and nothing else", async () => {
  const up = await call("/health", { token: null });
  assert.equal(up.status, 200);
  assert.deepEqual(await up.json(), { ok: true });
  readyStatus = 503;
  const down = await call("/health", { token: null });
  readyStatus = 200;
  assert.equal(down.status, 503);
  assert.deepEqual(await down.json(), { ok: false });
});

test("a call with no bearer or a wrong one reaches nothing", async () => {
  seen.length = 0;
  for (const path of [...ROUTES.keys(), "/debug/inputConfig"]) {
    for (const token of [null, `${TOKEN}x`, CONTROLLER_TOKEN]) {
      assert.equal((await call(path, { token })).status, 401, `${path} with ${token}`);
    }
  }
  assert.deepEqual(seen, []);
});

test("a route outside the list is 404 and a listed one keeps its method", async () => {
  seen.length = 0;
  const outside = ["/", "/health/live", "/debug/inputConfig", "/accessibility/diagnostics", "/artifacts/abc", "/clipboard/read", "/openapi.json", "/accessibility/windows/", "/screenshot/screen", "/accessibility/%2e%2e/debug/validKeys"];
  for (const path of outside) assert.equal((await call(path)).status, 404, path);
  const wrong = await call("/accessibility/windows", { method: "POST" });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get("allow"), "GET");
  assert.deepEqual(seen, []);
});

test("a target that is no URL is not found, and is told nothing before the bearer", async () => {
  const get = async (authorization) => {
    const res = await over(socketPath, "//", { headers: authorization ? { authorization } : {} });
    return [res.status, await res.json()];
  };
  assert.deepEqual(await get(), [401, { error: "unauthorized" }]);
  assert.deepEqual(await get(`Bearer ${TOKEN}`), [404, { error: "not found" }]);
});

test("a listed call goes to the controller with its query and body, under the controller's token and not the caller's", async () => {
  seen.length = 0;
  const read = await call("/screenshot/?root_id=r1", { headers: { cookie: "not-forwarded" } });
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("x-internal"), null);
  const acted = await call("/actions", { method: "POST", headers: { "content-type": "application/json" }, body: '{"state_id":"s"}' });
  assert.equal(acted.status, 409, "the controller's refusal is the caller's answer");
  assert.equal((await acted.json()).path, "/actions");
  for (const { headers } of seen) assert.equal(headers.cookie, undefined, "nothing else of the caller's headers goes through");
  assert.deepEqual(
    seen.map((r) => [r.method, r.url, r.headers.authorization, r.headers["content-type"], r.body]),
    [
      ["GET", "/screenshot/?root_id=r1", `Bearer ${CONTROLLER_TOKEN}`, undefined, ""],
      ["POST", "/actions", `Bearer ${CONTROLLER_TOKEN}`, "application/json", '{"state_id":"s"}'],
    ],
  );
});

test("a body past the limit is refused before the controller sees any of it", async () => {
  seen.length = 0;
  const res = await call("/keyboard/type", { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(1024 * 1024 + 1) });
  assert.equal(res.status, 413);
  assert.deepEqual(seen, []);
});

test("a controller that does not answer is a 502 and an unready health, not a hang or a crash", async () => {
  const gone = createServer();
  const port = await listen(gone);
  await new Promise((resolve) => gone.close(resolve));
  const orphan = createFront({ token: TOKEN, controller: controllerAt({ port, token: CONTROLLER_TOKEN, request }) });
  const socket = await listening(orphan, at("orphan.sock"));
  try {
    assert.equal((await over(socket, "/accessibility/windows", { headers: { authorization: `Bearer ${TOKEN}` } })).status, 502);
    assert.equal((await over(socket, "/health")).status, 503);
  } finally {
    orphan.close();
  }
});

test("a front is not made with a bearer too short to be one", () => {
  assert.throws(() => createFront({ token: "short", controller: () => {} }), /32 characters/);
});
