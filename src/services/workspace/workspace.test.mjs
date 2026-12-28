// The workspace service on the signed identity: each tool, the path rules, the quota, and who can reach whose folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { createWorkspace } from "./workspace.mjs";
import { MAX_OUT_BYTES } from "./image.mjs";
import sharp from "sharp";
import { createTools } from "./tools.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";
import { needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const KEYS = testIdentity("t");
const KEY = KEYS.head;
const tenant = { access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } }, roles: [], inbox: { senders: [] } };
// An identity lives 60 s (`DEFAULT_TTL_SEC`), and the picture tests below are most of this file's 14 s on an idle machine and several times that on a loaded one. The value is signed when a call reads it,
// as the head does for each request, not once when the file loads: a constant signed at load is refused as expired by every call after the first minute.
const id = (uid, email, voice, aud = "workspace", key = KEY) => ({
  get [IDENTITY_HEADER]() {
    return signIdentity({ uid, email, aud, ...(voice ? { voice } : {}) }, key);
  },
});
const ALICE_ELIA = id("uA", "a@example.com", "elia");
const ALICE_LUCIA = id("uA", "a@example.com", "lucia");
const ALICE = id("uA", "a@example.com", undefined, "workspace-files");
const ALICE_NO_VOICE = id("uA", "a@example.com");
const BOB_ELIA = id("uB", "b@example.com", "elia");

function start(t, opts = {}, sandbox) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-"));
  const keyFile = join(dir, "identity.key");
  const data = join(dir, "data");
  const workspace = createWorkspace({ dir: data, ...opts });
  const tools = createTools({ workspace, sandbox, authorize: serviceAccess({ aud: "workspace", tenant, tenantId: "t" }).authorize, authorizeFiles: serviceAccess({ aud: "workspace-files", tenant, tenantId: "t" }).authorize });
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (who, name, args = {}) => {
    const r = await tools.call(name, args, { headers: who });
    let json = null;
    try {
      json = JSON.parse(r.text);
    } catch {}
    return { ...r, json };
  };
  return { call, data, person: (uid) => join(data, "people", `u-${uid}`) };
}

test("write, read, list, stat, edit, search, move and delete each do their job", { skip: NO_PROC }, async (t) => {
  const s = start(t);
  assert.equal((await s.call(ALICE_ELIA, "workspace_write", { path: "notes/a.txt", content: "hello world\nsecond line" })).isError, false);
  assert.equal((await s.call(ALICE_ELIA, "workspace_read", { path: "notes/a.txt" })).json.content, "hello world\nsecond line");
  assert.equal((await s.call(ALICE_ELIA, "workspace_read", { path: "notes/a.txt", offset: 6, length: 5 })).json.content, "world");
  const listed = (await s.call(ALICE_ELIA, "workspace_list", { path: "notes" })).json.entries;
  assert.deepEqual(listed.map((e) => [e.name, e.type, e.size]), [["a.txt", "file", 23]]);
  const stat = (await s.call(ALICE_ELIA, "workspace_stat", { path: "notes" })).json;
  assert.deepEqual([stat.path, stat.type], ["notes", "folder"]);
  assert.equal((await s.call(ALICE_ELIA, "workspace_edit", { path: "notes/a.txt", find: "second", replace: "third" })).isError, false);
  assert.equal((await s.call(ALICE_ELIA, "workspace_read", { path: "notes/a.txt" })).json.content, "hello world\nthird line");
  assert.match((await s.call(ALICE_ELIA, "workspace_edit", { path: "notes/a.txt", find: "l", replace: "L" })).text, /more than once/);
  assert.match((await s.call(ALICE_ELIA, "workspace_edit", { path: "notes/a.txt", find: "zzz", replace: "L" })).text, /does not occur/);
  const found = (await s.call(ALICE_ELIA, "workspace_search", { query: "THIRD" })).json.matches;
  assert.deepEqual(found, [{ path: "notes/a.txt", line: 2, text: "third line" }]);
  assert.equal((await s.call(ALICE_ELIA, "workspace_search", { query: "a.txt" })).json.matches[0].match, "name");
  assert.equal((await s.call(ALICE_ELIA, "workspace_move", { from: "notes/a.txt", to: "b/c.txt" })).isError, false);
  assert.equal((await s.call(ALICE_ELIA, "workspace_stat", { path: "notes/a.txt" })).isError, true);
  const del = await s.call(ALICE_ELIA, "workspace_delete", { path: "b/c.txt" });
  assert.equal(del.isError, false);
  assert.equal((await s.call(ALICE_ELIA, "workspace_read", { path: "b/c.txt" })).isError, true);
});

