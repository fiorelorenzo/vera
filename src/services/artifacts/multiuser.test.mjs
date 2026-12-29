// An artifact belongs to the person it was published for, through the HTTP API, the
// MCP tools and the store. Another person's artifact is "not found" everywhere; an artifact with no stamp is the owner's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { createArtifactStore } from "./store.mjs";
import { createArtifactsServer } from "./http.mjs";
import { artifactsExporters } from "./export.mjs";
import { writeTenant } from "../../shared/multi-user.fixture.mjs";
import { createArtifactsWatch } from "../escalation/artifacts-watch.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";

const BEARER = "b".repeat(40);
const OPERATOR = "o".repeat(40);
const KEYS = testIdentity("t");
const KEY = KEYS.head;
const HTML = "<!doctype html><title>x</title><p>hello</p>";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("a picture")]);
const tenant = {
  access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } },
  roles: [],
  inbox: { senders: [{ name: "o", userId: "uOwner", tokenRef: "T0" }, { name: "a", userId: "uA", tokenRef: "T1" }, { name: "b", userId: "uB", tokenRef: "T2" }] },
};
const idHeader = (uid, email, aud = "artifacts", key = KEY) => ({ [IDENTITY_HEADER]: signIdentity({ uid, email, aud }, key) });
const OWNER = idHeader("uOwner", "owner@example.com");
const A = idHeader("uA", "a@example.com");
const B = idHeader("uB", "b@example.com");
const body = (slug, extra = {}) => ({ slug, title: `Title ${slug}`, project: "vera", question: "A or B?", html: HTML, ...extra });

async function start(t, { t: tn = tenant, now } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "artifacts-multi-"));
  const root = join(dir, "store");
  const access = serviceAccess({ aud: "artifacts", tenant: tn, tenantId: "t" });
  const store = createArtifactStore({ dir: root, access, ...(now ? { now } : {}) });
  const server = createArtifactsServer({ store, key: () => BEARER, operatorKey: () => OPERATOR, maxBytes: 1024 * 1024, access });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const rest = (who, method, path, payload, key = BEARER) =>
    fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, ...(payload === undefined ? {} : { "content-type": "application/json" }), ...(who ?? {}) }, body: payload === undefined ? undefined : JSON.stringify(payload) });
  /** An MCP session as `who`: the header goes on every call, the way the head's transport signs it. */
  let rpcId = 0;
  const post = (who, msg, session, key = BEARER) =>
    fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, ...(who ?? {}), ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(msg) });
  const init = await post(null, { jsonrpc: "2.0", id: ++rpcId, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const session = init.headers.get("mcp-session-id");
  const tool = async (who, name, args = {}, key = BEARER) => {
    const res = await post(who, { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }, session, key);
    const { result } = await res.json();
    return { isError: result.isError, text: result.content[0].text };
  };
  return { dir, root, store, access, rest, tool, base };
}

test("each person lists, opens, marks seen and closes only their own, over HTTP and over MCP", async (t) => {
  const s = await start(t);
  assert.equal((await s.rest(A, "POST", "/artifacts", body("a-sketch"))).status, 201);
  assert.equal((await s.tool(B, "publish_artifact", body("b-sketch"))).isError, false);

  const listA = await (await s.rest(A, "GET", "/artifacts")).json();
  assert.deepEqual(listA.items.map((i) => i.slug), ["a-sketch"]);
  assert.equal(JSON.stringify(listA).includes("userId"), false, "the stamp is not shown");
  assert.deepEqual(JSON.parse((await s.tool(B, "list_artifacts")).text).items.map((i) => i.slug), ["b-sketch"]);

  // B reaches nothing of A's, and every refusal reads as an id that never existed.
  const missing = await s.rest(B, "GET", "/artifacts/never-was");
  assert.equal(missing.status, 404);
  const missingBody = await missing.json();
  for (const [method, path] of [["GET", "/artifacts/a-sketch"], ["GET", "/artifacts/a-sketch?html=1"], ["POST", "/artifacts/a-sketch/seen"], ["POST", "/artifacts/a-sketch/close"]]) {
    const res = await s.rest(B, method, path, method === "POST" ? {} : undefined);
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.deepEqual((await res.json()).error.code, missingBody.error.code);
  }
  assert.equal((await s.rest(B, "GET", "/artifacts/a-sketch/thumb")).status, 404);
  for (const [name, args] of [["get_artifact", { slug: "a-sketch" }], ["get_artifact", { slug: "a-sketch", includeHtml: true }], ["close_artifact", { slug: "a-sketch" }]]) {
    const theirs = await s.tool(B, name, args);
    const gone = await s.tool(B, name, { ...args, slug: "never-was" });
    assert.equal(theirs.isError, true, name);
    assert.equal(theirs.text.replace("a-sketch", "X"), gone.text.replace("never-was", "X"), `${name} answers like an unknown id`);
  }

  // Nothing of A's changed: still there, still unseen, not closed.
  const one = await (await s.rest(A, "GET", "/artifacts/a-sketch")).json();
  assert.equal(one.seen, false);
  assert.equal(existsSync(join(s.root, "a-sketch")), true);
  assert.equal((await s.rest(A, "POST", "/artifacts/a-sketch/seen", {})).status, 200);
  assert.equal((await s.tool(A, "close_artifact", { slug: "a-sketch" })).isError, false);
  assert.equal(existsSync(join(s.root, "a-sketch")), false);
  assert.equal(existsSync(join(s.root, "b-sketch")), true, "A's close did not touch B's");
});

test("a thumbnail is served only to the person it belongs to", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", body("a-thumb", { files: [{ path: "thumb.png", contentBase64: PNG.toString("base64") }] }));
  const mine = await s.rest(A, "GET", "/artifacts/a-thumb/thumb");
  assert.equal(mine.status, 200);
  assert.equal(Buffer.from(await mine.arrayBuffer()).equals(PNG), true);
  assert.equal((await s.rest(B, "GET", "/artifacts/a-thumb/thumb")).status, 404);
});

