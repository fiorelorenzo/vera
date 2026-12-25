import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { createArtifactStore, ArtifactError } from "./store.mjs";
import { createArtifactsServer } from "./http.mjs";
import { createArtifactsWatch, readManifests } from "../escalation/artifacts-watch.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { IDENTITY_KEY_FILE_ENV } from "../../secrets/identity-key.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";

const AGENT = "a".repeat(40);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("not really a picture")]);
const HTML = "<!doctype html><title>x</title><p>hello</p>";
const BODY = { slug: "demo-one", title: "Demo", project: "vera", question: "A or B?", by: "tester", html: HTML };

const temp = () => mkdtempSync(join(tmpdir(), "artifacts-test-"));

// The head names the caller in a signed header on every request; these tests are the owner's.
const IDENTITY_KEY = "k".repeat(64);
const keyDir = temp();
writeFileSync(join(keyDir, "identity.key"), `${IDENTITY_KEY}\n`);
process.env[IDENTITY_KEY_FILE_ENV] = join(keyDir, "identity.key");
const tenant = { access: { owner: "owner@example.com", ownerUserId: "uOwner" }, roles: [] };
const access = serviceAccess({ aud: "artifacts", tenant, tenantId: "t" });
/** A fresh signed identity header for the owner (it expires within a minute). */
const owner = () => ({ [IDENTITY_HEADER]: signIdentity({ uid: "uOwner", email: "owner@example.com", aud: "artifacts" }, IDENTITY_KEY) });

/** POSTs `size` bytes of body in 64 KiB writes, the way a client that does not wait for the answer does. Resolves the status, or rejects on a reset. */
function rawPost(base, path, { key = AGENT, size }) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path);
    const req = httpRequest({ host: u.hostname, port: u.port, path, method: "POST", headers: { authorization: `Bearer ${key}`, ...owner(), "content-type": "application/json", "content-length": size } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode }));
    });
    req.on("error", reject);
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    let sent = 0;
    const write = () => {
      while (sent < size) {
        const n = Math.min(chunk.length, size - sent);
        sent += n;
        if (!req.write(chunk.subarray(0, n))) return req.once("drain", write);
      }
      req.end();
    };
    write();
  });
}

async function start({ maxBytes = 1024 * 1024, thumbnail = null, now } = {}) {
  const dir = temp();
  const store = createArtifactStore({ dir, maxBytes, thumbnail, access, ...(now ? { now } : {}) });
  const server = createArtifactsServer({ store, key: () => AGENT, maxBytes, baseUrl: "https://vera.example.test/artifacts", access });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, { key = AGENT, body, headers = {} } = {}) =>
    fetch(base + path, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...owner(), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  return { dir, store, server, base, call, stop: () => { server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); } };
}

test("publish, list, get, seen and close over HTTP", async () => {
  const s = await start();
  try {
    const published = await s.call("POST", "/artifacts", { body: { ...BODY, files: [{ path: "img/a.txt", content: "hi" }], sheet: PNG.toString("base64") } });
    assert.equal(published.status, 201);
    const made = await published.json();
    assert.equal(made.slug, "demo-one");
    assert.equal(made.url, "https://vera.example.test/artifacts/demo-one");

    assert.equal(readFileSync(join(s.dir, "demo-one", "index.html"), "utf8"), HTML, "the html is stored as written");
    assert.equal(readFileSync(join(s.dir, "demo-one", "img", "a.txt"), "utf8"), "hi");
    const manifest = JSON.parse(readFileSync(join(s.dir, "demo-one", "artifact.json"), "utf8"));
    assert.deepEqual(Object.keys(manifest).sort(), ["by", "createdAt", "expiresAt", "project", "question", "slug", "title", "userId"]);

    const listed = await (await s.call("GET", "/artifacts")).json();
    assert.equal(listed.count, 1);
    assert.equal(listed.maxBytes, 1024 * 1024, "the CLI reads the limit from here before it sends anything");
    assert.equal(listed.items[0].seen, false);
    assert.equal(listed.items[0].url, "https://vera.example.test/artifacts/demo-one");

    const one = await (await s.call("GET", "/artifacts/demo-one")).json();
    assert.deepEqual(one.files.map((f) => f.path), ["img/a.txt", "index.html", "sheet.png"]);
    assert.equal(one.html, undefined);
    assert.equal((await (await s.call("GET", "/artifacts/demo-one?html=1")).json()).html, HTML);

    const seen = await (await s.call("POST", "/artifacts/demo-one/seen", {})).json();
    assert.equal(seen.seen, true);
    const again = await (await s.call("POST", "/artifacts/demo-one/seen", {})).json();
    assert.equal(again.seenAt, seen.seenAt, "the first time is kept");
    assert.equal((await (await s.call("GET", "/artifacts")).json()).items[0].seen, true);
    const raw = JSON.parse(readFileSync(join(s.dir, "demo-one", "artifact.json"), "utf8"));
    assert.equal(raw.seenAt, seen.seenAt, "the mark is in the manifest the head reads");

    assert.equal((await s.call("POST", "/artifacts/demo-one/close")).status, 200);
    assert.equal(existsSync(join(s.dir, "demo-one")), false);
    assert.equal((await s.call("GET", "/artifacts/demo-one")).status, 404);
    assert.equal((await s.call("POST", "/artifacts/demo-one/close")).status, 404);
  } finally {
    s.stop();
  }
});

