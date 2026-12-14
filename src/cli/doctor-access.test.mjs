import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { checkAccess } from "./lib/doctor-access.mjs";
import { checkServer } from "./lib/doctor.mjs";
import { IDENTITY_KEY_FILE_ENV } from "../secrets/identity-key.mjs";
import { IDENTITY_HEADER, verifyIdentity } from "../secrets/identity.mjs";

const KEY = "d".repeat(64);

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "doctor-access-"));
  writeFileSync(join(dir, "identity.key"), `${KEY}\n`, { mode: 0o600 });
  mkdirSync(join(dir, "clients", "t"), { recursive: true });
  writeFileSync(join(dir, "clients", "t", "dispatch.token"), "bearer\n");
  return { dir, keyFile: join(dir, "identity.key"), clientsDir: join(dir, "clients") };
}
const tenant = (extra = {}) => ({ id: "t", access: { owner: "owner@example.com" }, features: { dispatch: true }, credentials: {}, deploy: {}, ...extra });

/** A dispatch server that behaves: 401 with no identity, 200 for a value the key signed. */
const fakeDispatch = (log = []) => async (url, init) => {
  log.push({ url, headers: init.headers });
  const header = init.headers[IDENTITY_HEADER];
  const ok = header !== undefined && verifyIdentity(header, KEY, { aud: "dispatch" }).ok;
  return { status: ok ? 200 : 401 };
};

test("several users: passes when the key is private and the server refuses a call that names no one and accepts the owner's signed one", async () => {
  const s = scratch();
  try {
    const log = [];
    const result = await checkAccess(tenant(), { clientsDir: s.clientsDir, keyFile: s.keyFile, fetchFn: fakeDispatch(log), port: 8319 });
    assert.equal(result.status, "pass", result.reason);
    assert.equal(log.length, 2);
    assert.equal(log[0].url, "http://127.0.0.1:8319/head");
    assert.equal(log[0].headers[IDENTITY_HEADER], undefined);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("several users: a server that answers a call naming no one, a missing key and a key others can read each fail", async () => {
  const s = scratch();
  try {
    const open = async () => ({ status: 200 });
    assert.match((await checkAccess(tenant(), { clientsDir: s.clientsDir, keyFile: s.keyFile, fetchFn: open })).reason, /names no user/);
    assert.match((await checkAccess(tenant(), { clientsDir: s.clientsDir, keyFile: join(s.dir, "missing.key"), fetchFn: open })).reason, /no identity key/);
    chmodSync(s.keyFile, 0o644);
    assert.match((await checkAccess(tenant(), { clientsDir: s.clientsDir, keyFile: s.keyFile, fetchFn: open })).reason, /readable by other users/);
    chmodSync(s.keyFile, 0o600);
    const deaf = async () => ({ status: 401 });
    assert.match((await checkAccess(tenant(), { clientsDir: s.clientsDir, keyFile: s.keyFile, fetchFn: deaf })).reason, /does not hold the key/);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

/** A pages-like server: the bearer is not enough, `tools/call` needs an identity the key signed for the audience `pages`. */
function personServer() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const msg = JSON.parse(body || "{}");
        res.setHeader("content-type", "application/json");
        if (msg.method === "tools/call") {
          const known = req.headers.authorization === "Bearer right" && verifyIdentity(req.headers[IDENTITY_HEADER], KEY, { aud: "pages" }).ok;
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: !known, content: [{ type: "text", text: known ? "ok" : "no identity" }] } }));
        }
        if (msg.method === "notifications/initialized") return res.writeHead(202).end();
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("several users: the healthcheck of pages and artifacts is made as the owner, with the identity the key signs", async () => {
  const s = scratch();
  writeFileSync(join(s.clientsDir, "t", "pages.token"), "right\n");
  const server = await personServer();
  const server_ = (name) => ({ name, auth: { kind: "header", header: "Authorization", ref: "PAGES_API_KEY", scheme: "Bearer" }, transport: { kind: "streamable-http", url: `http://127.0.0.1:${server.address().port}/mcp` }, healthcheck: { tool: "page_list", args: {} } });
  const t = (access, name) => ({ ...tenant({ access }), credentials: { PAGES_API_KEY: "pages.token" }, servers: [server_(name)] });
  process.env[IDENTITY_KEY_FILE_ENV] = s.keyFile;
  try {
    const run = (name, access) => checkServer({ server: server_(name), tenant: t(access, name), clientsDir: s.clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal((await run("pages", { owner: "owner@example.com" })).status, "pass");
    // A server that needs no person gets no identity.
    assert.equal((await run("other", { owner: "owner@example.com" })).status, "fail", "none is sent to a server the head does not sign for");
  } finally {
    delete process.env[IDENTITY_KEY_FILE_ENV];
    server.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

/** A workspace-like server: a call is accepted only with an identity for the audience `workspace` that names a voice. */
function voiceServer(seen) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const msg = JSON.parse(body || "{}");
        res.setHeader("content-type", "application/json");
        if (msg.method === "tools/call") {
          const verdict = verifyIdentity(req.headers[IDENTITY_HEADER], KEY, { aud: "workspace" });
          seen.push({ name: msg.params?.name, ok: verdict.ok, voice: verdict.identity?.voice });
          const known = verdict.ok && Boolean(verdict.identity.voice);
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: !known, content: [{ type: "text", text: known ? "{}" : "this identity names no voice" }] } }));
        }
        if (msg.method === "notifications/initialized") return res.writeHead(202).end();
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("the workspace healthcheck is a real tools/call made through the first voice that mounts the server, because the service refuses a call with no voice", async () => {
  const s = scratch();
  writeFileSync(join(s.clientsDir, "t", "workspace.token"), "right\n");
  const seen = [];
  const server = await voiceServer(seen);
  const workspace = { name: "workspace", auth: { kind: "header", header: "Authorization", ref: "WORKSPACE_API_KEY", scheme: "Bearer" }, transport: { kind: "streamable-http", url: `http://127.0.0.1:${server.address().port}/mcp` }, healthcheck: { tool: "workspace_list", args: {} } };
  const t = { ...tenant({ access: { owner: "owner@example.com" } }), credentials: { WORKSPACE_API_KEY: "workspace.token" }, servers: [workspace], voices: [{ id: "chat", servers: [] }, { id: "work", servers: ["workspace"] }] };
  process.env[IDENTITY_KEY_FILE_ENV] = s.keyFile;
  try {
    const row = await checkServer({ server: workspace, tenant: t, clientsDir: s.clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal(row.status, "pass", row.reason);
    assert.deepEqual(seen, [{ name: "workspace_list", ok: true, voice: "work" }]);
  } finally {
    delete process.env[IDENTITY_KEY_FILE_ENV];
    server.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});