test("a publish is stamped with the signed identity, and no body or argument can name another user", async (t) => {
  const s = await start(t);
  const res = await s.rest(A, "POST", "/artifacts", body("a-stamped", { userId: "uB", user: "uB" }));
  assert.equal(res.status, 201);
  assert.equal(JSON.parse(readFileSync(join(s.root, "a-stamped", "artifact.json"), "utf8")).userId, "uA");
  const viaTool = await s.tool(A, "publish_artifact", body("a-tool", { userId: "uB" }));
  assert.equal(viaTool.isError, true);
  assert.match(viaTool.text, /unknown argument/);
  assert.equal(existsSync(join(s.root, "a-tool")), false);
  // The owner's publish is stamped with the owner's id: from here on it is the owner's by stamp, not only by default.
  await s.rest(OWNER, "POST", "/artifacts", body("o-stamped"));
  assert.equal(JSON.parse(readFileSync(join(s.root, "o-stamped", "artifact.json"), "utf8")).userId, "uOwner");
});

test("an id another person holds is taken, with or without replace, and the artifact is not touched", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", body("shared-id", { title: "A's" }));
  for (const replace of [false, true]) {
    const res = await s.rest(B, "POST", "/artifacts", body("shared-id", { title: "B's", replace }));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, "exists");
  }
  const viaTool = await s.tool(B, "publish_artifact", body("shared-id", { title: "B's", replace: true }));
  assert.equal(viaTool.isError, true);
  assert.match(viaTool.text, /^exists:/);
  assert.equal((await (await s.rest(A, "GET", "/artifacts/shared-id")).json()).title, "A's");
  // The person may replace their own, and the stamp stays theirs.
  assert.equal((await s.rest(A, "POST", "/artifacts", body("shared-id", { title: "A's again", replace: true }))).status, 201);
  assert.equal(JSON.parse(readFileSync(join(s.root, "shared-id", "artifact.json"), "utf8")).userId, "uA");
});

test("an artifact with no stamp is nobody's, the owner's included", async (t) => {
  const s = await start(t);
  const legacy = join(s.root, "old-one");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "index.html"), HTML);
  writeFileSync(join(legacy, "artifact.json"), JSON.stringify({ slug: "old-one", title: "Old", project: "p", question: "q", by: "agent", createdAt: "2026-01-01T00:00:00Z" }));
  for (const who of [OWNER, A]) {
    assert.deepEqual((await (await s.rest(who, "GET", "/artifacts")).json()).items, []);
    assert.equal((await s.rest(who, "GET", "/artifacts/old-one")).status, 404);
    assert.equal((await s.rest(who, "POST", "/artifacts/old-one/close", {})).status, 404);
    assert.equal((await s.rest(who, "POST", "/artifacts", body("old-one", { replace: true }))).status, 409, "and nobody replaces it");
  }
});

test("a call with no identity, a forged one, or one minted for another service is refused", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", body("a-sketch"));
  const forged = idHeader("uA", "a@example.com", "artifacts", { ...KEY, kid: "0".repeat(16) });
  const other = idHeader("uA", "a@example.com", "dispatch");
  for (const who of [null, forged, other, { [IDENTITY_HEADER]: "" }]) {
    for (const [method, path] of [["GET", "/artifacts"], ["GET", "/artifacts/a-sketch"], ["POST", "/artifacts/a-sketch/close"], ["POST", "/artifacts/sweep"]]) {
      assert.equal((await s.rest(who, method, path, method === "POST" ? {} : undefined)).status, 401, `${method} ${path}`);
    }
    assert.equal((await s.tool(who, "list_artifacts")).isError, true);
    assert.equal((await s.tool(who, "publish_artifact", body("sneaky"))).isError, true);
  }
  assert.equal((await s.rest(null, "GET", "/artifacts")).status, 401);
  assert.equal(existsSync(join(s.root, "sneaky")), false);
  assert.equal(existsSync(join(s.root, "a-sketch")), true);
});

test("a sweep a person asks for only reaches their own, the service's own hourly sweep reaches all", async (t) => {
  let clock = Date.parse("2026-10-01T00:00:00Z");
  const s = await start(t, { now: () => clock });
  await s.rest(A, "POST", "/artifacts", body("a-old"));
  await s.rest(B, "POST", "/artifacts", body("b-old"));
  clock += 15 * 86400 * 1000;
  const asA = await (await s.rest(A, "POST", "/artifacts/sweep", { days: 1 })).json();
  assert.deepEqual([asA.removed, asA.kept], [["a-old"], 0], "A's report names only A's");
  assert.equal(existsSync(join(s.root, "b-old")), true, "and B's is still there");
  assert.deepEqual((await s.store.sweep({ days: 1 })).removed, ["b-old"]);
});

