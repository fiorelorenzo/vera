// LOR-834: the service side of the catalog's PostgreSQL connector: what a person who may add a supported connector can write, the server and the credential that come out, and what the
// service refuses (a server that runs a command and is not exactly the catalog's, a change that gives a credential away).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, parseDocument } from "yaml";
import { parseTenantText } from "@assistant/core/tenant.mjs";
import { renderLibrechat } from "@assistant/core/render-librechat.mjs";
import { renderSecrets } from "@assistant/core/render-env.mjs";
import { FIXTURE } from "./test-support.mjs";
import { prepare } from "../../deploy/overlay/mcp/postgres-launch.mjs";
import { can as realCan } from "@assistant/core/capabilities.mjs";
import { decodeConnection, encodeConnection } from "../../deploy/overlay/mcp/postgres-connection.mjs";
import { makeSettings } from "./test-support.mjs";
import { isInstallServer } from "./changes.mjs";
import { catalog } from "./connector-catalog/index.mjs";

const person = (email) => ({ email, name: email, userId: `u-${email}` });
const OWNER = person("sam@example.com");
const ADDER = person("dana@example.com");
const KEYLESS = person("kit@example.com");
const CUSTOM = person("cy@example.com");
const EDITOR = person("ed@example.com");

const ROLES = `
roles:
  - name: Databases
    members: [dana@example.com]
    grants: [settings.read, connectors.add_supported, credentials.write]
    capabilities: {}
  - name: Supporters
    members: [kit@example.com]
    grants: [settings.read, connectors.add_supported]
    capabilities: {}
  - name: Custom
    members: [cy@example.com]
    grants: [settings.read, connectors.add_custom, credentials.write]
    capabilities: {}
  - name: Editors
    members: [ed@example.com]
    grants: [settings.read, settings.write, credentials.write]
    capabilities: {}
`;

const CONNECTION = { host: "db.example.com", port: 5432, database: "app", user: "reader", password: 'p@ss"w$rd #1', sslmode: "require" };
const REF = "CONN_POSTGRES_STAGING_CONNECTION";
const entry = catalog.get("postgres");

/** The change the wizard sends for a database: the credential, the server, its mount, and the connection's value. */
function adding({ name = "postgres-staging", ref = REF, readOnly = true, connection = CONNECTION, server } = {}) {
  const made = server ?? catalog.serverFor(entry, { name, refs: { connection: ref }, label: "staging", readOnly });
  return {
    ops: [
      { op: "set", path: ["credentials", ref], value: `${ref.toLowerCase()}.secret` },
      { op: "append", path: ["servers"], value: made },
      { op: "append", path: ["voices", 0, "servers"], value: made.name },
    ],
    credentials: [{ ref, action: "set", value: encodeConnection(connection) }],
  };
}

const start = (t, options = {}) =>
  makeSettings({ can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability), tenantText: (text) => `${text}\n${ROLES}`, ...options }).then((s) => {
    t.after(() => s.cleanup());
    return s;
  });

const serversOf = async (s) => (await s.settings.state(OWNER)).config.servers;

test("a person who may add supported connectors and manage keys adds a PostgreSQL connector: the server runs the image's launcher on one credential, and nothing secret is in the tenant file", async (t) => {
  const s = await start(t);
  const result = await s.settings.change(ADDER, adding());
  assert.equal(result.unchanged, false);

  const text = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  const server = parseYaml(text).servers.find((each) => each.name === "postgres-staging");
  assert.deepEqual(server.transport, { kind: "stdio", command: "node", args: ["/app/mcp/postgres-launch.mjs", "--read-only"], env: { POSTGRES_CONNECTION: REF } });
  assert.deepEqual(server.readTools, ["search_objects", "execute_sql"]);
  assert.equal(server.gateUnclassified, true);
  for (const secret of [CONNECTION.password, CONNECTION.host, encodeConnection(CONNECTION)]) assert.ok(!text.includes(secret), "no part of the connection is in the tenant file");

  // The value is sealed by the vault under the credential's own file, and reads back as the connection that was typed.
  const file = join(s.clients, "homebase", `${REF.toLowerCase()}.secret`);
  assert.ok(existsSync(file));
  assert.ok(!readFileSync(file, "utf8").includes(CONNECTION.password));
  const tenant = (await s.settings.state(OWNER)).config;
  assert.equal(tenant.credentials[REF], `${REF.toLowerCase()}.secret`);
  assert.deepEqual(decodeConnection(encodeConnection(CONNECTION)).connection, CONNECTION);

  // It is a connector of the head's, not the installation's: its credential is listed as one the head may write, and the catalog says it is added.
  const parsed = (await s.settings.state(OWNER));
  const row = parsed.credentials.find((each) => each.ref === REF);
  assert.equal(row.set, true);
  assert.equal(row.editable, true);
  assert.deepEqual(row.usedBy, ["server postgres-staging"]);
  const listed = (await s.settings.connectorCatalogView(ADDER)).entries.find((each) => each.id === "postgres");
  assert.deepEqual(listed.added, ["postgres-staging"]);
  assert.equal(listed.url, null);
  assert.equal(listed.auth.kind, "database");
  assert.deepEqual(listed.check, { tool: "search_objects", arguments: { object_type: "schema" }, noun: { en: "schemas", it: "schemi" } });
});

