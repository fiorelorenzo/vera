// The person's routes: what the head's Files page asks, as the person and never as a voice, and never beyond the person's own folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createWorkspace } from "./workspace.mjs";
import { createRoutes } from "./routes.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";
import { needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const KEYS = testIdentity("t");
const KEY = KEYS.head;
const TOKEN = "t".repeat(40);
const tenant = {
  access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } },
  roles: [],
  inbox: { senders: [] },
  voices: [
    { id: "chat", servers: ["workspace"] },
    { id: "research", servers: ["workspace"] },
    { id: "ideas", servers: ["workspace"] },
    { id: "vera", servers: ["memory"] },
  ],
  servers: [{ name: "workspace" }],
};
const id = (uid, email, aud, voice) => ({ [IDENTITY_HEADER]: signIdentity({ uid, email, aud, ...(voice ? { voice } : {}) }, KEY) });
const ALICE = id("uA", "a@example.com", "workspace-files");
const BOB = id("uB", "b@example.com", "workspace-files");
const ALICE_VOICE = id("uA", "a@example.com", "workspace", "chat");
const ALICE_FILES_WITH_VOICE = id("uA", "a@example.com", "workspace-files", "chat");

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-person-"));
  const data = join(dir, "data");
  // A write that meets a run waits for it to end: not for long here.
  const workspace = createWorkspace({ dir: data, runWaitMs: 50 });
  const server = serveMcp({
    port: 0,
    token: TOKEN,
    serverName: "workspace",
    tools: [],
    call: async () => ({ isError: true, text: "none" }),
    http: createRoutes({
      workspace,
      authorize: serviceAccess({ aud: "workspace", tenant, tenantId: "t" }).authorize,
      authorizeFiles: serviceAccess({ aud: "workspace-files", tenant, tenantId: "t", outsiders: true }).authorize,
      tenant: () => tenant,
    }),
  });
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = (who, extra = {}) => ({ authorization: `Bearer ${TOKEN}`, ...who, ...extra });
  return {
    workspace,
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

test("somebody outside the installation has one folder, and reaches nothing outside it", { skip: NO_PROC }, async (t) => {
  const api = await start(t);
  const who = { [IDENTITY_HEADER]: signIdentity({ uid: "uO", email: "o@outside.test", aud: "workspace-files", outside: true }, KEY) };
  api.put("uO", "chat", "left.txt", "from before");
  const top = await (await api.get("list", who)).json();
  assert.deepEqual(top.entries.map((entry) => entry.name), ["main"]);
  const upload = (to) => api.raw("upload", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...who }, body: "note" }, path(to));
  assert.equal((await upload("main/note.txt")).status, 200);
  assert.equal(await (await api.get("file", who, path("main/note.txt"))).text(), "note");
  assert.equal((await upload("chat/note.txt")).status, 400);
  for (const outsidePath of ["chat", "chat/left.txt", "./chat/left.txt"]) assert.equal((await api.get("file", who, path(outsidePath))).status, 400, outsidePath);
  assert.equal((await api.get("file", who, path("main/../chat/left.txt"))).status, 400);
  assert.equal((await api.post("delete", { path: "chat/left.txt" }, who)).status, 400);
  for (const [route, body] of [["move", { from: "main/note.txt", to: "chat/note.txt" }], ["restore", { id: "x", voice: "chat" }]]) assert.equal((await api.post(route, body, who)).status, 403, route);
  assert.equal((await api.get("trash", who)).status, 403);
  const gone = await (await api.post("delete", { path: "main/note.txt" }, who)).json();
  /* At once: a trash they can neither list nor empty would fill the disk past their quota. */
  assert.equal(gone.trashId, undefined);
  assert.deepEqual(await api.workspace.trash({ userId: "uO" }), { ok: true, items: [] });
  assert.equal((await upload("main/note.txt")).status, 200);
  assert.equal((await api.workspace.usage({ userId: "uO", outside: true })).quotaBytes, 1024 ** 3);
  assert.equal(api.read("uO", "chat", "left.txt").toString(), "from before");
});

