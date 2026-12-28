// `workspace_import`: a hosted Google account's attachment link saved into the calling voice's folder, byte for byte, and every other link refused. A fake attachment server on loopback
// stands for the Google container; the workspace store and the MCP tool are the real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { createWorkspace } from "./workspace.mjs";
import { createTools } from "./tools.mjs";
import { createImporter } from "./import.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";
import { needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const KEYS = testIdentity("t");
const KEY = KEYS.head;
const UUID = "0b9e6c2a-5d41-4f0e-9c1a-7f3d2e8b4a10";
const OTHER_UUID = "11111111-2222-4333-8444-555555555555";
const IMAGE = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(2 * 1024 * 1024)]);
const id = (uid, email, voice, aud = "workspace") => signIdentity({ uid, email, aud, ...(voice ? { voice } : {}) }, KEY);

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-import-"));
  const keyFile = join(dir, "identity.key");
  const hits = [];
  const google = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === `/attachments/${UUID}`) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.end(IMAGE);
    }
    if (req.url === `/attachments/${OTHER_UUID}`) {
      res.writeHead(302, { location: `http://127.0.0.1:${google.address().port}/attachments/${UUID}` });
      return res.end();
    }
    if (req.url === "/attachments/22222222-2222-4222-8222-222222222222") {
      res.writeHead(200);
      return res.end(Buffer.alloc(1000, 1));
    }
    res.writeHead(404);
    res.end("no");
  });
  const port = await listen(google);
  const tenant = {
    access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } },
    roles: [],
    inbox: { senders: [] },
    voices: [
      { id: "immobilsistem", servers: ["workspace", "gws-agency"] },
      { id: "other", servers: ["workspace", "gws-elsewhere"] },
      { id: "nogoogle", servers: ["workspace"] },
      { id: "noworkspace", servers: ["gws-agency"] },
      { id: "drive-only", servers: ["workspace", "gws-drive"] },
      { id: "wrong-drive", servers: ["workspace", "gws-drive-elsewhere"] },
    ],
    servers: [
      { name: "workspace" },
      { name: "gws-agency", transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` }, hosted: { kind: "google-workspace" } },
      { name: "gws-elsewhere", transport: { kind: "streamable-http", url: "http://127.0.0.1:1/mcp" }, hosted: { kind: "google-workspace" } },
      { name: "gws-drive", transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` } },
      { name: "gws-drive-elsewhere", transport: { kind: "streamable-http", url: "http://127.0.0.1:1/mcp" } },
      { name: "plain", transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` } },
    ],
  };
  const workspace = createWorkspace({ dir: join(dir, "data") });
  const access = serviceAccess({ aud: "workspace", tenant, tenantId: "t" });
  const tools = createTools({ workspace, authorize: access.authorize, authorizeFiles: serviceAccess({ aud: "workspace-files", tenant, tenantId: "t" }).authorize, importLink: createImporter({ workspace, tenant: () => tenant }) });
  t.after(() => {
    google.close();
    google.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (args, identity = id("uA", "a@example.com", "immobilsistem")) => tools.call("workspace_import", args, { headers: { [IDENTITY_HEADER]: identity } });
  const folder = (voice = "immobilsistem") => join(dir, "data", "people", "u-uA", "files", voice);
  return { run, port, hits, folder, tools, tenant };
}

test("a 2 MB attachment link is saved byte-identical into the voice's folder and the result carries no bytes", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  const r = await s.run({ url: `http://localhost:${s.port}/attachments/${UUID}`, path: "annunci/foto-1.jpg" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(JSON.parse(r.text), { path: "annunci/foto-1.jpg", size: IMAGE.length, type: "image/jpeg", sha256: createHash("sha256").update(IMAGE).digest("hex") });
  assert.ok(r.text.length < 300, "no content in the answer");
  assert.deepEqual(readFileSync(join(s.folder(), "annunci", "foto-1.jpg")), IMAGE);
  // The 127.0.0.1 spelling of the same link is the same door.
  const again = await s.run({ url: `http://127.0.0.1:${s.port}/attachments/${UUID}`, path: "annunci/foto-2.jpg" });
  assert.equal(again.isError, false, again.text);
  assert.deepEqual(s.hits, [`/attachments/${UUID}`, `/attachments/${UUID}`]);
});

test("the file goes to the folder of the voice in the signed identity, and a name that is taken needs overwrite", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  const url = `http://localhost:${s.port}/attachments/${UUID}`;
  assert.equal((await s.run({ url, path: "a.jpg" })).isError, false);
  const taken = await s.run({ url, path: "a.jpg" });
  assert.equal(taken.isError, true);
  assert.match(taken.text, /already exists/);
  const replaced = await s.run({ url, path: "a.jpg", overwrite: true });
  assert.equal(replaced.isError, false, replaced.text);
  assert.ok(JSON.parse(replaced.text).previousVersion);
  assert.equal(existsSync(s.folder("other")), false);
});