test("an overwrite and a delete go to a trash the person restores from", { skip: NO_PROC }, async (t) => {
  const s = start(t);
  const ws = createWorkspace({ dir: s.data });
  await s.call(ALICE_ELIA, "workspace_write", { path: "f.txt", content: "v1" });
  await s.call(ALICE_ELIA, "workspace_write", { path: "f.txt", content: "v2" });
  await s.call(ALICE_ELIA, "workspace_delete", { path: "f.txt" });
  const person = { userId: "uA" };
  const items = (await ws.trash(person)).items;
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((i) => [i.voice, i.path]), [["elia", "f.txt"], ["elia", "f.txt"]]);
  const v2 = items.find((i) => readFileSync(join(s.person("uA"), "trash", "elia", i.id, "item"), "utf8") === "v2");
  assert.equal((await ws.restore(person, { id: v2.id, voice: "elia" })).path, "elia/f.txt");
  assert.equal((await s.call(ALICE_ELIA, "workspace_read", { path: "f.txt" })).json.content, "v2");
  assert.match((await ws.restore(person, { id: items.find((i) => i !== v2).id, voice: "elia" })).error, /already/);
});

test("binary is capped and travels as base64; a binary file is not read as text", { skip: NO_PROC }, async (t) => {
  const s = start(t, { maxTextBytes: 10, maxBinaryBytes: 16 });
  const bytes = Buffer.from([0, 1, 2, 255, 254]);
  await s.call(ALICE_ELIA, "workspace_write", { path: "p.bin", content: bytes.toString("base64"), encoding: "base64" });
  assert.match((await s.call(ALICE_ELIA, "workspace_read", { path: "p.bin" })).text, /binary/);
  assert.equal(Buffer.from((await s.call(ALICE_ELIA, "workspace_read", { path: "p.bin", encoding: "base64" })).json.content, "base64").equals(bytes), true);
  assert.match((await s.call(ALICE_ELIA, "workspace_write", { path: "big.txt", content: "x".repeat(11) })).text, /capped/);
  assert.match((await s.call(ALICE_ELIA, "workspace_write", { path: "big.bin", content: Buffer.alloc(17).toString("base64"), encoding: "base64" })).text, /capped/);
  assert.match((await s.call(ALICE_ELIA, "workspace_write", { path: "bad.bin", content: "not base64!", encoding: "base64" })).text, /base64/);
});

test("a path that leaves the folder is refused: .., an absolute path, a backslash", { skip: NO_PROC }, async (t) => {
  const s = start(t);
  await s.call(ALICE_LUCIA, "workspace_write", { path: "secret.txt", content: "lucia's" });
  for (const path of ["../lucia/secret.txt", "a/../../lucia/secret.txt", "/etc/passwd", `${s.data}/people`, "..\\x", ".."]) {
    for (const [tool, args] of [["workspace_read", { path }], ["workspace_write", { path, content: "x" }], ["workspace_list", { path }], ["workspace_delete", { path }], ["workspace_move", { from: "x", to: path }], ["workspace_stat", { path }]]) {
      assert.equal((await s.call(ALICE_ELIA, tool, args)).isError, true, `${tool} ${path}`);
    }
  }
  assert.equal(readFileSync(join(s.person("uA"), "files", "lucia", "secret.txt"), "utf8"), "lucia's");
});

