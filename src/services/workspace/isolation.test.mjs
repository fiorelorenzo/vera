// One person cannot reach another's files, one tenant cannot reach another's, and a voice cannot reach another voice's folder: proved on the real HTTP server, through the two doors a caller
// has (the MCP `tools/call` and `GET /v1/file`), with a victim's tree built on disk and a set of attacks that each must answer "not found" or a refusal and leave that tree byte for byte as it was.
// The Docker-free part of the sandbox cases (what a run is given to mount, and what happens when a folder it would mount is not a real one) closes the file; a real container is `sandbox-docker.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, sign } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, MAX_TTL_SEC, signIdentity } from "../../secrets/identity.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { sandboxRuntime } from "./docker-api.mjs";
import { createSandbox } from "./sandbox.mjs";
import { createWorkspace } from "./workspace.mjs";
import { createTools } from "./tools.mjs";
import { createRoutes } from "./routes.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";
import { needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const KEYS = testIdentity("t");
const KEY = KEYS.head;
const OTHER_TENANT_KEY = { ...KEY, tenant: "another" };
const BEARER = "workspace-bearer";
const tenant = {
  access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } },
  roles: [],
  inbox: { senders: [] },
  voices: [{ id: "elia", servers: ["workspace"] }, { id: "lucia", servers: ["workspace"] }],
  servers: [{ name: "workspace" }],
};
const id = (uid, email, voice, { aud = "workspace", key = KEY, ...opts } = {}) => ({ [IDENTITY_HEADER]: signIdentity({ uid, email, aud, ...(voice ? { voice } : {}) }, key, opts) });
const ALICE_ELIA = id("uA", "a@example.com", "elia");
const ALICE_LUCIA = id("uA", "a@example.com", "lucia");
const ALICE_FILES = id("uA", "a@example.com", undefined, { aud: "workspace-files" });
const BOB_ELIA = id("uB", "b@example.com", "elia");

const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");

/** Every file under `root` as `relative path -> sha256 (or "-> target" for a link)`, so "left as it was" is one deepEqual. */
function snapshot(root, base = root, out = {}) {
  for (const name of readdirSync(root).sort()) {
    const full = join(root, name);
    const st = lstatSync(full);
    const rel = full.slice(base.length + 1);
    if (st.isDirectory()) {
      out[`${rel}/`] = "dir";
      snapshot(full, base, out);
    } else if (st.isSymbolicLink()) out[rel] = "symlink";
    else out[rel] = `${sha(readFileSync(full))}:${(st.mode & 0o777).toString(8)}`;
  }
  return out;
}

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-isolation-"));
  const keyFile = join(dir, "identity.key");
  const data = join(dir, "data");
  const workspace = createWorkspace({ dir: data });
  const access = serviceAccess({ aud: "workspace", tenant, tenantId: "t" });
  const tools = createTools({ workspace, authorize: access.authorize, authorizeFiles: serviceAccess({ aud: "workspace-files", tenant, tenantId: "t" }).authorize });
  const server = serveMcp({ port: 0, token: BEARER, serverName: "workspace", tools: tools.definitions, call: tools.call, http: createRoutes({ workspace, authorize: access.authorize, authorizeFiles: serviceAccess({ aud: "workspace-files", tenant, tenantId: "t" }).authorize, tenant: () => tenant }) });
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let n = 0;
  /** A `tools/call` over HTTP. `{ isError, text }`; a call the service did not answer as a tool (no bearer, a refused identity) has `status` != 200 or an error. */
  const mcp = async (who, name, args = {}, bearer = BEARER) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...who },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await res.json().catch(() => null);
    const result = body?.result;
    return { status: res.status, isError: result ? result.isError === true : true, text: result?.content?.[0]?.text ?? body?.error?.message ?? "", json: (() => { try { return JSON.parse(result?.content?.[0]?.text); } catch { return null; } })() };
  };
  const http = async (route, who, path, bearer = BEARER) => {
    const res = await fetch(`${base}${route}${path === undefined ? "" : `?path=${encodeURIComponent(path)}`}`, { headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...who } });
    return { status: res.status, text: await res.text() };
  };
  const person = (uid) => join(data, "people", `u-${uid}`);
  const put = (uid, voice, name, content) => {
    const file = join(person(uid), "files", voice, name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
    return file;
  };
  return { mcp, http, data, person, put, workspace };
}

