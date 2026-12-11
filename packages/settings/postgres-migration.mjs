// LOR-834: the move from the database servers an installation wrote by hand to the catalog's PostgreSQL connector (docs/servers/database.md, "Moving a hand-written server").
//
// The old shape is a stdio server `sh -c <script>` that writes a TOML for `@bytebase/dbhub` from the environment (`[[sources]] dsn = "$DSN"`, optionally `ssh_host`, `ssh_port`, `ssh_user` and `ssh_key`
// written to a temporary file from a base64 variable), with the DSN and the key as credentials of the tenant. The new shape is one connector of the catalog (`connector-catalog/database.mjs`): the
// image's launcher on ONE credential that holds the whole connection. `migratePostgresServers` turns the first into the second without anybody typing anything: it reads the old credentials' values, splits the
// DSN into the fields of the form, and rewrites the server in place, under the same name, so every voice that mounts it, narrows it or denies a tool of it keeps working.
//
// Pure but for the reading of values (`readValue`, which the caller gives): it never writes a credential or a file. It answers the tenant text to write, the credentials to set and, for every server it did
// not touch, why. A server it cannot carry over exactly (a DSN with a certificate file, a script it does not understand) is left as it is and named.
import { isMap, isSeq, parseDocument } from "yaml";
import { parseTenantText } from "@assistant/core/tenant.mjs";
import { encodeConnection } from "../../deploy/overlay/mcp/postgres-connection.mjs";
import { NEW_REF } from "./changes.mjs";
import { catalog as shipped } from "./connector-catalog/index.mjs";
import { isDatabaseServer } from "./connector-catalog/database.mjs";

const DBHUB = /@bytebase\/dbhub/;
const VARIABLE = "([A-Za-z_][A-Za-z0-9_]*)";
const TEXT = '"([^"\\n]*)"';

/** `name = "$VAR"`, `name = "${VAR}"`, `name = "literal"` or `name = 123` in the script (a heredoc, or the format string of a `printf`), as `{ literal }` or `{ variable }`; null when the script does not set it. */
function setting(script, name) {
  // A setting starts a line, follows a space or a quote of a `printf` format, or follows the two characters `\n` that format writes a line break with.
  const quoted = new RegExp(`(?:^|[\\s,;']|\\\\n)${name}\\s*=\\s*${TEXT}`, "m").exec(script);
  if (quoted) {
    const variable = new RegExp(`^\\$\\{?${VARIABLE}\\}?$`).exec(quoted[1]);
    return variable ? { variable: variable[1] } : { literal: quoted[1] };
  }
  const bare = new RegExp(`(?:^|[\\s,;']|\\\\n)${name}\\s*=\\s*([0-9]+)`, "m").exec(script);
  return bare ? { literal: bare[1] } : null;
}

/** The variable the script passes to `printf` for a `dsn = "%s"` line, when that is how it writes the file. */
function printfVariable(script, name) {
  const found = new RegExp(`${name}\\s*=\\s*"%s"[^\\n]*?"\\$\\{?${VARIABLE}\\}?"`).exec(script);
  return found ? found[1] : null;
}

const decodeKey = (value) => {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) return value;
  const text = Buffer.from(value.trim(), "base64").toString("utf8");
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) ? text : null;
};

/**
 * The connection fields a DSN says, or the reason they cannot be carried over.
 * @returns {{ fields: { host: string, port: number, database: string, user: string, password: string, sslmode: string } } | { problem: string }}
 */
