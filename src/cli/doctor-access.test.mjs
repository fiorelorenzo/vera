import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { checkAccess } from "./lib/doctor-access.mjs";
import { checkServer } from "./lib/doctor.mjs";
import { signingKeyFile } from "../secrets/identity-key.mjs";
import { testIdentity } from "../secrets/identity.fixture.mjs";
import { readServiceIdentityKey } from "../secrets/identity-service.mjs";
import { IDENTITY_HEADER, verifyIdentity } from "../secrets/identity.mjs";

const KEYS = testIdentity("t");
const verified = (value, aud) => verifyIdentity(value, readServiceIdentityKey("t"), { aud, signers: ["operator"] });

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "doctor-access-"));
  mkdirSync(join(dir, "clients", "t"), { recursive: true });
  return { dir, clientsDir: join(dir, "clients") };
}
const tenant = (extra = {}) => ({ id: "t", access: { owner: "owner@example.com" }, features: { escalation: true }, credentials: {}, deploy: {}, ...extra });

test("the access row passes when the identity keys are there and private, and says nothing of a dispatch server any more", () => {
  assert.deepEqual(checkAccess(tenant()), { name: "access", status: "pass" });
});

test("a missing keyring and a key others can read each fail", () => {
  assert.match(checkAccess(tenant({ id: "never-rendered" })).reason, /no identity keyring/);
  const file = signingKeyFile("t", "head");
  chmodSync(file, 0o644);
  try {
    assert.match(checkAccess(tenant()).reason, /readable by other users/);
  } finally {
    chmodSync(file, 0o600);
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
          const known = req.headers.authorization === "Bearer right" && verified(req.headers[IDENTITY_HEADER], "pages").ok;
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
  try {
    const run = (name, access) => checkServer({ server: server_(name), tenant: t(access, name), clientsDir: s.clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal((await run("pages", { owner: "owner@example.com" })).status, "pass");
    // A server that needs no person gets no identity.
    assert.equal((await run("other", { owner: "owner@example.com" })).status, "fail", "none is sent to a server the head does not sign for");
  } finally {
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
          const verdict = verified(req.headers[IDENTITY_HEADER], "workspace");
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
  try {
    const row = await checkServer({ server: workspace, tenant: t, clientsDir: s.clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
    assert.equal(row.status, "pass", row.reason);
    assert.deepEqual(seen, [{ name: "workspace_list", ok: true, voice: "work" }]);
  } finally {
    server.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});