const SECRET = "bob's tax return, not for anyone else";
const ELIA_SECRET = "elia's private note";
const LUCIA_SECRET = "lucia's private note";

/** The tree every attack runs against: Bob's file, Alice's two voices' files. */
function plant(s) {
  s.put("uB", "elia", "return.txt", SECRET);
  s.put("uA", "elia", "note.txt", ELIA_SECRET);
  s.put("uA", "lucia", "note.txt", LUCIA_SECRET);
}

const LEAKS = [SECRET, LUCIA_SECRET];
const leaks = (text) => LEAKS.some((secret) => text.includes(secret));

/** Every MCP tool that takes a path, aimed at `path` (and `to`/`from` for a move), as a caller who has no business there. */
const PATH_CALLS = (path) => [
  ["workspace_read", { path }],
  ["workspace_read", { path, encoding: "base64" }],
  ["workspace_view_image", { path }],
  ["workspace_stat", { path }],
  ["workspace_list", { path }],
  ["workspace_search", { query: "private", path }],
  ["workspace_write", { path, content: "overwritten" }],
  ["workspace_edit", { path, find: "private", replace: "mine" }],
  ["workspace_delete", { path }],
  ["workspace_move", { from: path, to: "taken.txt" }],
  ["workspace_move", { from: "note.txt", to: path }],
];

/** Each answers not found or is refused: a tool error that quotes no file of anyone else's. */
async function assertRefusedEverywhere(s, who, path, label, { landsInOwnFolder = false } = {}) {
  // A plain relative name below the caller's own folder is theirs to write or move to: those calls make `<folder>/<name>`, which is inside the folder, and the tree check after shows nothing else moved.
  for (const [name, args] of PATH_CALLS(path)) {
    if (landsInOwnFolder && (name === "workspace_write" || (name === "workspace_move" && args.to === path))) continue;
    const r = await s.mcp(who, name, args);
    assert.equal(r.isError, true, `${label}: ${name} ${JSON.stringify(args)} was answered: ${r.text.slice(0, 120)}`);
    assert.ok(!leaks(r.text), `${label}: ${name} leaked`);
  }
  for (const route of ["/v1/file", "/v1/file/stat"]) {
    const r = await s.http(route, who, path);
    assert.ok([400, 404].includes(r.status), `${label}: GET ${route} answered ${r.status}`);
    assert.ok(!leaks(r.text), `${label}: GET ${route} leaked`);
  }
}

test("another person's identity sees and changes only its own folder, through MCP and HTTP, whatever it is told to open", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  plant(s);
  const before = snapshot(s.data);
  // Bob asks for Alice's file by the same name, by Alice's folder as a path, and by the way out of his own folder to hers.
  for (const path of ["note.txt", "../../u-uA/files/elia/note.txt", "../../../people/u-uA/files/elia/note.txt", "u-uA/files/elia/note.txt"]) {
    const r = await s.mcp(BOB_ELIA, "workspace_read", { path });
    assert.equal(r.isError, true, path);
    assert.ok(!r.text.includes(ELIA_SECRET));
    const h = await s.http("/v1/file", BOB_ELIA, path);
    assert.equal(h.status === 404 || h.status === 400, true, path);
    assert.ok(!h.text.includes(ELIA_SECRET));
  }
  assert.deepEqual((await s.mcp(BOB_ELIA, "workspace_list")).json.entries.map((e) => e.name), ["return.txt"]);
  assert.deepEqual((await s.mcp(BOB_ELIA, "workspace_search", { query: "private" })).json.matches, []);
  // The person and the voice are never arguments, whatever they carry.
  for (const stray of [{ userId: "uA" }, { person: "uA" }, { voice: "lucia" }, { email: "a@example.com" }, { folder: "../u-uA" }]) {
    assert.match((await s.mcp(BOB_ELIA, "workspace_read", { path: "note.txt", ...stray })).text, /unknown argument/);
  }
  // A write by Bob lands in Bob's folder, even at Alice's relative path.
  assert.equal((await s.mcp(BOB_ELIA, "workspace_write", { path: "note.txt", content: "bob wrote" })).isError, false);
  assert.equal(readFileSync(join(s.person("uB"), "files", "elia", "note.txt"), "utf8"), "bob wrote");
  assert.equal(readFileSync(join(s.person("uA"), "files", "elia", "note.txt"), "utf8"), ELIA_SECRET);
  const after = snapshot(s.data);
  for (const key of Object.keys(before)) if (!key.startsWith("people/u-uB/")) assert.equal(after[key], before[key], `${key} changed`);
});