test("a planted symlink, and a symlinked parent, are not followed", { skip: NO_PROC }, async (t) => {
  const s = start(t);
  await s.call(ALICE_ELIA, "workspace_write", { path: "keep.txt", content: "ok" });
  const outside = join(s.data, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "target.txt"), "outside secret");
  const folder = join(s.person("uA"), "files", "elia");
  symlinkSync(join(outside, "target.txt"), join(folder, "link.txt"));
  symlinkSync(outside, join(folder, "dir"));
  assert.equal((await s.call(ALICE_ELIA, "workspace_read", { path: "link.txt" })).isError, true);
  assert.equal((await s.call(ALICE_ELIA, "workspace_read", { path: "dir/target.txt" })).isError, true);
  assert.equal((await s.call(ALICE_ELIA, "workspace_write", { path: "dir/new.txt", content: "x" })).isError, true);
  assert.equal((await s.call(ALICE_ELIA, "workspace_write", { path: "link.txt", content: "x" })).isError, true);
  assert.equal((await s.call(ALICE_ELIA, "workspace_delete", { path: "dir" })).isError, true);
  assert.equal(existsSync(join(outside, "new.txt")), false);
  assert.equal(readFileSync(join(outside, "target.txt"), "utf8"), "outside secret");
  const names = (await s.call(ALICE_ELIA, "workspace_list")).json.entries.map((e) => e.name);
  assert.deepEqual(names, ["keep.txt"], "a symlink is not listed");
  assert.equal((await s.call(ALICE_ELIA, "workspace_search", { query: "outside secret" })).json.matches.length, 0);
});

test("a symlinked voice folder or person folder is refused too", async (t) => {
  const s = start(t);
  const outside = join(s.data, "outside");
  mkdirSync(outside);
  mkdirSync(join(s.person("uA"), "files"), { recursive: true });
  symlinkSync(outside, join(s.person("uA"), "files", "elia"));
  assert.equal((await s.call(ALICE_ELIA, "workspace_write", { path: "x.txt", content: "x" })).isError, true);
  assert.equal(existsSync(join(outside, "x.txt")), false);
});

test("a write past the quota is refused, an overwrite counts only what it adds, and a delete frees room", { skip: NO_PROC }, async (t) => {
  const s = start(t, { quotaBytes: 10 });
  assert.equal((await s.call(ALICE_ELIA, "workspace_write", { path: "a", content: "123456" })).isError, false);
  assert.match((await s.call(ALICE_ELIA, "workspace_write", { path: "b", content: "12345" })).text, /quota/);
  assert.equal((await s.call(ALICE_ELIA, "workspace_write", { path: "a", content: "1234567890" })).isError, false, "replacing counts the difference");
  assert.match((await s.call(ALICE_LUCIA, "workspace_write", { path: "c", content: "1" })).text, /quota/, "the quota is the person's, across voices");
  assert.equal((await s.call(BOB_ELIA, "workspace_write", { path: "c", content: "1234567890" })).isError, false, "another person has their own");
  await s.call(ALICE_ELIA, "workspace_delete", { path: "a" });
  assert.equal((await s.call(ALICE_LUCIA, "workspace_write", { path: "c", content: "1" })).isError, false);
});

test("a call carrying another person's identity reaches only that person's files", { skip: NO_PROC }, async (t) => {
  const s = start(t);
  await s.call(ALICE_ELIA, "workspace_write", { path: "mine.txt", content: "alice" });
  assert.equal((await s.call(BOB_ELIA, "workspace_read", { path: "mine.txt" })).isError, true);
  assert.deepEqual((await s.call(BOB_ELIA, "workspace_list")).json.entries, []);
  assert.equal((await s.call(BOB_ELIA, "workspace_search", { query: "alice" })).json.matches.length, 0);
  for (const args of [{ path: "mine.txt", userId: "uA" }, { path: "mine.txt", person: "uA" }, { path: "mine.txt", voice: "elia" }]) {
    assert.match((await s.call(BOB_ELIA, "workspace_read", args)).text, /unknown argument/);
  }
  assert.equal((await s.call(BOB_ELIA, "workspace_read", { path: "../../u-uA/files/elia/mine.txt" })).isError, true);
});

test("an unsigned call, a wrong key and another service's identity are refused", async (t) => {
  const s = start(t);
  for (const who of [{}, id("uA", "a@example.com", "elia", "workspace", { ...KEY, kid: "0".repeat(16) }), id("uA", "a@example.com", "elia", "pages")]) {
    const r = await s.call(who, "workspace_list");
    assert.equal(r.isError, true);
    assert.equal(existsSync(join(s.data, "people")), false);
  }
});

