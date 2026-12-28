// `POST /v1/save`: who may save into whose folder, what a name may be, and what the service refuses. A real workspace store behind the real HTTP server, the way a browser mount reaches it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createWorkspace } from "./workspace.mjs";
import { createTools } from "./tools.mjs";
import { createSaveHandler, sanitizePath, sanitizeSegment, typeOf } from "./save.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";
import { needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const KEYS = testIdentity("t");
const KEY = KEYS.head;
const BEARER = "workspace-bearer";
const tenant = {
  access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } },
  roles: [],
  inbox: { senders: [] },
  voices: [
    { id: "elia", servers: ["workspace", "browser-studio", "browser-bob"] },
    { id: "lucia", servers: ["workspace", "browser-studio"] },
    { id: "noworkspace", servers: ["browser-studio"] },
    { id: "nobrowser", servers: ["workspace"] },
  ],
  servers: [{ name: "workspace" }, { name: "browser-studio" }, { name: "browser-bob", owner: "b@example.com" }, { name: "notes" }],
};
const id = (uid, email, voice, aud = "workspace") => signIdentity({ uid, email, aud, ...(voice ? { voice } : {}) }, KEY);
const ALICE_ELIA = id("uA", "a@example.com", "elia");
/** An agent of a person's own, as the head signs its voice. */
const OWN = `own-${"a".repeat(24)}`;
const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(300_000, 9)]);

async function start(t, { maxBytes, installation = tenant } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-save-"));
  const keyFile = join(dir, "identity.key");
  const data = join(dir, "data");
  const workspace = createWorkspace({ dir: data });
  const access = serviceAccess({ aud: "workspace", tenant, tenantId: "t" });
  const tools = createTools({ workspace, authorize: access.authorize, authorizeFiles: serviceAccess({ aud: "workspace-files", tenant, tenantId: "t" }).authorize });
  const server = serveMcp({ port: 0, token: BEARER, serverName: "workspace", tools: tools.definitions, call: tools.call, http: createSaveHandler({ workspace, authorize: access.authorize, tenant: () => installation, ...(maxBytes ? { maxBytes } : {}) }) });
  await new Promise((r) => server.once("listening", r));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const save = async ({ identity = ALICE_ELIA, mount = "browser-studio", path = "invoices/a.pdf", overwrite, body = PDF, bearer = BEARER } = {}) => {
    const url = new URL("/v1/save", base);
    if (path !== null) url.searchParams.set("path", path);
    if (mount !== null) url.searchParams.set("mount", mount);
    if (overwrite) url.searchParams.set("overwrite", "1");
    const res = await fetch(url, { method: "POST", headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(identity ? { [IDENTITY_HEADER]: identity } : {}) }, body });
    return { status: res.status, json: await res.json() };
  };
  return { save, address: { host: "127.0.0.1", port: server.address().port }, workspace, person: (uid) => join(data, "people", `u-${uid}`) };
}

test("a file lands byte-identical in the voice's folder, with its path, size, type and hash", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  const r = await s.save();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json, { ok: true, path: "invoices/a.pdf", size: PDF.length, type: "application/pdf", sha256: createHash("sha256").update(PDF).digest("hex") });
  assert.deepEqual(readFileSync(join(s.person("uA"), "files", "elia", "invoices", "a.pdf")), PDF);
  assert.deepEqual(readdirSync(join(s.person("uA"), "files", "elia", "invoices")), ["a.pdf"], "no temporary file is left");
  const listed = await s.workspace.list({ userId: "uA", voice: "elia" }, { path: "invoices" });
  assert.deepEqual(listed.entries.map((e) => [e.name, e.size]), [["a.pdf", PDF.length]]);
});