test("the top lists the person's voices that mount the workspace, with or without files, and the folders of nobody else", async (t) => {
  const s = await start(t);
  s.put("uA", "chat", "note.txt", "x");
  s.put("uB", "research", "bob.txt", "bob");
  const top = await (await s.get("list")).json();
  assert.deepEqual(top.entries.map((e) => [e.name, e.type]), [["chat", "folder"], ["ideas", "folder"], ["research", "folder"]], "vera mounts no workspace; Bob's research is Bob's");
  assert.equal((await (await s.get("list", BOB)).json()).entries.some((e) => e.name === "chat" && e.size !== 0), false);
  const inside = await (await s.get("list", ALICE, path("chat"))).json();
  assert.deepEqual(inside.entries.map((e) => [e.name, e.type, e.size]), [["note.txt", "file", 1]]);
  assert.equal((await s.get("list", ALICE, path("chat/missing"))).status, 404);
});

test("a folder says whether anything is in it, so the tree draws no arrow on an empty one", async (t) => {
  const s = await start(t);
  s.put("uA", "chat", "photos/a.png", "x");
  mkdirSync(join(s.folder("uA", "chat"), "drafts"));
  const inside = await (await s.get("list", ALICE, path("chat"))).json();
  assert.deepEqual(inside.entries.map((e) => [e.name, e.empty]), [["drafts", true], ["photos", false]]);
  const top = await (await s.get("list")).json();
  assert.deepEqual(top.entries.map((e) => [e.name, e.empty]), [["chat", false], ["ideas", true], ["research", true]]);
});

test("an uploaded file lands in the voice's folder; a taken name, an oversized file and another person's voice are refused", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  const upload = (name, body, who = ALICE) => s.raw("upload", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...who, "content-type": "application/octet-stream" }, body }, path(name));
  const bytes = randomBytes(2048);
  assert.equal((await upload("chat/in/budget.xlsx", bytes)).status, 200);
  assert.deepEqual(s.read("uA", "chat", "in/budget.xlsx"), bytes);
  const taken = await upload("chat/in/budget.xlsx", Buffer.from("other"));
  assert.equal(taken.status, 409);
  assert.equal((await taken.json()).code, "taken");
  assert.deepEqual(s.read("uA", "chat", "in/budget.xlsx"), bytes);
  const large = await upload("chat/big.bin", Buffer.alloc(25 * 1024 * 1024 + 1));
  assert.equal(large.status, 413);
  assert.equal((await large.json()).code, "too_large");
  for (const name of ["vera/a.txt", "a.txt", "../uB/files/chat/a.txt", "research/../../a.txt"]) assert.equal((await upload(name, "x")).status, 400, name);
});

test("the folder of an agent of the person's own takes their uploads once it holds something, and no other person's does", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  const own = `own-${"a".repeat(24)}`;
  const upload = (who) => s.raw("upload", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...who, "content-type": "application/octet-stream" }, body: "more" }, path(`${own}/added.txt`));
  s.put("uA", own, "made.txt", "by the agent");
  assert.equal((await upload(ALICE)).status, 200);
  assert.equal(String(s.read("uA", own, "added.txt")), "more");
  // While a run of the agent holds the folder, it is busy, as any voice's folder is.
  const run = await s.workspace.beginRun({ userId: "uA", voice: own }, { homeBytes: 1e9 });
  assert.equal(run.ok, true, run.error);
  const busy = await upload(ALICE);
  assert.deepEqual([busy.status, (await busy.json()).code], [409, "busy"]);
  await s.workspace.endRun(run.run);
  // The same id from somebody whose files hold no such folder is no voice of theirs.
  assert.equal((await upload(BOB)).status, 400);
  assert.equal(existsSync(s.folder("uB", own)), false);
});