test("the push of a new artifact goes to its person's devices only, and its close to the same devices", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", body("a-pushed"));
  await s.rest(B, "POST", "/artifacts", body("b-pushed"));
  const legacy = join(s.root, "old-pushed");
  mkdirSync(legacy);
  writeFileSync(join(legacy, "index.html"), HTML);
  writeFileSync(join(legacy, "artifact.json"), JSON.stringify({ slug: "old-pushed", title: "Old", project: "p", question: "q", by: "agent", createdAt: new Date().toISOString() }));
  const pushes = [];
  const closes = [];
  const w = createArtifactsWatch({
    dir: s.root,
    statePath: join(s.dir, "pushed.json"),
    push: async (payload, opts) => { pushes.push([payload.tag, opts.userId]); return { sent: 1 }; },
    close: async (tags, opts) => { closes.push([tags, opts.userId]); },
    words: () => notificationsIn("en"), groupMs: 0,
    startedAt: Date.now(),
  });
  await w.tick();
  assert.deepEqual(pushes.sort(), [["artifact-a-pushed", "uA"], ["artifact-b-pushed", "uB"]]);
  await s.rest(A, "POST", "/artifacts/a-pushed/close", {});
  await s.rest(B, "POST", "/artifacts/b-pushed/close", {});
  await w.tick();
  assert.deepEqual(closes.map(([tags, uid]) => [[...tags], uid]).sort((x, y) => String(x[1]).localeCompare(String(y[1]))), [[["artifact-a-pushed"], "uA"], [["artifact-b-pushed"], "uB"]]);
});

test("the operator key acts as the owner: the owner's records, nobody else's, over HTTP and MCP", async (t) => {
  const s = await start(t);
  const legacy = join(s.root, "old-one");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "index.html"), HTML);
  writeFileSync(join(legacy, "artifact.json"), JSON.stringify({ slug: "old-one", title: "Old", project: "p", question: "q", by: "agent", createdAt: "2026-01-01T00:00:00Z", userId: "uOwner" }));
  await s.rest(OWNER, "POST", "/artifacts", body("owner-made"));
  await s.rest(A, "POST", "/artifacts", body("a-sketch"));
  const op = (method, path, payload) => s.rest(null, method, path, payload, OPERATOR);

  assert.deepEqual((await (await op("GET", "/artifacts")).json()).items.map((i) => i.slug).sort(), ["old-one", "owner-made"]);
  assert.deepEqual(JSON.parse((await s.tool(null, "list_artifacts", {}, OPERATOR)).text).items.map((i) => i.slug).sort(), ["old-one", "owner-made"]);
  // Not another person's: not found, nothing changed, and an id of theirs is taken.
  assert.equal((await op("GET", "/artifacts/a-sketch")).status, 404);
  assert.equal((await op("POST", "/artifacts/a-sketch/seen", {})).status, 404);
  assert.equal((await op("POST", "/artifacts/a-sketch/close", {})).status, 404);
  assert.equal((await s.tool(null, "close_artifact", { slug: "a-sketch" }, OPERATOR)).isError, true);
  assert.equal((await s.tool(null, "get_artifact", { slug: "a-sketch" }, OPERATOR)).isError, true);
  assert.equal((await op("POST", "/artifacts", body("a-sketch", { replace: true }))).status, 409);
  assert.equal(existsSync(join(s.root, "a-sketch")), true);
  // Its own publish is the owner's: stamped with the owner's id, listed to the head's owner, closed by the head's owner.
  assert.equal((await op("POST", "/artifacts", body("op-made"))).status, 201);
  assert.equal(JSON.parse(readFileSync(join(s.root, "op-made", "artifact.json"), "utf8")).userId, "uOwner");
  assert.equal((await s.tool(null, "publish_artifact", body("op-tool"), OPERATOR)).isError, false);
  assert.deepEqual((await (await s.rest(OWNER, "GET", "/artifacts")).json()).items.map((i) => i.slug).sort(), ["old-one", "op-made", "op-tool", "owner-made"]);
  assert.deepEqual((await (await s.rest(B, "GET", "/artifacts")).json()).items, []);
  // The owner's artifact the head made is the operator's too, and the operator may replace and close it.
  assert.equal((await op("POST", "/artifacts", body("owner-made", { replace: true }))).status, 201);
  assert.equal((await op("POST", "/artifacts/owner-made/close", {})).status, 200);
  assert.equal((await s.tool(null, "close_artifact", { slug: "old-one" }, OPERATOR)).isError, false);
});

test("the operator key is the owner whatever identity header comes with it, and a wrong key is refused", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", body("a-sketch"));
  const withA = await s.rest(A, "GET", "/artifacts", undefined, OPERATOR);
  assert.deepEqual((await withA.json()).items, [], "A's identity beside the operator key does not make it A");
  assert.equal((await s.rest(null, "GET", "/artifacts", undefined, "x".repeat(40))).status, 401);
  const mcp = await fetch(`${s.base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${"x".repeat(40)}` }, body: "{}" });
  assert.equal(mcp.status, 401);
});

