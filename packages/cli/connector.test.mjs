// LOR-834: `assistant connector migrate-postgres`, the operator's move of the hand-written dbhub servers to the catalog's PostgreSQL connector. The conversion has its own tests
// (`packages/settings/postgres-migration.test.mjs`); these are the wiring: what is printed, that a dry run writes nothing, that the move is one change of the tenant's history with its credential sealed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, parseDocument } from "yaml";
import { parseArgs } from "./lib/args.mjs";
import { runConnector } from "./lib/connector.mjs";
import { fakeExecutor } from "../settings/test-support.mjs";
import { isEnvelope } from "@assistant/core/vault.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "..", "core", "tenant.homebase.fixture.yaml");
const SCRIPT = ["umask 077", "cat > /tmp/dbhub.toml <<EOF", "[[sources]]", 'id = "default"', 'dsn = "$DSN"', "[[tools]]", 'name = "execute_sql"', 'source = "default"', "readonly = true", "[[tools]]", 'name = "search_objects"', 'source = "default"', "EOF", "exec node /app/mcp/node_modules/@bytebase/dbhub/dist/index.js --transport stdio --config=/tmp/dbhub.toml"].join("\n");
const DSN = "postgres://reader:s3cret@db.example.com:5432/appdb?sslmode=require";

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "connector-cli-test-"));
  const tenants = join(dir, "tenants");
  const tenantDir = join(tenants, "homebase");
  mkdirSync(join(tenantDir, "prompts"), { recursive: true });
  const doc = parseDocument(readFileSync(FIXTURE, "utf8"));
  doc.addIn(["servers"], doc.createNode({ name: "dbhub-staging-x", transport: { kind: "stdio", command: "sh", args: ["-c", SCRIPT], env: { DSN: "DBHUB_STAGING_X_DSN" } }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: "dbhub-staging-x" }));
  doc.addIn(["voices", 0, "servers"], "dbhub-staging-x");
  doc.setIn(["credentials", "DBHUB_STAGING_X_DSN"], "dbhub-staging-x.dsn");
  writeFileSync(join(tenantDir, "tenant.yaml"), doc.toString());
  cpSync(join(HERE, "..", "core", "tenant.homebase.fixture.yaml"), join(dir, "fixture.yaml"));
  const clients = join(dir, "credentials");
  mkdirSync(join(clients, "homebase"), { recursive: true });
  writeFileSync(join(clients, "homebase", "dbhub-staging-x.dsn"), `${DSN}\n`);
  const saved = { ...process.env };
  Object.assign(process.env, { ASSISTANT_TENANTS_ROOT: tenants, ASSISTANT_STATE_DIR: join(dir, "state"), ASSISTANT_CLIENTS_DIR: clients, ASSISTANT_VAULT_KEY_FILE: join(dir, "vault.key") });
  delete process.env.ASSISTANT_TENANT_DIR;
  t.after(() => {
    for (const key of ["ASSISTANT_TENANTS_ROOT", "ASSISTANT_STATE_DIR", "ASSISTANT_CLIENTS_DIR", "ASSISTANT_VAULT_KEY_FILE", "ASSISTANT_TENANT_DIR"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, tenantDir, clients };
}

const collect = () => {
  const lines = [];
  return { lines, log: (line) => lines.push(line) };
};

test("parseArgs: connector takes migrate-postgres and a tenant, nothing else", () => {
  const args = parseArgs(["connector", "migrate-postgres", "--tenant", "homebase", "--dry-run"]);
  assert.deepEqual([args.command, args.subcommand, args.tenant, args.dryRun], ["connector", "migrate-postgres", "homebase", true]);
  assert.throws(() => parseArgs(["connector", "wipe", "--tenant", "homebase"]), /unknown subcommand/);
  assert.throws(() => parseArgs(["connector", "migrate-postgres"]), /--tenant is required/);
  assert.throws(() => parseArgs(["connector", "migrate-postgres", "x", "--tenant", "t"]), /unexpected argument/);
});

test("--dry-run says what it would do and writes nothing", async (t) => {
  const { tenantDir, clients } = scratch(t);
  const before = readFileSync(join(tenantDir, "tenant.yaml"), "utf8");
  const out = collect();
  const { exitCode } = await runConnector({ tenant: "homebase", subcommand: "migrate-postgres", dryRun: true }, out.log, { executor: fakeExecutor() });
  assert.equal(exitCode, 0);
  assert.match(out.lines[0], /^would convert dbhub-staging-x: read only; connection in CONN_DBHUB_STAGING_X_CONNECTION$/);
  assert.ok(out.lines.some((line) => /would drop .*DBHUB_STAGING_X_DSN/.test(line)));
  assert.equal(out.lines.at(-1), "[dry-run] nothing was written");
  assert.equal(readFileSync(join(tenantDir, "tenant.yaml"), "utf8"), before);
  assert.ok(!existsSync(join(clients, "homebase", "conn_dbhub_staging_x_connection.secret")));
  assert.ok(!out.lines.join("\n").includes("s3cret"), "no value is printed");
});

test("the move is one change: the server is the catalog's, the connection is sealed in its credential, the old file stays, and a second run has nothing to do", async (t) => {
  const { tenantDir, clients } = scratch(t);
  const out = collect();
  const { exitCode } = await runConnector({ tenant: "homebase", subcommand: "migrate-postgres", as: "ops@example.com" }, out.log, { executor: fakeExecutor() });
  assert.equal(exitCode, 0, out.lines.join("\n"));
  const text = readFileSync(join(tenantDir, "tenant.yaml"), "utf8");
  const server = parseYaml(text).servers.find((each) => each.name === "dbhub-staging-x");
  assert.deepEqual(server.transport, { kind: "stdio", command: "node", args: ["/app/mcp/postgres-launch.mjs", "--read-only"], env: { POSTGRES_CONNECTION: "CONN_DBHUB_STAGING_X_CONNECTION" } });
  assert.ok(!text.includes("s3cret") && !text.includes("db.example.com"));
  const file = join(clients, "homebase", "conn_dbhub_staging_x_connection.secret");
  assert.ok(existsSync(file));
  assert.ok(isEnvelope(readFileSync(file, "utf8")), "sealed by the vault");
  assert.ok(existsSync(join(clients, "homebase", "dbhub-staging-x.dsn")), "the old file is not deleted");
  assert.equal(parseYaml(text).credentials.DBHUB_STAGING_X_DSN, undefined);
  assert.match(out.lines.find((line) => line.startsWith("moved:")), /config undo/);

  const again = collect();
  const second = await runConnector({ tenant: "homebase", subcommand: "migrate-postgres" }, again.log, { executor: fakeExecutor() });
  assert.equal(second.exitCode, 0);
  assert.deepEqual(again.lines, ["no hand-written dbhub server in this tenant; nothing to do"]);
});

test("a server it cannot read is named and left, and the exit code says the move is partial", async (t) => {
  const { clients } = scratch(t);
  rmSync(join(clients, "homebase", "dbhub-staging-x.dsn"));
  const out = collect();
  const { exitCode } = await runConnector({ tenant: "homebase", subcommand: "migrate-postgres" }, out.log, { executor: fakeExecutor() });
  assert.equal(exitCode, 1);
  assert.match(out.lines[0], /^left as it is: dbhub-staging-x: the credential DBHUB_STAGING_X_DSN has no value to read$/);
  assert.equal(out.lines.at(-1), "nothing could be converted");
});

test("a credential entry that is a { path } object (a file the installation keeps under another client's folder) is read like a plain one", async (t) => {
  const { tenantDir, clients } = scratch(t);
  const file = join(tenantDir, "tenant.yaml");
  const doc = parseDocument(readFileSync(file, "utf8"));
  doc.setIn(["credentials", "DBHUB_STAGING_X_DSN"], doc.createNode({ path: "homebase/dbhub-staging-x.dsn" }));
  writeFileSync(file, doc.toString());
  const out = collect();
  const { exitCode } = await runConnector({ tenant: "homebase", subcommand: "migrate-postgres", dryRun: true }, out.log, { executor: fakeExecutor() });
  assert.equal(exitCode, 0, out.lines.join("\n"));
  assert.match(out.lines[0], /^would convert dbhub-staging-x/);
  assert.ok(existsSync(join(clients, "homebase", "dbhub-staging-x.dsn")));
});