export function splitDsn(dsn) {
  let url;
  try {
    url = new URL(dsn);
  } catch {
    return { problem: "its DSN is not a URL" };
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return { problem: `its DSN is for ${url.protocol.replace(/:$/, "")}, not PostgreSQL` };
  const extra = [...url.searchParams.keys()].filter((key) => key !== "sslmode");
  if (extra.length > 0) return { problem: `its DSN carries ${extra.join(", ")}, which the connector form has no field for` };
  const sslmode = url.searchParams.get("sslmode") ?? "disable";
  const decode = (text) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };
  const fields = { host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port === "" ? 5432 : Number(url.port), database: decode(url.pathname.replace(/^\//, "")), user: decode(url.username), password: decode(url.password), sslmode };
  return { fields };
}

/** Whether `ref` is still named anywhere in the tenant but in its credentials map. */
function stillUsed(doc, ref) {
  const { credentials: _own, ...rest } = doc.toJS();
  return JSON.stringify(rest).includes(JSON.stringify(ref));
}

/**
 * What the old server's script and environment say about its connection, or the reason it is not one this can read.
 * @returns {{ fields: object, ssh?: object, readOnly: boolean, oldRefs: string[] } | { problem: string }}
 */
function readOldServer(server, readValue) {
  const transport = server.transport;
  const script = Array.isArray(transport.args) ? transport.args.join("\n") : "";
  if (!DBHUB.test(script) && !/dbhub/.test(script)) return { problem: "it is not a dbhub server" };
  const env = transport.env ?? {};
  const dsnVariable = setting(script, "dsn")?.variable ?? printfVariable(script, "dsn") ?? (Object.hasOwn(env, "DSN") ? "DSN" : null);
  if (dsnVariable === null) return { problem: "its script does not read its DSN from an environment variable" };
  const dsnRef = env[dsnVariable];
  if (typeof dsnRef !== "string") return { problem: `its script reads ${dsnVariable}, which its env does not name a credential for` };
  const dsn = readValue(dsnRef);
  if (typeof dsn !== "string" || dsn.trim() === "") return { problem: `the credential ${dsnRef} has no value to read` };
  const split = splitDsn(dsn.trim());
  if (split.problem) return { problem: split.problem };
  const oldRefs = [dsnRef];
  const valueOf = (found, label) => {
    if (found === null) return { none: true };
    if (found.literal !== undefined) return { value: found.literal };
    const ref = env[found.variable];
    if (typeof ref !== "string") return { problem: `its script reads ${found.variable} for ${label}, which its env does not name a credential for` };
    const value = readValue(ref);
    if (typeof value !== "string" || value === "") return { problem: `the credential ${ref} has no value to read` };
    oldRefs.push(ref);
    return { value: value.trim() };
  };
  let ssh;
  const host = valueOf(setting(script, "ssh_host"), "the SSH host");
  if (host.problem) return host;
  if (!host.none) {
    const port = valueOf(setting(script, "ssh_port"), "the SSH port");
    const user = valueOf(setting(script, "ssh_user"), "the SSH user");
    if (port.problem) return port;
    if (user.problem) return user;
    if (user.none) return { problem: "its script opens an SSH tunnel with no ssh_user" };
    // The key: the script writes it to a file from a variable (a base64 one, or the PEM itself).
    const keyVariable = Object.keys(env).find((name) => /SSH.*KEY|KEY.*SSH/i.test(name));
    if (keyVariable === undefined) return { problem: "its script opens an SSH tunnel, and its env has no variable for the key" };
    const keyValue = readValue(env[keyVariable]);
    if (typeof keyValue !== "string" || keyValue === "") return { problem: `the credential ${env[keyVariable]} has no value to read` };
    const key = decodeKey(keyValue);
    if (key === null) return { problem: `the credential ${env[keyVariable]} is neither a PEM private key nor the base64 of one` };
    oldRefs.push(env[keyVariable]);
    ssh = { host: host.value, port: port.none ? 22 : Number(port.value), user: user.value, key };
  }
  const readOnly = /readonly\s*=\s*true/.test(script);
  return { fields: split.fields, ...(ssh ? { ssh } : {}), readOnly, oldRefs };
}

/** The words of a server's name as a label: `dbhub-staging-acme` is "staging acme". */
const labelOf = (name) => name.replace(/^dbhub-?/, "").replace(/-+/g, " ").trim();

/** `CONN_<NAME>_CONNECTION`, within the length a credential name has, and not one the tenant already has. */
function newRef(name, taken) {
  const body = name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  for (let n = 1; ; n += 1) {
    const tail = n === 1 ? "_CONNECTION" : `_CONNECTION_${n}`;
    const candidate = `CONN_${body.slice(0, 50 - tail.length)}${tail}`;
    if (!taken.has(candidate) && NEW_REF.test(candidate)) return candidate;
  }
}

/**
 * Converts every hand-written dbhub server of the tenant file into the catalog's PostgreSQL connector.
 * @param {{ text: string, readValue: (ref: string) => string|null, catalog?: typeof shipped }} input `readValue` is the value of a credential of the tenant (the vault's reader), or null.
 * @returns {{ afterText: string, converted: Array<{ name: string, ref: string, readOnly: boolean, ssh: boolean, oldRefs: string[] }>, skipped: Array<{ name: string, reason: string }>, credentials: Array<{ ref: string, action: "set", value: string }>, retiredRefs: string[] }}
 *   `retiredRefs` are the old credentials no server uses any more: their entries leave the tenant file and their files stay where they are.
 */
export function migratePostgresServers({ text, readValue, catalog = shipped }) {
  const entry = catalog.get("postgres");
  if (!entry) throw new Error("the catalog has no postgres entry");
  const doc = parseDocument(text, { keepSourceTokens: true });
  if (doc.errors.length > 0) throw new Error(`the tenant file is not valid YAML (${doc.errors[0].message})`);
  const servers = doc.get("servers", true);
  const credentialsMap = doc.get("credentials", true);
  const converted = [];
  const skipped = [];
  const credentials = [];
  const taken = new Set(isMap(credentialsMap) ? credentialsMap.items.map((pair) => String(pair.key.value ?? pair.key)) : []);
  const retired = new Set();
  if (!isSeq(servers)) return { afterText: text, converted, skipped, credentials, retiredRefs: [] };

  servers.items.forEach((node, index) => {
    if (!isMap(node)) return;
    const server = node.toJSON();
    const transport = server.transport;
    if (transport?.kind !== "stdio" || isDatabaseServer(server)) return;
    if (!/dbhub/.test(JSON.stringify(transport.args ?? []))) return;
    const old = readOldServer(server, readValue);
    if (old.problem) {
      skipped.push({ name: String(server.name), reason: old.problem });
      return;
    }
    const connection = { ...old.fields, ...(old.ssh ? { ssh: old.ssh } : {}) };
    let value;
    try {
      value = encodeConnection(connection);
    } catch (err) {
      skipped.push({ name: String(server.name), reason: `its connection is refused: ${err.message}` });
      return;
    }
    const ref = newRef(String(server.name), taken);
    taken.add(ref);
    const made = catalog.serverFor(entry, { name: String(server.name), refs: { connection: ref }, label: labelOf(String(server.name)), readOnly: old.readOnly });
    // The title the server had is the person's; one it did not have is made from its name.
    if (server.title !== undefined) made.title = server.title;
    servers.items[index] = doc.createNode(made);
    for (const oldRef of old.oldRefs) retired.add(oldRef);
    credentials.push({ ref, action: "set", value });
    converted.push({ name: String(server.name), ref, readOnly: old.readOnly, ssh: old.ssh !== undefined, oldRefs: old.oldRefs });
  });

  if (converted.length === 0) return { afterText: text, converted, skipped, credentials, retiredRefs: [] };

  // The credentials entries of the new connections, and the old ones nobody else uses any more.
  const target = isMap(credentialsMap) ? credentialsMap : doc.createNode({});
  for (const { ref } of credentials) target.set(ref, `${ref.toLowerCase()}.secret`);
  const retiredRefs = [...retired].filter((oldRef) => !stillUsed(doc, oldRef));
  for (const oldRef of retiredRefs) target.delete(oldRef);
  if (!isMap(credentialsMap)) doc.set("credentials", target);

  const afterText = doc.toString();
  // What is written must be a tenant, and every connector made must be exactly the catalog's.
  const parsed = parseTenantText(afterText, "tenant.yaml");
  for (const { name } of converted) {
    const made = parsed.servers.find((server) => server.name === name);
    if (catalog.match(made) !== "postgres") throw new Error(`the converted server ${name} is not the catalog's PostgreSQL connector`);
  }
  return { afterText, converted, skipped, credentials, retiredRefs };
}
