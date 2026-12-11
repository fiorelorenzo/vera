// LOR-834: what a PostgreSQL connector (the catalog's `postgres` entry) hands to the database server of the head's image, shared by the launcher that runs in the image
// (`postgres-launch.mjs`, copied beside this file to `/app/mcp`) and by the code of the product that makes, reads and migrates one (the Settings service, the CLI). Pure: no I/O, and no import
// outside this file, because the image carries it alone.
//
// A connector's connection is ONE credential: a JSON document, base64 encoded, that the stdio entry of the tenant file names under `env` like any other credential. Base64 is what keeps a
// password with a `$`, a quote or a `#`, or a private key with its line breaks, intact through `secrets.env` and the compose file that reads it. The document is
//
//   { host, port, database, user, password, sslmode, ssh?: { host, port, user, key } }
//
// `@bytebase/dbhub` 1.4.0 takes a row cap and a read-only switch only from a `[[tools]]` entry of a TOML file, and that file carries the password, so the launcher writes it at the start into a
// directory that only the process can read, runs dbhub on it, and removes it when dbhub ends. Nothing secret is ever an argument of a command or a line of the tenant file.

/** The environment variable the launcher reads the connection from. */
export const CONNECTION_ENV = "POSTGRES_CONNECTION";
/** Where the head's image keeps the launcher and the database server it runs (`deploy/overlay/Dockerfile`, `docs/servers/database.md`). */
export const LAUNCHER = "/app/mcp/postgres-launch.mjs";
export const DBHUB = "/app/mcp/node_modules/@bytebase/dbhub/dist/index.js";
/** The argument that turns the read-only switch of `execute_sql` on. */
export const READ_ONLY_FLAG = "--read-only";
/** The rows one `execute_sql` answer is capped at. */
export const MAX_ROWS = 200;
export const SSL_MODES = Object.freeze(["disable", "require", "verify-ca", "verify-full"]);
export const DEFAULTS = Object.freeze({ port: 5432, sshPort: 22, sslmode: "require" });

const MAX_TEXT = 255;
const MAX_KEY = 12 * 1024;
const HOST = /^[A-Za-z0-9._:-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** A whole number from a number or the digits of one, or null. */
function wholeNumber(value) {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  if (typeof value === "string" && /^[0-9]{1,5}$/.test(value.trim())) return Number(value.trim());
  return null;
}

/**
 * One line of text a field may hold, or the problem. dbhub reads `${NAME}` inside a TOML string as an environment variable of its own process, so a value that holds that text could
 * not be passed through unchanged; it is refused here, with the field named and never the value.
 */
function line(label, value, { max = MAX_TEXT } = {}) {
  if (typeof value !== "string" || value.trim() === "") return { problem: `${label} is empty` };
  if (value.length > max) return { problem: `${label} is too long` };
  if (CONTROL.test(value) || !value.isWellFormed()) return { problem: `${label} has a line break or an unreadable character` };
  if (value.includes("${")) return { problem: `${label} has the text \${, which the database server would read as a variable of its own` };
  return { value };
}

/**
 * The connection a person described, checked and tidied, or the first problem in words (never a value).
 * `port` and `ssh.port` are numbers or their digits; `sslmode` and the ports have their defaults. Nothing but the known fields is kept.
 * @param {unknown} input
 * @returns {{ connection: { host: string, port: number, database: string, user: string, password: string, sslmode: string, ssh?: { host: string, port: number, user: string, key: string } } } | { problem: string }}
 */
export function parseConnection(input) {
  if (!isObject(input)) return { problem: "the connection is not an object" };
  const out = {};
  for (const [field, label] of [["host", "the host"], ["database", "the database"], ["user", "the user"]]) {
    const found = line(label, input[field]);
    if (found.problem) return found;
    out[field] = found.value.trim();
  }
  if (!HOST.test(out.host)) return { problem: "the host is a name or an address, with no spaces, slashes or other signs" };
  const port = input.port === undefined || input.port === "" ? DEFAULTS.port : wholeNumber(input.port);
  if (port === null || port < 1 || port > 65535) return { problem: "the port is a number from 1 to 65535" };
  // A password may hold spaces at its edges; it is the one value that is not trimmed.
  const password = line("the password", input.password);
  if (password.problem) return password;
  const sslmode = input.sslmode === undefined || input.sslmode === "" ? DEFAULTS.sslmode : input.sslmode;
  if (!SSL_MODES.includes(sslmode)) return { problem: `the SSL mode is one of ${SSL_MODES.join(", ")}` };
  const connection = { host: out.host, port, database: out.database, user: out.user, password: password.value, sslmode };
  if (input.ssh !== undefined && input.ssh !== null) {
    const ssh = input.ssh;
    if (!isObject(ssh)) return { problem: "the SSH tunnel is not an object" };
    const sshHost = line("the SSH host", ssh.host);
    if (sshHost.problem) return sshHost;
    if (!HOST.test(sshHost.value.trim())) return { problem: "the SSH host is a name or an address, with no spaces, slashes or other signs" };
    const sshUser = line("the SSH user", ssh.user);
    if (sshUser.problem) return sshUser;
    const sshPort = ssh.port === undefined || ssh.port === "" ? DEFAULTS.sshPort : wholeNumber(ssh.port);
    if (sshPort === null || sshPort < 1 || sshPort > 65535) return { problem: "the SSH port is a number from 1 to 65535" };
    if (typeof ssh.key !== "string" || ssh.key.trim() === "") return { problem: "the SSH private key is empty" };
    if (ssh.key.length > MAX_KEY || !ssh.key.isWellFormed()) return { problem: "the SSH private key is too long or unreadable" };
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(ssh.key)) return { problem: "the SSH private key has an unreadable character" };
    if (!PEM.test(ssh.key)) return { problem: "the SSH private key is not a PEM private key (it starts with -----BEGIN ... PRIVATE KEY-----)" };
    connection.ssh = { host: sshHost.value.trim(), port: sshPort, user: sshUser.value.trim(), key: `${ssh.key.replace(/\r\n/g, "\n").trim()}\n` };
  }
  return { connection };
}

