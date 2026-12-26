// The catalog of the connectors this product supports, and the one judgement it makes: whether a server of the configuration is
// exactly what an entry produces (`match`), which is what separates "a connector from the list" from "another service, by address".
//
//   entries.mjs     the entries (`ENTRIES`, frozen): address, how it signs in, which of its tools only read, the wording, the sources
//   marks.mjs       the official marks the product ships (`MARKS`) and how a connector is recognised as one (catalog entry, host of its address, hosted kind)
//   logos/<id>.svg  the official mark of each service, shipped with the product (an SVG is only ever shown through `<img>`); a catalog entry's logo is its mark's
//
// `match(server)` is strict on purpose: a custom address that carries a catalog entry's name must not pass for the entry, because the
// entry's kind is what the capability to add it is judged by (`connector-adds.mjs`) and what the page labels "supported". It answers the
// entry's id when the server has the same address, the same sign-in shape (kind, header, scheme, authorization and token addresses, scope;
// the NAMES of the credentials are free but are `CONN_*`), `gateUnclassified: true`, the same set of `readTools`, no `writeTools` and no
// approval lists, and no field beyond the ones the wizard writes. It reads both the raw configuration (fields absent) and the parsed tenant
// (defaults filled in), so the same server is recognised before and after it is parsed.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NEW_REF } from "../changes.mjs";
import { GWS_ACCOUNT_PORTS, OPENWA_PORT, TELEGRAM_PORT, googleClientFileFor } from "../../../tenant/hosted-servers.mjs";
import { ENTRIES } from "./entries.mjs";
import { markById, markFor, markOfKind } from "./marks.mjs";
import { databaseShape, databaseTransport } from "./database.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ID = /^[a-z][a-z0-9-]{1,30}$/;

/** Every field a server the wizard writes may carry. `owner` is the service's stamp on a person's own: it says whose it is, nothing of where it goes or how. */
const ALLOWED = new Set(["name", "title", "transport", "auth", "chatMenu", "timeout", "identity", "approval", "writeTools", "gateUnclassified", "readTools", "owner"]);
/** What the parsed tenant fills in on its own: these are no field of the wizard's when they hold the default. */
const PARSED_DEFAULTS = { scope: (value) => value === "install", fileLinks: (value) => Array.isArray(value) && value.length === 0, fileLinkTools: (value) => Array.isArray(value) && value.length === 0, imageHosts: (value) => Array.isArray(value) && value.length === 0, fileRefs: (value) => Array.isArray(value) && value.length === 0, readCalls: (value) => Array.isArray(value) && value.length === 0, askCalls: (value) => Array.isArray(value) && value.length === 0 };

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const emptyList = (value) => value === undefined || (Array.isArray(value) && value.length === 0);
const sameKeys = (value, keys) => isObject(value) && Object.keys(value).every((key) => keys.includes(key) && value[key] !== undefined);

/** Whether the server's `auth` is what `entry.auth` produces. */
function sameAuth(entryAuth, auth) {
  if (!isObject(auth)) return false;
  if (entryAuth.kind === "oauth") return auth.kind === "oauth" && sameKeys(auth, ["kind"]);
  if (entryAuth.kind === "key") {
    return auth.kind === "header" && sameKeys(auth, ["kind", "header", "ref", "scheme"]) && auth.header === entryAuth.header && auth.scheme === entryAuth.scheme && typeof auth.ref === "string" && NEW_REF.test(auth.ref);
  }
  if (entryAuth.kind === "app") {
    const keys = ["kind", "authorizationUrl", "tokenUrl", "clientIdRef", "clientSecretRef", "scope"];
    return (
      auth.kind === "oauth" &&
      sameKeys(auth, keys) &&
      auth.authorizationUrl === entryAuth.authorizationUrl &&
      auth.tokenUrl === entryAuth.tokenUrl &&
      auth.scope === entryAuth.scope &&
      typeof auth.clientIdRef === "string" &&
      NEW_REF.test(auth.clientIdRef) &&
      typeof auth.clientSecretRef === "string" &&
      NEW_REF.test(auth.clientSecretRef) &&
      auth.clientIdRef !== auth.clientSecretRef
    );
  }
  return false;
}

/** What a hosted entry's server carries beyond the fields of the others. */
const HOSTED_FIELDS = new Set(["fileLinks", "fileRefs", "hosted"]);
/**
 * The one `fileRefs` entry a hosted Google account may carry (docs/develop/servers/gws.md, "A workspace file in Drive"): `create_drive_file` takes a file of the voice's workspace folder
 * in `base64_content`, with its checksum and media type in the two arguments the tool has for them. An administrator writes it in the tenant file where `features.workspace` is on.
 */
