// The person's routes: what the head's Files page asks, as the person and never as a voice, and never beyond the person's own folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { IDENTITY_KEY_FILE_ENV } from "../../secrets/identity-key.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createWorkspace } from "./workspace.mjs";
import { createRoutes } from "./routes.mjs";

const KEY = "k".repeat(64);
const TOKEN = "t".repeat(40);
const tenant = {
  access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } },
  roles: [],
  inbox: { senders: [] },
  voices: [
    { id: "elia", servers: ["workspace"] },
    { id: "lucia", servers: ["workspace"] },
    { id: "mattia", servers: ["workspace"] },
    { id: "vera", servers: ["memory"] },
  ],
  servers: [{ name: "workspace" }],
};
const id = (uid, email, aud, voice) => ({ [IDENTITY_HEADER]: signIdentity({ uid, email, aud, ...(voice ? { voice } : {}) }, KEY) });
const ALICE = id("uA", "a@example.com", "workspace-files");
const BOB = id("uB", "b@example.com", "workspace-files");
const ALICE_VOICE = id("uA", "a@example.com", "workspace", "elia");
const ALICE_FILES_WITH_VOICE = id("uA", "a@example.com", "workspace-files", "elia");

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-person-"));
  writeFileSync(join(dir, "identity.key"), `${KEY}\n`);
  process.env[IDENTITY_KEY_FILE_ENV] = join(dir, "identity.key");
  const data = join(dir, "data");
  const workspace = createWorkspace({ dir: data });
  const server = serveMcp({
    port: 0,
    token: TOKEN,
    serverName: "workspace",
    tools: [],
    call: async () => ({ isError: true, text: "none" }),
    http: createRoutes({
      workspace,
      authorize: serviceAccess({ aud: "workspace", tenant, tenantId: "t" }).authorize,
      authorizeFiles: serviceAccess({ aud: "workspace-files", tenant, tenantId: "t" }).authorize,
      tenant: () => tenant,
    }),
  });
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    delete process.env[IDENTITY_KEY_FILE_ENV];
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = (who, extra = {}) => ({ authorization: `Bearer ${TOKEN}`, ...who, ...extra });
  return {
    get: (route, who = ALICE, query = "") => fetch(`${base}/v1/person/${route}${query}`, { headers: headers(who) }),
    post: (route, body, who = ALICE) => fetch(`${base}/v1/person/${route}`, { method: "POST", headers: headers(who, { "content-type": "application/json" }), body: typeof body === "string" ? body : JSON.stringify(body) }),
    raw: (route, init, query = "") => fetch(`${base}/v1/person/${route}${query}`, init),
    put: (uid, voice, name, content) => {
      mkdirSync(join(dir, "data", "people", `u-${uid}`, "files", voice, ...name.split("/").slice(0, -1)), { recursive: true });
      writeFileSync(join(dir, "data", "people", `u-${uid}`, "files", voice, name), content);
    },
    read: (uid, voice, name) => readFileSync(join(dir, "data", "people", `u-${uid}`, "files", voice, name)),
    folder: (uid, voice) => join(dir, "data", "people", `u-${uid}`, "files", voice),
  };
}
const path = (value) => `?path=${encodeURIComponent(value)}`;

test("the top lists the person's voices that mount the workspace, with or without files, and the folders of nobody else", async (t) => {
  const s = await start(t);
  s.put("uA", "elia", "note.txt", "x");
  s.put("uB", "lucia", "bob.txt", "bob");
  const top = await (await s.get("list")).json();
  assert.deepEqual(top.entries.map((e) => [e.name, e.type]), [["elia", "folder"], ["lucia", "folder"], ["mattia", "folder"]], "vera mounts no workspace; Bob's lucia is Bob's");
  assert.equal((await (await s.get("list", BOB)).json()).entries.some((e) => e.name === "elia" && e.size !== 0), false);
  const inside = await (await s.get("list", ALICE, path("elia"))).json();
  assert.deepEqual(inside.entries.map((e) => [e.name, e.type, e.size]), [["note.txt", "file", 1]]);
  assert.equal((await s.get("list", ALICE, path("elia/missing"))).status, 404);
});