test("a voice never reaches another voice's folder, and the person sees all of them", { skip: NO_PROC }, async (t) => {
  const s = start(t);
  await s.call(ALICE_ELIA, "workspace_write", { path: "e.txt", content: "from elia" });
  await s.call(ALICE_LUCIA, "workspace_write", { path: "l.txt", content: "from lucia" });
  assert.deepEqual((await s.call(ALICE_ELIA, "workspace_list")).json.entries.map((e) => e.name), ["e.txt"]);
  assert.equal((await s.call(ALICE_ELIA, "workspace_read", { path: "lucia/l.txt" })).isError, true, "lucia/l.txt is a path inside elia's folder");
  assert.equal((await s.call(ALICE_ELIA, "workspace_search", { query: "lucia" })).json.matches.length, 0);
  assert.equal((await s.call(ALICE_ELIA, "workspace_move", { from: "e.txt", to: "../lucia/e.txt" })).isError, true);

  assert.deepEqual((await s.call(ALICE, "workspace_list")).json.entries.map((e) => [e.name, e.type]), [["elia", "folder"], ["lucia", "folder"]]);
  assert.equal((await s.call(ALICE, "workspace_read", { path: "lucia/l.txt" })).json.content, "from lucia");
  assert.deepEqual((await s.call(ALICE, "workspace_search", { query: "from" })).json.matches.map((m) => m.path).sort(), ["elia/e.txt", "lucia/l.txt"]);
  assert.equal((await s.call(ALICE, "workspace_move", { from: "elia/e.txt", to: "lucia/e.txt" })).isError, false, "the person hands a file from one voice to another");
  assert.equal((await s.call(ALICE_LUCIA, "workspace_read", { path: "e.txt" })).json.content, "from elia");
  assert.equal((await s.call(ALICE, "workspace_write", { path: "stray.txt", content: "x" })).isError, true, "a file goes inside a voice's folder");
  assert.equal((await s.call(ALICE, "workspace_delete", { path: "elia" })).isError, true, "a whole voice folder is not deleted by a path");
});

test("a call with no voice and no person marker is refused, and the person marker cannot carry a voice", { skip: NO_PROC }, async (t) => {
  const s = start(t);
  await s.call(ALICE_ELIA, "workspace_write", { path: "e.txt", content: "x" });
  for (const [tool, args] of [["workspace_list", {}], ["workspace_search", { query: "x" }]]) {
    const r = await s.call(ALICE_NO_VOICE, tool, args);
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /no voice/);
  }
  assert.equal((await s.call(ALICE_NO_VOICE, "workspace_read", { path: "elia/e.txt" })).isError, true);
  assert.equal((await s.call(id("uA", "a@example.com", "elia", "workspace-files"), "workspace_list")).isError, true);
  assert.equal((await s.call(ALICE, "workspace_list")).json.entries.length, 1, "the Files page identity sees the folders");
});