export const GOOGLE_DRIVE_FILE_REF = Object.freeze({ tool: "create_drive_file", argument: "base64_content", shape: "base64", sha256: "base64_sha256", mimeType: "content_mime_type" });
const HOSTED_URL = /^http:\/\/127\.0\.0\.1:([0-9]{4,5})\/mcp$/;
const GOOGLE_CLIENT_FILE = /^google-client-[a-z0-9][a-z0-9-]*\.secret$/;

/** The port of a hosted Google account's address when it is one the catalog gives (`GWS_ACCOUNT_PORTS`), else null. */
function hostedPort(url) {
  const found = HOSTED_URL.exec(String(url));
  const port = found ? Number(found[1]) : null;
  return port !== null && port >= GWS_ACCOUNT_PORTS.from && port <= GWS_ACCOUNT_PORTS.to ? port : null;
}

/** Whether `server`'s `hosted` block, address, door and file links are what a hosted entry produces. */
function sameHosted(entry, server) {
  if (!isObject(server.transport) || server.transport.kind !== "streamable-http" || Object.keys(server.transport).length !== 2 || hostedPort(server.transport.url) === null) return false;
  if (!isObject(server.auth) || server.auth.kind !== "none" || Object.keys(server.auth).length !== 1) return false;
  if (!Array.isArray(server.fileLinks) || server.fileLinks.length !== 1 || server.fileLinks[0] !== "/attachments/") return false;
  if (!emptyList(server.fileRefs) && !(Array.isArray(server.fileRefs) && server.fileRefs.length === 1 && sameKeys(server.fileRefs[0], Object.keys(GOOGLE_DRIVE_FILE_REF)) && Object.entries(GOOGLE_DRIVE_FILE_REF).every(([key, value]) => server.fileRefs[0][key] === value))) return false;
  const hosted = server.hosted;
  if (!isObject(hosted) || hosted.kind !== entry.auth.hosted || !sameKeys(hosted, ["kind", "clientFile", "email"])) return false;
  // The file is the one this account's own wizard run makes, named after the server: a server that points at another credential file of the installation is not this entry's.
  return typeof hosted.clientFile === "string" && GOOGLE_CLIENT_FILE.test(hosted.clientFile) && hosted.clientFile === googleClientFileFor(server.name) && (hosted.email === undefined || typeof hosted.email === "string");
}

/**
 * Whether a database entry's server is what it produces: the launcher of the image on exactly one credential (`databaseShape`), nobody signing in, and the tools that read being the
 * entry's `readTools` plus the entry's `readOnlyTools` when, and only when, the launcher is told `--read-only`.
 */
function sameDatabase(entry, server) {
  const shape = databaseShape(server);
  if (shape === null || !NEW_REF.test(shape.ref)) return false;
  if (!isObject(server.auth) || server.auth.kind !== "none" || Object.keys(server.auth).length !== 1) return false;
  return sameTools(server, [...entry.readTools, ...(shape.readOnly ? entry.auth.readOnlyTools : [])]);
}

/** Whether the server classifies tools the way a catalog entry does: unclassified ask, exactly `readTools` run freely, no write list, no approval list. */
function sameTools(server, readTools) {
  if (server.gateUnclassified !== true) return false;
  if (!Array.isArray(server.readTools)) return false;
  const want = new Set(readTools);
  const have = new Set(server.readTools);
  if (want.size !== have.size || ![...want].every((tool) => have.has(tool))) return false;
  if (!emptyList(server.writeTools)) return false;
  if (server.approval !== undefined && !(isObject(server.approval) && Object.keys(server.approval).every((key) => key === "ask" || key === "deny") && emptyList(server.approval.ask) && emptyList(server.approval.deny))) return false;
  return true;
}

/** What a messaging entry's server carries beyond the fields of the others: its `hosted` block. */
const MESSAGING_FIELDS = new Set(["hosted"]);
/** The fields of the `hosted` block each messaging kind may carry; `kind` and `account` are always there. */
const MESSAGING_HOSTED = { openwa: ["kind", "account", "adminKeyFile"], telegram: ["kind", "account", "apiIdFile", "apiHashFile", "userTokenFile", "expectedUsername"] };
const MESSAGING_PORT = { openwa: OPENWA_PORT, telegram: TELEGRAM_PORT };