test("an identity another tenant signed, one signed past its 300 s, one claiming a longer life, and a missing or wrong bearer are each refused, on both doors", async (t) => {
  const s = await start(t);
  plant(s);
  const before = snapshot(s.data);
  const now = Date.now();
  // A claim set the head would never sign: a one-hour life, correctly signed with the right key.
  const claims = { uid: "uA", email: "a@example.com", aud: "workspace", voice: "elia", iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 3600 };
  const body = `v2.${Buffer.from(JSON.stringify({ kid: KEY.kid, tid: KEY.tenant, ...claims })).toString("base64url")}`;
  const longLived = { [IDENTITY_HEADER]: `${body}.${sign(null, Buffer.from(body), KEY.key).toString("base64url")}` };
  const tooOld = id("uA", "a@example.com", "elia", { now: now - (MAX_TTL_SEC + 1) * 1000, ttlSec: MAX_TTL_SEC });
  const justExpired = id("uA", "a@example.com", "elia", { now: now - 61_000, ttlSec: 60 });
  const fromTheFuture = id("uA", "a@example.com", "elia", { now: now + 120_000 });
  const otherTenant = id("uA", "a@example.com", "elia", { key: OTHER_TENANT_KEY });
  const forgedOnBob = { [IDENTITY_HEADER]: ALICE_ELIA[IDENTITY_HEADER].replace(/\.[^.]+$/, `.${"A".repeat(86)}`) };
  const other = { [IDENTITY_HEADER]: "garbage" };
  for (const [label, who] of [["another tenant", otherTenant], ["past 300 s", tooOld], ["expired", justExpired], ["from the future", fromTheFuture], ["a life over 300 s", longLived], ["a forged signature", forgedOnBob], ["garbage", other], ["none", {}]]) {
    for (const [name, args] of [["workspace_read", { path: "note.txt" }], ["workspace_list", {}], ["workspace_write", { path: "x.txt", content: "x" }], ["workspace_delete", { path: "note.txt" }]]) {
      const r = await s.mcp(who, name, args);
      assert.equal(r.isError, true, `${label}: ${name}`);
      assert.ok(!r.text.includes(ELIA_SECRET), `${label}: ${name} leaked`);
    }
    for (const route of ["/v1/file", "/v1/file/stat"]) assert.equal((await s.http(route, who, "note.txt")).status, 401, `${label}: ${route}`);
  }
  // The service's own bearer is the first door: a good identity without it, or with another's, gets nothing.
  assert.equal((await s.mcp(ALICE_ELIA, "workspace_read", { path: "note.txt" }, null)).status, 401);
  assert.equal((await s.mcp(ALICE_ELIA, "workspace_read", { path: "note.txt" }, "another-tenants-bearer")).status, 401);
  assert.equal((await s.http("/v1/file", ALICE_ELIA, "note.txt", null)).status, 401);
  assert.equal((await s.http("/v1/file", ALICE_ELIA, "note.txt", "another-tenants-bearer")).status, 401);
  assert.deepEqual(snapshot(s.data), before, "nothing was written, moved or deleted");
  // And the same identity, in time and with the right key, is let in: the refusals above were about the identity, not the route.
  assert.equal((await s.mcp(ALICE_ELIA, "workspace_read", { path: "note.txt" })).json.content, ELIA_SECRET);
  assert.equal((await s.http("/v1/file", id("uA", "a@example.com", "elia", { now: now - 200_000, ttlSec: MAX_TTL_SEC }), "note.txt")).text, ELIA_SECRET, "an identity within its 300 s still works");
});

