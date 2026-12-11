// LOR-834: the connection a PostgreSQL connector holds and the launcher that turns it into what `@bytebase/dbhub` reads. The database server itself is stood in for by a script that reports what it was given.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS, MAX_ROWS, decodeConnection, encodeConnection, parseConnection, renderConfig } from "./mcp/postgres-connection.mjs";
import { launch, prepare } from "./mcp/postgres-launch.mjs";

const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZQ==\n-----END OPENSSH PRIVATE KEY-----";
const PASSWORD = 'p@ss"w$rd #1\\end';
const CONNECTION = { host: "db.example.com", port: 5432, database: "app", user: "reader", password: PASSWORD, sslmode: "require" };
const TUNNELLED = { ...CONNECTION, ssh: { host: "bastion.example.com", port: 2222, user: "tunnel", key: KEY } };

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "postgres-launch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("a connection is checked and tidied: the ports and the SSL mode have their defaults, an unknown field is dropped, and the key's line breaks are kept", () => {
  const { connection } = parseConnection({ host: " db.example.com ", database: "app", user: "reader", password: "x", extra: "dropped", ssh: { host: "b.example.com", user: "t", key: `${KEY.replace(/\n/g, "\r\n")}\r\n` } });
  assert.deepEqual(connection, { host: "db.example.com", port: DEFAULTS.port, database: "app", user: "reader", password: "x", sslmode: DEFAULTS.sslmode, ssh: { host: "b.example.com", port: DEFAULTS.sshPort, user: "t", key: `${KEY}\n` } });
  assert.equal(parseConnection({ ...CONNECTION, port: "6543" }).connection.port, 6543, "digits are a port");
});

