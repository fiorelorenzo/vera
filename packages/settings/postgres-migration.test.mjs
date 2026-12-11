// LOR-834: the move from the hand-written dbhub servers to the catalog's PostgreSQL connector, on a fixture of the old shape (a `sh -c` script that writes a TOML from `$DSN`, with an optional SSH tunnel whose key
// is passed base64 in a variable).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse as parseYaml, parseDocument } from "yaml";
import { parseTenantText } from "@assistant/core/tenant.mjs";
import { decodeConnection } from "../../deploy/overlay/mcp/postgres-connection.mjs";
import { FIXTURE } from "./test-support.mjs";
import { catalog } from "./connector-catalog/index.mjs";
import { migratePostgresServers, splitDsn } from "./postgres-migration.mjs";

const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZQ==\n-----END OPENSSH PRIVATE KEY-----\n";
const DSN = "postgres://reader:p%40ss%22w%24rd%20%231@db.example.com:6432/appdb?sslmode=require";

/** The script of an old server, as the installation wrote it: the TOML from `$DSN`, the tunnel's key from a base64 variable, the row cap and the two tools declared. */
const script = ({ ssh = false, readonly = false } = {}) =>
  [
    "umask 077",
    "cat > /tmp/dbhub.toml <<EOF",
    "[[sources]]",
    'id = "default"',
    'dsn = "$DSN"',
    ...(ssh ? ['ssh_host = "bastion.example.com"', "ssh_port = 2222", 'ssh_user = "tunnel"', 'ssh_key = "/tmp/dbhub.key"'] : []),
    "[[tools]]",
    'name = "execute_sql"',
    'source = "default"',
    "max_rows = 200",
    ...(readonly ? ["readonly = true"] : []),
    "[[tools]]",
    'name = "search_objects"',
    'source = "default"',
    "EOF",
    ...(ssh ? ['printf %s "$SSH_KEY_B64" | base64 -d > /tmp/dbhub.key', "chmod 600 /tmp/dbhub.key"] : []),
    "exec node /app/mcp/node_modules/@bytebase/dbhub/dist/index.js --transport stdio --config=/tmp/dbhub.toml",
  ].join("\n");

const old = (name, { ssh = false, readonly = false, dsnRef, keyRef, ...extra } = {}) => ({
  name,
  transport: { kind: "stdio", command: "sh", args: ["-c", script({ ssh, readonly })], env: { DSN: dsnRef, ...(ssh ? { SSH_KEY_B64: keyRef } : {}) } },
  auth: { kind: "none" },
  chatMenu: false,
  timeout: 60000,
  identity: name,
  ...extra,
});

const VALUES = { DBHUB_STAGING_X_DSN: DSN, DBHUB_PROD_X_DSN: "postgres://writer:s3cret@10.0.0.5/appdb", SSH_PROD_KEY: Buffer.from(KEY).toString("base64"), ODD_DSN: "postgres://u:p@h/db?sslrootcert=/etc/ca.pem" };
const readValue = (ref) => VALUES[ref] ?? null;

/** The homebase fixture with the old servers added, mounted on its first voice, and their credentials named. */
function tenantText(servers, { shared = {} } = {}) {
  const doc = parseDocument(readFileSync(FIXTURE, "utf8"));
  for (const server of servers) {
    doc.addIn(["servers"], doc.createNode(server));
    doc.addIn(["voices", 0, "servers"], server.name);
    for (const ref of Object.values(server.transport.env ?? {})) doc.setIn(["credentials", ref], `${ref.toLowerCase()}.secret`);
  }
  for (const [name, extra] of Object.entries(shared)) doc.setIn(["voices", 0, "deny", name], extra);
  return doc.toString();
}

const STAGING = old("dbhub-staging-x", { dsnRef: "DBHUB_STAGING_X_DSN", readonly: true });
const PROD = old("dbhub-prod-x", { dsnRef: "DBHUB_PROD_X_DSN", ssh: true, keyRef: "SSH_PROD_KEY", title: "Production database" });

test("the old tenant still loads as it is: the hand-written servers are valid, and not the catalog's", () => {
  const text = tenantText([STAGING, PROD]);
  const tenant = parseTenantText(text, "tenant.yaml");
  for (const server of tenant.servers.filter((each) => /^dbhub-/.test(each.name))) assert.equal(catalog.match(server), null);
});

test("a DSN becomes the fields of the form: percent-encoded user and password decoded, no sslmode meaning none, a port left out meaning 5432", () => {
  assert.deepEqual(splitDsn(DSN).fields, { host: "db.example.com", port: 6432, database: "appdb", user: "reader", password: 'p@ss"w$rd #1', sslmode: "require" });
  assert.deepEqual(splitDsn("postgresql://u:p@[::1]/db").fields, { host: "::1", port: 5432, database: "db", user: "u", password: "p", sslmode: "disable" });
  assert.match(splitDsn("postgres://u:p@h/db?sslrootcert=/ca.pem&sslmode=verify-full").problem, /sslrootcert/);
  assert.match(splitDsn("mysql://u:p@h/db").problem, /mysql/);
  assert.match(splitDsn("not a url").problem, /not a URL/);
});