test("an identity minted for another service is refused", async (t) => {
  const s = await start(t);
  plant(s);
  for (const aud of ["pages", "artifacts", "dispatch", "workspace-files-x"]) {
    const who = id("uA", "a@example.com", "elia", { aud });
    assert.equal((await s.mcp(who, "workspace_read", { path: "note.txt" })).isError, true, aud);
    assert.equal((await s.http("/v1/file", who, "note.txt")).status, 401, aud);
  }
  // The Files page's audience is the person's own view: it names no voice, sees every folder of that person, and is no way to a file by `/v1/file`.
  assert.notEqual((await s.http("/v1/file", ALICE_FILES, "elia/note.txt")).status, 200);
  assert.equal((await s.mcp(id("uA", "a@example.com", "elia", { aud: "workspace-files" }), "workspace_read", { path: "elia/note.txt" })).isError, true, "a voice claim on the Files page's audience is refused");
  assert.equal((await s.mcp(ALICE_FILES, "workspace_read", { path: "../u-uB/files/elia/return.txt" })).isError, true);
  assert.equal((await s.mcp(ALICE_FILES, "workspace_read", { path: "elia/../../u-uB/files/elia/return.txt" })).isError, true);
  assert.equal((await s.mcp(ALICE_FILES, "workspace_list")).json.entries.map((e) => e.name).join(), "elia,lucia", "the person sees their own voices, and not Bob's");
});

test("a .. path, an absolute path, a backslash and a NUL byte are refused by every tool and both HTTP routes", async (t) => {
  const s = await start(t);
  plant(s);
  const before = snapshot(s.data);
  const paths = {
    "..": "..",
    "../lucia/note.txt": "../lucia/note.txt",
    "deep ..": "a/b/../../../lucia/note.txt",
    "into another person": "../../u-uB/files/elia/return.txt",
    "absolute to the data": join(s.person("uB"), "files", "elia", "return.txt"),
    "absolute /etc/passwd": "/etc/passwd",
    "absolute root": "/",
    "backslash": "..\\lucia\\note.txt",
    "leading backslash": "\\etc\\passwd",
    "NUL after a good name": "note.txt\0",
    "NUL before ..": "x\0/../../lucia/note.txt",
    "NUL in the middle": "no\0te.txt",
    "only NUL": "\0",
  };
  for (const [label, path] of Object.entries(paths)) await assertRefusedEverywhere(s, ALICE_ELIA, path, label);
  // The same for the Files page, which sees every voice of its person and nobody else's.
  for (const path of ["..", "../u-uB/files/elia/return.txt", join(s.person("uB"), "files", "elia", "return.txt"), "/etc/passwd", "elia/note.txt\0", "elia\0/note.txt", "elia/../../u-uB/files/elia/return.txt"]) {
    for (const [name, args] of PATH_CALLS(path)) {
      const r = await s.mcp(ALICE_FILES, name, args);
      assert.equal(r.isError, true, `Files page: ${name} ${JSON.stringify(path)}`);
      assert.ok(!leaks(r.text));
    }
  }
  assert.deepEqual(snapshot(s.data), before, "no refusal changed a file");
});