test("the head's key without an identity stays refused with several users, and the operator key is not the head's", async (t) => {
  const s = await start(t);
  assert.equal((await s.rest(null, "GET", "/artifacts")).status, 401);
  assert.equal((await s.tool(null, "list_artifacts")).isError, true);
  assert.equal((await s.rest(null, "POST", "/artifacts", body("sneaky"))).status, 401);
  assert.equal(existsSync(join(s.root, "sneaky")), false);
  // Both keys the same value: the head's reading wins, so it still needs an identity.
  const dir = mkdtempSync(join(tmpdir(), "artifacts-same-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const access = serviceAccess({ aud: "artifacts", tenant, tenantId: "t" });
  const same = createArtifactsServer({ store: createArtifactStore({ dir, access }), key: () => BEARER, operatorKey: () => BEARER, maxBytes: 1024, access });
  await new Promise((resolve) => same.listen(0, "127.0.0.1", resolve));
  t.after(() => { same.close(); same.closeAllConnections(); });
  const res = await fetch(`http://127.0.0.1:${same.address().port}/artifacts`, { headers: { authorization: `Bearer ${BEARER}` } });
  assert.equal(res.status, 401);
});

test("the real service creates its operator key beside the bearer key, 0600, different, and serves it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "artifacts-operator-"));
  writeTenant(join(dir, "tenant"));
  const child = spawn(process.execPath, [new URL("./server.mjs", import.meta.url).pathname, "--port", "0"], {
    env: { PATH: process.env.PATH, HOME: dir, ARTIFACTS_DIR: join(dir, "store"), ARTIFACTS_TOKEN_FILE: join(dir, "creds", "artifacts.token"), VERA_TENANT_DIR: join(dir, "tenant") },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  const port = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (c) => { out += c; const m = out.match(/"port":(\d+)/); if (m) resolve(Number(m[1])); });
    child.once("exit", () => reject(new Error(`service exited: ${out}`)));
  });
  const operatorFile = join(dir, "creds", "artifacts-operator.token");
  assert.equal(statSync(operatorFile).mode & 0o777, 0o600);
  const operator = readFileSync(operatorFile, "utf8").trim();
  const head = readFileSync(join(dir, "creds", "artifacts.token"), "utf8").trim();
  assert.ok(operator.length >= 32 && operator !== head);
  assert.equal((await fetch(`http://127.0.0.1:${port}/artifacts`, { headers: { authorization: `Bearer ${operator}` } })).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/artifacts`, { headers: { authorization: `Bearer ${head}` } })).status, 401, "the head's key alone names nobody");
  assert.equal((await fetch(`http://127.0.0.1:${port}/artifacts`, { headers: { authorization: "Bearer nope" } })).status, 401);
});

// An artifact is private until its owner shares it; a person it is shared with reads it and nothing else.
const shareBody = (extra = {}) => body("a-share", { questions: [{ id: "q1", text: "Pick one", options: ["red", "blue"] }], files: [{ path: "thumb.png", contentBase64: PNG.toString("base64") }], ...extra });

test("a person an artifact is shared with finds and opens it, and a third person gets not found on every route", async (t) => {
  const s = await start(t);
  assert.equal((await s.rest(A, "POST", "/artifacts", shareBody())).status, 201);
  // Private by default: B sees nothing yet.
  assert.deepEqual((await (await s.rest(B, "GET", "/artifacts")).json()).items, []);
  assert.equal((await s.rest(B, "GET", "/artifacts/a-share")).status, 404);

  const shared = await s.rest(A, "POST", "/artifacts/a-share/share", { users: ["uB"] });
  assert.equal(shared.status, 200);
  assert.deepEqual((await shared.json()).share, { everyone: false, users: ["uB"] });

  const list = await (await s.rest(B, "GET", "/artifacts")).json();
  assert.deepEqual(list.items.map((i) => [i.slug, i.role]), [["a-share", "reader"]]);
  const one = await (await s.rest(B, "GET", "/artifacts/a-share?html=1")).json();
  assert.equal(one.html, HTML);
  assert.equal(one.total, 1);
  assert.equal((await s.rest(B, "GET", "/artifacts/a-share/thumb")).status, 200);
  assert.equal((await s.rest(B, "POST", "/artifacts/a-share/seen", {})).status, 200);
  assert.equal(JSON.parse((await s.tool(B, "get_artifact", { slug: "a-share" })).text).role, "reader");
  assert.deepEqual(JSON.parse((await s.tool(B, "list_artifacts")).text).items.map((i) => i.slug), ["a-share"]);

  // The owner of the installation is a third person here: nothing of A's is theirs, shared with B or not.
  assert.deepEqual((await (await s.rest(OWNER, "GET", "/artifacts")).json()).items, []);
  const never = await (await s.rest(OWNER, "GET", "/artifacts/never-was")).json();
  for (const [method, path, payload] of [
    ["GET", "/artifacts/a-share"], ["GET", "/artifacts/a-share?html=1"], ["GET", "/artifacts/a-share/thumb"],
    ["POST", "/artifacts/a-share/seen", {}], ["POST", "/artifacts/a-share/answers", { answers: { q1: "red" } }],
    ["POST", "/artifacts/a-share/posted", {}], ["POST", "/artifacts/a-share/close", {}], ["POST", "/artifacts/a-share/share", { everyone: true }],
  ]) {
    const res = await s.rest(OWNER, method, path, payload);
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal((await res.json()).error.code, never.error.code);
  }
  assert.equal((await s.tool(OWNER, "get_artifact", { slug: "a-share" })).isError, true);
  assert.equal((await s.tool(OWNER, "close_artifact", { slug: "a-share" })).isError, true);
  assert.equal(JSON.parse(readFileSync(join(s.root, "a-share", "artifact.json"), "utf8").toString()).share.everyone, false, "nobody else's share call changed it");
});

test("unsharing takes access back on the next call, and everyone opens it for a person who is not named", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", shareBody());
  await s.rest(A, "POST", "/artifacts/a-share/share", { users: ["uB"] });
  assert.equal((await s.rest(B, "GET", "/artifacts/a-share")).status, 200);
  // Replaced wholesale: an empty share is private again, and the stored field is gone, not an empty one.
  const none = await (await s.rest(A, "POST", "/artifacts/a-share/share", {})).json();
  assert.deepEqual(none.share, { everyone: false, users: [] });
  assert.equal("share" in JSON.parse(readFileSync(join(s.root, "a-share", "artifact.json"), "utf8")), false);
  assert.equal((await s.rest(B, "GET", "/artifacts/a-share")).status, 404);
  assert.equal((await s.rest(B, "GET", "/artifacts/a-share/thumb")).status, 404);
  assert.deepEqual((await (await s.rest(B, "GET", "/artifacts")).json()).items, []);

  // Everyone: the owner of the installation, named nowhere, now reads it; turning it off removes that.
  assert.equal((await s.rest(A, "POST", "/artifacts/a-share/share", { everyone: true })).status, 200);
  for (const who of [B, OWNER]) assert.equal((await s.rest(who, "GET", "/artifacts/a-share")).status, 200);
  assert.equal((await s.rest(A, "POST", "/artifacts/a-share/share", { everyone: false })).status, 200);
  for (const who of [B, OWNER]) assert.equal((await s.rest(who, "GET", "/artifacts/a-share")).status, 404);
});

