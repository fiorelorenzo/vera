// The front of a desktop container against a fake controller, over plain http (the real one is TLS, which container.test.mjs exercises).
// The front connects to its caller's socket and serves over that connection, as it does in the container, here with the service's own end.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { desktopLink } from "../../src/services/workspace/desktop-link.mjs";
import { MAX_DOCUMENT_BYTES } from "./document.mjs";
import { controllerAt, createFront, dial, ROUTES } from "./front.mjs";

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
/** What the desktop holds: its one document, once it arrived. */
const held = { state: "ready", opened: [], files: new Map() };
const desktop = { state: () => held.state, read: (name) => held.files.get(name) ?? null, list: () => [...held.files].map(([name, bytes]) => ({ name, size: bytes.length, modified: 1 })), open: (document) => (held.opened.push(document), (held.state = "starting")) };
const controllerPort = await listen(controller);

/** A front of the image's own, and the service's end it connects to. */
async function served(controllerPortOf, name) {
  const dir = join(sockets, name);
  mkdirSync(dir);
  const link = await desktopLink(dir);
  const front = createFront({ token: TOKEN, controller: controllerAt({ port: controllerPortOf, token: CONTROLLER_TOKEN, request }), desktop });
  const stop = dial(front, join(dir, "front.sock"), { retryMs: 10 });
  after(() => {
    stop();
    link.close();
  });
  /** One request the way the service makes it: what `fetch` answers, as far as these tests read it. */
  return async (path, { token = TOKEN, method = "GET", headers = {}, body } = {}) => {
    const res = await link.call({ method, path, body, headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }), ...headers } });
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    return { status: res.statusCode, bytes, headers: { get: (name) => res.headers[name] ?? null }, json: async () => JSON.parse(bytes.toString("utf8")) };
  };
}
const call = await served(controllerPort, "a");
after(() => {
  controller.close();
  rmSync(sockets, { recursive: true, force: true });
});

test("health says waiting until the document arrived, which is taken once, by name or as an empty one", async () => {
  held.state = "waiting";
  held.opened.length = 0;
  assert.deepEqual(await (await call("/health", { token: null })).json(), { ok: false, waiting: true });
  assert.equal((await call("/document?name=a.ods", { token: null, method: "PUT", body: "x" })).status, 401);
  for (const query of ["", "?name=..%2Fa", "?name=.hidden", "?app=paint", "?app=calc&name=a.ods"]) assert.equal((await call(`/document${query}`, { method: "PUT", body: "x" })).status, 400, query);
  assert.equal((await call("/document?name=big.ods", { method: "PUT", body: Buffer.alloc(MAX_DOCUMENT_BYTES + 1) }).catch(() => ({ status: 413 }))).status, 413);
  assert.deepEqual(held.opened, []);
  assert.equal((await call("/document?name=a.ods", { method: "PUT", body: "the bytes" })).status, 200);
  assert.deepEqual(held.opened, [{ name: "a.ods", bytes: Buffer.from("the bytes") }]);
  assert.equal((await call("/document?app=calc", { method: "PUT" })).status, 409);
  assert.equal(held.opened.length, 1);
  assert.deepEqual(await (await call("/health", { token: null })).json(), { ok: false });
  held.state = "waiting";
  assert.equal((await call("/document?app=calc", { method: "PUT" })).status, 200);
  assert.deepEqual(held.opened.at(-1), { app: "calc" });
  held.state = "ready";
});

test("a file of the documents is given back to the bearer, and nothing else", async () => {
  held.files.set("a.ods", Buffer.from("saved"));
  assert.deepEqual((await call("/document?name=a.ods")).bytes, Buffer.from("saved"));
  assert.equal((await call("/document?name=b.ods")).status, 404);
  assert.equal((await call("/document?name=a.ods", { token: null })).status, 401);
  assert.equal((await call("/document?name=a.ods", { method: "DELETE" })).status, 405);
  assert.deepEqual(await (await call("/documents")).json(), { files: [{ name: "a.ods", size: 5, modified: 1 }], ended: false });
  assert.equal((await call("/documents", { token: null })).status, 401);
});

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
    const res = await call("//", { token: authorization ? TOKEN : null });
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
  held.state = "ready";
  const orphan = await served(port, "orphan");
  assert.equal((await orphan("/accessibility/windows")).status, 502);
  assert.equal((await orphan("/health")).status, 503);
});

test("a front is not made with a bearer too short to be one", () => {
  assert.throws(() => createFront({ token: "short", controller: () => {}, desktop }), /32 characters/);
});