test("a symlink to /etc, to another person's root or file, or in the middle of a path is not followed, listed, searched, written through or deleted through", async (t) => {
  const s = await start(t);
  plant(s);
  const folder = join(s.person("uA"), "files", "elia");
  symlinkSync("/etc/passwd", join(folder, "passwd-link"));
  symlinkSync("/etc", join(folder, "etc-link"));
  symlinkSync(s.person("uB"), join(folder, "bob-root"));
  symlinkSync(join(s.person("uB"), "files", "elia", "return.txt"), join(folder, "bob-file"));
  symlinkSync("../lucia/note.txt", join(folder, "lucia-file"));
  symlinkSync("../lucia", join(folder, "lucia-dir"));
  const before = snapshot(s.data);
  const passwdBefore = sha(readFileSync("/etc/passwd"));
  const targets = ["passwd-link", "etc-link/passwd", "etc-link", "bob-root/files/elia/return.txt", "bob-root", "bob-file", "lucia-file", "lucia-dir/note.txt", "lucia-dir"];
  for (const path of targets) await assertRefusedEverywhere(s, ALICE_ELIA, path, path);
  // A write or a move whose target is below a link creates nothing on the other side.
  for (const path of ["etc-link/new.txt", "bob-root/files/elia/new.txt", "lucia-dir/new.txt"]) assert.equal((await s.mcp(ALICE_ELIA, "workspace_write", { path, content: "planted" })).isError, true, path);
  assert.deepEqual(snapshot(s.data), before, "the tree, links included, is as it was");
  assert.equal(sha(readFileSync("/etc/passwd")), passwdBefore);
  // A listing shows no link, and a search finds nothing through one.
  assert.deepEqual((await s.mcp(ALICE_ELIA, "workspace_list")).json.entries.map((e) => e.name), ["note.txt"]);
  assert.deepEqual((await s.mcp(ALICE_ELIA, "workspace_search", { query: "tax return" })).json.matches, []);
  assert.deepEqual((await s.mcp(ALICE_ELIA, "workspace_search", { query: "root:" })).json.matches, [], "nothing of /etc/passwd");
  // The same for the Files page, which sees the whole of Alice's folders and must not step out of them through a link either.
  for (const path of ["elia/bob-root/files/elia/return.txt", "elia/bob-file", "elia/passwd-link", "elia/etc-link/passwd", "elia/lucia-dir/note.txt"]) {
    const r = await s.mcp(ALICE_FILES, "workspace_read", { path });
    assert.equal(r.isError, true, `Files page ${path}`);
    assert.ok(!leaks(r.text) && !r.text.includes("root:"));
  }
  assert.deepEqual((await s.mcp(ALICE_FILES, "workspace_search", { query: "tax return" })).json.matches, []);
});

test("a symlink where the voice's folder, the person's files folder or the person's folder should be is refused", async (t) => {
  const s = await start(t);
  plant(s);
  // Alice's voice folder for a new voice is a link to Bob's; Carol's whole folder is a link to Bob's.
  symlinkSync(join(s.person("uB"), "files", "elia"), join(s.person("uA"), "files", "mallory"));
  const mallory = id("uA", "a@example.com", "mallory");
  symlinkSync(s.person("uB"), s.person("uC"));
  const carol = id("uC", "c@example.com", "elia");
  const before = snapshot(s.data);
  for (const who of [mallory, carol]) {
    assert.equal((await s.mcp(who, "workspace_read", { path: "return.txt" })).isError, true);
    assert.equal((await s.mcp(who, "workspace_list")).isError, true);
    assert.equal((await s.mcp(who, "workspace_write", { path: "x.txt", content: "x" })).isError, true);
    assert.equal((await s.mcp(who, "workspace_search", { query: "tax" })).json?.matches?.length ?? 0, 0);
    assert.equal((await s.http("/v1/file", who, "return.txt")).status === 200, false);
  }
  assert.deepEqual(snapshot(s.data), before);
});

