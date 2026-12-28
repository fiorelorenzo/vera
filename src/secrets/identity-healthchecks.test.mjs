// `doctor` calls each product server's healthcheck tool as the owner, with the operator's identity, and an update that fails that check rolls itself back.
// So every healthcheck the product writes into a tenant file is called here the way `doctor` calls it, on the real service started as the installation
// starts it. Which ones there are is read from what writes them: the installer's tenant with every feature on, the schema's own entries, Vera Code's.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify as stringifyYaml } from "yaml";
import { probeHealthcheck } from "../cli/lib/mcp-probe.mjs";
import { serverProbeHeaders } from "../cli/lib/probe-headers.mjs";
import { resolveRun } from "../install/run-service.mjs";
import { buildTenant, presetFeatures, tenantFiles } from "../install/scaffold.mjs";
import { codeServerEntry } from "../services/settings/code-setup.mjs";
import { resolveCredentialPath } from "../render/render-env.mjs";
import { identityServers } from "../tenant/access-export.mjs";
import { DEFAULT_CODE_PORT, parseTenantText } from "../tenant/tenant.mjs";
import { IDENTITY_HEADER } from "./identity.mjs";
import { ensureIdentityKey, ensureIdentityKeys } from "./identity-key.mjs";

const home = join(process.env.TMPDIR, "identity-healthchecks");
const env = { ...process.env, HOME: home, VERA_CONFIG_HOME: join(home, "config"), VERA_CLIENTS_DIR: join(home, "clients"), VERA_TENANT_DIR: join(home, "tenant"),
  // No database: nothing here may reach one that runs on the machine.
  VERA_MONGO_URI: "mongodb://127.0.0.1:9/LibreChat?serverSelectionTimeoutMS=500" };
process.env.VERA_CONFIG_HOME = env.VERA_CONFIG_HOME;

// Every feature but the skills loop, which needs a repository of its own and writes no server entry with a healthcheck.
const everything = Object.fromEntries(Object.keys(presetFeatures("minimal")).map((flag) => [flag, flag !== "skills"]));
const built = buildTenant({ adminEmail: "alice@example.com", domain: "vera.example.com", features: "full" }, everything);
built.servers.push(codeServerEntry(built.id, DEFAULT_CODE_PORT));
built.voices[0].servers.push("code");
built.credentials.CODE_API_KEY = "code.token";
const text = stringifyYaml(built);
const tenant = parseTenantText(text);

mkdirSync(env.VERA_TENANT_DIR, { recursive: true });
for (const [name, content] of Object.entries(tenantFiles(built))) {
  mkdirSync(join(env.VERA_TENANT_DIR, name, ".."), { recursive: true });
  writeFileSync(join(env.VERA_TENANT_DIR, name), content);
}
writeFileSync(join(env.VERA_TENANT_DIR, "tenant.yaml"), text);
for (const value of Object.values(tenant.credentials)) {
  const file = resolveCredentialPath(env.VERA_CLIENTS_DIR, tenant, value);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${"c".repeat(64)}\n`, { mode: 0o600 });
}
ensureIdentityKey(tenant.id);
ensureIdentityKeys(tenant.id);

const running = [];
after(() => running.forEach((child) => child.kill("SIGKILL")));

/** The service `name` started as compose starts it, on a port of the kernel's choosing; its port and what it printed. */
function start(name) {
  const { spec, env: serviceEnv } = resolveRun(name, env);
  const [node, ...args] = spec.command;
  // The one path the service table hard-codes to the image's own volume.
  if (name === "code-reader") serviceEnv.VERA_CODE_COPIES_DIR = join(home, "code-copies");
  const child = spawn(node, ["--import", fileURLToPath(new URL("./listen-anywhere.fixture.mjs", import.meta.url)), ...args], { env: serviceEnv, stdio: ["ignore", "pipe", "pipe"] });
  running.push(child);
  return new Promise((resolve, reject) => {
    let output = "";
    const read = (chunk) => {
      output += chunk;
      const port = /@@port:(\d+)/.exec(output)?.[1];
      if (port) resolve(Number(port));
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", (code) => reject(new Error(`${name} ended (${code}) before listening:\n${output}`)));
  });
}

const audiences = identityServers(tenant);
const checked = tenant.servers.filter((server) => server.healthcheck && audiences[server.name]);

test("the operator's identity passes every healthcheck the product writes, and a call with no identity does not", { timeout: 120_000 }, async (t) => {
  assert.ok(checked.length >= 8, `only ${checked.map((server) => server.name)}`);
  for (const server of checked) {
    await t.test(`${server.name}: ${server.healthcheck.tool}`, async () => {
      const port = await start(server.name);
      const prepared = serverProbeHeaders({ server, tenant, clientsDir: env.VERA_CLIENTS_DIR });
      assert.ok(prepared.headers?.[IDENTITY_HEADER], "doctor signs one");
      const url = `http://127.0.0.1:${port}/mcp`;
      // The web search's healthcheck reads a page of the internet and takes no identity: only its door for one is tried, with a tool that has one.
      const healthcheck = server.name === "websearch" ? { tool: "web_search", args: { query: "nothing" } } : server.healthcheck;
      const result = await probeHealthcheck({ url, headers: prepared.headers, healthcheck, timeoutMs: 20_000 });
      const anonymous = { ...prepared.headers };
      delete anonymous[IDENTITY_HEADER];
      const refused = await probeHealthcheck({ url, headers: anonymous, healthcheck, timeoutMs: 20_000 });
      assert.match(refused.reason, /identity|names none/i, "with none, it is refused");
      // The projects list reads the head's database, which this test has none of: its identity is judged before that.
      if (server.name === "projects" && !result.pass) assert.match(result.reason, /ECONNREFUSED|server selection/i);
      else if (server.name !== "websearch") assert.equal(result.pass, true, result.reason);
    });
  }
});

test("the workspace is probed through the first agent where it mounts the server, whatever the file calls it", () => {
  const server = checked.find((each) => each.name === "workspace");
  const base = tenant.voices[0];
  const voices = [{ ...base, id: "other", softDefault: false }, { ...base, id: "main", softDefault: true }];
  const prepared = serverProbeHeaders({ server, tenant: { ...tenant, voices }, clientsDir: env.VERA_CLIENTS_DIR });
  const claims = JSON.parse(Buffer.from(prepared.headers[IDENTITY_HEADER].split(".")[1], "base64url").toString("utf8"));
  assert.equal(claims.voice, "main");
});