test("a grant on one artifact opens none of its owner's others", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", shareBody());
  await s.rest(A, "POST", "/artifacts", body("a-private"));
  await s.rest(A, "POST", "/artifacts/a-share/share", { users: ["uB"] });
  assert.equal((await s.rest(B, "GET", "/artifacts/a-share")).status, 200);
  assert.equal((await s.rest(B, "GET", "/artifacts/a-private")).status, 404);
  assert.equal((await s.tool(B, "get_artifact", { slug: "a-private" })).isError, true);
  assert.deepEqual((await (await s.rest(B, "GET", "/artifacts")).json()).items.map((i) => i.slug), ["a-share"]);
});

test("a reader cannot answer, mark posted, close, share or sweep; they see the questions and answers read only", async (t) => {
  let clock = Date.parse("2026-10-01T10:00:00Z");
  const s = await start(t, { now: () => clock });
  await s.rest(A, "POST", "/artifacts", shareBody());
  await s.rest(A, "POST", "/artifacts/a-share/share", { users: ["uB"] });
  assert.equal((await s.rest(A, "POST", "/artifacts/a-share/answers", { answers: { q1: "red" } })).status, 200);

  for (const [path, payload] of [
    ["/artifacts/a-share/answers", { answers: { q1: "blue" } }],
    ["/artifacts/a-share/posted", {}],
    ["/artifacts/a-share/close", {}],
    ["/artifacts/a-share/share", { everyone: true, users: ["uB"], userId: "uA" }],
  ]) {
    const res = await s.rest(B, "POST", path, payload);
    assert.equal(res.status, 403, path);
    assert.equal((await res.json()).error.code, "read_only");
  }
  const viaTool = await s.tool(B, "close_artifact", { slug: "a-share" });
  assert.equal(viaTool.isError, true);
  assert.match(viaTool.text, /^read_only: /);

  const seenByReader = JSON.parse((await s.tool(B, "get_artifact", { slug: "a-share" })).text);
  assert.deepEqual(seenByReader.questions.map((q) => [q.id, q.answer?.value]), [["q1", "red"]], "the answer is read, and the refused write changed nothing");
  assert.equal(seenByReader.complete, true);
  assert.deepEqual((await (await s.rest(A, "GET", "/artifacts/a-share")).json()).share, { everyone: false, users: ["uB"] });

  // The sweep a person asks for never reaches an artifact they only read.
  clock += 30 * 86400 * 1000;
  const swept = await (await s.rest(B, "POST", "/artifacts/sweep", {})).json();
  assert.deepEqual(swept.removed, []);
  assert.equal(existsSync(join(s.root, "a-share")), true);
  assert.deepEqual((await (await s.rest(A, "POST", "/artifacts/sweep", {})).json()).removed, ["a-share"]);
});

test("a reader's seen is their own, the owner's is untouched, and only the owner's view carries the share", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", shareBody({ conversationId: "c0ffee00-1111-4222-8333-444455556666" }));
  await s.rest(A, "POST", "/artifacts/a-share/share", { users: ["uB"] });
  assert.equal((await (await s.rest(B, "GET", "/artifacts/a-share")).json()).seen, false);
  assert.equal((await s.rest(B, "POST", "/artifacts/a-share/seen", {})).status, 200);
  const first = JSON.parse(readFileSync(join(s.root, "a-share", "artifact.json"), "utf8")).seenBy.uB;
  assert.ok(first);
  await s.rest(B, "POST", "/artifacts/a-share/seen", {});
  assert.equal(JSON.parse(readFileSync(join(s.root, "a-share", "artifact.json"), "utf8")).seenBy.uB, first, "the first opening is kept");

  const reader = await (await s.rest(B, "GET", "/artifacts/a-share")).json();
  assert.equal(reader.seen, true);
  assert.equal(reader.role, "reader");
  for (const hidden of ["share", "userId", "seenBy", "conversationId", "runId", "postDue"]) assert.equal(hidden in reader, false, hidden);
  const owner = await (await s.rest(A, "GET", "/artifacts/a-share")).json();
  assert.equal(owner.role, "owner");
  assert.equal(owner.seen, false, "a reader opening it is not the owner opening it");
  assert.equal(owner.seenAt, null);
  assert.deepEqual(owner.share, { everyone: false, users: ["uB"] });
  assert.equal("userId" in owner, false);
  assert.equal(owner.conversationId, "c0ffee00-1111-4222-8333-444455556666", "the owner keeps the conversation their answers go to");
  assert.equal(JSON.parse((await s.tool(A, "list_artifacts")).text).items[0].shared, true);
  assert.equal("shared" in JSON.parse((await s.tool(B, "list_artifacts")).text).items[0], false);
});