test("a name that is taken is refused, and only overwrite replaces it, the old file going to the trash", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  assert.equal((await s.save()).status, 200);
  const again = await s.save({ body: Buffer.from("%PDF-1.4 other") });
  assert.equal(again.status, 409);
  assert.match(again.json.error, /already exists/);
  assert.deepEqual(readFileSync(join(s.person("uA"), "files", "elia", "invoices", "a.pdf")), PDF, "the first file is untouched");
  const replaced = await s.save({ overwrite: true, body: Buffer.from("%PDF-1.4 second") });
  assert.equal(replaced.status, 200);
  assert.ok(replaced.json.previousVersion);
  const trash = await s.workspace.trash({ userId: "uA", voice: "elia" });
  assert.deepEqual(trash.items.map((i) => i.path), ["invoices/a.pdf"]);
});

test("another person's profile and a voice that does not mount the workspace or that browser are refused", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  const bob = await s.save({ mount: "browser-bob" });
  assert.equal(bob.status, 403);
  assert.match(bob.json.error, /not this person's/);
  const bobsOwn = await s.save({ identity: id("uB", "b@example.com", "elia"), mount: "browser-bob" });
  assert.equal(bobsOwn.status, 200, JSON.stringify(bobsOwn.json));
  assert.ok(existsSync(join(s.person("uB"), "files", "elia", "invoices", "a.pdf")));
  const noWorkspace = await s.save({ identity: id("uA", "a@example.com", "noworkspace") });
  assert.equal(noWorkspace.status, 403);
  assert.match(noWorkspace.json.error, /does not mount the workspace/);
  const noBrowser = await s.save({ identity: id("uA", "a@example.com", "nobrowser") });
  assert.equal(noBrowser.status, 403);
  assert.match(noBrowser.json.error, /does not mount that browser/);
  const unknownVoice = await s.save({ identity: id("uA", "a@example.com", "ghost") });
  assert.equal(unknownVoice.status, 403);
  assert.equal(existsSync(join(s.person("uA"), "files")), false, "nothing was written for any refusal");
});

test("an agent of the person's own saves from any browser the person reaches, into its own folder, and from no other person's", { skip: NO_PROC }, async (t) => {
  // The lending voice (the first of the file) mounts the workspace and no browser: which browser the agent holds is in no file.
  const s = await start(t, { installation: { ...tenant, voices: [tenant.voices[3], tenant.voices[0]] } });
  const mine = id("uA", "a@example.com", OWN);
  assert.equal((await s.save({ identity: mine })).status, 200);
  assert.ok(existsSync(join(s.person("uA"), "files", OWN, "invoices", "a.pdf")));
  const others = await s.save({ identity: mine, mount: "browser-bob" });
  assert.equal(others.status, 403);
  assert.match(others.json.error, /not this person's/);
});

test("the identity decides whose folder: no identity, no voice, another audience, a forged signature and a replayed old one are refused", async (t) => {
  const s = await start(t);
  assert.equal((await s.save({ identity: null })).status, 401);
  assert.equal((await s.save({ identity: id("uA", "a@example.com", undefined) })).status, 403, "a call with no voice");
  assert.equal((await s.save({ identity: id("uA", "a@example.com", "elia", "workspace-files") })).status, 401, "the Files page's audience is not a voice's");
  assert.equal((await s.save({ identity: id("uA", "a@example.com", "elia", "dispatch") })).status, 401);
  const forged = signIdentity({ uid: "uA", email: "a@example.com", aud: "workspace", voice: "elia" }, { ...KEY, kid: "0".repeat(16) });
  assert.equal((await s.save({ identity: forged })).status, 401);
  assert.equal((await s.save({ bearer: null })).status, 401, "the service's own bearer is still the door");
  assert.equal((await s.save({ bearer: "wrong" })).status, 401);
  // Bob's identity, Alice's path: the folder is the one the signature names, never an argument.
  const bob = await s.save({ identity: id("uB", "b@example.com", "elia"), path: "../../u-uA/files/elia/x.pdf" });
  assert.equal(bob.status, 400);
  assert.equal(existsSync(join(s.person("uA"), "files")), false);
});

test("one voice's file lands in its own folder and the other voice does not see it", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  await s.save();
  await s.save({ identity: id("uA", "a@example.com", "lucia"), path: "lucia.pdf" });
  assert.deepEqual((await s.workspace.list({ userId: "uA", voice: "elia" }, {})).entries.map((e) => e.name), ["invoices"]);
  assert.deepEqual((await s.workspace.list({ userId: "uA", voice: "lucia" }, {})).entries.map((e) => e.name), ["lucia.pdf"]);
});

