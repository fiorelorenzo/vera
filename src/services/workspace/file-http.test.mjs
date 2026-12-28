// The route that hands a voice's file to the head for another tool's call: the bytes arrive intact, and only from the calling voice's folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createWorkspace } from "./workspace.mjs";
import { createFileRoutes, MAX_FILE_REF_BYTES } from "./file-http.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";
import { needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const KEYS = testIdentity("t");
const KEY = KEYS.head;
const TOKEN = "t".repeat(40);
const tenant = { access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } }, roles: [], inbox: { senders: [] } };
const id = (uid, email, voice, aud = "workspace") => ({ [IDENTITY_HEADER]: signIdentity({ uid, email, aud, ...(voice ? { voice } : {}) }, KEY) });
const ELIA = id("uA", "a@example.com", "elia");
const LUCIA = id("uA", "a@example.com", "lucia");
const BOB_ELIA = id("uB", "b@example.com", "elia");
const NO_VOICE = id("uA", "a@example.com");
const FILES_PAGE = id("uA", "a@example.com", undefined, "workspace-files");

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-file-"));
  const keyFile = join(dir, "identity.key");
  const data = join(dir, "data");
  const workspace = createWorkspace({ dir: data });
  const server = serveMcp({
    port: 0,
    token: TOKEN,
    serverName: "workspace",
    tools: [],
    call: async () => ({ isError: true, text: "none" }),
    http: createFileRoutes({ workspace, authorize: serviceAccess({ aud: "workspace", tenant, tenantId: "t" }).authorize }),
  });
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const get = (route, who, path, bearer = TOKEN) =>
    fetch(`${base}${route}${path === undefined ? "" : `?path=${encodeURIComponent(path)}`}`, { headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...who } });
  return { get, workspace, person: (uid) => join(data, "people", `u-${uid}`) };
}

// A 300 KB document with every byte value in it, so a text round trip or a truncation shows.
const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(300 * 1024), Buffer.from("\n%%EOF\n")]);
const md5 = (buffer) => createHash("md5").update(buffer).digest("hex");

test("a 300 KB file of the voice's folder comes back byte for byte, with its name and type", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  assert.equal((await s.workspace.write({ userId: "uA", voice: "elia" }, { path: "invoices/2026-11/Fattura Wix.pdf", content: PDF.toString("base64"), encoding: "base64" })).ok, true);
  const res = await s.get("/v1/file", ELIA, "invoices/2026-11/Fattura Wix.pdf");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal(decodeURIComponent(res.headers.get("x-vera-file-name")), "Fattura Wix.pdf");
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.length, PDF.length);
  assert.equal(md5(bytes), md5(PDF));
  const stat = await (await s.get("/v1/file/stat", ELIA, "invoices/2026-11/Fattura Wix.pdf")).json();
  const sha256 = createHash("sha256").update(PDF).digest("hex");
  assert.deepEqual({ ...stat, modifiedAt: typeof stat.modifiedAt }, { path: "invoices/2026-11/Fattura Wix.pdf", name: "Fattura Wix.pdf", type: "application/pdf", size: PDF.length, modifiedAt: "string", sha256 });
  assert.equal(res.headers.get("x-vera-file-sha256"), sha256);
  assert.ok(!Number.isNaN(Date.parse(stat.modifiedAt)));
  // The digest follows the bytes: a rewritten file of the same size has another one, which is what the head compares the card's against.
  const changed = Buffer.from(PDF);
  changed[100] ^= 0xff;
  assert.equal((await s.workspace.write({ userId: "uA", voice: "elia" }, { path: "invoices/2026-11/Fattura Wix.pdf", content: changed.toString("base64"), encoding: "base64" })).ok, true);
  const after = await (await s.get("/v1/file/stat", ELIA, "invoices/2026-11/Fattura Wix.pdf")).json();
  assert.equal(after.size, stat.size);
  assert.notEqual(after.sha256, sha256);
  assert.equal(after.sha256, createHash("sha256").update(changed).digest("hex"));
});