/** Whether `server`'s address, door and `hosted` block are what a messaging entry produces: the installation's own container's address, a bearer, and an account of the person. */
function sameMessaging(entry, server) {
  const kind = entry.auth.hosted;
  if (!isObject(server.transport) || server.transport.kind !== "streamable-http" || Object.keys(server.transport).length !== 2 || server.transport.url !== `http://127.0.0.1:${MESSAGING_PORT[kind]}/mcp`) return false;
  const auth = server.auth;
  if (!isObject(auth) || auth.kind !== "header" || !sameKeys(auth, ["kind", "header", "ref", "scheme"]) || auth.header !== "Authorization" || auth.scheme !== "Bearer" || typeof auth.ref !== "string" || auth.ref === "") return false;
  const hosted = server.hosted;
  return isObject(hosted) && hosted.kind === kind && typeof hosted.account === "string" && sameKeys(hosted, MESSAGING_HOSTED[kind]);
}

function sameServer(entry, server) {
  if (!isObject(server)) return false;
  const hosted = entry.auth.kind === "hosted";
  const messaging = entry.auth.kind === "messaging";
  for (const key of Object.keys(server)) {
    if (ALLOWED.has(key)) continue;
    if (hosted && HOSTED_FIELDS.has(key)) continue;
    if (messaging && MESSAGING_FIELDS.has(key)) continue;
    if (Object.hasOwn(PARSED_DEFAULTS, key) && PARSED_DEFAULTS[key](server[key])) continue;
    return false;
  }
  if (typeof server.name !== "string" || server.name === "") return false;
  if (entry.auth.kind === "database") return sameDatabase(entry, server);
  if (messaging) {
    if (!sameMessaging(entry, server)) return false;
  } else if (hosted) {
    if (!sameHosted(entry, server)) return false;
  } else {
    if (!isObject(server.transport) || server.transport.kind !== "streamable-http" || server.transport.url !== entry.url || Object.keys(server.transport).length !== 2) return false;
    if (!sameAuth(entry.auth, server.auth)) return false;
  }
  // A connector added from an entry that listed other read tools then is still that entry's.
  return [entry.readTools, ...(entry.formerReadTools ?? [])].some((readTools) => sameTools(server, readTools));
}