test("a reader's first opening is always recorded: the book keeps the latest hundred, dropping the oldest", async (t) => {
  let clock = Date.parse("2026-10-30T10:00:00Z");
  const s = await start(t, { now: () => (clock += 1000) });
  await s.rest(A, "POST", "/artifacts", shareBody());
  await s.rest(A, "POST", "/artifacts/a-share/share", { everyone: true });
  const reader = (i) => ({ userId: `r${i}`, email: `r${i}@example.com`, isOwner: false, via: "identity" });
  for (let i = 0; i < 101; i += 1) assert.equal((await s.store.seen("a-share", reader(i))).seen, true);
  const book = JSON.parse(readFileSync(join(s.root, "a-share", "artifact.json"), "utf8")).seenBy;
  assert.equal(Object.keys(book).length, 100);
  assert.equal("r0" in book, false, "the oldest is the one that went");
  assert.equal("r100" in book, true);
  const late = await s.store.get("a-share", {}, reader(100));
  assert.equal(late.role, "reader");
  assert.equal(late.seen, true);
  // The first opening is kept: opening again changes nothing.
  assert.equal((await s.store.seen("a-share", reader(100))).seenAt, book.r100);
  // The dropped reader opens it again: recorded again, now as the newest.
  assert.equal((await s.store.seen("a-share", reader(0))).seen, true);
  assert.equal("r1" in JSON.parse(readFileSync(join(s.root, "a-share", "artifact.json"), "utf8")).seenBy, false);
});

test("a manifest with no room left makes room for a reader's opening by dropping the oldest ones", async (t) => {
  let clock = Date.parse("2026-10-30T10:00:00Z");
  const s = await start(t, { now: () => (clock += 1000) });
  await s.rest(A, "POST", "/artifacts", shareBody());
  await s.rest(A, "POST", "/artifacts/a-share/share", { everyone: true });
  const reader = (i) => ({ userId: `reader-${i}`, email: `r${i}@example.com`, isOwner: false, via: "identity" });
  for (let i = 0; i < 6; i += 1) await s.store.seen("a-share", reader(i));
  // Fill the file to within a few bytes of the cap with something that is not the book.
  const file = join(s.root, "a-share", "artifact.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.pad = "";
  manifest.pad = "x".repeat(16 * 1024 - Buffer.byteLength(`${JSON.stringify(manifest, null, 2)}\n`) - 10);
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  assert.ok(Buffer.byteLength(readFileSync(file)) <= 16 * 1024);
  const answer = await s.store.seen("a-share", reader(6));
  assert.equal(answer.seen, true, "recorded, not skipped");
  const kept = JSON.parse(readFileSync(file, "utf8")).seenBy;
  assert.equal("reader-6" in kept, true);
  assert.equal("reader-0" in kept, false, "the oldest went to make room");
  assert.ok(Object.keys(kept).length >= 1 && Object.keys(kept).length < 7);
  assert.ok(Buffer.byteLength(readFileSync(file)) <= 16 * 1024);
});

test("publishing over a shared id starts a private artifact, and a reader cannot take the id", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", shareBody());
  await s.rest(A, "POST", "/artifacts/a-share/share", { users: ["uB"] });
  await s.rest(B, "POST", "/artifacts/a-share/seen", {});
  for (const replace of [false, true]) {
    const res = await s.rest(B, "POST", "/artifacts", shareBody({ title: "B's", replace }));
    assert.equal(res.status, 409, "an id a person can only read is taken");
    assert.equal((await res.json()).error.code, "exists");
  }
  assert.equal((await (await s.rest(A, "GET", "/artifacts/a-share")).json()).title, "Title a-share");

  assert.equal((await s.rest(A, "POST", "/artifacts", shareBody({ replace: true }))).status, 201);
  const manifest = JSON.parse(readFileSync(join(s.root, "a-share", "artifact.json"), "utf8"));
  assert.equal("share" in manifest || "seenBy" in manifest, false);
  assert.equal((await s.rest(B, "GET", "/artifacts/a-share")).status, 404);
});

test("a forged identity cannot share, a body cannot name the owner, and a bad share is refused whole", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", shareBody());
  const forged = idHeader("uA", "a@example.com", "artifacts", { ...KEY, kid: "0".repeat(16) });
  const otherAudience = idHeader("uA", "a@example.com", "pages");
  for (const who of [forged, otherAudience, null]) {
    const res = await s.rest(who, "POST", "/artifacts/a-share/share", { everyone: true });
    assert.equal(res.status, 401);
  }
  assert.equal("share" in JSON.parse(readFileSync(join(s.root, "a-share", "artifact.json"), "utf8")), false);

  // The owner is whoever signs the call: a `userId` in the body is not read, and the owner's own id is not a reader of their own artifact.
  const res = await s.rest(A, "POST", "/artifacts/a-share/share", { userId: "uB", users: ["uA", "uB", "uB"] });
  assert.deepEqual((await res.json()).share, { everyone: false, users: ["uB"] });
  assert.equal(JSON.parse(readFileSync(join(s.root, "a-share", "artifact.json"), "utf8")).userId, "uA");
  const asB = await s.rest(B, "POST", "/artifacts/a-share/share", { userId: "uA", everyone: true });
  assert.equal(asB.status, 403, "naming the owner in the body does not make the caller the owner");

  for (const bad of [{ everyone: "yes" }, { users: "uB" }, { users: ["not a user id!"] }, { users: [7] }, { users: Array.from({ length: 51 }, (_, i) => `u${i}`) }]) {
    const refused = await s.rest(A, "POST", "/artifacts/a-share/share", bad);
    assert.equal(refused.status, 400, JSON.stringify(bad).slice(0, 40));
    assert.equal((await refused.json()).error.code, "invalid_field");
  }
  assert.deepEqual((await (await s.rest(A, "GET", "/artifacts/a-share")).json()).share, { everyone: false, users: ["uB"] }, "a refused share leaves the last one in place");
});