test("both old servers become the catalog's connector, under the same name, with the connection and the tunnel carried into one new credential each", () => {
  const text = tenantText([STAGING, PROD], { shared: { "dbhub-staging-x": ["execute_sql"] } });
  const result = migratePostgresServers({ text, readValue });
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.converted.map(({ name, ref, readOnly, ssh }) => ({ name, ref, readOnly, ssh })), [
    { name: "dbhub-staging-x", ref: "CONN_DBHUB_STAGING_X_CONNECTION", readOnly: true, ssh: false },
    { name: "dbhub-prod-x", ref: "CONN_DBHUB_PROD_X_CONNECTION", readOnly: false, ssh: true },
  ]);

  const tenant = parseTenantText(result.afterText, "tenant.yaml");
  for (const name of ["dbhub-staging-x", "dbhub-prod-x"]) {
    const server = tenant.servers.find((each) => each.name === name);
    assert.equal(catalog.match(server), "postgres", name);
    assert.deepEqual(server.transport.env, { POSTGRES_CONNECTION: `CONN_${name.toUpperCase().replace(/-/g, "_")}_CONNECTION` });
    assert.ok(tenant.voices[0].servers.includes(name), "the voices that mounted it still do");
  }
  const staging = tenant.servers.find((each) => each.name === "dbhub-staging-x");
  assert.deepEqual(staging.transport.args, ["/app/mcp/postgres-launch.mjs", "--read-only"]);
  assert.deepEqual(staging.readTools, ["search_objects", "execute_sql"]);
  const prod = tenant.servers.find((each) => each.name === "dbhub-prod-x");
  assert.deepEqual(prod.transport.args, ["/app/mcp/postgres-launch.mjs"], "a server that was not read only is not now");
  assert.deepEqual(prod.readTools, ["search_objects"]);
  assert.equal(prod.title.en ?? prod.title, "Production database", "a title the server had is kept");
  assert.match(String(staging.title.en ?? staging.title), /^PostgreSQL staging x$/);
  assert.deepEqual(tenant.voices[0].deny["dbhub-staging-x"], ["execute_sql"], "what a voice denies of it stays");

  // The credentials: one set each, holding the whole connection, and no secret anywhere in the tenant text.
  assert.deepEqual(result.credentials.map((c) => [c.ref, c.action]), [["CONN_DBHUB_STAGING_X_CONNECTION", "set"], ["CONN_DBHUB_PROD_X_CONNECTION", "set"]]);
  assert.deepEqual(decodeConnection(result.credentials[0].value).connection, { host: "db.example.com", port: 6432, database: "appdb", user: "reader", password: 'p@ss"w$rd #1', sslmode: "require" });
  assert.deepEqual(decodeConnection(result.credentials[1].value).connection, { host: "10.0.0.5", port: 5432, database: "appdb", user: "writer", password: "s3cret", sslmode: "disable", ssh: { host: "bastion.example.com", port: 2222, user: "tunnel", key: KEY } });
  for (const secret of ["s3cret", "p%40ss", "db.example.com", "bastion.example.com", "BEGIN OPENSSH", result.credentials[0].value]) assert.ok(!result.afterText.includes(secret), `${secret} is not in the tenant file`);

  // The old credentials leave the tenant's map (their files stay), the new ones are in it.
  const raw = parseYaml(result.afterText);
  assert.deepEqual(result.retiredRefs.sort(), ["DBHUB_PROD_X_DSN", "DBHUB_STAGING_X_DSN", "SSH_PROD_KEY"]);
  for (const ref of result.retiredRefs) assert.equal(raw.credentials[ref], undefined);
  assert.equal(raw.credentials.CONN_DBHUB_STAGING_X_CONNECTION, "conn_dbhub_staging_x_connection.secret");
});

test("running it again on its own result converts nothing", () => {
  const first = migratePostgresServers({ text: tenantText([STAGING, PROD]), readValue });
  const again = migratePostgresServers({ text: first.afterText, readValue });
  assert.equal(again.afterText, first.afterText);
  assert.deepEqual(again.converted, []);
  assert.deepEqual(again.skipped, []);
});

test("a server it cannot carry over exactly is left as it was and named, with the others converted", () => {
  const odd = old("dbhub-odd", { dsnRef: "ODD_DSN" });
  const missing = old("dbhub-gone", { dsnRef: "NO_SUCH_DSN" });
  const free = { name: "notes", transport: { kind: "stdio", command: "node", args: ["/app/mcp/notes.mjs"] }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: "notes" };
  const text = tenantText([STAGING, odd, missing, free]);
  const result = migratePostgresServers({ text, readValue });
  assert.deepEqual(result.converted.map((each) => each.name), ["dbhub-staging-x"]);
  assert.deepEqual(result.skipped.map((each) => each.name), ["dbhub-odd", "dbhub-gone"]);
  assert.match(result.skipped[0].reason, /sslrootcert/);
  assert.match(result.skipped[1].reason, /no value to read/);
  const tenant = parseTenantText(result.afterText, "tenant.yaml");
  assert.equal(tenant.servers.find((each) => each.name === "dbhub-odd").transport.command, "sh");
  assert.equal(tenant.servers.find((each) => each.name === "notes").transport.command, "node");
  // The credential a server that stayed still uses is kept.
  assert.equal(parseYaml(result.afterText).credentials.ODD_DSN, "odd_dsn.secret");
});