const SERVER_TITLE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}'\u2019 -]*$/u;
/** The entry's name as a server title, which the head accepts in letters, digits, spaces, hyphens and apostrophes only (`monday.com` is `monday com`). */
const titleOf = (entry) => {
  const title = String(entry.name).replace(/[^\p{L}\p{N}\p{M}'\u2019 -]+/gu, " ").replace(/\s+/g, " ").trim();
  return SERVER_TITLE.test(title) ? title : entry.id;
};

/**
 * @param {{ entries?: readonly object[], logoDir?: string }} [options] a test stands in its own entries and logo folder
 */
export function createConnectorCatalog({ entries = ENTRIES, logoDir = join(HERE, "logos") } = {}) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const logos = new Map();
  /** The shipped file of the mark `id` as `{ type, bytes }`, or null when there is none. */
  function logoFile(id) {
    if (!logos.has(id)) {
      try {
        logos.set(id, { type: "image/svg+xml", bytes: readFileSync(join(logoDir, `${id}.svg`)) });
      } catch {
        logos.set(id, null);
      }
    }
    return logos.get(id);
  }
  function match(server) {
    for (const entry of entries) if (sameServer(entry, server)) return entry.id;
    return null;
  }
  return {
    /** Every entry, in the order the catalog lists them. */
    entries: () => entries,
    /** The entry with `id`, or undefined. */
    get: (id) => (typeof id === "string" ? byId.get(id) : undefined),
    /** The id of the entry `server` is exactly, or null: the server is custom. */
    match,
    /**
     * The server the wizard sends for `entry`: `name` (the entry's id unless another is chosen) and the credential names `refs`
     * (`{ key }` for a key, `{ clientId, clientSecret }` for an app; every one `CONN_*`). A hosted entry is given its `port` (one of `GWS_ACCOUNT_PORTS`), the account's `email` and a
     * `label` for its title; its client file is named after the server. A database entry is given the one credential that holds its connection (`refs.connection`), a `label` for its
     * title and whether it is `readOnly` (which tools run unasked). A messaging entry is given the person's `account` (their session or directory in the container), the credential `refs.key` that holds the
     * door (their key or bearer), and `files`: the names of the files the installation's container is started with, which every account of the kind names alike. The same function `match` is tested against.
     */
    serverFor(entry, { name = entry.id, refs = {}, port = GWS_ACCOUNT_PORTS.from, email, label, readOnly = false, account, files = {} } = {}) {
      if (entry.auth.kind === "messaging") {
        const kind = entry.auth.hosted;
        return {
          name,
          title: titleOf({ name: label ? `${entry.name} ${label}` : entry.name, id: entry.id }),
          transport: { kind: "streamable-http", url: `http://127.0.0.1:${MESSAGING_PORT[kind]}/mcp` },
          auth: { kind: "header", header: "Authorization", ref: refs.key, scheme: "Bearer" },
          chatMenu: false,
          timeout: 60000,
          identity: name,
          hosted: kind === "openwa" ? { kind, account, adminKeyFile: files.adminKeyFile } : { kind, account, apiIdFile: files.apiIdFile, apiHashFile: files.apiHashFile },
          approval: { ask: [], deny: [] },
          writeTools: [],
          gateUnclassified: true,
          readTools: [...entry.readTools],
        };
      }
      if (entry.auth.kind === "database") {
        return {
          name,
          title: titleOf({ name: label ? `${entry.name} ${label}` : entry.name, id: entry.id }),
          transport: databaseTransport({ ref: refs.connection, readOnly }),
          auth: { kind: "none" },
          chatMenu: false,
          timeout: 60000,
          identity: name,
          approval: { ask: [], deny: [] },
          writeTools: [],
          gateUnclassified: true,
          readTools: [...entry.readTools, ...(readOnly ? entry.auth.readOnlyTools : [])],
        };
      }
      if (entry.auth.kind === "hosted") {
        return {
          name,
          title: titleOf({ name: label ? `${entry.name} ${label}` : entry.name, id: entry.id }),
          transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` },
          auth: { kind: "none" },
          chatMenu: false,
          timeout: 60000,
          identity: email ?? name,
          fileLinks: ["/attachments/"],
          hosted: { kind: entry.auth.hosted, clientFile: googleClientFileFor(name), ...(email === undefined ? {} : { email }) },
          approval: { ask: [], deny: [] },
          writeTools: [],
          gateUnclassified: true,
          readTools: [...entry.readTools],
        };
      }
      const auth =
        entry.auth.kind === "key"
          ? { kind: "header", header: entry.auth.header, ref: refs.key, scheme: entry.auth.scheme }
          : entry.auth.kind === "app"
            ? { kind: "oauth", authorizationUrl: entry.auth.authorizationUrl, tokenUrl: entry.auth.tokenUrl, clientIdRef: refs.clientId, clientSecretRef: refs.clientSecret, scope: entry.auth.scope }
            : { kind: "oauth" };
      return {
        name,
        title: titleOf(entry),
        transport: { kind: "streamable-http", url: entry.url },
        auth,
        chatMenu: false,
        timeout: 60000,
        identity: name,
        approval: { ask: [], deny: [] },
        writeTools: [],
        gateUnclassified: true,
        readTools: [...entry.readTools],
      };
    },
    /** The shipped logo of the entry `id` as `{ type, bytes }`, or null (an unknown id, or a file that is not there). A hosted entry wears the mark of its hosted kind. */
    logo(id) {
      const entry = typeof id === "string" ? byId.get(id) : undefined;
      if (!entry) return null;
      const mark = markById(id) ?? (entry.auth?.kind === "hosted" ? markOfKind(entry.auth.hosted) : null);
      return logoFile(mark?.id ?? id);
    },
    /**
     * The logo `server` wears as `{ type, bytes }`, or null when no service the product ships a mark of is recognised: the entry it exactly is,
     * else the service of its address, else its hosted kind (`marks.mjs`). The caller falls back to what the server declares, then its site's favicon.
     */
    logoOf(server) {
      const own = match(server);
      const markId = markFor(server, own === null ? undefined : byId.get(own));
      return (markId === null ? null : logoFile(markId)) ?? (own === null ? null : logoFile(own));
    },
    /** The logo of the service a hosted kind is (WhatsApp for `openwa`), or null: what an installation's own container wears. */
    logoOfKind(kind) {
      const mark = markOfKind(kind);
      return mark === null ? null : logoFile(mark.id);
    },
  };
}

/** The catalog the product ships. */
export const catalog = createConnectorCatalog();