// `workspace_run` goes through the same two audiences: a voice's call runs on that voice's folder, the Files page runs nothing, and the caller never names a person or a voice.
test("workspace_run runs as the signed voice and person, with no argument to name either, and the Files page runs nothing", async (t) => {
  const seen = [];
  const sandbox = { run: async (caller, args) => (seen.push([caller, args]), { ok: true, exitCode: 0, stdout: "hi" }) };
  const s = start(t, {}, sandbox);
  const r = await s.call(ALICE_ELIA, "workspace_run", { runtime: "python", code: "print('hi')", timeoutSeconds: 5 });
  assert.deepEqual([r.isError, r.json], [false, { exitCode: 0, stdout: "hi" }]);
  assert.deepEqual([seen[0][0].userId, seen[0][0].voice, seen[0][1]], ["uA", "elia", { runtime: "python", code: "print('hi')", timeoutSeconds: 5 }]);
  for (const stray of [{ voice: "lucia" }, { userId: "uB" }, { path: "x" }, { image: "alpine" }, { network: "host" }, { mounts: ["/"] }, { token: "jt_x" }, { job: "j1" }, { leaseToken: "jt_x" }, { person: "b@example.com" }]) {
    assert.match((await s.call(ALICE_ELIA, "workspace_run", { runtime: "shell", code: "id", ...stray })).text, /unknown argument/);
  }
  // The keys of a call are names, and the only thing of that kind a caller supplies: who they are leased for is the signed person, which the sandbox reads from the caller.
  await s.call(ALICE_ELIA, "workspace_run", { runtime: "shell", code: "vera-lease list", secrets: ["deploy-token"] });
  assert.deepEqual([seen[1][0].userId, seen[1][1].secrets], ["uA", ["deploy-token"]]);
  seen.pop();
  assert.equal((await s.call(ALICE, "workspace_run", { runtime: "shell", code: "id" })).isError, false, "the tool layer lets it through...");
  assert.equal(seen.length, 2);
  assert.equal(seen[1][0].voice, undefined, "...with no voice, which the sandbox refuses");
  for (const who of [{}, ALICE_NO_VOICE, id("uA", "a@example.com", "elia", "pages")]) {
    const before = seen.length;
    assert.equal((await s.call(who, "workspace_run", { runtime: "shell", code: "id" })).isError, true);
    assert.equal(seen.length, before, "nothing ran");
  }
  const bare = start(t);
  assert.match((await bare.call(ALICE_ELIA, "workspace_run", { runtime: "shell", code: "id" })).text, /runs no code/);
});

test("workspace_view_image returns a png and a jpeg as image content, and refuses what is not a folder image", { skip: NO_PROC }, async (t) => {
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#336699" } }).png().toBuffer();
  const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#996633" } }).jpeg().toBuffer();
  const s = start(t, { maxImageBytes: Math.max(png.length, jpeg.length) + 8 });
  await s.call(ALICE_ELIA, "workspace_write", { path: "slides/a.png", content: png.toString("base64"), encoding: "base64" });
  await s.call(ALICE_ELIA, "workspace_write", { path: "b.dat", content: jpeg.toString("base64"), encoding: "base64" });
  const a = await s.call(ALICE_ELIA, "workspace_view_image", { path: "slides/a.png" });
  assert.equal(a.isError, false);
  assert.deepEqual(a.image, { data: png.toString("base64"), mimeType: "image/png" });
  const b = await s.call(ALICE_ELIA, "workspace_view_image", { path: "b.dat" });
  assert.deepEqual(b.image, { data: jpeg.toString("base64"), mimeType: "image/jpeg" }, "the type is read from the bytes, not the name");

  await s.call(ALICE_LUCIA, "workspace_write", { path: "secret.png", content: png.toString("base64"), encoding: "base64" });
  const outside = join(s.data, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "x.png"), png);
  const folder = join(s.person("uA"), "files", "elia");
  symlinkSync(join(outside, "x.png"), join(folder, "link.png"));
  symlinkSync(outside, join(folder, "dir"));
  await s.call(ALICE_ELIA, "workspace_write", { path: "n.txt", content: "just text" });
  await s.call(ALICE_ELIA, "workspace_write", { path: "fake.png", content: Buffer.concat([png.subarray(0, 8), Buffer.alloc(20, 1)]).toString("base64"), encoding: "base64" });
  await s.call(ALICE_ELIA, "workspace_write", { path: "big.png", content: Buffer.concat([png, Buffer.alloc(jpeg.length + 100)]).toString("base64"), encoding: "base64" });
  for (const [path, why] of [["../lucia/secret.png", /./], ["/etc/passwd", /./], ["link.png", /./], ["dir/x.png", /./], ["fake.png", /not a png, jpeg, webp or gif/], ["n.txt", /not a png, jpeg, webp or gif/], ["big.png", /over \d+ bytes/], ["missing.png", /not found/], ["slides", /./]]) {
    const r = await s.call(ALICE_ELIA, "workspace_view_image", { path });
    assert.equal(r.isError, true, path);
    assert.equal(r.image, undefined, path);
    assert.match(r.text, why, path);
  }
});