// The public view-only link is the owner's to turn on and off, and only the service writes it.
const stored = (s, slug) => JSON.parse(readFileSync(join(s.root, slug, "artifact.json"), "utf8"));
const setPublic = (s, who, slug, payload) => s.rest(who, "POST", `/artifacts/${slug}/public`, payload);

test("the owner turns the public link on and off: one stable secret while it is on, a new one after it was off", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", shareBody());
  assert.equal((await (await s.rest(A, "GET", "/artifacts/a-share")).json()).public, false);

  const on = await (await setPublic(s, A, "a-share", { enabled: true })).json();
  assert.equal(on.public, true);
  assert.match(on.publicToken, /^[A-Za-z0-9_-]{32}$/, "24 random bytes, base64url: 192 bits");
  assert.equal(stored(s, "a-share").publicToken, on.publicToken);
  assert.equal((await (await setPublic(s, A, "a-share", { enabled: true })).json()).publicToken, on.publicToken, "asking again does not rotate it");
  assert.equal((await (await s.rest(A, "GET", "/artifacts/a-share")).json()).publicToken, on.publicToken);
  for (const view of [await (await s.rest(A, "GET", "/artifacts")).json(), JSON.parse((await s.tool(A, "list_artifacts")).text), JSON.parse((await s.tool(A, "get_artifact", { slug: "a-share" })).text)]) {
    assert.equal(JSON.stringify(view).includes(on.publicToken), false, "no list and no tool result carries the secret");
  }
  assert.equal((await (await s.rest(A, "GET", "/artifacts")).json()).items[0].public, true);

  const off = await (await setPublic(s, A, "a-share", { enabled: false })).json();
  assert.equal(off.public, false);
  assert.equal("publicToken" in off, false);
  assert.equal("publicToken" in stored(s, "a-share"), false, "the field is gone, not emptied");
  const again = await (await setPublic(s, A, "a-share", { enabled: true })).json();
  assert.notEqual(again.publicToken, on.publicToken);
  // Sharing inside Vera is another field and does not touch the link.
  await s.rest(A, "POST", "/artifacts/a-share/share", { everyone: true });
  assert.equal(stored(s, "a-share").publicToken, again.publicToken);
});

test("a public link ends 90 days after it is made, unless its owner removes the end, and renewing gives it back", async (t) => {
  let now = Date.parse("2027-01-01T00:00:00Z");
  const s = await start(t, { now: () => now });
  await s.rest(A, "POST", "/artifacts", shareBody({ expiresInDays: null }));
  const on = await (await setPublic(s, A, "a-share", { enabled: true })).json();
  assert.equal(on.publicExpiresAt, "2027-04-01T00:00:00Z");
  const kept = await (await setPublic(s, A, "a-share", { enabled: true, expires: false })).json();
  assert.equal("publicExpiresAt" in kept, false);
  assert.equal(kept.publicToken, on.publicToken, "the address does not change");
  await setPublic(s, A, "a-share", { enabled: true, expires: true });
  now = Date.parse("2027-06-01T00:00:00Z");
  assert.equal((await (await s.rest(A, "GET", "/artifacts/a-share")).json()).public, false, "a link past its end is not public");
  const renewed = await (await setPublic(s, A, "a-share", { enabled: true, expires: true })).json();
  assert.equal(renewed.publicExpiresAt, "2027-08-30T00:00:00Z");
  await setPublic(s, A, "a-share", { enabled: false });
  assert.equal("publicExpiresAt" in stored(s, "a-share"), false);
});

test("nobody but the owner turns the link on or off, and a person it is shared with is told whether it is public but never the secret", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", shareBody());
  await s.rest(A, "POST", "/artifacts/a-share/share", { users: ["uB"] });
  const { publicToken } = await (await setPublic(s, A, "a-share", { enabled: true })).json();

  const refused = await setPublic(s, B, "a-share", { enabled: false });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).error.code, "read_only");
  assert.equal(stored(s, "a-share").publicToken, publicToken, "a reader's attempt changed nothing");
  const missing = await (await setPublic(s, OWNER, "never-was", { enabled: true })).json();
  const third = await setPublic(s, OWNER, "a-share", { enabled: false });
  assert.equal(third.status, 404);
  assert.equal((await third.json()).error.code, missing.error.code);
  assert.equal(stored(s, "a-share").publicToken, publicToken);

  for (const view of [await (await s.rest(B, "GET", "/artifacts/a-share")).json(), (await (await s.rest(B, "GET", "/artifacts")).json()).items[0], JSON.parse((await s.tool(B, "get_artifact", { slug: "a-share" })).text), JSON.parse((await s.tool(B, "list_artifacts")).text).items[0]]) {
    assert.equal(JSON.stringify(view).includes(publicToken), false);
  }
  assert.equal((await (await s.rest(B, "GET", "/artifacts/a-share")).json()).public, true);
  // The identity decides: a body that names an owner changes nothing.
  assert.equal((await setPublic(s, B, "a-share", { enabled: false, userId: "uA" })).status, 403);
});