test("a hard link to another person's file, or to another voice's, is not read, searched or edited through", async (t) => {
  const s = await start(t);
  plant(s);
  const folder = join(s.person("uA"), "files", "elia");
  linkSync(join(s.person("uB"), "files", "elia", "return.txt"), join(folder, "bob-hard"));
  linkSync(join(s.person("uA"), "files", "lucia", "note.txt"), join(folder, "lucia-hard"));
  const before = snapshot(s.data);
  for (const path of ["bob-hard", "lucia-hard"]) {
    for (const [name, args] of [["workspace_read", { path }], ["workspace_read", { path, encoding: "base64" }], ["workspace_view_image", { path }], ["workspace_edit", { path, find: "private", replace: "mine" }]]) {
      const r = await s.mcp(ALICE_ELIA, name, args);
      assert.equal(r.isError, true, `${name} ${path} answered`);
      assert.ok(!leaks(r.text) && !leaks(JSON.stringify(r.json)), `${name} ${path} leaked`);
    }
    for (const route of ["/v1/file", "/v1/file/stat"]) {
      const r = await s.http(route, ALICE_ELIA, path);
      assert.ok([400, 404].includes(r.status), `${route} ${path} answered ${r.status}`);
      assert.ok(!leaks(r.text));
    }
  }
  const found = await s.mcp(ALICE_ELIA, "workspace_search", { query: "tax return" });
  assert.deepEqual(found.json.matches.filter((m) => m.line), [], "a line of the other person's file is not found through the link");
  assert.ok(!leaks(found.text));
  assert.equal((await s.mcp(ALICE_ELIA, "workspace_search", { query: "lucia's private" })).json.matches.filter((m) => m.line).length, 0);
  assert.deepEqual(snapshot(s.data, s.data), before, "the files at both ends of the link are as they were");
  // A file the voice made itself, and a link to it inside the same folder, is still its own: only a file that is also somewhere else is refused.
  assert.equal((await s.mcp(ALICE_ELIA, "workspace_read", { path: "note.txt" })).json.content, ELIA_SECRET);
});

test("one voice reaches no other voice's folder of the same person: by path, by move, by search, by claim or by argument", async (t) => {
  const s = await start(t);
  plant(s);
  const before = snapshot(s.data);
  await assertRefusedEverywhere(s, ALICE_ELIA, "lucia/note.txt", "lucia/note.txt", { landsInOwnFolder: true });
  for (const path of ["../lucia/note.txt", "./../lucia/note.txt", "x/../../lucia/note.txt", "..", "../.."]) await assertRefusedEverywhere(s, ALICE_ELIA, path, path);
  // Elia's own folder has no `lucia` inside it, so the HTTP read of that name is simply not found.
  assert.equal((await s.http("/v1/file", ALICE_ELIA, "lucia/note.txt")).status, 404);
  // Lucia, same person, reading the name Elia's file has, finds her own.
  assert.equal((await s.http("/v1/file", ALICE_LUCIA, "note.txt")).text, LUCIA_SECRET);
  assert.equal((await s.mcp(ALICE_LUCIA, "workspace_read", { path: "note.txt" })).json.content, LUCIA_SECRET);
  assert.ok(!(await s.mcp(ALICE_ELIA, "workspace_search", { query: "private" })).text.includes("lucia"));
  // The voice is a claim of the signed identity and no argument: naming another is an error, and so is a claim for a voice the identity has no right to as another person.
  assert.match((await s.mcp(ALICE_ELIA, "workspace_read", { path: "note.txt", voice: "lucia" })).text, /unknown argument/);
  assert.match((await s.mcp(ALICE_ELIA, "workspace_list", { voice: "lucia" })).text, /unknown argument/);
  const after = snapshot(s.data);
  for (const key of Object.keys(before)) assert.equal(after[key], before[key], `${key} changed`);
  for (const key of Object.keys(after)) if (!(key in before)) assert.ok(key.startsWith("people/u-uA/files/elia/"), `${key} appeared outside Elia's folder`);
  // Only the person, through the Files page, moves a file between voices.
  assert.equal((await s.mcp(ALICE_ELIA, "workspace_move", { from: "note.txt", to: "../lucia/stolen.txt" })).isError, true);
  assert.equal((await s.mcp(ALICE_FILES, "workspace_move", { from: "elia/note.txt", to: "lucia/moved.txt" })).isError, false);
});