test("a connector that is not read only has execute_sql asking first; one that is runs it unasked", async (t) => {
  const s = await start(t);
  await s.settings.change(ADDER, adding({ name: "postgres-prod", ref: "CONN_POSTGRES_PROD_CONNECTION", readOnly: false }));
  const server = (await serversOf(s)).find((each) => each.name === "postgres-prod");
  assert.deepEqual(server.transport.args, ["/app/mcp/postgres-launch.mjs"]);
  assert.deepEqual(server.readTools, ["search_objects"]);
});

test("adding it takes the capability to add supported connectors and the one to keep keys, and a person who may add only by address cannot", async (t) => {
  const s = await start(t);
  await assert.rejects(() => s.settings.change(KEYLESS, adding()), (err) => err.status === 403 && /credentials\.write/.test(err.message));
  await assert.rejects(() => s.settings.change(CUSTOM, adding()), (err) => err.status === 403 && /connectors\.add_supported/.test(err.message));
  assert.equal((await serversOf(s)).some((each) => each.name === "postgres-staging"), false);
});

test("a server that runs the launcher but is not exactly what the catalog produces is refused from the head, even with settings.write", async (t) => {
  const s = await start(t);
  const base = catalog.serverFor(entry, { name: "postgres-staging", refs: { connection: REF }, readOnly: false });
  const variations = {
    "execute_sql free while the connector is not read only": { ...base, readTools: ["search_objects", "execute_sql"] },
    "another argument for the launcher": { ...base, transport: { ...base.transport, args: [...base.transport.args, "--debug"] } },
    "a second variable": { ...base, transport: { ...base.transport, env: { ...base.transport.env, EXTRA: REF } } },
    "a writeTools list": { ...base, writeTools: ["x"] },
    "a signed-in auth": { ...base, auth: { kind: "oauth" } },
  };
  for (const [what, server] of Object.entries(variations)) {
    await assert.rejects(() => s.settings.change(EDITOR, adding({ server })), (err) => err.status === 403, what);
  }
  // A credential of the installation, or one that is not created for it, is not a connector's connection.
  await assert.rejects(() => s.settings.change(EDITOR, adding({ ref: "SETTINGS_API_KEY" })), (err) => err.status === 403 || err.status === 422);
  await assert.rejects(() => s.settings.change(EDITOR, adding({ ref: "POSTGRES_CONNECTION" })), (err) => err.status === 403 || err.status === 422);
  // A hand-written command is still the operator's.
  const hand = { ...base, transport: { kind: "stdio", command: "sh", args: ["-c", "exec node /app/mcp/node_modules/@bytebase/dbhub/dist/index.js"] } };
  await assert.rejects(() => s.settings.change(EDITOR, adding({ server: hand })), (err) => err.status === 403 && /not an HTTP connector/.test(err.message));
});

test("what asks first can be changed on a connector already there, but not how it starts; two connectors never share a connection", async (t) => {
  const s = await start(t);
  await s.settings.change(ADDER, adding());
  const at = (await serversOf(s)).findIndex((each) => each.name === "postgres-staging");
  await s.settings.change(EDITOR, { ops: [{ op: "set", path: ["servers", at, "approval", "ask"], value: ["drop_everything"] }] });
  assert.deepEqual((await serversOf(s))[at].approval.ask, ["drop_everything"]);
  await assert.rejects(() => s.settings.change(EDITOR, { ops: [{ op: "set", path: ["servers", at, "transport", "args"], value: ["/app/mcp/postgres-launch.mjs"] }] }), (err) => err.status === 403);

  const other = catalog.serverFor(entry, { name: "postgres-two", refs: { connection: REF }, label: "two" });
  await assert.rejects(
    () => s.settings.change(EDITOR, { ops: [{ op: "append", path: ["servers"], value: other }, { op: "append", path: ["voices", 0, "servers"], value: "postgres-two" }] }),
    (err) => err.status === 403 && /already used by another connector/.test(err.problems.map((p) => p.message).join(" ")),
  );
});