/** The credential value for a connection: its JSON, base64 encoded. Throws on a connection `parseConnection` refuses, naming the problem. */
export function encodeConnection(input) {
  const parsed = parseConnection(input);
  if (parsed.problem) throw new Error(parsed.problem);
  return Buffer.from(JSON.stringify(parsed.connection), "utf8").toString("base64");
}

/** A credential value back into a checked connection, or `{ problem }` (never the text). */
export function decodeConnection(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(text.trim())) return { problem: "the connection is not base64 text" };
  let value;
  try {
    value = JSON.parse(Buffer.from(text.trim(), "base64").toString("utf8"));
  } catch {
    return { problem: "the connection is not a JSON document" };
  }
  return parseConnection(value);
}

const quote = (text) => JSON.stringify(text);

/**
 * The TOML dbhub reads: one source, `default` (the one name that keeps the tools `execute_sql` and `search_objects`), and the two tools declared, because declaring only `execute_sql`
 * drops the other. `keyFile` is where the SSH key was written.
 * @param {ReturnType<typeof parseConnection>["connection"]} connection
 * @param {{ readOnly: boolean, keyFile?: string }} options
 */
export function renderConfig(connection, { readOnly, keyFile }) {
  const lines = [
    "[[sources]]",
    'id = "default"',
    'type = "postgres"',
    `host = ${quote(connection.host)}`,
    `port = ${connection.port}`,
    `database = ${quote(connection.database)}`,
    `user = ${quote(connection.user)}`,
    `password = ${quote(connection.password)}`,
    `sslmode = ${quote(connection.sslmode)}`,
  ];
  if (connection.ssh) {
    if (typeof keyFile !== "string" || keyFile === "") throw new Error("an SSH tunnel needs the file its key was written to");
    lines.push(`ssh_host = ${quote(connection.ssh.host)}`, `ssh_port = ${connection.ssh.port}`, `ssh_user = ${quote(connection.ssh.user)}`, `ssh_key = ${quote(keyFile)}`);
  }
  lines.push("", "[[tools]]", 'name = "execute_sql"', 'source = "default"', `max_rows = ${MAX_ROWS}`, ...(readOnly ? ["readonly = true"] : []), "", "[[tools]]", 'name = "search_objects"', 'source = "default"', "");
  return lines.join("\n");
}