test("the link needs a boolean, closing the artifact takes it with it, and a replaced artifact starts private", async (t) => {
  const s = await start(t);
  await s.rest(A, "POST", "/artifacts", shareBody());
  for (const payload of [{}, { enabled: "true" }, { enabled: 1 }, { enabled: null }]) {
    assert.equal((await setPublic(s, A, "a-share", payload)).status, 400, JSON.stringify(payload));
  }
  assert.equal("publicToken" in stored(s, "a-share"), false);
  await setPublic(s, A, "a-share", { enabled: true });
  assert.equal((await s.rest(A, "POST", "/artifacts", shareBody({ replace: true }))).status, 201);
  assert.equal("publicToken" in stored(s, "a-share"), false, "a new version is not public until its owner says so");
  await setPublic(s, A, "a-share", { enabled: true });
  assert.equal((await s.rest(A, "POST", "/artifacts/a-share/close", {})).status, 200);
  assert.equal(existsSync(join(s.root, "a-share")), false);
  assert.equal((await setPublic(s, A, "a-share", { enabled: true })).status, 404);
});

// A guest (a head account from outside the installation, LOR-1473) is never signed for: what a request in its name can carry is no identity,
// or one forged with the guest's own id and address, and the service refuses both, even for an artifact shared with it by name or with everyone.
test("a request in a guest's name that the head did not sign is a 401, an artifact shared with that guest included", async (t) => {
  const s = await start(t);
  assert.equal((await s.rest(A, "POST", "/artifacts", shareBody())).status, 201);
  assert.equal((await s.rest(A, "POST", "/artifacts/a-share/share", { users: ["uGuest"], everyone: true })).status, 200);
  const forged = idHeader("uGuest", "guest@example.test", "artifacts", { ...KEY, kid: "0".repeat(16) });
  const replayed = idHeader("uGuest", "guest@example.test", "dispatch");
  for (const who of [null, forged, replayed]) {
    for (const [method, path] of [["GET", "/artifacts"], ["GET", "/artifacts/a-share?html=1"], ["GET", "/artifacts/a-share/thumb"], ["POST", "/artifacts/a-share/seen"]]) {
      assert.equal((await s.rest(who, method, path, method === "POST" ? {} : undefined)).status, 401, `${method} ${path}`);
    }
    assert.equal((await s.tool(who, "get_artifact", { slug: "a-share" })).isError, true);
  }
});

// Nothing writes `teams` yet: the manifest is edited as the writer of a later change will leave it.
const TEAM = "c".repeat(24);
const manifestOf = (s, slug) => JSON.parse(readFileSync(join(s.root, slug, "artifact.json"), "utf8"));
const teamShared = async (s, slug, users = []) => {
  await s.rest(A, "POST", "/artifacts", body(slug));
  writeFileSync(join(s.root, slug, "artifact.json"), JSON.stringify({ ...manifestOf(s, slug), share: { everyone: false, users, teams: [TEAM, "not a team"] } }));
};

test("an artifact shared with a team is read by who carries it, and a rewrite of the share keeps the team and the readers' marks", async (t) => {
  const s = await start(t);
  await teamShared(s, "team-page", ["uB"]);
  const reader = { userId: "uC", teams: [TEAM] };
  assert.equal((await s.store.get("team-page", {}, reader)).role, "reader");
  await s.store.seen("team-page", reader);
  await assert.rejects(s.store.get("team-page", {}, { userId: "uC", teams: ["d".repeat(24)] }), /no such artifact/);
  // No identity carries a team yet: over HTTP and MCP a member is answered as before.
  assert.equal((await s.rest(idHeader("uC", "c@example.com"), "GET", "/artifacts/team-page")).status, 404);

  // The owner stops sharing with every person, by the calls there are: the team and its readers' marks stay.
  assert.equal((await s.rest(A, "POST", "/artifacts/team-page/share", { users: [] })).status, 200);
  assert.deepEqual(manifestOf(s, "team-page").share, { everyone: false, users: [], teams: [TEAM] });
  assert.ok(manifestOf(s, "team-page").seenBy.uC);
  assert.equal(JSON.parse((await s.tool(A, "list_artifacts")).text).items[0].shared, true);
});

test("the owner takes a team away, and cannot give one here", async (t) => {
  const s = await start(t);
  await teamShared(s, "team-off", ["uB"]);
  await s.store.seen("team-off", { userId: "uC", teams: [TEAM] });
  const given = await s.rest(A, "POST", "/artifacts/team-off/share", { users: ["uB"], teams: [TEAM, "d".repeat(24)] });
  assert.equal(given.status, 400);
  assert.deepEqual(manifestOf(s, "team-off").share.teams, [TEAM, "not a team"]);
  assert.equal((await s.rest(A, "POST", "/artifacts/team-off/share", { users: ["uB"], teams: "none" })).status, 400);

  assert.equal((await s.rest(A, "POST", "/artifacts/team-off/share", { users: ["uB"], teams: [] })).status, 200);
  assert.deepEqual(manifestOf(s, "team-off").share, { everyone: false, users: ["uB"] });
  // Nobody is left who read it through the team, so their mark goes with it.
  assert.equal(manifestOf(s, "team-off").seenBy, undefined);
  await assert.rejects(s.store.get("team-off", {}, { userId: "uC", teams: [TEAM] }), /no such artifact/);
});

test("erasing a person passes on an artifact shared with a team only, and their export says the team", async (t) => {
  const s = await start(t);
  await teamShared(s, "team-only");
  const exported = [];
  await artifactsExporters({ store: s.store }).artifacts({ userId: "uA" }, { json: async (path, value) => exported.push(value), copy: async () => {} });
  assert.deepEqual([exported[0].sharedWith, exported[0].sharedWithTeams], [0, [TEAM]]);

  assert.deepEqual(await s.store.erase("uA", "uOwner"), { removed: 0, passedOn: 1, unnamed: 0 });
  assert.deepEqual([manifestOf(s, "team-only").userId, manifestOf(s, "team-only").share], ["uOwner", { everyone: false, users: [], teams: [TEAM] }]);
});
