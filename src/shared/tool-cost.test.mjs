// The measured costs of tools no probe can read are a tenant's own data (`tool-costs.json` in its
// directory), never a table in this file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { ASK_TOOLS, LIBRECHAT_OWN_TOOLS, askToolsFor, collectSchemas, estimateSet, loadToolCosts, serversFromConfig } from "./tool-cost.mjs";
import { verifyIdentity } from "../secrets/identity.mjs";
import { testIdentity } from "../secrets/identity.fixture.mjs";
import { signingKeyFile } from "../secrets/identity-key.mjs";
import { readServiceIdentityKey } from "../secrets/identity-service.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("a tenant with no tool-costs.json has no measured costs, a malformed one is named", () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-cost-"));
  try {
    assert.deepEqual(loadToolCosts(dir), {});
    writeFileSync(join(dir, "tool-costs.json"), JSON.stringify({ "search_meetings_mcp_meetings": 2069 }));
    assert.deepEqual(loadToolCosts(dir), { search_meetings_mcp_meetings: 2069 });
    writeFileSync(join(dir, "tool-costs.json"), "{");
    assert.throws(() => loadToolCosts(dir), /tool-costs\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("estimateSet prices an unreadable tool from the tenant's figures and names the unmeasured ones", () => {
  const tools = { a_mcp_x: { estimate: 100 } };
  const known = { b_mcp_y: 50 };
  const own = { subagent: 10 };
  assert.equal(estimateSet(["a_mcp_x", "b_mcp_y"], tools, known, own).total, 160);
  assert.deepEqual(estimateSet(["a_mcp_x", "c_mcp_z"], tools, known, own).unmeasured, ["c_mcp_z"]);
  assert.deepEqual(estimateSet(["b_mcp_y"], {}, undefined, own).unmeasured, ["b_mcp_y"]);
  assert.equal(estimateSet([], {}).total, Object.values(LIBRECHAT_OWN_TOOLS).reduce((a, b) => a + b, 0));
});

// On a multi-user installation dispatch and watch refuse a call that names nobody, and the rendered
// config carries a placeholder the head fills per request. The probe runs as the operator, who holds the key: it signs
// the owner for that audience, or drops the header when it cannot (2026-10-20, the sync priced nothing and refused).
test("serversFromConfig signs the owner into an identity placeholder, and drops it without a key", () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-cost-identity-"));
  const saved = { ...process.env };
  try {
    const tenant = parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.example.yaml"), "utf8"));
    tenant.access = { owner: "Owner@Example.com", ownerUserId: "u-owner" };
    writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(tenant), "utf8");
    const keys = testIdentity(tenant.id);
    writeFileSync(join(dir, "librechat.yaml"), `mcpServers:\n  dispatch:\n    type: streamable-http\n    url: http://127.0.0.1:8319/mcp\n    headers:\n      Authorization: Bearer \${DISPATCH_API_KEY}\n      x-vera-identity: "{{VERA_IDENTITY:dispatch}}"\nendpoints: {}\n`);
    writeFileSync(join(dir, "secrets.env"), "DISPATCH_API_KEY=abc\n");
    Object.assign(process.env, { VERA_TENANT_DIR: dir, LIBRECHAT_CONFIG: join(dir, "librechat.yaml"), LIBRECHAT_ENV: join(dir, "secrets.env") });
    const [dispatch] = serversFromConfig();
    assert.equal(dispatch.headers.Authorization, "Bearer abc");
    const seen = verifyIdentity(dispatch.headers["x-vera-identity"], readServiceIdentityKey(tenant.id), { aud: "dispatch", signers: ["operator"] });
    assert.equal(seen.ok, true);
    assert.deepEqual([seen.identity.userId, seen.identity.email], ["u-owner", "owner@example.com"]);
    rmSync(signingKeyFile(tenant.id, "operator"));
    assert.ok(!("x-vera-identity" in serversFromConfig()[0].headers), "no key: the placeholder is never sent as it is");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

// The group memory mount's tag header carries the author placeholder the head fills per user, and the memory gate refuses it as
// a tag, so every sync warned "schemas unreadable" for a server that was fine. The probe sends the owner's bank and key instead.
test("serversFromConfig fills the per-user memory placeholders with the owner's bank and key, in the url and in a tag header", () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-cost-memory-"));
  const saved = { ...process.env };
  try {
    const tenant = parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
    const personal = tenant.servers.find((s) => s.memory === "personal");
    assert.ok(personal, "the example tenant has a personal memory server");
    tenant.access = { owner: "Owner@Example.com", ownerUserId: "u-owner" };
    writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(tenant), "utf8");
    writeFileSync(join(dir, "librechat.yaml"), `mcpServers:\n  team-memory:\n    type: streamable-http\n    url: http://127.0.0.1:8333/mcp/team/\n    headers:\n      Authorization: Bearer \${GATE_KEY}\n      X-Memory-Tags: "team:ops,by:{{VERA_USER_KEY}}"\n  mine:\n    type: streamable-http\n    url: http://127.0.0.1:8333/mcp/{{VERA_USER_BANK}}/\n    headers:\n      Authorization: Bearer \${GATE_KEY}\nendpoints: {}\n`);
    writeFileSync(join(dir, "secrets.env"), "GATE_KEY=abc\n");
    Object.assign(process.env, { VERA_TENANT_DIR: dir, LIBRECHAT_CONFIG: join(dir, "librechat.yaml"), LIBRECHAT_ENV: join(dir, "secrets.env") });
    const [team, mine] = serversFromConfig();
    assert.equal(team.headers["X-Memory-Tags"], "team:ops,by:u-owner");
    assert.equal(mine.url, `http://127.0.0.1:8333/mcp/${personal.identity}/`);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a memory mount whose per-user placeholder the owner cannot fill is reported unreadable, and is not probed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-cost-noowner-"));
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  try {
    // no tenant.yaml in the directory: the owner's bank and key cannot be read
    writeFileSync(join(dir, "librechat.yaml"), `mcpServers:\n  team-memory:\n    type: streamable-http\n    url: http://127.0.0.1:8333/mcp/team/\n    headers:\n      X-Memory-Tags: "by:{{VERA_USER_KEY}}"\n  mine:\n    type: streamable-http\n    url: http://127.0.0.1:8333/mcp/{{VERA_USER_BANK}}/\nendpoints: {}\n`);
    writeFileSync(join(dir, "secrets.env"), "");
    Object.assign(process.env, { VERA_TENANT_DIR: dir, LIBRECHAT_CONFIG: join(dir, "librechat.yaml"), LIBRECHAT_ENV: join(dir, "secrets.env") });
    const sent = [];
    globalThis.fetch = async (url) => { sent.push(String(url)); throw new Error("must not be probed"); };
    const { tools, unreachable } = await collectSchemas();
    assert.deepEqual(sent, []);
    assert.deepEqual(tools, {});
    assert.deepEqual(unreachable.map((u) => u.server), ["team-memory", "mine"]);
    assert.match(unreachable[0].reason, /VERA_USER_KEY.*not probed/);
    assert.match(unreachable[1].reason, /VERA_USER_BANK/);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

// The browser mount is launched with `BROWSER_TOKEN` in its env; probed without it the client printed its usage line and the sync
// warned "schemas unreadable" for a healthy container. The probe passes the mount's env through `docker exec -e`.
test("a stdio mount is probed with the env the head launches it with, so a token-gated client answers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-cost-stdio-"));
  const saved = { ...process.env };
  try {
    mkdirSync(join(dir, "bin"));
    // A stand-in `docker`: `exec -i -e NAME ... <container> <cmd>`; answers tools/list only when BROWSER_TOKEN reached it by `-e BROWSER_TOKEN`.
    writeFileSync(join(dir, "bin", "docker"), `#!/usr/bin/env node
const a = process.argv.slice(2);
const passed = a.flatMap((x, i) => (a[i - 1] === "-e" ? [x] : []));
if (!passed.includes("BROWSER_TOKEN") || process.env.BROWSER_TOKEN !== "tok") { console.error("usage: BROWSER_TOKEN=<bearer> mcp-http-client.mjs"); process.exit(2); }
if (a.some((x) => x.includes("tok"))) process.exit(3);
console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "navigate", description: "d", inputSchema: {} }] } }));
`, { mode: 0o755 });
    writeFileSync(join(dir, "librechat.yaml"), `mcpServers:\n  browser:\n    type: stdio\n    command: node\n    args:\n      - /app/browser-guard/mcp-http-client.mjs\n    env:\n      BROWSER_TOKEN: \${BROWSER_TOKEN_CHAT}\n      BROWSER_GATE_KEY: \${NOT_THERE}\nendpoints: {}\n`);
    writeFileSync(join(dir, "secrets.env"), "BROWSER_TOKEN_CHAT=tok\n");
    Object.assign(process.env, { VERA_TENANT_DIR: dir, LIBRECHAT_CONFIG: join(dir, "librechat.yaml"), LIBRECHAT_ENV: join(dir, "secrets.env"), PATH: `${join(dir, "bin")}:${process.env.PATH}` });
    assert.deepEqual(serversFromConfig()[0].env, { BROWSER_TOKEN: "tok" });
    const { tools, unreachable } = await collectSchemas();
    assert.deepEqual(unreachable, []);
    assert.ok(tools.navigate_mcp_browser);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agentToolKey strips only the server's own prefix and keeps no dispatch alias", async () => {
  const { agentToolKey } = await import("./tool-cost.mjs");
  assert.equal(agentToolKey("escalation", "request_handoff"), "request_handoff_mcp_escalation");
  assert.equal(agentToolKey("dispatch", "dispatch_repo_task"), "repo_task_mcp_dispatch", "a server of that name is keyed like any other, never aliased");
});

test("a voice that may ask is priced with the two ask tools, and one with no room for them is left without instead of going over", () => {
  const tools = { a_mcp_x: { estimate: 1_000 } };
  const asked = ASK_TOOLS.ask_user_question + ASK_TOOLS.present;
  const roomy = askToolsFor({ asks: true, ceiling: 1_000 + asked }, ["a_mcp_x"], tools, {}, {});
  assert.deepEqual([roomy.asks, estimateSet(["a_mcp_x"], tools, {}, roomy.ownTools).total], [true, 1_000 + asked]);
  const tight = askToolsFor({ asks: true, ceiling: 999 + asked }, ["a_mcp_x"], tools, {}, {});
  assert.deepEqual(tight, { asks: false, ownTools: {} });
  assert.equal(askToolsFor({ asks: false, ceiling: 100_000 }, ["a_mcp_x"], tools, {}, {}).asks, false);
});