test("publishing over an existing id needs replace, and a replaced artifact is unseen again", async () => {
  const s = await start();
  try {
    assert.equal((await s.call("POST", "/artifacts", { body: BODY })).status, 201);
    await s.call("POST", "/artifacts/demo-one/seen");
    const clash = await s.call("POST", "/artifacts", { body: BODY });
    assert.equal(clash.status, 409);
    const replaced = await s.call("POST", "/artifacts", { body: { ...BODY, title: "Demo 2", replace: true } });
    assert.equal(replaced.status, 201);
    const [item] = (await (await s.call("GET", "/artifacts")).json()).items;
    assert.equal(item.title, "Demo 2");
    assert.equal(item.seen, false);
    assert.deepEqual(readdirSync(s.dir), ["demo-one"], "no staging directory is left behind");
  } finally {
    s.stop();
  }
});

test("a request without a key or with a wrong key is refused on every route, and the refusal is read by a client that is still sending", async () => {
  const s = await start();
  try {
    await s.call("POST", "/artifacts", { body: BODY });
    for (const [method, path] of [["GET", "/artifacts"], ["GET", "/artifacts/demo-one"], ["GET", "/artifacts/demo-one/thumb"], ["POST", "/artifacts"], ["POST", "/artifacts/demo-one/close"], ["POST", "/artifacts/demo-one/seen"], ["POST", "/artifacts/sweep"], ["POST", "/mcp"]]) {
      assert.equal((await s.call(method, path, { key: null, ...(method === "POST" ? { body: {} } : {}) })).status, 401, `${method} ${path} without a key`);
      assert.equal((await s.call(method, path, { key: "x".repeat(40), ...(method === "POST" ? { body: {} } : {}) })).status, 401, `${method} ${path} with a wrong key`);
    }
    assert.equal(existsSync(join(s.dir, "demo-one")), true, "nothing was closed");
    assert.equal((await s.call("GET", "/health", { key: null })).status, 200, "health needs no key");
    // A 5 MiB body sent without a key: the answer arrives, not a reset (the CLI used to say "did not answer (Broken pipe)").
    const big = await rawPost(s.base, "/artifacts", { key: "x".repeat(40), size: 5 * 1024 * 1024 });
    assert.equal(big.status, 401);
  } finally {
    s.stop();
  }
});