test("a file comes back byte for byte with its type, and a folder or a missing path is refused", async (t) => {
  const s = await start(t);
  const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(200 * 1024)]);
  s.put("uA", "elia", "docs/a.pdf", pdf);
  const res = await s.get("file", ALICE, path("elia/docs/a.pdf"));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), pdf);
  assert.equal((await s.get("file", ALICE, path("elia/docs"))).status, 400);
  const missing = await s.get("file", ALICE, path("elia/nope.pdf"));
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "not_found");
  assert.equal((await s.get("file", ALICE)).status, 400);
});

test("a file moves from one voice's folder to another's, and nowhere outside the voices' folders", async (t) => {
  const s = await start(t);
  s.put("uA", "elia", "report.txt", "report");
  s.put("uA", "lucia", "taken.txt", "lucia's");
  s.put("uA", "elia", "taken.txt", "elia's");
  const moved = await s.post("move", { from: "elia/report.txt", to: "lucia/inbox/report.txt" });
  assert.equal(moved.status, 200);
  assert.equal(s.read("uA", "lucia", "inbox/report.txt").toString(), "report");
  assert.equal((await s.get("file", ALICE, path("elia/report.txt"))).status, 404);
  // a place a voice already holds a file at, a folder no voice owns, a whole voice folder and a path that leaves the folders
  assert.equal((await s.post("move", { from: "elia/taken.txt", to: "lucia/taken.txt" })).status, 400);
  assert.equal((await s.post("move", { from: "elia/taken.txt", to: "stray/taken.txt" })).status, 400);
  assert.equal((await s.post("move", { from: "elia", to: "lucia/elia" })).status, 400);
  assert.equal((await s.post("move", { from: "elia/taken.txt", to: "../../u-uB/files/lucia/x.txt" })).status, 400);
  assert.equal((await s.post("move", { from: "elia/taken.txt", to: "/etc/x.txt" })).status, 400);
  assert.equal(s.read("uA", "elia", "taken.txt").toString(), "elia's");
  // a voice the person uses that has no file yet is a place to move to
  assert.equal((await s.post("move", { from: "elia/taken.txt", to: "mattia/taken.txt" })).status, 200);
  assert.equal(s.read("uA", "mattia", "taken.txt").toString(), "elia's");
});

test("a deleted file is in the trash for the person to restore, and is not put over a file that took its place", async (t) => {
  const s = await start(t);
  s.put("uA", "elia", "a/b.txt", "first");
  assert.equal((await s.post("delete", { path: "elia/a/b.txt" })).status, 200);
  assert.equal((await s.get("file", ALICE, path("elia/a/b.txt"))).status, 404);
  const { items } = await (await s.get("trash")).json();
  assert.equal(items.length, 1);
  assert.deepEqual({ voice: items[0].voice, path: items[0].path }, { voice: "elia", path: "a/b.txt" });
  s.put("uA", "elia", "a/b.txt", "second");
  const blocked = await s.post("restore", { id: items[0].id, voice: "elia" });
  assert.equal(blocked.status, 400);
  const why = await blocked.json();
  assert.match(why.error, /already at the original place/);
  assert.equal(why.code, "taken");
  assert.equal((await s.post("delete", { path: "elia/a/b.txt" })).status, 200);
  const both = (await (await s.get("trash")).json()).items;
  assert.equal(both.length, 2);
  const first = both.find((item) => item.id === items[0].id);
  assert.equal((await s.post("restore", { id: first.id, voice: "elia" })).status, 200);
  assert.equal(s.read("uA", "elia", "a/b.txt").toString(), "first");
  assert.equal((await (await s.get("trash")).json()).items.length, 1);
  // a whole voice folder is not deleted from here
  assert.equal((await s.post("delete", { path: "elia" })).status, 400);
});