test("a file comes back byte for byte with its type, and a folder or a missing path is refused", async (t) => {
  const s = await start(t);
  const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(200 * 1024)]);
  s.put("uA", "chat", "docs/a.pdf", pdf);
  const res = await s.get("file", ALICE, path("chat/docs/a.pdf"));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), pdf);
  assert.equal((await s.get("file", ALICE, path("chat/docs"))).status, 400);
  const missing = await s.get("file", ALICE, path("chat/nope.pdf"));
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "not_found");
  assert.equal((await s.get("file", ALICE)).status, 400);
});

test("a file moves from one voice's folder to another's, and nowhere outside the voices' folders", async (t) => {
  const s = await start(t);
  s.put("uA", "chat", "report.txt", "report");
  s.put("uA", "research", "taken.txt", "research's");
  s.put("uA", "chat", "taken.txt", "chat's");
  const moved = await s.post("move", { from: "chat/report.txt", to: "research/inbox/report.txt" });
  assert.equal(moved.status, 200);
  assert.equal(s.read("uA", "research", "inbox/report.txt").toString(), "report");
  assert.equal((await s.get("file", ALICE, path("chat/report.txt"))).status, 404);
  // a place a voice already holds a file at, a folder no voice owns, a whole voice folder and a path that leaves the folders
  assert.equal((await s.post("move", { from: "chat/taken.txt", to: "research/taken.txt" })).status, 400);
  assert.equal((await s.post("move", { from: "chat/taken.txt", to: "stray/taken.txt" })).status, 400);
  assert.equal((await s.post("move", { from: "chat", to: "research/chat" })).status, 400);
  assert.equal((await s.post("move", { from: "chat/taken.txt", to: "../../u-uB/files/research/x.txt" })).status, 400);
  assert.equal((await s.post("move", { from: "chat/taken.txt", to: "/etc/x.txt" })).status, 400);
  assert.equal(s.read("uA", "chat", "taken.txt").toString(), "chat's");
  // a voice the person uses that has no file yet is a place to move to
  assert.equal((await s.post("move", { from: "chat/taken.txt", to: "ideas/taken.txt" })).status, 200);
  assert.equal(s.read("uA", "ideas", "taken.txt").toString(), "chat's");
});

test("a deleted file is in the trash for the person to restore, and is not put over a file that took its place", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  s.put("uA", "chat", "a/b.txt", "first");
  assert.equal((await s.post("delete", { path: "chat/a/b.txt" })).status, 200);
  assert.equal((await s.get("file", ALICE, path("chat/a/b.txt"))).status, 404);
  const { items } = await (await s.get("trash")).json();
  assert.equal(items.length, 1);
  assert.deepEqual({ voice: items[0].voice, path: items[0].path }, { voice: "chat", path: "a/b.txt" });
  s.put("uA", "chat", "a/b.txt", "second");
  const blocked = await s.post("restore", { id: items[0].id, voice: "chat" });
  assert.equal(blocked.status, 400);
  const why = await blocked.json();
  assert.match(why.error, /already at the original place/);
  assert.equal(why.code, "taken");
  assert.equal((await s.post("delete", { path: "chat/a/b.txt" })).status, 200);
  const both = (await (await s.get("trash")).json()).items;
  assert.equal(both.length, 2);
  const first = both.find((item) => item.id === items[0].id);
  assert.equal((await s.post("restore", { id: first.id, voice: "chat" })).status, 200);
  assert.equal(s.read("uA", "chat", "a/b.txt").toString(), "first");
  assert.equal((await (await s.get("trash")).json()).items.length, 1);
  // a whole voice folder is not deleted from here
  assert.equal((await s.post("delete", { path: "chat" })).status, 400);
});