test("a credential another server still uses is not retired", () => {
  const twin = old("dbhub-twin", { dsnRef: "DBHUB_STAGING_X_DSN", readonly: true });
  const odd = old("dbhub-odd", { dsnRef: "DBHUB_STAGING_X_DSN", ssh: true, keyRef: "MISSING_KEY" });
  const result = migratePostgresServers({ text: tenantText([STAGING, twin, odd]), readValue });
  assert.deepEqual(result.converted.map((each) => each.name), ["dbhub-staging-x", "dbhub-twin"]);
  assert.deepEqual(result.skipped.map((each) => each.name), ["dbhub-odd"]);
  assert.deepEqual(result.retiredRefs, [], "the skipped server still reads the DSN");
});

test("a tenant with no hand-written database servers is returned as it is", () => {
  const text = readFileSync(FIXTURE, "utf8");
  const result = migratePostgresServers({ text, readValue });
  assert.equal(result.afterText, text);
  assert.deepEqual(result.converted, []);
});

/** The form an installation wrote in practice: the key decoded to a file, the TOML written by one `printf` whose format string holds the ssh settings as literals and the line breaks as `\n`. */
const printfScript = (name, { readonly = false } = {}) =>
  [
    "umask 077",
    `printf '%s' "$SSH_KEY_B64" | base64 -d > /tmp/${name}.key`,
    `printf '[[sources]]\\nid = "default"\\ndsn = "%s"\\nssh_host = "192.0.2.10"\\nssh_port = 22\\nssh_user = "ubuntu"\\nssh_key = "/tmp/${name}.key"\\n\\n[[tools]]\\nname = "execute_sql"\\nsource = "default"\\nmax_rows = 200\\n${readonly ? "readonly = true\\n" : ""}\\n[[tools]]\\nname = "search_objects"\\nsource = "default"\\n' "$DSN" > /tmp/${name}.toml`,
    `exec node /app/mcp/node_modules/@bytebase/dbhub/dist/index.js --transport stdio --config=/tmp/${name}.toml`,
    "",
  ].join("\n");

test("the printf form with literal ssh settings and a base64 key credential keeps its tunnel, and credential entries that are { path } objects are read and retired", () => {
  const server = { name: "dbhub-staging-demo", transport: { kind: "stdio", command: "sh", args: ["-c", printfScript("dbhub-staging-demo")], env: { DSN: "DBHUB_STAGING_DEMO_DSN", SSH_KEY_B64: "DEMO_STAGING_SSH_KEY_B64" } }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: "demo" };
  const doc = parseDocument(readFileSync(FIXTURE, "utf8"));
  doc.addIn(["servers"], doc.createNode(server));
  doc.addIn(["voices", 0, "servers"], server.name);
  doc.setIn(["credentials", "DBHUB_STAGING_DEMO_DSN"], doc.createNode({ path: "demo/dbhub-staging-demo.dsn" }));
  doc.setIn(["credentials", "DEMO_STAGING_SSH_KEY_B64"], doc.createNode({ path: "demo/demo-staging.key.b64" }));
  const values = { DBHUB_STAGING_DEMO_DSN: "postgres://reader:s3cret@10.0.0.9:5432/appdb?sslmode=require", DEMO_STAGING_SSH_KEY_B64: Buffer.from(KEY).toString("base64") };
  const result = migratePostgresServers({ text: doc.toString(), readValue: (ref) => values[ref] ?? null });
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.converted.map(({ name, ssh, readOnly }) => ({ name, ssh, readOnly })), [{ name: "dbhub-staging-demo", ssh: true, readOnly: false }]);
  assert.deepEqual(decodeConnection(result.credentials[0].value).connection, { host: "10.0.0.9", port: 5432, database: "appdb", user: "reader", password: "s3cret", sslmode: "require", ssh: { host: "192.0.2.10", port: 22, user: "ubuntu", key: KEY } });
  assert.deepEqual(result.retiredRefs.sort(), ["DBHUB_STAGING_DEMO_DSN", "DEMO_STAGING_SSH_KEY_B64"]);
  const raw = parseYaml(result.afterText);
  assert.equal(raw.credentials.DBHUB_STAGING_DEMO_DSN, undefined);
  assert.equal(raw.credentials.DEMO_STAGING_SSH_KEY_B64, undefined);
  assert.ok(!result.afterText.includes("192.0.2.10") && !result.afterText.includes("s3cret"));
  // `readonly = true` in the same format string is read too.
  const readOnly = parseDocument(doc.toString());
  readOnly.setIn(["servers", readOnly.get("servers").items.length - 1, "transport", "args", 1], printfScript("dbhub-staging-demo", { readonly: true }));
  const ro = migratePostgresServers({ text: readOnly.toString(), readValue: (ref) => values[ref] ?? null });
  assert.equal(ro.converted[0].readOnly, true);
});
