// `POST /v1/put`: where the head puts a file of the conversation into the calling voice's folder. A real workspace store behind the real HTTP server, the way the head reaches it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createWorkspace } from "./workspace.mjs";
import { createTools } from "./tools.mjs";
import { createRoutes } from "./routes.mjs";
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
    { id: "elia", servers: ["workspace"] },
    { id: "noworkspace", servers: ["browser-studio"] },
  ],
  servers: [{ name: "workspace" }, { name: "browser-studio" }],
};
const id = (uid, email, voice, aud = "workspace") => signIdentity({ uid, email, aud, ...(voice ? { voice } : {}) }, KEY);
const ALICE_ELIA = id("uA", "a@example.com", "elia");
/** An agent of a person's own, as the head signs its voice. */
const OWN = `own-${"a".repeat(24)}`;
/** Accents, CRLF and a quoted newline: a text round trip that is not byte-exact shows. */
const CSV = Buffer.from('name;amount\r\nCaffè "Roma";1.500,00\r\n"two\nlines";3\r\n', "utf8");

async function start(t, { maxBytes, installation = tenant } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-put-"));
  const keyFile = join(dir, "identity.key");
  const workspace = createWorkspace({ dir: join(dir, "data") });
  const access = serviceAccess({ aud: "workspace", tenant, tenantId: "t" });
  const tools = createTools({ workspace, authorize: access.authorize, authorizeFiles: serviceAccess({ aud: "workspace-files", tenant, tenantId: "t" }).authorize });
  const server = serveMcp({ port: 0, token: BEARER, serverName: "workspace", tools: tools.definitions, call: tools.call, http: createRoutes({ workspace, authorize: access.authorize, tenant: () => installation, ...(maxBytes ? { maxBytes } : {}) }) });
  await new Promise((r) => server.once("listening", r));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const put = async ({ identity = ALICE_ELIA, path = "data/sales.csv", overwrite, body = CSV, method = "POST" } = {}) => {
    const url = new URL("/v1/put", base);
    if (path !== null) url.searchParams.set("path", path);
    if (overwrite) url.searchParams.set("overwrite", "1");
    const res = await fetch(url, { method, headers: { authorization: `Bearer ${BEARER}`, ...(identity ? { [IDENTITY_HEADER]: identity } : {}) }, ...(method === "POST" ? { body } : {}) });
    return { status: res.status, json: await res.json() };
  };
  return { put, workspace, tools, person: (uid) => join(dir, "data", "people", `u-${uid}`) };
}

test("a CSV lands byte-identical in the voice's folder, with its path, size, type and hash", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  const r = await s.put();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json, { ok: true, path: "data/sales.csv", size: CSV.length, type: "text/csv", sha256: createHash("sha256").update(CSV).digest("hex") });
  assert.deepEqual(readFileSync(join(s.person("uA"), "files", "elia", "data", "sales.csv")), CSV);
  const read = await s.workspace.readFile({ userId: "uA", voice: "elia" }, { path: "data/sales.csv" });
  assert.deepEqual(read.buffer, CSV);
});

test("a name that is taken is refused, and only overwrite replaces it, the old file going to the trash", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  assert.equal((await s.put()).status, 200);
  const again = await s.put({ body: Buffer.from("other") });
  assert.equal(again.status, 409);
  assert.match(again.json.error, /already exists/);
  assert.deepEqual(readFileSync(join(s.person("uA"), "files", "elia", "data", "sales.csv")), CSV);
  const replaced = await s.put({ overwrite: true, body: Buffer.from("second") });
  assert.equal(replaced.status, 200);
  assert.ok(replaced.json.previousVersion);
  assert.deepEqual((await s.workspace.trash({ userId: "uA", voice: "elia" })).items.map((i) => i.path), ["data/sales.csv"]);
});