test("a connector is removed with its connection: the server, its mounts and its credential go in one change", async (t) => {
  const s = await start(t);
  await s.settings.change(ADDER, adding());
  const config = (await s.settings.state(OWNER)).config;
  const at = config.servers.findIndex((each) => each.name === "postgres-staging");
  const file = join(s.clients, "homebase", `${REF.toLowerCase()}.secret`);
  assert.ok(existsSync(file));
  await s.settings.change(EDITOR, {
    ops: [{ op: "set", path: ["voices", 0, "servers"], value: config.voices[0].servers.filter((name) => name !== "postgres-staging") }, { op: "unset", path: ["servers", at] }, { op: "unset", path: ["credentials", REF] }],
    credentials: [{ ref: REF, action: "remove" }],
  });
  assert.equal((await serversOf(s)).some((each) => each.name === "postgres-staging"), false);
  assert.ok(!existsSync(file));
});

test("a connector saved in a database is checked by the head, not by the service", async (t) => {
  const s = await start(t);
  await s.settings.change(ADDER, adding());
  await assert.rejects(() => s.settings.testConnector(OWNER, { server: "postgres-staging" }), (err) => err.status === 422 && /checked from its page, by the head/.test(err.message));
  await assert.rejects(() => s.settings.testConnector(OWNER, { catalog: "postgres" }), (err) => err.status === 422);
});

test("the old hand-written dbhub server is still the installation's: it loads, and the head neither edits nor tests it", () => {
  const old = { name: "dbhub-staging-x", transport: { kind: "stdio", command: "sh", args: ["-c", 'umask 077\nprintf \'dsn = "%s"\' "$DSN" > /tmp/dbhub.toml\nexec node /app/mcp/node_modules/@bytebase/dbhub/dist/index.js --transport stdio --config=/tmp/dbhub.toml\n'], env: { DSN: "DBHUB_STAGING_X_DSN" } }, auth: { kind: "none" } };
  assert.equal(isInstallServer(old), true);
  assert.equal(catalog.match(old), null);
});

test("what is rendered runs the launcher with the right configuration: the command and arguments carry no secret, the credential reaches only the launcher's environment, and the launcher writes dbhub's TOML from it", (t) => {
  const doc = parseDocument(readFileSync(FIXTURE, "utf8"));
  const server = catalog.serverFor(entry, { name: "postgres-staging", refs: { connection: REF }, label: "staging", readOnly: true });
  doc.addIn(["servers"], doc.createNode(server));
  doc.addIn(["voices", 0, "servers"], server.name);
  doc.setIn(["credentials", REF], "postgres.connection");
  const tenant = parseTenantText(doc.toString(), "tenant.yaml");

  // The head's configuration: a stdio server on the launcher, whose environment names the credential as a variable of the head, never a value.
  const rendered = parseYaml(renderLibrechat(tenant)).mcpServers["postgres-staging"];
  assert.deepEqual(rendered, { type: "stdio", command: "node", args: ["/app/mcp/postgres-launch.mjs", "--read-only"], env: { POSTGRES_CONNECTION: `\${${REF}}` }, title: "PostgreSQL staging", timeout: 60000, chatMenu: false });
  assert.ok(!JSON.stringify(rendered).includes(CONNECTION.password));

  // The value reaches `secrets.env` through the renderer, as one line the compose file reads untouched.
  const dir = mkdtempSync(join(tmpdir(), "postgres-render-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clients = join(dir, "credentials");
  mkdirSync(join(clients, "homebase"), { recursive: true });
  // Every credential of the tenant has a file (the renderer reads them all); this one's holds the connection.
  for (const [ref, file] of Object.entries(tenant.credentials)) if (typeof file === "string") writeFileSync(join(clients, "homebase", file), `${ref === REF ? encodeConnection(CONNECTION) : "x"}\n`);
  const out = join(dir, "out");
  renderSecrets(tenant, { clientsDir: clients, outDir: out });
  const line = readFileSync(join(out, "secrets.env"), "utf8").split("\n").find((each) => each.startsWith(`${REF}=`));
  assert.ok(line, "the credential is in secrets.env");
  assert.ok(!line.includes(CONNECTION.password), "and its value is the base64 document, not the password");

  // The head puts that variable into the launcher's environment (`POSTGRES_CONNECTION: ${REF}`): the launcher writes the TOML dbhub reads.
  const prepared = prepare({ env: { POSTGRES_CONNECTION: line.slice(REF.length + 1) }, argv: rendered.args.slice(1), base: dir });
  assert.equal(prepared.problem, undefined);
  const toml = readFileSync(join(prepared.dir, "dbhub.toml"), "utf8");
  assert.match(toml, /host = "db\.example\.com"/);
  assert.ok(toml.includes(`password = ${JSON.stringify(CONNECTION.password)}`));
  assert.match(toml, /readonly = true/);
});