test("workspace_view_image shrinks a large picture to the longest-side cap and says what the file really was", { skip: NO_PROC }, async (t) => {
  const s = start(t, { maxImageBytes: 32 * 1024 * 1024 });
  // Noise does not compress, so the source is a real megabyte-scale photo stand-in.
  const raw = Buffer.alloc(3200 * 2400 * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  const photo = await sharp(raw, { raw: { width: 3200, height: 2400, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  const alpha = await sharp({ create: { width: 2000, height: 1000, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0.5 } } }).png().toBuffer();
  await s.call(ALICE_ELIA, "workspace_write", { path: "photo.jpg", content: photo.toString("base64"), encoding: "base64" });
  await s.call(ALICE_ELIA, "workspace_write", { path: "cutout.png", content: alpha.toString("base64"), encoding: "base64" });

  const r = await s.call(ALICE_ELIA, "workspace_view_image", { path: "photo.jpg" });
  assert.equal(r.isError, false);
  const out = Buffer.from(r.image.data, "base64");
  const meta = await sharp(out).metadata();
  // Within the side cap and the byte budget the agents SDK keeps, with the shape of the photo.
  assert.ok(Math.max(meta.width, meta.height) <= 1568, `${meta.width}x${meta.height}`);
  assert.equal(meta.width * 3, meta.height * 4);
  assert.equal(meta.format, "jpeg");
  assert.ok(out.length <= MAX_OUT_BYTES, `${out.length}`);
  assert.equal(r.image.mimeType, "image/jpeg");
  assert.deepEqual({ size: r.json.size, width: r.json.width, height: r.json.height }, { size: photo.length, width: 3200, height: 2400 });

  const c = await s.call(ALICE_ELIA, "workspace_view_image", { path: "cutout.png" });
  const cm = await sharp(Buffer.from(c.image.data, "base64")).metadata();
  assert.deepEqual([c.image.mimeType, cm.format, cm.width, cm.height, cm.hasAlpha], ["image/png", "png", 1568, 784, true], "transparency is kept");
});

test("workspace_view_image takes a picture over 5 MiB at the default caps and hands back no more than the byte budget, even within the side cap", { skip: NO_PROC }, async (t) => {
  const s = start(t);
  // Random pixels do not compress, so a 1500 px square png is about 6.8 MB: over the old 5 MiB input cap, and within 1568 px on both sides.
  const heavy = await sharp(randomBytes(1500 * 1500 * 3), { raw: { width: 1500, height: 1500, channels: 3 } }).png().toBuffer();
  assert.ok(heavy.length > 5 * 1024 * 1024, `${heavy.length}`);
  await s.call(ALICE_ELIA, "workspace_write", { path: "heavy.png", content: heavy.toString("base64"), encoding: "base64" });
  const r = await s.call(ALICE_ELIA, "workspace_view_image", { path: "heavy.png" });
  assert.equal(r.isError, false, r.text);
  const out = Buffer.from(r.image.data, "base64");
  assert.ok(out.length <= MAX_OUT_BYTES, `${out.length}`);
  const meta = await sharp(out).metadata();
  assert.deepEqual([r.image.mimeType, meta.format, meta.width === meta.height], ["image/jpeg", "jpeg", true], "re-encoded, never cropped");
  assert.ok(meta.width <= 1500, "never enlarged");
  assert.deepEqual({ size: r.json.size, width: r.json.width, height: r.json.height }, { size: heavy.length, width: 1500, height: 1500 });
});

test("workspace_view_image keeps the transparency of a heavy cutout within the byte budget", { skip: NO_PROC }, async (t) => {
  const s = start(t);
  const noisy = await sharp(randomBytes(1200 * 800 * 4), { raw: { width: 1200, height: 800, channels: 4 } }).png().toBuffer();
  await s.call(ALICE_ELIA, "workspace_write", { path: "noisy.png", content: noisy.toString("base64"), encoding: "base64" });
  const r = await s.call(ALICE_ELIA, "workspace_view_image", { path: "noisy.png" });
  assert.equal(r.isError, false, r.text);
  const out = Buffer.from(r.image.data, "base64");
  const meta = await sharp(out).metadata();
  assert.ok(out.length <= MAX_OUT_BYTES, `${out.length}`);
  assert.deepEqual([r.image.mimeType.split("/")[1], meta.hasAlpha], [meta.format, true]);
  assert.ok(Math.abs(meta.width / meta.height - 1.5) < 0.02, `${meta.width}x${meta.height}`);
});

test("workspace_view_image leaves a picture within the cap untouched and never enlarges it", { skip: NO_PROC }, async (t) => {
  const s = start(t);
  const small = await sharp({ create: { width: 640, height: 480, channels: 3, background: "#ccaa00" } }).jpeg().toBuffer();
  await s.call(ALICE_ELIA, "workspace_write", { path: "small.jpg", content: small.toString("base64"), encoding: "base64" });
  const r = await s.call(ALICE_ELIA, "workspace_view_image", { path: "small.jpg" });
  assert.equal(r.image.data, small.toString("base64"));
  assert.deepEqual({ width: r.json.width, height: r.json.height, size: r.json.size, shown: r.json.shown }, { width: 640, height: 480, size: small.length, shown: undefined });
});

// A move checks that the destination is free and then takes it: a file or folder that appears there in between (a move submitted twice, a voice's own write) is not replaced.
test("a move never replaces what appeared at the destination after the check, for a file or a folder", { skip: NO_PROC }, async (t) => {
  let appear = null;
  const s = start(t, { beforeMove: async ({ to }) => appear?.(to) });
  const files = join(s.person("uA"), "files");
  await s.call(ALICE, "workspace_write", { path: "elia/a.txt", content: "mine" });
  await s.call(ALICE, "workspace_write", { path: "elia/dir/inner.txt", content: "inner" });
  mkdirSync(join(files, "lucia"), { recursive: true });

  appear = (to) => writeFileSync(to, "theirs");
  const file = await s.call(ALICE, "workspace_move", { from: "elia/a.txt", to: "lucia/a.txt" });
  assert.equal(file.isError, true);
  assert.match(file.text, /already at the destination/);
  assert.equal(readFileSync(join(files, "lucia", "a.txt"), "utf8"), "theirs", "the file that appeared survives");
  assert.equal(readFileSync(join(files, "elia", "a.txt"), "utf8"), "mine", "and the one being moved stays where it was");

  appear = (to) => {
    mkdirSync(to);
    writeFileSync(join(to, "theirs.txt"), "theirs");
  };
  const folder = await s.call(ALICE, "workspace_move", { from: "elia/dir", to: "lucia/dir" });
  assert.equal(folder.isError, true);
  assert.equal(readFileSync(join(files, "lucia", "dir", "theirs.txt"), "utf8"), "theirs");
  assert.equal(readFileSync(join(files, "elia", "dir", "inner.txt"), "utf8"), "inner");

  // with nothing in the way both still move, the file keeping its bytes and no second name behind
  appear = null;
  assert.equal((await s.call(ALICE, "workspace_move", { from: "elia/a.txt", to: "lucia/b.txt" })).isError, false);
  assert.equal(existsSync(join(files, "elia", "a.txt")), false);
  assert.equal(readFileSync(join(files, "lucia", "b.txt"), "utf8"), "mine");
  assert.equal((await s.call(ALICE, "workspace_read", { path: "lucia/b.txt" })).isError, false, "a moved file has one name, so it is still read");
  assert.equal((await s.call(ALICE, "workspace_move", { from: "elia/dir", to: "lucia/moved" })).isError, false);
  assert.equal(readFileSync(join(files, "lucia", "moved", "inner.txt"), "utf8"), "inner");
  assert.equal(existsSync(join(files, "elia", "dir")), false);
  // a folder cannot be moved into itself, and the empty folder the attempt made is not left behind
  assert.equal((await s.call(ALICE, "workspace_move", { from: "lucia/moved", to: "lucia/moved/inside" })).isError, true);
  assert.equal(existsSync(join(files, "lucia", "moved", "inside")), false);
});

test("an offline run's directory: a shut folder counts as over the cap while it runs and is removed after, one name twice arrives twice, only documents come back", { skip: NO_PROC }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-scratch-"));
  try {
    const workspace = createWorkspace({ dir });
    const me = { userId: "uS", voice: "chat" };
    for (const path of ["a/total.csv", "b/total.csv"]) assert.equal((await workspace.write(me, { path, content: path })).ok, true);
    const begun = await workspace.beginScratch(me, { folder: "Vera/m", inputs: ["a/total.csv", "b/total.csv"] });
    assert.equal(begun.ok, true, begun.error);
    const { scratch } = begun;
    assert.deepEqual(readdirSync(join(scratch.dir, "inputs")).sort(), ["2-total.csv", "total.csv"]);
    mkdirSync(join(scratch.dir, "shut"));
    writeFileSync(join(scratch.dir, "shut", "in.md"), "kept");
    writeFileSync(join(scratch.dir, "run.sh"), "x");
    writeFileSync(join(scratch.dir, "a\u202efdp.md"), "y");
    chmodSync(join(scratch.dir, "shut"), 0o300);
    // A folder that lists its files and lets none be looked at hides their size the same way.
    chmodSync(join(scratch.dir, "shut"), 0o600);
    if (process.getuid() !== 0) assert.equal(await workspace.measureScratch(scratch), Infinity);
    chmodSync(join(scratch.dir, "shut"), 0o300);
    writeFileSync(join(scratch.dir, "page.html"), "<script></script>");
    writeFileSync(join(scratch.dir, "picture.svg"), "<svg/>");
    // Root reads what is shut, so there is nothing to see there.
    if (process.getuid() !== 0) assert.equal(await workspace.measureScratch(scratch), Infinity);
    const settled = await workspace.endScratch(me, scratch);
    assert.deepEqual(settled.created, ["Vera/m/shut/in.md"]);
    assert.deepEqual([...settled.skipped].sort(), ["a?fdp.md", "page.html", "picture.svg", "run.sh"]);
    assert.deepEqual(readdirSync(join(dir, "scratch")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a delete that cannot record where the file came from leaves the file where it was", { skip: NO_PROC }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "trash-order-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let calls = Infinity;
  const workspace = createWorkspace({ dir, now: () => (calls-- > 0 ? Date.now() : Number.NaN) });
  const caller = { userId: "a".repeat(24), voice: "chat" };
  await workspace.write(caller, { path: "note.txt", content: "keep me" });
  // The clock answers once, for the slot's name, and then fails as the record is written.
  calls = 1;
  assert.equal((await workspace.delete(caller, { path: "note.txt" })).ok, false);
  calls = Infinity;
  assert.equal((await workspace.read(caller, { path: "note.txt" })).content, "keep me");
  assert.deepEqual((await workspace.trash(caller)).items, []);
});

/** `count` folders one inside the other under `at`, as a script makes them (no path can name the deepest), with five bytes at the bottom. */
const nest = (at, count) =>
  execFileSync(process.execPath, ["-e", 'const fs=require("fs");const[at,count]=process.argv.slice(1);process.chdir(at);for(let i=0;i<count;i++){fs.mkdirSync("d".repeat(20));process.chdir("d".repeat(20))}fs.writeFileSync("bottom","12345")', at, String(count)]);

test("what a script nested past any path counts in the quota, is named when a run is asked, is settled after one, and is erased", { skip: NO_PROC }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-deep-"));
  t.after(() => execFileSync("rm", ["-rf", dir]));
  const workspace = createWorkspace({ dir });
  const caller = { userId: "uA", voice: "elia" };
  const files = join(dir, "people", "u-uA", "files", "elia");
  await workspace.write(caller, { path: "keep/earlier.txt", content: "before" });

  // A run makes the tree: it is settled, the file it removed is in the trash and what it made is counted.
  const begun = await workspace.beginRun(caller, { homeBytes: 1e9 });
  rmSync(join(files, "keep"), { recursive: true });
  nest(files, 2200);
  nest(begun.run.home, 2200);
  const ended = await workspace.endRun(begun.run);
  assert.equal(ended.ok, true);
  assert.deepEqual(ended.deleted, ["keep/"]);
  assert.equal(ended.trashed.length, 1);
  assert.equal(ended.usedBytes, 5);
  assert.equal((await workspace.usage(caller)).usedBytes, 5);

  const refused = await workspace.beginRun(caller, { homeBytes: 1e9 });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /nested too deep.*move or delete d{20}$/);

  assert.equal(await workspace.erasePerson("uA"), true);
  assert.equal(await workspace.holdsPerson("uA"), false);
});