test("a path outside the voice's folder, another voice's folder and another person's files are refused", async (t) => {
  const s = await start(t);
  const put = (uid, voice, name, content) => {
    mkdirSync(join(s.person(uid), "files", voice), { recursive: true });
    writeFileSync(join(s.person(uid), "files", voice, name), content);
  };
  put("uA", "elia", "mine.txt", "elia's file");
  put("uA", "lucia", "secret.txt", "lucia's file");
  put("uB", "elia", "bob.txt", "bob's file");
  assert.equal(await (await s.get("/v1/file", ELIA, "mine.txt")).text(), "elia's file");
  for (const path of ["../lucia/secret.txt", "lucia/secret.txt", "/etc/passwd", "..", "a/../../lucia/secret.txt", "..\\lucia\\secret.txt", "mine.txt\0", "../../u-uB/files/elia/bob.txt"]) {
    const res = await s.get("/v1/file", ELIA, path);
    assert.ok([400, 404].includes(res.status), `${JSON.stringify(path)} answered ${res.status}`);
    const body = await res.text();
    assert.ok(!body.includes("lucia's file") && !body.includes("bob's file"), `${JSON.stringify(path)} leaked a file`);
  }
  // Another voice and another person reading the same relative path see their own folders, never Elia's.
  assert.equal((await s.get("/v1/file", LUCIA, "mine.txt")).status, 404);
  assert.equal((await s.get("/v1/file", BOB_ELIA, "mine.txt")).status, 404);
  assert.equal(await (await s.get("/v1/file", BOB_ELIA, "bob.txt")).text(), "bob's file");
});

test("a symlink in the folder is not followed", async (t) => {
  const s = await start(t);
  mkdirSync(join(s.person("uA"), "files", "elia"), { recursive: true });
  mkdirSync(join(s.person("uA"), "files", "lucia"), { recursive: true });
  writeFileSync(join(s.person("uA"), "files", "lucia", "secret.txt"), "lucia's file");
  symlinkSync(join(s.person("uA"), "files", "lucia", "secret.txt"), join(s.person("uA"), "files", "elia", "link.txt"));
  const res = await s.get("/v1/file", ELIA, "link.txt");
  assert.equal(res.status, 400);
  assert.ok(!(await res.text()).includes("lucia's file"));
});

test("no bearer, no identity, no voice, the Files page's audience, a folder and a missing path are each refused", async (t) => {
  const s = await start(t);
  mkdirSync(join(s.person("uA"), "files", "elia", "d"), { recursive: true });
  writeFileSync(join(s.person("uA"), "files", "elia", "a.txt"), "a");
  assert.equal((await s.get("/v1/file", ELIA, "a.txt", null)).status, 401);
  assert.equal((await s.get("/v1/file", ELIA, "a.txt", "wrong")).status, 401);
  assert.equal((await s.get("/v1/file", {}, "a.txt")).status, 401);
  assert.equal((await s.get("/v1/file", NO_VOICE, "a.txt")).status, 403);
  assert.notEqual((await s.get("/v1/file", FILES_PAGE, "elia/a.txt")).status, 200);
  assert.equal((await s.get("/v1/file", ELIA, "d")).status, 400);
  assert.equal((await s.get("/v1/file", ELIA, "nope.pdf")).status, 404);
  assert.equal((await s.get("/v1/file", ELIA, undefined)).status, 400);
  assert.equal((await fetch(`${(await s.get("/v1/file", ELIA, "a.txt")).url.split("/v1")[0]}/v1/file?path=a.txt`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...ELIA } })).status, 405);
});

test("a file over the 25 MiB cap is refused before it is read", async (t) => {
  const s = await start(t);
  mkdirSync(join(s.person("uA"), "files", "elia"), { recursive: true });
  const big = join(s.person("uA"), "files", "elia", "big.bin");
  writeFileSync(big, "");
  truncateSync(big, MAX_FILE_REF_BYTES + 1);
  const res = await s.get("/v1/file", ELIA, "big.bin");
  assert.equal(res.status, 413);
  assert.match((await res.json()).error, /over the 26214400 bytes/);
  truncateSync(big, MAX_FILE_REF_BYTES);
  const ok = await s.get("/v1/file", ELIA, "big.bin");
  assert.equal(ok.status, 200);
  assert.equal((await ok.arrayBuffer()).byteLength, MAX_FILE_REF_BYTES);
});
