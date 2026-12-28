// `sync-agents.mjs` does its tenant work at module load, before it talks to the head, and no unit
// test imported it: a name lost in a merge (`REPO_ROOT`, 2026-10-19) shipped green and broke
// `veractl up` on the live box. This runs the script against the example tenant with a config
// path that does not exist, so it must get as far as reading that file and stop there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parse, stringify } from "yaml";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "sync-agents.mjs");
const EXAMPLE = join(HERE, "..", "..", "examples", "tenants", "example");

test("sync-agents loads the tenant and its skill scopes, then stops at the missing config file", () => {
  const missing = join(HERE, "no-such-librechat.yaml");
  const out = spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, VERA_TENANT_DIR: EXAMPLE, LIBRECHAT_CONFIG: missing, LIBRECHAT_URL: "http://127.0.0.1:9" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.notEqual(out.status, 0);
  assert.doesNotMatch(out.stderr, /ReferenceError|TypeError|SyntaxError/);
  assert.match(out.stderr, /ENOENT[^\n]*no-such-librechat\.yaml/);
});

/** A head that keeps the agents the sync writes and lists one tool for every server. */
function fakeHead(servers) {
  const agents = [];
  const send = (res, body) => (res.setHeader("content-type", "application/json"), res.end(JSON.stringify(body)));
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://head");
      if (url.pathname === "/api/auth/login") return send(res, { token: "a.b.c" });
      if (url.pathname === "/api/user") return send(res, { id: "sync" });
      if (url.pathname === "/api/mcp/tools") return send(res, { servers: Object.fromEntries(servers.map((name) => [name, { tools: [{ pluginKey: `recall_mcp_${name}` }] }])) });
      if (url.pathname === "/api/agents" && req.method === "GET") return send(res, { data: agents.filter((a) => (url.searchParams.get("category") ?? a.category) === a.category), has_more: false });
      if (url.pathname === "/api/agents") {
        const agent = { category: "general", ...JSON.parse(data), id: `agent_${agents.length}`, _id: `_${agents.length}`, author: "sync" };
        agents.push(agent);
        return send(res, agent);
      }
      if (url.pathname.startsWith("/api/permissions/")) return send(res, { principals: [] });
      return send(res, agents.find((a) => url.pathname === `/api/agents/${a.id}`) ?? {});
    });
  });
  return { agents, server };
}

test("with no default voice the base names the first voice of the file that none delegates to, and the picker's order stays", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-lender-"));
  try {
    cpSync(EXAMPLE, join(dir, "tenant"), { recursive: true });
    const tenant = parse(readFileSync(join(dir, "tenant", "tenant.yaml"), "utf8"));
    const chat = tenant.voices.find((v) => v.id === "chat");
    const support = tenant.voices.find((v) => v.id === "support");
    // The delegated voice first in the file, and another after the one that delegates.
    tenant.voices = [support, chat, { ...support, id: "extra", label: "Extra" }];
    for (const voice of tenant.voices) Object.assign(voice, { softDefault: false, eager: [], keep: {}, deny: {} });
    tenant.servers = tenant.servers.filter((s) => tenant.voices.some((v) => v.servers.includes(s.name)));
    writeFileSync(join(dir, "tenant", "tenant.yaml"), stringify(tenant));
    const config = join(dir, "librechat.yaml");
    writeFileSync(config, "endpoints:\n  agents:\n    toolApproval:\n      enabled: true\nmcpServers:\n  dummy:\n    type: streamable-http\n    url: http://127.0.0.1:9/mcp\n");
    writeFileSync(join(dir, "login"), "email: sync@example.com\npass: none\n");
    const head = fakeHead(tenant.servers.map((s) => s.name));
    await new Promise((done) => head.server.listen(0, "127.0.0.1", done));
    const env = { ...process.env, HOME: dir, VERA_TENANT_DIR: join(dir, "tenant"), LIBRECHAT_CONFIG: config, LIBRECHAT_CREDS: join(dir, "login"), VERA_AGENTS_STATE: join(dir, "agents.json"), LIBRECHAT_URL: `http://127.0.0.1:${head.server.address().port}` };
    const child = spawn(process.execPath, [SCRIPT, "--write"], { env, timeout: 60_000 });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    const code = await new Promise((done) => child.on("close", done));
    head.server.close();
    assert.equal(code, 0, out);
    const ids = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8"));
    const base = head.agents.find((a) => a.category === "own-base");
    assert.deepEqual(base.subagents, { enabled: false, allowSelf: false, agent_ids: [ids.chat] });
    assert.deepEqual(parse(readFileSync(config, "utf8")).modelSpecs.list.map((spec) => spec.name), ["support", "chat", "extra"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