test("the identity decides whose folder: another person's goes to its own, and no voice, another audience, a voice that mounts no workspace and a stranger's path are refused", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  assert.equal((await s.put({ identity: id("uB", "b@example.com", "elia") })).status, 200);
  assert.ok(existsSync(join(s.person("uB"), "files", "elia", "data", "sales.csv")));
  assert.equal(existsSync(join(s.person("uA"), "files")), false, "Bob's put did not touch Alice's folder");
  assert.equal((await s.put({ identity: null })).status, 401);
  assert.equal((await s.put({ identity: id("uA", "a@example.com", undefined) })).status, 403, "a call with no voice");
  assert.equal((await s.put({ identity: id("uA", "a@example.com", "elia", "workspace-files") })).status, 401, "the Files page's audience is not a voice's");
  const noWorkspace = await s.put({ identity: id("uA", "a@example.com", "noworkspace") });
  assert.equal(noWorkspace.status, 403);
  assert.match(noWorkspace.json.error, /does not mount the workspace/);
  assert.equal((await s.put({ identity: id("uA", "a@example.com", "ghost") })).status, 403);
  assert.equal((await s.put({ identity: id("uB", "b@example.com", "elia"), path: "../../u-uA/files/elia/x.csv" })).status, 400);
  assert.equal((await s.put({ path: null })).status, 400);
  assert.equal((await s.put({ method: "GET" })).status, 405);
  assert.equal(existsSync(join(s.person("uA"), "files")), false, "nothing was written for any refusal");
});

test("an agent of the person's own saves into a folder of its own where the voice that lends it mounts the workspace, and not where it does not", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  const mine = id("uA", "a@example.com", OWN);
  assert.equal((await s.put({ identity: mine })).status, 200);
  assert.ok(existsSync(join(s.person("uA"), "files", OWN, "data", "sales.csv")));
  assert.equal(existsSync(join(s.person("uA"), "files", "elia")), false, "no other voice's folder");
  const written = await s.tools.call("workspace_write", { path: "note.txt", content: "mine" }, { headers: { [IDENTITY_HEADER]: mine } });
  assert.equal(written.isError, false, written.text);
  assert.equal(readFileSync(join(s.person("uA"), "files", OWN, "note.txt"), "utf8"), "mine");

  // The lender is the default voice of the file, whatever the others mount.
  const bare = await start(t, { installation: { ...tenant, voices: [tenant.voices[0], { id: "lender", softDefault: true, servers: ["browser-studio"] }] } });
  const refused = await bare.put({ identity: mine });
  assert.equal(refused.status, 403);
  assert.match(refused.json.error, /does not mount the workspace/);
});

test("a file over the cap is refused with a 413, and an empty one is not saved", { skip: NO_PROC }, async (t) => {
  const s = await start(t, { maxBytes: 1000 });
  assert.equal((await s.put({ body: Buffer.alloc(1001, 1) })).status, 413);
  assert.equal((await s.put({ body: Buffer.alloc(1000, 1), path: "ok.bin" })).status, 200);
  assert.equal((await s.put({ body: Buffer.alloc(0), path: "empty.csv" })).status, 400);
  assert.equal(existsSync(join(s.person("uA"), "files", "elia", "empty.csv")), false);
  assert.equal(existsSync(join(s.person("uA"), "files", "elia", "data")), false);
});

test("the two chat tools are listed for the model and answer, when the service is asked to run them, that the head carries them out", async (t) => {
  const s = await start(t);
  const names = s.tools.definitions.map((d) => d.name);
  assert.ok(names.includes("workspace_save_attachment") && names.includes("workspace_send_to_chat"));
  for (const [name, args] of [["workspace_save_attachment", { file_id: "x" }], ["workspace_send_to_chat", { path: "a.csv" }]]) {
    const r = await s.tools.call(name, args, { headers: { [IDENTITY_HEADER]: ALICE_ELIA } });
    assert.equal(r.isError, true);
    assert.match(r.text, /carried out by the chat head/);
  }
  const unknown = await s.tools.call("workspace_save_attachment", { file_id: "x", content: "y" }, { headers: { [IDENTITY_HEADER]: ALICE_ELIA } });
  assert.match(unknown.text, /unknown argument/);
});