test("what is wrong with a connection is said in words that never hold a value", () => {
  const problem = (patch) => parseConnection({ ...CONNECTION, ...patch }).problem;
  assert.match(problem({ host: "" }), /host is empty/);
  assert.match(problem({ host: "db.example.com/x" }), /host is a name or an address/);
  assert.match(problem({ port: 0 }), /port/);
  assert.match(problem({ port: "x" }), /port/);
  assert.match(problem({ database: undefined }), /database is empty/);
  assert.match(problem({ user: "a\nb" }), /user has a line break/);
  assert.match(problem({ password: "" }), /password is empty/);
  assert.match(problem({ sslmode: "prefer" }), /SSL mode is one of/);
  assert.match(problem({ ssh: { host: "b.example.com", user: "t", key: "not a key" } }), /not a PEM private key/);
  assert.match(problem({ ssh: { host: "b.example.com", user: "t" } }), /key is empty/);
  assert.match(problem({ ssh: "yes" }), /not an object/);
  assert.match(parseConnection(null).problem, /not an object/);
  // dbhub would read ${NAME} in a value as a variable of its own: it is refused where it is typed, not passed on changed.
  const refused = problem({ password: "a${HOME}b" });
  assert.match(refused, /the password has the text \$\{/);
  assert.ok(!refused.includes("HOME"), "the value is not in the sentence");
});

test("a connection survives its credential value: base64 of JSON, a password with a quote, a dollar, a hash and a backslash intact", () => {
  for (const connection of [CONNECTION, TUNNELLED]) {
    const value = encodeConnection(connection);
    assert.match(value, /^[A-Za-z0-9+/]+={0,2}$/, "nothing in it an environment file would read");
    const decoded = decodeConnection(value);
    assert.equal(decoded.connection.password, PASSWORD);
    assert.deepEqual(decoded.connection, { ...connection, ...(connection.ssh ? { ssh: { ...connection.ssh, key: `${KEY}\n` } } : {}) });
  }
  assert.throws(() => encodeConnection({ ...CONNECTION, host: "" }), /host is empty/);
  assert.match(decodeConnection("not base64!").problem, /not base64/);
  assert.match(decodeConnection(Buffer.from("[]").toString("base64")).problem, /not an object/);
  assert.match(decodeConnection(Buffer.from("{").toString("base64")).problem, /not a JSON document/);
});

test("the configuration dbhub reads: one source named default, both tools declared with the row cap, readonly only when asked, and the tunnel's key as a file", () => {
  const toml = renderConfig(parseConnection(CONNECTION).connection, { readOnly: true });
  assert.match(toml, /^\[\[sources\]\]\nid = "default"\ntype = "postgres"\nhost = "db\.example\.com"\nport = 5432\ndatabase = "app"\nuser = "reader"\n/);
  assert.ok(toml.includes(`password = ${JSON.stringify(PASSWORD)}`), "the password is a TOML basic string, escaped");
  assert.match(toml, /sslmode = "require"/);
  assert.match(toml, new RegExp(`\\[\\[tools\\]\\]\\nname = "execute_sql"\\nsource = "default"\\nmax_rows = ${MAX_ROWS}\\nreadonly = true\\n`));
  assert.match(toml, /\[\[tools\]\]\nname = "search_objects"\nsource = "default"\n/);
  assert.doesNotMatch(toml, /ssh_/);
  assert.doesNotMatch(renderConfig(parseConnection(CONNECTION).connection, { readOnly: false }), /readonly/);

  const tunnelled = renderConfig(parseConnection(TUNNELLED).connection, { readOnly: false, keyFile: "/tmp/postgres-x/ssh_key" });
  assert.match(tunnelled, /ssh_host = "bastion\.example\.com"\nssh_port = 2222\nssh_user = "tunnel"\nssh_key = "\/tmp\/postgres-x\/ssh_key"\n/);
  assert.ok(!tunnelled.includes("BEGIN"), "the key is in its own file, not in the configuration");
  assert.throws(() => renderConfig(parseConnection(TUNNELLED).connection, { readOnly: false }), /needs the file/);
});

test("the launcher writes the configuration and the key where only it can read them, and hands dbhub nothing but a path", (t) => {
  const base = scratch(t);
  const env = { POSTGRES_CONNECTION: encodeConnection(TUNNELLED) };
  const prepared = prepare({ env, argv: ["--read-only"], base });
  assert.equal(prepared.problem, undefined);
  assert.equal(prepared.dir.startsWith(base), true);
  assert.equal(statSync(prepared.dir).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(prepared.dir).sort(), ["dbhub.toml", "ssh_key"]);
  for (const file of ["dbhub.toml", "ssh_key"]) assert.equal(statSync(join(prepared.dir, file)).mode & 0o777, 0o600, file);
  assert.deepEqual(prepared.args, ["--transport", "stdio", `--config=${join(prepared.dir, "dbhub.toml")}`]);
  assert.equal(JSON.stringify(prepared.args).includes("db.example.com"), false, "no part of the connection is an argument");
  assert.match(readFileSync(join(prepared.dir, "dbhub.toml"), "utf8"), /readonly = true/);
  assert.equal(readFileSync(join(prepared.dir, "ssh_key"), "utf8"), `${KEY}\n`);
});

test("a connection that is missing, broken or asked for with an argument it does not know stops the launcher with a sentence that holds no value", (t) => {
  const base = scratch(t);
  assert.match(prepare({ env: {}, argv: [], base }).problem, /POSTGRES_CONNECTION is not set/);
  assert.match(prepare({ env: { POSTGRES_CONNECTION: "###" }, argv: [], base }).problem, /not a connection: the connection is not base64/);
  const secret = encodeConnection({ ...CONNECTION, sslmode: "disable" });
  const bad = Buffer.from(JSON.stringify({ ...CONNECTION, password: "a${HOME}b", port: 0 })).toString("base64");
  const refused = prepare({ env: { POSTGRES_CONNECTION: bad }, argv: [], base }).problem;
  assert.match(refused, /port/);
  assert.ok(!refused.includes("HOME") && !refused.includes(secret));
  assert.match(prepare({ env: { POSTGRES_CONNECTION: secret }, argv: ["--debug"], base }).problem, /unknown argument "--debug"/);
  assert.deepEqual(readdirSync(base), [], "nothing was written for a connection that was refused");
});

test("the launcher runs the server on the written files, keeps the connection out of its environment, and removes the directory when it ends", async (t) => {
  const base = scratch(t);
  const report = join(base, "report.json");
  const fake = join(base, "fake-dbhub.mjs");
  writeFileSync(
    fake,
    `import { readFileSync, writeFileSync, statSync } from "node:fs";
const config = process.argv.find((a) => a.startsWith("--config=")).slice(9);
writeFileSync(${JSON.stringify(report)}, JSON.stringify({ argv: process.argv.slice(2), config, toml: readFileSync(config, "utf8"), mode: statSync(config).mode & 0o777, held: Object.keys(process.env).filter((k) => k === "POSTGRES_CONNECTION"), path: process.env.PATH }));
process.exit(7);
`,
  );
  const stderr = { text: "", write(text) { this.text += text; } };
  const code = await launch({ env: { PATH: process.env.PATH, POSTGRES_CONNECTION: encodeConnection(CONNECTION), KEEP: "yes" }, argv: ["--read-only"], dbhub: fake, base, stderr });
  assert.equal(code, 7, "the launcher ends with the server's code");
  const seen = JSON.parse(readFileSync(report, "utf8"));
  assert.deepEqual(seen.argv.slice(0, 2), ["--transport", "stdio"]);
  assert.match(seen.toml, /readonly = true/);
  assert.ok(seen.toml.includes(JSON.stringify(PASSWORD)));
  assert.equal(seen.mode, 0o600);
  assert.deepEqual(seen.held, [], "the server's environment has no connection");
  assert.equal(seen.path, process.env.PATH, "the rest of the environment is kept");
  assert.equal(existsSync(seen.config), false, "the configuration is gone once the server ended");
  assert.deepEqual(readdirSync(base).filter((name) => name.startsWith("postgres-")), []);
  assert.equal(stderr.text, "");
});

test("a launcher that cannot start says so once, ends with 2 and leaves nothing behind", async (t) => {
  const base = scratch(t);
  const stderr = { text: "", write(text) { this.text += text; } };
  assert.equal(await launch({ env: {}, argv: [], dbhub: "/nonexistent", base, stderr }), 2);
  assert.match(stderr.text, /^postgres-launch: POSTGRES_CONNECTION is not set/);
  const spawned = await launch({ env: { POSTGRES_CONNECTION: encodeConnection(CONNECTION) }, argv: [], dbhub: join(base, "missing.mjs"), base, stderr });
  assert.notEqual(spawned, 0);
  assert.deepEqual(readdirSync(base).filter((name) => name.startsWith("postgres-")), []);
});