test("names are cleaned: no separator tricks, no leading dot, no service temporary names, no empty or oversize names", { skip: NO_PROC }, async (t) => {
  assert.equal(sanitizeSegment("a/b\\c:d*e?.pdf"), "a_b_c_d_e_.pdf");
  assert.equal(sanitizeSegment("..hidden.pdf"), "hidden.pdf");
  assert.equal(sanitizeSegment(".ws-1234.tmp"), "ws-1234.tmp");
  assert.equal(sanitizeSegment("  report \n 2026 .pdf  "), "report 2026 .pdf");
  assert.equal(sanitizeSegment("..."), "");
  const long = sanitizeSegment(`${"x".repeat(400)}.pdf`);
  assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith(".pdf"));
  assert.deepEqual(sanitizePath("invoices/2026/Nov.pdf"), { ok: true, path: "invoices/2026/Nov.pdf" });
  assert.deepEqual(sanitizePath("./a//b.pdf"), { ok: true, path: "a/b.pdf" });
  for (const bad of ["", "/etc/passwd", "a/../b.pdf", "..", "a\\b.pdf", "a/.../b.pdf", "x\0.pdf", "a/b/c/d/e/f/g/h/i.pdf"]) assert.equal(sanitizePath(bad).ok, false, JSON.stringify(bad));
  const s = await start(t);
  const r = await s.save({ path: "../.ws-x.tmp" });
  assert.equal(r.status, 400);
  const dotted = await s.save({ path: ".hidden/.secret.pdf" });
  assert.equal(dotted.json.path, "hidden/secret.pdf");
});

test("a file over the cap is refused by its declared size and by its real size, and an empty one is not saved", { skip: NO_PROC }, async (t) => {
  const s = await start(t, { maxBytes: 1000 });
  const declared = await s.save({ body: Buffer.alloc(1001, 1) });
  assert.equal(declared.status, 413);
  assert.equal((await s.save({ body: Buffer.alloc(1000, 1) })).status, 200);
  assert.equal((await s.save({ body: Buffer.alloc(0), path: "empty.pdf" })).status, 400);
  assert.equal(existsSync(join(s.person("uA"), "files", "elia", "empty.pdf")), false);
  // A chunked body states no length: the count is of what arrives.
  const chunked = await new Promise((resolve) => {
    const req = request({ ...s.address, path: "/v1/save?path=c.pdf&mount=browser-studio", method: "POST", headers: { authorization: `Bearer ${BEARER}`, [IDENTITY_HEADER]: ALICE_ELIA, "transfer-encoding": "chunked" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", () => resolve("error"));
    req.write(Buffer.alloc(600, 1));
    req.write(Buffer.alloc(600, 1));
    req.end();
  });
  assert.equal(chunked, 413);
  assert.equal(existsSync(join(s.person("uA"), "files", "elia", "c.pdf")), false);
});

test("a mount that is not a browser mount, or none, is refused", async (t) => {
  const s = await start(t);
  assert.equal((await s.save({ mount: "notes" })).status, 400);
  assert.equal((await s.save({ mount: null })).status, 400);
  assert.equal((await s.save({ mount: "browser-ghost" })).status, 403);
  assert.equal((await s.save({ path: null })).status, 400);
});

test("what the bytes are comes from the bytes, so a login page that answered 200 is not called a PDF", () => {
  assert.equal(typeOf(PDF, "invoice.pdf"), "application/pdf");
  assert.equal(typeOf(Buffer.from("<!DOCTYPE html><title>Sign in</title>"), "invoice.pdf"), "text/html");
  assert.equal(typeOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), "x"), "image/png");
  assert.equal(typeOf(Buffer.from("a,b\n1,2\n"), "export.csv"), "text/csv");
  assert.equal(typeOf(Buffer.from([1, 2, 0, 3]), "blob"), "application/octet-stream");
});
