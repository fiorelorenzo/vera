// The workspace service's `/v1/` routes are chained, so adding one never takes another away.
import { test } from "node:test";
import assert from "node:assert/strict";
import { serveMcp } from "../skills/mcp-http.mjs";
import { chainHttp } from "./http-chain.mjs";

const route = (path, body) => (req, res) => {
  if (new URL(req.url, "http://x").pathname !== path) return false;
  res.writeHead(200).end(body);
  return true;
};

test("every handler of the chain answers its own path, the first match wins, and an unknown path falls through to the server's 404", async (t) => {
  const server = serveMcp({ port: 0, token: "bearer", serverName: "w", tools: [], call: async () => ({ text: "" }), http: chainHttp(route("/v1/save", "save"), route("/v1/file", "file"), route("/v1/save", "shadowed")) });
  await new Promise((r) => server.once("listening", r));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const get = async (path, headers = { authorization: "Bearer bearer" }) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
    return [res.status, await res.text()];
  };
  assert.deepEqual(await get("/v1/save"), [200, "save"]);
  assert.deepEqual(await get("/v1/file"), [200, "file"]);
  assert.equal((await get("/v1/nothing"))[0], 404);
  assert.equal((await get("/v1/file", {}))[0], 401, "the service's bearer is still the door of every route");
});

test("an empty chain answers nothing", async () => {
  assert.equal(await chainHttp()({}, {}), false);
});

// The routes the service really serves: both the save and the file read answer on one port, and a file saved by the one is read back by the other.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { IDENTITY_KEY_FILE_ENV } from "../../secrets/identity-key.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { createRoutes } from "./routes.mjs";
import { createWorkspace } from "./workspace.mjs";

test("POST /v1/save and GET /v1/file both answer on the service's one handler, and what the first saves the second reads back", async (t) => {
  const KEY = "k".repeat(64);
  const dir = mkdtempSync(join(tmpdir(), "workspace-routes-"));
  writeFileSync(join(dir, "identity.key"), `${KEY}\n`);
  process.env[IDENTITY_KEY_FILE_ENV] = join(dir, "identity.key");
  const tenant = {
    access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } },
    roles: [],
    inbox: { senders: [] },
    voices: [{ id: "elia", servers: ["workspace", "browser-studio"] }],
    servers: [{ name: "workspace" }, { name: "browser-studio" }],
  };
  const workspace = createWorkspace({ dir: join(dir, "data") });
  const { authorize } = serviceAccess({ aud: "workspace", tenant, tenantId: "t" });
  const server = serveMcp({ port: 0, token: "bearer", serverName: "w", tools: [], call: async () => ({ text: "" }), http: createRoutes({ workspace, authorize, tenant: () => tenant }) });
  await new Promise((r) => server.once("listening", r));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    delete process.env[IDENTITY_KEY_FILE_ENV];
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: "Bearer bearer", [IDENTITY_HEADER]: signIdentity({ uid: "uA", email: "a@example.com", aud: "workspace", voice: "elia" }, KEY) };
  const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(5000, 7)]);

  const saved = await fetch(`${base}/v1/save?path=invoices/a.pdf&mount=browser-studio`, { method: "POST", headers, body: pdf });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).path, "invoices/a.pdf");
  const read = await fetch(`${base}/v1/file?path=invoices/a.pdf`, { headers });
  assert.equal(read.status, 200);
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), pdf);
  const stat = await (await fetch(`${base}/v1/file/stat?path=invoices/a.pdf`, { headers })).json();
  assert.equal(stat.size, pdf.length);
  assert.equal((await fetch(`${base}/v1/nothing`, { headers })).status, 404);
});