test("no bearer, no identity, a voice's identity, an identity that names a voice and a wrong verb are each refused", async (t) => {
  const s = await start(t);
  s.put("uA", "chat", "a.txt", "a");
  assert.equal((await s.raw("list", { headers: ALICE })).status, 401, "no bearer");
  assert.equal((await s.raw("list", { headers: { authorization: `Bearer ${TOKEN}` } })).status, 401, "no identity");
  assert.equal((await s.get("list", ALICE_VOICE)).status, 401, "a voice's audience is not the Files page's");
  assert.equal((await s.get("list", ALICE_FILES_WITH_VOICE)).status, 403, "the Files page names no voice");
  assert.equal((await s.get("file", ALICE_FILES_WITH_VOICE, path("chat/a.txt"))).status, 403);
  assert.equal((await s.post("delete", { path: "chat/a.txt" }, ALICE_FILES_WITH_VOICE)).status, 403);
  assert.equal(s.read("uA", "chat", "a.txt").toString(), "a");
  assert.equal((await s.post("list", {})).status, 405);
  assert.equal((await s.get("move")).status, 405);
  assert.equal((await s.get("nothing")).status, 404);
  // the voice-level read is not open to the person's identity either
  assert.notEqual((await s.raw("../file", { headers: { authorization: `Bearer ${TOKEN}`, ...ALICE } }, path("chat/a.txt"))).status, 200);
});

test("a person is named by the identity alone: a stray user id, voice or name in the query or the body is a 400 that touches nothing", async (t) => {
  const s = await start(t);
  s.put("uA", "chat", "a.txt", "a");
  s.put("uB", "chat", "a.txt", "bob's");
  for (const query of ["?path=chat&userId=uB", "?path=chat&uid=uB", "?path=chat&voice=research", "?path=chat&path=research", "?user=uB"]) {
    assert.equal((await s.get("list", ALICE, query)).status, 400, query);
  }
  assert.equal((await s.get("trash", ALICE, "?userId=uB")).status, 400);
  for (const [route, body] of [
    ["delete", { path: "chat/a.txt", userId: "uB" }],
    ["delete", { path: "chat/a.txt", uid: "uB" }],
    ["move", { from: "chat/a.txt", to: "research/a.txt", voice: "research" }],
    ["restore", { id: "x", voice: "chat", userId: "uB" }],
    ["delete", { path: ["chat/a.txt"] }],
    ["delete", {}],
    ["delete", []],
  ]) assert.equal((await s.post(route, body)).status, 400, `${route} ${JSON.stringify(body)}`);
  assert.equal((await s.post("delete", "not json")).status, 400);
  assert.equal((await s.post("delete", "x".repeat(20_000))).status, 413);
  assert.equal((await s.raw("delete", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...ALICE }, body: "{}" }, "?userId=uB")).status, 400);
  assert.equal(s.read("uA", "chat", "a.txt").toString(), "a");
  assert.equal(s.read("uB", "chat", "a.txt").toString(), "bob's");
  // the same call as Bob acts on Bob's files
  assert.equal((await s.post("delete", { path: "chat/a.txt" }, BOB)).status, 200);
  assert.equal(s.read("uA", "chat", "a.txt").toString(), "a");
});

test("a path that leaves the person's folders, or crosses a symlink, is refused and leaks nothing", async (t) => {
  const s = await start(t);
  s.put("uA", "research", "secret.txt", "research's");
  s.put("uB", "chat", "bob.txt", "bob's");
  mkdirSync(s.folder("uA", "chat"), { recursive: true });
  symlinkSync(join(s.folder("uA", "research"), "secret.txt"), join(s.folder("uA", "chat"), "link.txt"));
  symlinkSync(s.folder("uB", "chat"), join(s.folder("uA", "chat"), "bobs"));
  for (const value of ["..", "../u-uB/files/chat/bob.txt", "chat/../../u-uB/files/chat/bob.txt", "/etc/passwd", "chat\\..\\x", "chat/link.txt", "chat/bobs/bob.txt", "chat/bobs", "chat/a\0b"]) {
    for (const route of ["list", "file"]) {
      const res = await s.get(route, ALICE, path(value));
      assert.ok([400, 404].includes(res.status), `${route} ${JSON.stringify(value)} answered ${res.status}`);
      const text = await res.text();
      assert.ok(!text.includes("bob's") && !text.includes("research's"), `${route} ${JSON.stringify(value)} leaked`);
    }
  }
  assert.equal((await s.post("delete", { path: "chat/bobs/bob.txt" })).status, 400);
  assert.equal(s.read("uB", "chat", "bob.txt").toString(), "bob's");
});