test("a link outside the allow-list is refused and nothing is fetched or written", async (t) => {
  const s = await start(t);
  const refused = [
    ["another port", `http://localhost:${s.port + 1}/attachments/${UUID}`],
    ["another path", `http://localhost:${s.port}/files/${UUID}`],
    ["a path that is not an id", `http://localhost:${s.port}/attachments/${UUID}/../x`],
    ["a path with a query", `http://localhost:${s.port}/attachments/${UUID}?x=1`],
    ["an external host", `http://example.com:${s.port}/attachments/${UUID}`],
    ["a private address", `http://10.0.0.5:${s.port}/attachments/${UUID}`],
    ["https", `https://localhost:${s.port}/attachments/${UUID}`],
    ["credentials", `http://user:pw@localhost:${s.port}/attachments/${UUID}`],
    ["a host that only starts like loopback", `http://localhost.example.com:${s.port}/attachments/${UUID}`],
    ["a fragment", `http://localhost:${s.port}/attachments/${UUID}#x`],
    ["not a url", "attachments"],
  ];
  for (const [why, url] of refused) {
    const r = await s.run({ url, path: "x.jpg" });
    assert.equal(r.isError, true, why);
  }
  assert.deepEqual(s.hits, []);
  assert.equal(existsSync(s.folder()), false);
});

test("a redirect is not followed and an answer that is not 200 saves nothing", async (t) => {
  const s = await start(t);
  const redirect = await s.run({ url: `http://localhost:${s.port}/attachments/${OTHER_UUID}`, path: "r.jpg" });
  assert.equal(redirect.isError, true);
  assert.match(redirect.text, /302/);
  const missing = await s.run({ url: `http://localhost:${s.port}/attachments/33333333-3333-4333-8333-333333333333`, path: "m.jpg" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /404/);
  assert.equal(existsSync(join(s.folder(), "r.jpg")), false);
  assert.equal(existsSync(join(s.folder(), "m.jpg")), false);
});

test("a voice that does not mount that Google server, or the workspace, or does not exist is refused", async (t) => {
  const s = await start(t);
  const url = `http://localhost:${s.port}/attachments/${UUID}`;
  for (const voice of ["other", "nogoogle", "noworkspace", "ghost"]) {
    const r = await s.run({ url, path: "x.jpg" }, id("uA", "a@example.com", voice));
    assert.equal(r.isError, true, voice);
  }
  assert.equal((await s.run({ url, path: "x.jpg" }, id("uA", "a@example.com", undefined))).isError, true, "no voice");
  assert.equal((await s.run({ url, path: "x.jpg" }, id("uA", "a@example.com", "immobilsistem", "workspace-files"))).isError, true, "the Files page's audience");
  assert.deepEqual(s.hits, []);
});

test("an agent of the person's own saves from a hosted account the person reaches, into its own folder", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  // The lending voice mounts the workspace and no Google server: which the agent holds is in no file.
  s.tenant.voices.unshift({ id: "lender", softDefault: true, servers: ["workspace"] });
  const mine = id("uA", "a@example.com", `own-${"a".repeat(24)}`);
  const saved = await s.run({ url: `http://localhost:${s.port}/attachments/${UUID}`, path: "a.jpg" }, mine);
  assert.equal(saved.isError, false, saved.text);
  assert.ok(existsSync(join(s.folder(`own-${"a".repeat(24)}`), "a.jpg")));
  s.tenant.servers.find((entry) => entry.name === "gws-agency").owner = "b@example.com";
  const refused = await s.run({ url: `http://localhost:${s.port}/attachments/${UUID}`, path: "b.jpg" }, mine);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /no Google server/);
});

test("a server of another person is not reached through a voice's mount", async (t) => {
  const s = await start(t);
  s.tenant.servers.find((server) => server.name === "gws-agency").owner = "b@example.com";
  const r = await s.run({ url: `http://localhost:${s.port}/attachments/${UUID}`, path: "x.jpg" });
  assert.equal(r.isError, true);
  assert.deepEqual(s.hits, []);
});

test("a body past the cap is refused and nothing is saved", async (t) => {
  const s = await start(t);
  const dir = mkdtempSync(join(tmpdir(), "workspace-import-cap-"));
  const workspace = createWorkspace({ dir });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const importLink = createImporter({ workspace, tenant: () => s.tenant, maxBytes: 500 });
  const r = await importLink({ userId: "uA", email: "a@example.com", voice: "immobilsistem" }, { url: `http://localhost:${s.port}/attachments/22222222-2222-4222-8222-222222222222`, path: "big.bin" });
  assert.equal(r.ok, false);
  assert.match(r.error, /capped/);
  assert.equal((await workspace.list({ userId: "uA", voice: "immobilsistem" }, {})).entries?.length ?? 0, 0);
});

test("an entry without a hosted block that points at the hosted account's address counts as mounting it, one at another port does not", { skip: NO_PROC }, async (t) => {
  const s = await start(t);
  const url = `http://localhost:${s.port}/attachments/${UUID}`;
  const ok = await s.run({ url, path: "d.jpg" }, id("uA", "a@example.com", "drive-only"));
  assert.equal(ok.isError, false, ok.text);
  assert.deepEqual(readFileSync(join(s.folder("drive-only"), "d.jpg")), IMAGE);
  const wrong = await s.run({ url, path: "d.jpg" }, id("uA", "a@example.com", "wrong-drive"));
  assert.equal(wrong.isError, true);
  assert.equal(existsSync(s.folder("wrong-drive")), false);
});