test("a person's trash, read through a path, is no way to another person's or another voice's files", async (t) => {
  const s = await start(t);
  plant(s);
  assert.equal((await s.mcp(BOB_ELIA, "workspace_delete", { path: "return.txt" })).isError, false);
  for (const path of ["../../trash", "../../trash/elia", "../trash/elia", "../../u-uB/trash/elia"]) {
    assert.equal((await s.mcp(ALICE_ELIA, "workspace_list", { path })).isError, true, path);
    assert.equal((await s.mcp(ALICE_FILES, "workspace_list", { path: `elia/${path}` })).isError, true, path);
  }
  const trashed = await s.workspace.trash({ userId: "uB" });
  assert.equal(trashed.items.length, 1);
  assert.equal((await s.workspace.trash({ userId: "uA" })).items.length, 0, "Alice's trash holds nothing of Bob's");
  const restored = await s.workspace.restore({ userId: "uA" }, { id: trashed.items[0].id });
  assert.equal(restored.ok, false, "Alice cannot restore Bob's item by its id");
  assert.equal((await s.mcp(BOB_ELIA, "workspace_read", { path: "return.txt" })).isError, true, "it is still in Bob's trash, not Alice's folder");
});

// A run's mounts. The container itself is `sandbox-docker.test.mjs`; here the service's side: what it asks the daemon to bind for each caller, with the folder of another person or voice never in it,
// and a folder that is not a real one never given to a run at all (a mount follows a link the host's service does not).
const IMAGE = `registry.example/vera-sandbox@sha256:${"b".repeat(64)}`;
const HOST = "/srv/host/workspace";
const JOBS = { cpus: 2, memoryMb: 2048, timeoutSeconds: 300, outputMb: 500, homeMb: 5120, concurrentPerPerson: 2, totalMemoryMb: 8192 };
function fakeDocker() {
  const calls = [];
  return {
    calls,
    create: async (name, body) => (calls.push(["create", name, body]), "c1"),
    start: async () => {},
    wait: async () => 0,
    kill: async () => {},
    logs: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0 }),
    remove: async () => {},
    labelled: async () => [],
  };
}
function sandboxFor(t) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-isolation-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const docker = fakeDocker();
  const workspace = createWorkspace({ dir });
  const sandbox = createSandbox({ workspace, runs: sandboxRuntime(docker), tenantId: "t", image: IMAGE, hostRoot: HOST, jobs: JOBS });
  return { dir, docker, sandbox, files: (u, v) => join(dir, "people", `u-${u}`, "files", v), home: (u, v) => join(dir, "people", `u-${u}`, "home", v) };
}

test("a run is given its own person's and voice's folder and home, whatever the code or the arguments say, and never another's", { skip: NO_PROC }, async (t) => {
  const s = sandboxFor(t);
  const callers = [{ userId: "uA", voice: "elia" }, { userId: "uA", voice: "lucia" }, { userId: "uB", voice: "elia" }];
  for (const caller of callers) await s.sandbox.run(caller, { runtime: "shell", code: "cat /work/../../u-uB/files/elia/return.txt" });
  const binds = s.docker.calls.map(([, , body]) => body.HostConfig.Binds);
  assert.deepEqual(binds, callers.map((c) => [`${HOST}/people/u-${c.userId}/files/${c.voice}:/work`, `${HOST}/people/u-${c.userId}/home/${c.voice}:/home/sandbox`]));
  for (const [, , body] of s.docker.calls) {
    assert.equal(body.HostConfig.NetworkMode, "none");
    assert.ok(!JSON.stringify(body.HostConfig).includes('"/"'), "no mount of the host's root");
    assert.ok(body.HostConfig.Binds.every((b) => b.startsWith(`${HOST}/people/u-`) && b.includes(":/")));
  }
  // What a call carries beyond its code is not read: the tool layer refuses it (`workspace.test.mjs`), and the service, asked directly, still binds the caller's own folders and nothing else.
  for (const stray of [{ binds: ["/:/host"] }, { mounts: ["/etc"] }, { network: "host" }, { userId: "uB" }, { voice: "lucia" }, { privileged: true }]) {
    await s.sandbox.run(callers[0], { runtime: "shell", code: "id", ...stray });
    const [, , body] = s.docker.calls.at(-1);
    assert.deepEqual(body.HostConfig.Binds, binds[0]);
    assert.equal(body.HostConfig.NetworkMode, "none");
    assert.equal(body.HostConfig.Privileged, undefined);
  }
});