test("no bearer, no identity, a voice's identity, an identity that names a voice and a wrong verb are each refused", async (t) => {
  const s = await start(t);
  s.put("uA", "elia", "a.txt", "a");
  assert.equal((await s.raw("list", { headers: ALICE })).status, 401, "no bearer");
  assert.equal((await s.raw("list", { headers: { authorization: `Bearer ${TOKEN}` } })).status, 401, "no identity");
  assert.equal((await s.get("list", ALICE_VOICE)).status, 401, "a voice's audience is not the Files page's");
  assert.equal((await s.get("list", ALICE_FILES_WITH_VOICE)).status, 403, "the Files page names no voice");
  assert.equal((await s.get("file", ALICE_FILES_WITH_VOICE, path("elia/a.txt"))).status, 403);
  assert.equal((await s.post("delete", { path: "elia/a.txt" }, ALICE_FILES_WITH_VOICE)).status, 403);
  assert.equal(s.read("uA", "elia", "a.txt").toString(), "a");
  assert.equal((await s.post("list", {})).status, 405);
  assert.equal((await s.get("move")).status, 405);
  assert.equal((await s.get("nothing")).status, 404);
  // the voice-level read is not open to the person's identity either
  assert.notEqual((await s.raw("../file", { headers: { authorization: `Bearer ${TOKEN}`, ...ALICE } }, path("elia/a.txt"))).status, 200);
});

test("a person is named by the identity alone: a stray user id, voice or name in the query or the body is a 400 that touches nothing", async (t) => {
  const s = await start(t);
  s.put("uA", "elia", "a.txt", "a");
  s.put("uB", "elia", "a.txt", "bob's");
  for (const query of ["?path=elia&userId=uB", "?path=elia&uid=uB", "?path=elia&voice=lucia", "?path=elia&path=lucia", "?user=uB"]) {
    assert.equal((await s.get("list", ALICE, query)).status, 400, query);
  }
  assert.equal((await s.get("trash", ALICE, "?userId=uB")).status, 400);
  for (const [route, body] of [
    ["delete", { path: "elia/a.txt", userId: "uB" }],
    ["delete", { path: "elia/a.txt", uid: "uB" }],
    ["move", { from: "elia/a.txt", to: "lucia/a.txt", voice: "lucia" }],
    ["restore", { id: "x", voice: "elia", userId: "uB" }],
    ["delete", { path: ["elia/a.txt"] }],
    ["delete", {}],
    ["delete", []],
  ]) assert.equal((await s.post(route, body)).status, 400, `${route} ${JSON.stringify(body)}`);
  assert.equal((await s.post("delete", "not json")).status, 400);
  assert.equal((await s.post("delete", "x".repeat(20_000))).status, 413);
  assert.equal((await s.raw("delete", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...ALICE }, body: "{}" }, "?userId=uB")).status, 400);
  assert.equal(s.read("uA", "elia", "a.txt").toString(), "a");
  assert.equal(s.read("uB", "elia", "a.txt").toString(), "bob's");
  // the same call as Bob acts on Bob's files
  assert.equal((await s.post("delete", { path: "elia/a.txt" }, BOB)).status, 200);
  assert.equal(s.read("uA", "elia", "a.txt").toString(), "a");
});

test("a path that leaves the person's folders, or crosses a symlink, is refused and leaks nothing", async (t) => {
  const s = await start(t);
  s.put("uA", "lucia", "secret.txt", "lucia's");
  s.put("uB", "elia", "bob.txt", "bob's");
  mkdirSync(s.folder("uA", "elia"), { recursive: true });
  symlinkSync(join(s.folder("uA", "lucia"), "secret.txt"), join(s.folder("uA", "elia"), "link.txt"));
  symlinkSync(s.folder("uB", "elia"), join(s.folder("uA", "elia"), "bobs"));
  for (const value of ["..", "../u-uB/files/elia/bob.txt", "elia/../../u-uB/files/elia/bob.txt", "/etc/passwd", "elia\\..\\x", "elia/link.txt", "elia/bobs/bob.txt", "elia/bobs", "elia/a\0b"]) {
    for (const route of ["list", "file"]) {
      const res = await s.get(route, ALICE, path(value));
      assert.ok([400, 404].includes(res.status), `${route} ${JSON.stringify(value)} answered ${res.status}`);
      const text = await res.text();
      assert.ok(!text.includes("bob's") && !text.includes("lucia's"), `${route} ${JSON.stringify(value)} leaked`);
    }
  }
  assert.equal((await s.post("delete", { path: "elia/bobs/bob.txt" })).status, 400);
  assert.equal(s.read("uB", "elia", "bob.txt").toString(), "bob's");
});