test("a key that is not configured never matches an empty bearer", async () => {
  const dir = temp();
  const store = createArtifactStore({ dir, access });
  const server = createArtifactsServer({ store, key: () => null, maxBytes: 1000, access });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/artifacts`, { headers: { authorization: "Bearer " } });
    assert.equal(res.status, 401);
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a request over the cap is answered 413 while the client is still sending, and the cap leaves room for base64", async () => {
  const s = await start({ maxBytes: 100_000 });
  try {
    // 5 MiB, no wait: the old behaviour reset the connection and the CLI reported "did not answer".
    assert.equal((await rawPost(s.base, "/artifacts", { size: 5 * 1024 * 1024 })).status, 413);
    const big = await s.call("POST", "/artifacts", { body: { ...BODY, html: "x".repeat(400_000) } });
    assert.equal(big.status, 413);
    // No content-length: a chunked body is cut at the cap as well, and still answered.
    const chunked = await fetch(`${s.base}/artifacts`, { method: "POST", headers: { authorization: `Bearer ${AGENT}`, ...owner(), "content-type": "application/json" }, body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`{"html":"${"y".repeat(400_000)}"}`)); c.close(); } }), duplex: "half" });
    assert.equal(chunked.status, 413);
    // An artifact whose files are 100,000 bytes decoded travels as ~133,400 base64 bytes: under the request cap, so it is accepted.
    const ok = await s.call("POST", "/artifacts", { body: { ...BODY, html: "<p>x</p>", files: [{ path: "a.bin", contentBase64: Buffer.alloc(99_000, 7).toString("base64") }] } });
    assert.equal(ok.status, 201);
    // Over the cap once decoded, under the request cap: refused by the store with the artifact limit.
    const store = createArtifactStore({ dir: s.dir, maxBytes: 4096, access });
    const half = Buffer.alloc(2500).toString("base64");
    await assert.rejects(() => store.publish({ ...BODY, slug: "demo-big", files: [{ path: "a.bin", contentBase64: half }, { path: "b.bin", contentBase64: half }] }), (e) => e instanceof ArtifactError && e.status === 413);
    assert.equal(existsSync(join(s.dir, "demo-big")), false);
    assert.deepEqual(readdirSync(s.dir).filter((n) => n.startsWith(".tmp-")), [], "a refused publish leaves no staging directory");
  } finally {
    s.stop();
  }
});

test("ids and file paths are validated", async () => {
  const s = await start();
  try {
    for (const slug of ["A", "a", "-ab", "a/b", "..", "a b", "x".repeat(64), ".tmp-x"]) {
      assert.equal((await s.call("POST", "/artifacts", { body: { ...BODY, slug } })).status, 400, `slug ${slug}`);
    }
    for (const id of ["A", "a", "x".repeat(64)]) {
      assert.equal((await s.call("GET", `/artifacts/${encodeURIComponent(id)}`)).status, 400, `id ${id}`);
    }
    for (const path of ["../x.txt", "a//b", ".hidden", "a/.git/x", "/abs.txt", "a\\b", "artifact.json", "index.html", "a\u0000b", ""]) {
      const res = await s.call("POST", "/artifacts", { body: { ...BODY, files: [{ path, content: "x" }] } });
      assert.equal(res.status, 400, `path ${JSON.stringify(path)}`);
    }
    assert.equal((await s.call("POST", "/artifacts", { body: { ...BODY, files: [{ path: "a.txt", content: "x", contentBase64: "eA==" }] } })).status, 400);
    for (const files of [[{ path: "a", content: "x" }, { path: "a/b", content: "y" }], [{ path: "a/b/c", content: "x" }, { path: "a/b", content: "y" }], [{ path: "index.html/x", content: "x" }]]) {
      const res = await s.call("POST", "/artifacts", { body: { ...BODY, files } });
      assert.equal(res.status, 400, JSON.stringify(files));
      assert.doesNotMatch(await res.text(), /\.tmp-|artifacts-test/, "no path of the box in the answer");
    }
    assert.equal((await s.call("POST", "/artifacts", { body: { ...BODY, files: [{ path: "a/b", content: "x" }, { path: "a/c", content: "y" }] } })).status, 201, "siblings in one folder are fine");
    await s.call("POST", "/artifacts/demo-one/close");
    for (const body of ["null", "[]", "7", '"x"']) assert.equal((await s.call("POST", "/artifacts/sweep", { body })).status, 400, `sweep with ${body}`);
    assert.equal((await s.call("POST", "/artifacts", { body: "null" })).status, 400);
    assert.equal((await s.call("POST", "/artifacts", { body: { ...BODY, sheet: Buffer.from("nope").toString("base64") } })).status, 400);
    assert.equal((await s.call("POST", "/artifacts", { body: { ...BODY, title: "" } })).status, 400);
    assert.equal((await s.call("POST", "/artifacts", { body: { ...BODY, html: "" } })).status, 400);
    assert.equal((await s.call("POST", "/artifacts", { body: "{not json" })).status, 400);
    assert.deepEqual(readdirSync(s.dir), [], "nothing was written for a refused publish");
  } finally {
    s.stop();
  }
});

test("a thumbnail is rendered into the staged artifact, a supplied thumb.png wins, and a failure is a warning", async () => {
  const rendered = [];
  const s = await start({ thumbnail: async (stage) => { rendered.push(stage); writeFileSync(join(stage, "thumb.png"), PNG); return null; } });
  try {
    await s.call("POST", "/artifacts", { body: BODY });
    assert.equal(rendered.length, 1);
    const thumb = await s.call("GET", "/artifacts/demo-one/thumb", {});
    assert.equal(thumb.status, 200);
    assert.equal(thumb.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await thumb.arrayBuffer()), PNG);
    assert.equal((await (await s.call("GET", "/artifacts")).json()).items[0].hasThumb, true);

    await s.call("POST", "/artifacts", { body: { ...BODY, slug: "demo-two", files: [{ path: "thumb.png", contentBase64: PNG.toString("base64") }] } });
    assert.equal(rendered.length, 1, "no render when a thumb.png was sent");
    await s.call("POST", "/artifacts", { body: { ...BODY, slug: "demo-three", thumbnail: false } });
    assert.equal(rendered.length, 1, "no render when thumbnail is false");
    assert.equal((await s.call("POST", "/artifacts", { body: { ...BODY, slug: "demo-four", thumbnail: "no" } })).status, 400);
  } finally {
    s.stop();
  }
  const f = await start({ thumbnail: async () => "no Chrome on this box" });
  try {
    const res = await (await f.call("POST", "/artifacts", { body: BODY })).json();
    assert.deepEqual(res.warnings, ["no thumb.png: no Chrome on this box"]);
    assert.equal((await f.call("GET", "/artifacts/demo-one/thumb")).status, 404);
  } finally {
    f.stop();
  }
});

test("an external URL in the page is a warning, not a refusal", async () => {
  const s = await start();
  try {
    const res = await (await s.call("POST", "/artifacts", { body: { ...BODY, html: '<link href="https://cdn.example/x.css">' } })).json();
    assert.equal(res.warnings.length, 1);
  } finally {
    s.stop();
  }
});

test("sweep removes the old ones, keeps the new ones and leaves a dry run alone", async () => {
  let clock = Date.parse("2026-10-01T00:00:00Z");
  const s = await start({ now: () => clock });
  try {
    await s.call("POST", "/artifacts", { body: { ...BODY, slug: "old-one" } });
    clock = Date.parse("2026-10-19T00:00:00Z");
    await s.call("POST", "/artifacts", { body: { ...BODY, slug: "new-one" } });
    mkdirSync(join(s.dir, ".tmp-stale"));
    const old = new Date(clock - 3 * 86400_000);
    utimesSync(join(s.dir, ".tmp-stale"), old, old);

    const dry = await (await s.call("POST", "/artifacts/sweep", { body: { days: 14, dryRun: true } })).json();
    assert.deepEqual(dry.removed, ["old-one"]);
    assert.equal(existsSync(join(s.dir, "old-one")), true);
    const real = await (await s.call("POST", "/artifacts/sweep", { body: { days: 14 } })).json();
    assert.deepEqual(real.removed, ["old-one"]);
    assert.deepEqual(real.staging, [".tmp-stale"]);
    assert.deepEqual(readdirSync(s.dir), ["new-one"]);
    assert.equal((await s.call("POST", "/artifacts/sweep", { body: { days: -1 } })).status, 400);
  } finally {
    s.stop();
  }
});

/** A minimal MCP client over the real transport. */
async function mcpClient(base, key = AGENT) {
  let id = 0;
  const post = (body, session) => fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, ...owner(), ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(body) });
  const init = await post({ jsonrpc: "2.0", id: ++id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const session = init.headers.get("mcp-session-id");
  assert.equal(session, null, "stateless: no session id is issued");
  await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session);
  return {
    async list() {
      return (await (await post({ jsonrpc: "2.0", id: ++id, method: "tools/list" }, session)).json()).result.tools;
    },
    async call(name, args) {
      const { result } = await (await post({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }, session)).json();
      return { isError: result.isError, meta: result._meta, text: result.content[0].text, json: result.isError ? null : JSON.parse(result.content[0].text) };
    },
  };
}

test("MCP: tools/list names the four tools and tools/call round-trips publish, list, get and close", async () => {
  const s = await start();
  try {
    const client = await mcpClient(s.base);
    const tools = await client.list();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["close_artifact", "get_artifact", "list_artifacts", "publish_artifact"]);
    for (const t of tools) assert.equal(t.inputSchema.type, "object");

    const published = await client.call("publish_artifact", { slug: "mcp-demo", title: "Via MCP", project: "vera", question: "Q?", html: HTML });
    assert.equal(published.isError, false);
    assert.equal(published.json.url, "https://vera.example.test/artifacts/mcp-demo");
    assert.ok(existsSync(join(s.dir, "mcp-demo", "index.html")), "it landed in the same store the HTTP API reads");
    assert.equal((await (await s.call("GET", "/artifacts")).json()).items[0].by, "agent");

    const [{ createSurface }] = published.meta["org.a2ui/ui"].messages;
    const [card] = createSurface.components;
    assert.deepEqual([card.component, card.title, card.action.event.context.url], ["vera.ObjectPreview", "Via MCP", "/artifacts/mcp-demo"], "a publish draws its preview, whose button opens the artifact");

    const listed = await client.call("list_artifacts", {});
    assert.equal(listed.json.count, 1);
    assert.equal(listed.json.items[0].slug, "mcp-demo");
    const got = await client.call("get_artifact", { slug: "mcp-demo", includeHtml: true });
    assert.equal(got.json.html, HTML);
    assert.equal((await client.call("get_artifact", { slug: "mcp-demo" })).json.html, undefined);

    assert.equal((await client.call("publish_artifact", { slug: "mcp-demo", title: "x", project: "p", question: "q", html: HTML })).isError, true, "an existing id is refused without replace");
    assert.equal((await client.call("get_artifact", { slug: "../etc" })).isError, true);
    assert.equal((await client.call("get_artifact", { slug: "mcp-demo", nope: 1 })).isError, true);
    assert.equal((await client.call("nope", {})).isError, true);

    const closed = await client.call("close_artifact", { slug: "mcp-demo" });
    assert.equal(closed.json.closed, true);
    assert.equal(existsSync(join(s.dir, "mcp-demo")), false);
    assert.equal((await client.call("list_artifacts", {})).json.count, 0);
  } finally {
    s.stop();
  }
});

test("MCP: the endpoint is stateless: no session id is issued or asked for, a stale one is ignored, and a standing stream or a session delete is a 405", async () => {
  const s = await start();
  try {
    const list = (session) => s.call("POST", "/mcp", { headers: session ? { "mcp-session-id": session } : {}, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    // A client that held a session of a process that was stopped and started again carries on: nothing to be lost.
    for (const session of [undefined, "stale-123"]) {
      const answered = await list(session);
      assert.equal(answered.status, 200, `session ${session}`);
      assert.equal((await answered.json()).result.tools.length > 0, true);
    }
    const init = await s.call("POST", "/mcp", { body: { jsonrpc: "2.0", id: 2, method: "initialize", params: {} } });
    assert.equal(init.status, 200);
    assert.equal(init.headers.get("mcp-session-id"), null);
    assert.equal((await s.call("GET", "/mcp")).status, 405, "no standing stream to hold");
    assert.equal((await s.call("DELETE", "/mcp", { headers: { "mcp-session-id": "stale-123" } })).status, 405);
  } finally {
    s.stop();
  }
});

test("MCP: a wrong key never reaches the tools", async () => {
  const s = await start();
  try {
    const noKey = await s.call("POST", "/mcp", { key: "z".repeat(40), body: { jsonrpc: "2.0", id: 1, method: "initialize" } });
    assert.equal(noKey.status, 401);
    assert.equal((await s.call("POST", "/mcp", { key: "z".repeat(40), body: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).status, 401);
  } finally {
    s.stop();
  }
});

test("the thumbnail renders outside the store lock: a close and a seen are not held up behind a slow render", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let started;
  const renderStarted = new Promise((r) => { started = r; });
  const s = await start({ thumbnail: async () => { started(); await gate; return null; } });
  try {
    await s.store.publish({ ...BODY, slug: "demo-two", thumbnail: false });
    const slow = s.call("POST", "/artifacts", { body: BODY });
    await renderStarted;
    const closed = await Promise.race([s.call("POST", "/artifacts/demo-two/close").then((r) => r.status), new Promise((r) => setTimeout(() => r("held up"), 3000))]);
    assert.equal(closed, 200, "the close was not queued behind the render");
    release();
    assert.equal((await slow).status, 201);
    // Two publishes of one id racing: exactly one wins, the other is a 409.
    const race = await Promise.all([s.call("POST", "/artifacts", { body: { ...BODY, slug: "demo-race", thumbnail: false } }), s.call("POST", "/artifacts", { body: { ...BODY, slug: "demo-race", thumbnail: false } })]);
    assert.deepEqual(race.map((r) => r.status).sort(), [201, 409]);
  } finally {
    release();
    s.stop();
  }
});

test("a publish through the service is what the push watcher sees, once, and its close clears the notification", async () => {
  const s = await start();
  try {
    const pushes = [];
    const closed = [];
    const started = Date.now();
    const watch = createArtifactsWatch({
      dir: s.dir,
      statePath: join(s.dir, "..", `pushed-${process.pid}.json`),
      push: async (p) => { pushes.push(p); return { sent: 1 }; },
      close: async (tags) => { closed.push(...tags); },
      words: () => notificationsIn("en"), groupMs: 0,
      startedAt: started,
    });
    await watch.tick();
    assert.equal(pushes.length, 0);
    await s.call("POST", "/artifacts", { body: BODY });
    assert.deepEqual(readManifests(s.dir).map((m) => m.slug), ["demo-one"]);
    await watch.tick();
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].path, "/artifacts/demo-one");
    await s.call("POST", "/artifacts/demo-one/seen");
    await watch.tick();
    assert.equal(pushes.length, 1, "a seen mark does not push again");
    await s.call("POST", "/artifacts/demo-one/close");
    await watch.tick();
    assert.deepEqual(closed, ["artifact-demo-one"]);
    rmSync(join(s.dir, "..", `pushed-${process.pid}.json`), { force: true });
  } finally {
    s.stop();
  }
});

test("an existing artifact written by the old command is listed, opened and closed unchanged", async () => {
  const s = await start();
  try {
    mkdirSync(join(s.dir, "old-style"));
    writeFileSync(join(s.dir, "old-style", "index.html"), HTML);
    writeFileSync(join(s.dir, "old-style", "artifact.json"), JSON.stringify({ slug: "old-style", title: "Old", project: "p", question: "q", createdAt: "2026-10-19T09:11:57Z", by: "x" }));
    const [item] = (await (await s.call("GET", "/artifacts")).json()).items;
    assert.equal(item.slug, "old-style");
    assert.equal(item.seen, false);
    assert.equal((await s.call("POST", "/artifacts/old-style/seen")).status, 200);
    assert.equal(statSync(join(s.dir, "old-style", "artifact.json")).isFile(), true);
    assert.equal(lstatSync(join(s.dir, "old-style")).isDirectory(), true);
    assert.equal((await s.call("POST", "/artifacts/old-style/close")).status, 200);
  } finally {
    s.stop();
  }
});

test("a new artifact carries no run stamp, whatever header or body field names a run", async () => {
  const s = await start();
  try {
    const made = await s.call("POST", "/artifacts", { body: { ...BODY, runId: "forged-run" }, headers: { "x-vera-run": "eng-731" } });
    assert.equal(made.status, 201);
    assert.equal("runId" in JSON.parse(readFileSync(join(s.dir, "demo-one", "artifact.json"), "utf8")), false, "neither the header nor the body is stamped");
    assert.equal("runId" in (await (await s.call("GET", "/artifacts/demo-one")).json()), false);

    const odd = await s.call("POST", "/artifacts", { body: { ...BODY, slug: "demo-two" }, headers: { "x-vera-run": "not a run id!" } });
    assert.equal(odd.status, 201, "the header is no longer read, so it can no longer be refused");

    const mcp = await s.call("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } });
    const sid = mcp.headers.get("mcp-session-id");
    const viaTool = await s.call("POST", "/mcp", { headers: { "mcp-session-id": sid }, body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "publish_artifact", arguments: { ...BODY, slug: "demo-four", runId: "eng-1" } } } });
    assert.match(JSON.stringify(await viaTool.json()), /unknown argument\(s\): runId/, "the model's own tool has no runId to set");
  } finally { s.stop(); }
});

test("a record an earlier release stamped with a run still lists, opens, is seen and closes", async () => {
  const s = await start();
  try {
    mkdirSync(join(s.dir, "stamped"));
    writeFileSync(join(s.dir, "stamped", "index.html"), HTML);
    writeFileSync(join(s.dir, "stamped", "artifact.json"), JSON.stringify({ slug: "stamped", title: "Stamped", project: "p", question: "q", createdAt: "2026-10-19T09:11:57Z", by: "x", runId: "eng-731" }));
    const listed = (await (await s.call("GET", "/artifacts")).json()).items.find((i) => i.slug === "stamped");
    assert.equal(listed.title, "Stamped");
    const one = await s.call("GET", "/artifacts/stamped");
    assert.equal(one.status, 200);
    assert.equal((await one.json()).title, "Stamped");
    assert.equal((await s.call("GET", "/artifacts/stamped?html=1")).status, 200);
    assert.equal((await s.call("POST", "/artifacts/stamped/seen")).status, 200);
    assert.equal((await s.call("POST", "/artifacts/stamped/close")).status, 200);
  } finally { s.stop(); }
});