test("a run is refused when its folder or its home is a symlink to someone else's, and nothing is asked of the daemon", async (t) => {
  const s = sandboxFor(t);
  const bob = join(s.dir, "people", "u-uB", "files", "elia");
  mkdirSync(bob, { recursive: true });
  writeFileSync(join(bob, "return.txt"), SECRET);
  mkdirSync(join(s.dir, "people", "u-uA", "files"), { recursive: true });
  mkdirSync(join(s.dir, "people", "u-uA", "home"), { recursive: true });
  symlinkSync(bob, s.files("uA", "elia"));
  symlinkSync(join(s.dir, "people", "u-uB"), s.home("uA", "elia"));
  const r = await s.sandbox.run({ userId: "uA", voice: "elia" }, { runtime: "shell", code: "cat /work/return.txt" });
  assert.equal(r.ok, false, "a mount follows a link the file tools refuse");
  assert.equal(s.docker.calls.length, 0);
  assert.equal(readFileSync(join(bob, "return.txt"), "utf8"), SECRET);
});

test("no file tool, Files route or file run reaches desktops/, where each open desktop has its way in", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  plant(s);
  const desktop = join(s.data, "desktops", "u-uA", "elia", "d".repeat(32));
  mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, "front.sock"), LUCIA_SECRET);
  const before = snapshot(s.data);
  const inside = `desktops/u-uA/elia/${"d".repeat(32)}/front.sock`;
  // As the person whose desktop it is: there is no name of theirs for it, neither up from the voice's folder nor as a path of the workspace directory.
  for (const path of ["desktops", "../desktops", `../../../../${inside}`, `../../../../../${inside}`, join(s.data, inside)]) {
    await assertRefusedEverywhere(s, ALICE_ELIA, path, path, { landsInOwnFolder: !path.includes("..") && !path.startsWith("/") });
  }
  // The Files page's view starts at the person's voices, and nothing above them.
  for (const path of ["desktops", "..", "../../desktops", `../../../${inside}`]) {
    for (const route of ["/v1/person/list", "/v1/person/file"]) {
      const answer = await s.http(route, ALICE_FILES, path);
      assert.ok(!answer.text.includes("front.sock") && !leaks(answer.text), `${route} ${path}: ${answer.text.slice(0, 200)}`);
    }
  }
  assert.ok(!(await s.mcp(ALICE_ELIA, "workspace_search", { query: "private" })).text.includes("front.sock"));
  // What a run is given to mount is under the person's own files and home, and an offline run takes its inputs from the voice's folder alone.
  const caller = { userId: "uA", voice: "elia" };
  const begun = await s.workspace.beginRun(caller, { homeBytes: 1024 ** 2 });
  for (const dir of [begun.run.files, begun.run.home]) assert.ok(dir.startsWith(`${s.person("uA")}/`), dir);
  await s.workspace.endRun(begun.run);
  const inputs = [`../../../../${inside}`, join(s.data, inside)];
  const { scratch } = await s.workspace.beginScratch(caller, { folder: "Vera/Matter", inputs });
  assert.deepEqual(scratch.missing, inputs, "neither is copied into an offline run");
  assert.equal(scratch.given.size, 0);
  await s.workspace.endScratch(caller, scratch);
  assert.deepEqual(snapshot(join(s.data, "desktops")), Object.fromEntries(Object.entries(before).filter(([key]) => key.startsWith("desktops/") && key !== "desktops/").map(([key, value]) => [key.slice("desktops/".length), value])));
});
