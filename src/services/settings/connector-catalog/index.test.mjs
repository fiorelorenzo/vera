// The catalog's judgement (`match`) over entries built here, and a structural test over the entries the product ships.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, stringify } from "yaml";
import { parseTenantText } from "../../../tenant/tenant.mjs";
import { GWS_ACCOUNT_PORTS } from "../../../tenant/hosted-servers.mjs";
import { svgProblem } from "../../../render/brand/svg-safety.mjs";
import { FIXTURE } from "../test-support.mjs";
import { WRITE_VERBS, nameWords } from "../connector-discover.mjs";
import { GOOGLE_DRIVE_FILE_REF, ID, catalog as shipped, createConnectorCatalog } from "./index.mjs";
import { ENTRIES } from "./entries.mjs";
import { markById, markOfKind } from "./marks.mjs";

const markOfEntry = (entry) => (markById(entry.id) ?? markOfKind(entry.auth.hosted)).id;

const base = { summary: { en: "x", it: "x" }, access: { en: "x", it: "x" }, readTools: ["get_*", "list_*"], voices: "chat", check: { tool: "list_things", arguments: {}, noun: { en: "things", it: "cose" } }, sources: [] };
const OAUTH = { ...base, id: "acme", name: "Acme", url: "https://mcp.acme.example/mcp", auth: { kind: "oauth" } };
const KEY = { ...base, id: "keyed", name: "Keyed", url: "https://mcp.keyed.example/mcp", auth: { kind: "key", header: "Authorization", scheme: "Bearer", keyUrl: "https://keyed.example/keys", keyName: { en: "key", it: "chiave" }, keyHelp: { en: [], it: [] } } };
const APP = { ...base, id: "appy", name: "Appy", url: "https://mcp.appy.example/mcp", auth: { kind: "app", authorizationUrl: "https://appy.example/oauth/authorize", tokenUrl: "https://appy.example/oauth/token", scope: "read write", appUrl: "https://appy.example/apps", appHelp: { en: [], it: [] } } };
const REFS = { key: "CONN_KEYED_KEY", clientId: "CONN_APPY_CLIENT_ID", clientSecret: "CONN_APPY_CLIENT_SECRET", connection: "CONN_DB_CONNECTION" };

const dir = mkdtempSync(join(tmpdir(), "catalog-test-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, "acme.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>');
const mine = createConnectorCatalog({ entries: [OAUTH, KEY, APP], logoDir: dir });
const clone = (value) => JSON.parse(JSON.stringify(value));
const made = (entry, extra = {}) => ({ ...mine.serverFor(entry, { refs: REFS }), ...extra });

test("a server the wizard writes for an entry is recognised as that entry, whatever it is named and however its credentials are named", () => {
  for (const entry of [OAUTH, KEY, APP]) {
    assert.equal(mine.match(made(entry)), entry.id);
    assert.equal(mine.match(mine.serverFor(entry, { name: "my-own-name", refs: { key: "CONN_ANOTHER", clientId: "CONN_A", clientSecret: "CONN_B" } })), entry.id, "names are free");
  }
  assert.equal(mine.serverFor(OAUTH).name, "acme", "the entry's id is the default name");
  assert.deepEqual(mine.serverFor(OAUTH).auth, { kind: "oauth" });
  assert.deepEqual(mine.serverFor(KEY, { refs: REFS }).auth, { kind: "header", header: "Authorization", ref: "CONN_KEYED_KEY", scheme: "Bearer" });
  assert.deepEqual(mine.serverFor(APP, { refs: REFS }).auth, { kind: "oauth", authorizationUrl: APP.auth.authorizationUrl, tokenUrl: APP.auth.tokenUrl, clientIdRef: "CONN_APPY_CLIENT_ID", clientSecretRef: "CONN_APPY_CLIENT_SECRET", scope: "read write" });
});

test("the same server is recognised as the raw configuration and as the parsed tenant (defaults filled in)", () => {
  const parsed = { ...made(OAUTH), scope: "install", fileLinks: [] };
  assert.equal(mine.match(parsed), "acme");
  const bare = clone(made(OAUTH));
  delete bare.approval;
  delete bare.writeTools;
  delete bare.title;
  assert.equal(mine.match(bare), "acme", "an empty approval and no writeTools are the same as none written");
  assert.equal(mine.match({ ...made(OAUTH), scope: "user" }), null);
  assert.equal(mine.match({ ...made(OAUTH), memory: "personal" }), null);
});

test("a custom address that carries an entry's name is custom", () => {
  assert.equal(mine.match(made(OAUTH, { name: "acme", transport: { kind: "streamable-http", url: "https://mcp.evil.example/mcp" } })), null);
  assert.equal(mine.match(made(OAUTH, { transport: { kind: "streamable-http", url: "https://mcp.acme.example/mcp/" } })), null, "the address is the whole address");
  assert.equal(mine.match(made(OAUTH, { transport: { kind: "streamable-http", url: "http://mcp.acme.example/mcp" } })), null);
  assert.equal(mine.match(made(OAUTH, { transport: { kind: "streamable-http", url: OAUTH.url, headers: { a: "b" } } })), null, "nothing beside kind and url");
  assert.equal(mine.match(made(OAUTH, { transport: { kind: "stdio", command: "x", args: [] } })), null);
});

test("an entry with a tool more or fewer in readTools, an extra write tool or a changed classification is custom", () => {
  assert.equal(mine.match(made(OAUTH, { readTools: [...OAUTH.readTools, "delete_everything"] })), null, "an extra readTool");
  assert.equal(mine.match(made(OAUTH, { readTools: ["get_*"] })), null, "a readTool short");
  assert.equal(mine.match(made(OAUTH, { readTools: ["list_*", "get_*"] })), "acme", "order is free");
  assert.equal(mine.match(made(OAUTH, { writeTools: ["create_*"] })), null, "an extra writeTool");
  assert.equal(mine.match(made(OAUTH, { approval: { ask: ["x"], deny: [] } })), null);
  assert.equal(mine.match(made(OAUTH, { approval: { ask: [], deny: ["x"] } })), null);
  assert.equal(mine.match(made(OAUTH, { gateUnclassified: false })), null);
  const ungated = made(OAUTH);
  delete ungated.gateUnclassified;
  assert.equal(mine.match(ungated), null);
});

test("a person's own connector is the entry it was made from: the owner the service stamps changes nothing of it", () => {
  assert.equal(mine.match(made(OAUTH, { owner: "a@example.com" })), mine.match(made(OAUTH)));
});

test("a server with a field the wizard does not write is custom", () => {
  for (const extra of [{ memory: "group" }, { limit: "careful" }, { serverInstructions: true }, { healthcheck: { tool: "x", args: {} } }, { hosted: { kind: "openwa" } }, { fileLinks: ["/a/"] }]) {
    assert.equal(mine.match(made(OAUTH, extra)), null, JSON.stringify(extra));
  }
  assert.equal(mine.match(null), null);
  assert.equal(mine.match("acme"), null);
  assert.equal(mine.match({}), null);
});

test("the sign-in shape is exact: kind, header, scheme, addresses and scope; a credential name is free only if it is CONN_*", () => {
  assert.equal(mine.match(made(OAUTH, { auth: { kind: "oauth", clientIdRef: "CONN_X" } })), null, "an oauth entry carries no refs");
  assert.equal(mine.match(made(OAUTH, { auth: { kind: "none" } })), null);
  assert.equal(mine.match(made(KEY, { auth: { kind: "header", header: "X-Api-Key", ref: "CONN_KEYED_KEY", scheme: "Bearer" } })), null);
  assert.equal(mine.match(made(KEY, { auth: { kind: "header", header: "Authorization", ref: "CONN_KEYED_KEY", scheme: "Token" } })), null);
  assert.equal(mine.match(made(KEY, { auth: { kind: "header", header: "Authorization", ref: "HINDSIGHT_API_KEY", scheme: "Bearer" } })), null, "a credential of the installation is no connector's key");
  assert.equal(mine.match(made(KEY, { auth: { kind: "oauth" } })), null);
  const app = (patch) => made(APP, { auth: { ...mine.serverFor(APP, { refs: REFS }).auth, ...patch } });
  assert.equal(mine.match(app({})), "appy");
  assert.equal(mine.match(app({ tokenUrl: "https://evil.example/token" })), null, "a token address elsewhere would take the client secret there");
  assert.equal(mine.match(app({ authorizationUrl: "https://evil.example/authorize" })), null);
  assert.equal(mine.match(app({ scope: "admin" })), null);
  assert.equal(mine.match(app({ clientIdRef: "GOOGLE_CLIENT_ID" })), null);
  assert.equal(mine.match(app({ clientSecretRef: "CONN_APPY_CLIENT_ID" })), null, "two credentials, not one twice");
  assert.equal(mine.match(app({ redirectUri: "https://evil.example/cb" })), null);
});

test("get, entries, logo", () => {
  assert.deepEqual(mine.entries().map((entry) => entry.id), ["acme", "keyed", "appy"]);
  assert.equal(mine.get("keyed"), KEY);
  assert.equal(mine.get("nope"), undefined);
  assert.equal(mine.get({ id: "acme" }), undefined);
  const logo = mine.logo("acme");
  assert.equal(logo.type, "image/svg+xml");
  assert.match(logo.bytes.toString(), /<svg/);
  assert.equal(mine.logo("keyed"), null, "an entry whose file is missing has no logo");
  assert.equal(mine.logo("../acme"), null, "only an entry's id is a file name");
  assert.equal(mine.logo(undefined), null);
});

// ---- the entries the product ships ---------------------------------------------------------------------------------------

const base_tenant = () => parseYaml(readFileSync(FIXTURE, "utf8"));
/** The fixture tenant with the server added (and mounted on its first voice, and its credentials declared). */
function tenantWith(server) {
  const raw = base_tenant();
  raw.servers.push(clone(server));
  raw.voices[0].servers.push(server.name);
  for (const ref of [server.auth?.ref, server.auth?.clientIdRef, server.auth?.clientSecretRef, ...Object.values(server.transport?.env ?? {})].filter(Boolean)) raw.credentials[ref] = `${ref.toLowerCase()}.secret`;
  return raw;
}

test("the shipped entries: ids are unique and valid, there is one logo each, and the list is not empty", () => {
  assert.ok(ENTRIES.length > 0);
  assert.equal(Object.isFrozen(ENTRIES), true);
  assert.deepEqual(shipped.entries(), ENTRIES);
  const seen = new Set();
  for (const entry of ENTRIES) {
    assert.match(entry.id, ID);
    assert.ok(!seen.has(entry.id), `${entry.id} twice`);
    seen.add(entry.id);
    // The logo is the entry's mark (`marks.mjs`): its own id's, or its hosted kind's for the Google accounts.
    const logo = shipped.logo(entry.id);
    assert.ok(logo, `${entry.id} has no logo file`);
    assert.equal(svgProblem(logo.bytes.toString("utf8")), null, `${entry.id}'s logo`);
    assert.equal(logo.bytes.toString("utf8"), readFileSync(new URL(`./logos/${markOfEntry(entry)}.svg`, import.meta.url), "utf8"));
  }
});

/** What a shipped entry's server needs beyond its credentials: a messaging entry is a person's own (their account in the container, the files the container is started with, and their email as the owner);
 * a hosted Google account takes the first account port the fixture's own hosted accounts leave free, as adding one from Settings does. */
const FILES = { adminKeyFile: "openwa-admin.secret", apiIdFile: "telegram-api-id.secret", apiHashFile: "telegram-api-hash.secret" };
const usedPorts = new Set(base_tenant().servers.map((s) => Number(/^http:\/\/127\.0\.0\.1:(\d+)\//.exec(s.transport?.url ?? "")?.[1])).filter(Boolean));
const freePort = (() => { let port = GWS_ACCOUNT_PORTS.from; while (usedPorts.has(port)) port += 1; return port; })();
function shippedServer(entry) {
  const server = shipped.serverFor(entry, { refs: REFS, account: "ann", files: FILES, port: freePort });
  return entry.auth.kind === "messaging" ? { ...server, owner: "ann@example.com" } : server;
}

test("every shipped entry yields a server that is a valid tenant, and is recognised as exactly that entry, as written and as parsed", () => {
  for (const entry of ENTRIES) {
    const server = shippedServer(entry);
    const tenant = tenantWith(server);
    const parsed = parseTenantText(stringify(tenant), "tenant.yaml");
    assert.equal(shipped.match(server), entry.id, `${entry.id} as written`);
    assert.equal(shipped.match(tenant.servers.at(-1)), entry.id, `${entry.id} as in the file`);
    assert.equal(shipped.match(parsed.servers.find((s) => s.name === server.name)), entry.id, `${entry.id} as parsed`);
    // Another entry never claims it.
    for (const other of ENTRIES) if (other.id !== entry.id) assert.notEqual(shipped.match(server), other.id);
  }
});

// An administrator gives a hosted Google account the Drive upload of a workspace file in the tenant file (docs/develop/servers/gws.md): the account is still the catalog's.
test("a hosted Google account that carries the Drive workspace-file reference is still recognised, and any other fileRefs make it a custom server", () => {
  const entry = ENTRIES.find((e) => e.auth.kind === "hosted");
  const server = shippedServer(entry);
  assert.equal(shipped.match({ ...server, fileRefs: [GOOGLE_DRIVE_FILE_REF] }), entry.id);
  assert.equal(shipped.match({ ...server, fileRefs: [] }), entry.id, "as parsed");
  assert.equal(shipped.match({ ...server, fileRefs: [{ ...GOOGLE_DRIVE_FILE_REF, argument: "content" }] }), null);
  assert.equal(shipped.match({ ...server, fileRefs: [GOOGLE_DRIVE_FILE_REF, { tool: "t", argument: "a", shape: "base64" }] }), null);
});

test("a custom address never matches, whatever name it takes; neither does a shipped entry with one more tool", () => {
  for (const entry of ENTRIES) {
    const server = shippedServer(entry);
    assert.equal(shipped.match({ ...server, transport: { kind: "streamable-http", url: "https://mcp.custom.example/mcp" } }), null, entry.id);
    assert.equal(shipped.match({ ...server, readTools: [...server.readTools, "extra_tool"] }), null, entry.id);
    assert.equal(shipped.match({ ...server, writeTools: ["extra_*"] }), null, entry.id);
  }
});

// ---- WhatsApp and Telegram ---------------------------------------------------------------------------------------

test("WhatsApp and Telegram are catalog entries of a person's own account: no address, a bearer door, the account in the container, and the tools that only read", () => {
  for (const [id, hosted, port] of [["whatsapp", "openwa", 2785], ["telegram", "telegram", 2786]]) {
    const entry = shipped.get(id);
    assert.equal(entry.auth.kind, "messaging");
    assert.equal(entry.auth.hosted, hosted);
    assert.equal(entry.url, undefined, "the installation's own container has no address of its own");
    assert.ok(entry.auth.help.en.length > 0 && entry.auth.help.it.length === entry.auth.help.en.length);
    const server = shipped.serverFor(entry, { name: `${id}-ann`, account: "ann", refs: { key: `CONN_${id.toUpperCase()}_ANN` }, files: FILES });
    assert.equal(server.transport.url, `http://127.0.0.1:${port}/mcp`);
    assert.deepEqual(server.auth, { kind: "header", header: "Authorization", ref: `CONN_${id.toUpperCase()}_ANN`, scheme: "Bearer" });
    assert.equal(server.hosted.kind, hosted);
    assert.equal(server.hosted.account, "ann");
    assert.equal(server.gateUnclassified, true, "a send, and every tool nobody classified, asks first");
    assert.deepEqual(server.readTools, entry.readTools);
    assert.equal(server.healthcheck, undefined, "an account nobody has linked yet would fail a call every minute");
  }
  assert.deepEqual(shipped.get("telegram").readTools.filter((tool) => /^(send_|reply_|forward_)/.test(tool)), [], "no send is a read");
  assert.ok(shipped.get("whatsapp").readTools.every((tool) => !/^(MessageSend|MessageReply|MessageForward|MessageReact)/.test(tool)));
});

test("a messaging server is recognised with its owner, and is custom the moment its address, its door or its account block is not exactly the entry's", () => {
  const whatsapp = shippedServer(shipped.get("whatsapp"));
  assert.equal(whatsapp.owner, "ann@example.com");
  assert.equal(shipped.match(whatsapp), "whatsapp");
  const { owner: _owner, ...unowned } = whatsapp;
  assert.equal(shipped.match(unowned), "whatsapp", "the owner is stamped by the service: a server without one is the same");
  for (const [what, server] of Object.entries({
    "another address": { ...whatsapp, transport: { kind: "streamable-http", url: "http://127.0.0.1:2786/mcp" } },
    "a public address": { ...whatsapp, transport: { kind: "streamable-http", url: "https://mcp.example.com/mcp" } },
    "another header": { ...whatsapp, auth: { ...whatsapp.auth, header: "X-Api-Key" } },
    "no door": { ...whatsapp, auth: { kind: "none" } },
    "another hosted kind": { ...whatsapp, hosted: { ...whatsapp.hosted, kind: "telegram" } },
    "a Google client file": { ...whatsapp, hosted: { ...whatsapp.hosted, clientFile: "google-client-x.secret" } },
    "no account": { ...whatsapp, hosted: { kind: "openwa", adminKeyFile: FILES.adminKeyFile } },
    "tools that read changed": { ...whatsapp, readTools: ["SessionFindAll"] },
    "a tag": { ...whatsapp, tags: ["client:x"] },
  })) {
    assert.equal(shipped.match(server), null, what);
  }
  const telegram = shippedServer(shipped.get("telegram"));
  assert.equal(shipped.match({ ...telegram, hosted: { ...telegram.hosted, userTokenFile: "telegram-user.token", expectedUsername: "ann_tg" } }), "telegram", "the optional fields of the hosted block are the person's own or the operator's");
  assert.equal(shipped.match({ ...telegram, hosted: { ...telegram.hosted, adminKeyFile: "x" } }), null, "a Telegram account carries no OpenWA key");
});

/** A tool whose name carries a write verb that its vendor documents as read only (`executeRead` runs a read-only query). Each is read from the entry's `sources`. */
const VENDOR_READS = new Set(["atlassian:executeRead"]);

test("a shipped entry's own readTools never name a write verb: a pattern that read, create or delete at once would run unasked", () => {
  for (const entry of ENTRIES) {
    for (const pattern of entry.readTools) {
      const words = nameWords(pattern);
      assert.ok(words.length > 0, `${entry.id}: ${pattern}`);
      if (VENDOR_READS.has(`${entry.id}:${pattern}`)) continue;
      const verbs = words.filter((word) => WRITE_VERBS.includes(word));
      assert.deepEqual(verbs, [], `${entry.id}: "${pattern}" carries the write verb ${verbs.join(", ")}`);
    }
  }
});

// ---- the PostgreSQL entry --------------------------------------------------------------------------------------

const POSTGRES = ENTRIES.find((entry) => entry.id === "postgres");
const database = (extra = {}, options = {}) => ({ ...shipped.serverFor(POSTGRES, { name: "postgres-staging", refs: REFS, label: "staging", ...options }), ...extra });

test("the PostgreSQL entry: a database run by the image's launcher, with the form's defaults, one read tool and the tool that runs only when the connector is read only", () => {
  assert.ok(POSTGRES);
  assert.equal(POSTGRES.name, "PostgreSQL");
  assert.equal(POSTGRES.url, undefined, "it has no address of its own");
  assert.equal(POSTGRES.auth.kind, "database");
  assert.deepEqual(POSTGRES.auth.launch, { command: "node", script: "/app/mcp/postgres-launch.mjs", readOnlyFlag: "--read-only", env: "POSTGRES_CONNECTION" });
  assert.deepEqual(POSTGRES.auth.defaults, { port: 5432, sslmode: "require", sshPort: 22, readOnly: true });
  assert.deepEqual(POSTGRES.auth.sslModes, ["disable", "require", "verify-ca", "verify-full"]);
  assert.deepEqual(POSTGRES.readTools, ["search_objects"]);
  assert.deepEqual(POSTGRES.auth.readOnlyTools, ["execute_sql"]);
  assert.deepEqual(POSTGRES.check, { tool: "search_objects", arguments: { object_type: "schema" }, noun: { en: "schemas", it: "schemi" } });
});

test("a PostgreSQL server carries its connection by the name of one credential in its env and nothing else: no secret, no host, in a command or an argument", () => {
  for (const readOnly of [true, false]) {
    const server = database({}, { readOnly });
    assert.deepEqual(server.transport, { kind: "stdio", command: "node", args: ["/app/mcp/postgres-launch.mjs", ...(readOnly ? ["--read-only"] : [])], env: { POSTGRES_CONNECTION: "CONN_DB_CONNECTION" } });
    assert.deepEqual(server.auth, { kind: "none" });
    assert.deepEqual(server.readTools, readOnly ? ["search_objects", "execute_sql"] : ["search_objects"]);
    assert.equal(server.gateUnclassified, true);
    assert.equal(server.title, "PostgreSQL staging");
    assert.equal(shipped.match(server), "postgres");
    assert.equal(shipped.match({ ...server, scope: "install", fileLinks: [] }), "postgres", "as parsed");
    assert.equal(shipped.match(structuredClone(server)), "postgres", "as in the file");
  }
  assert.equal(database({}, { label: undefined }).title, "PostgreSQL");
});

test("a PostgreSQL server that is not exactly the entry's is custom: a hand-written command, another argument, a second variable, a credential that is not a connector's, tools that read changed", () => {
  const base = database({}, { readOnly: true });
  for (const [what, server] of Object.entries({
    "a hand-written dbhub": { ...base, transport: { kind: "stdio", command: "sh", args: ["-c", "exec node /app/mcp/node_modules/@bytebase/dbhub/dist/index.js"], env: base.transport.env } },
    "another launcher": { ...base, transport: { ...base.transport, args: ["/app/data/launch.mjs", "--read-only"] } },
    "another argument": { ...base, transport: { ...base.transport, args: [...base.transport.args, "--transport", "http"] } },
    "an http transport": { ...base, transport: { kind: "streamable-http", url: "https://mcp.example.com/mcp" } },
    "a second variable": { ...base, transport: { ...base.transport, env: { ...base.transport.env, PATH: "CONN_DB_CONNECTION" } } },
    "another variable": { ...base, transport: { ...base.transport, env: { DSN: "CONN_DB_CONNECTION" } } },
    "a credential of the installation": { ...base, transport: { ...base.transport, env: { POSTGRES_CONNECTION: "HINDSIGHT_API_KEY" } } },
    "an extra transport field": { ...base, transport: { ...base.transport, cwd: "/" } },
    "execute_sql free while not read only": { ...database({}, { readOnly: false }), readTools: ["search_objects", "execute_sql"] },
    "execute_sql asking while read only": { ...base, readTools: ["search_objects"] },
    "a write list": { ...base, writeTools: ["execute_sql"] },
    "a signed-in auth": { ...base, auth: { kind: "oauth" } },
    "a healthcheck": { ...base, healthcheck: { tool: "execute_sql", args: {} } },
  })) {
    assert.equal(shipped.match(server), null, what);
  }
});

test("a PostgreSQL entry's server is a valid tenant on its own and an HTTP entry never claims it", () => {
  for (const readOnly of [true, false]) {
    const server = database({}, { readOnly });
    const parsed = parseTenantText(stringify(tenantWith(server)), "tenant.yaml");
    const found = parsed.servers.find((each) => each.name === server.name);
    assert.equal(found.transport.kind, "stdio");
    assert.equal(shipped.match(found), "postgres");
    assert.deepEqual(found.transport.env, { POSTGRES_CONNECTION: "CONN_DB_CONNECTION" });
  }
  assert.equal(mine.match(database()), null, "a catalog of other entries does not recognise it");
});

test("Linear: a connector added when the entry listed the former reads is still the entry's, and reads the renamed tools without a card", () => {
  const entry = shipped.get("linear");
  const added = shipped.serverFor(entry, {});
  assert.equal(shipped.match(added), "linear");
  const before = { ...added, readTools: [...entry.formerReadTools[0]] };
  assert.equal(shipped.match(before), "linear");
  const raw = parseYaml(readFileSync(FIXTURE, "utf8"));
  raw.servers.push(before);
  raw.voices[0].servers.push(before.name);
  const loaded = parseTenantText(stringify(raw)).servers.find((server) => server.name === before.name);
  const read = (tool) => loaded.readTools.some((pattern) => new RegExp(`^${pattern.replaceAll("*", ".*")}$`).test(tool));
  for (const tool of ["ListIssues", "RetrieveEntities", "ListProjects", "GetCurrentUser", "list_issues", "get_issue"]) assert.ok(read(tool), tool);
  for (const tool of ["CreateIssue", "UpdateIssue", "DeleteIssue", "MergePullRequest", "ShareDocument", "PostComment"]) assert.ok(!read(tool), tool);
  assert.ok(read(entry.check.tool) && read(entry.check.otherwise.tool), "the check is a free call under both names");
});

test("a connector whose read tools were changed by hand is left as written", () => {
  const added = shipped.serverFor(shipped.get("linear"), {});
  const own = { ...added, readTools: ["list_*"] };
  const raw = parseYaml(readFileSync(FIXTURE, "utf8"));
  raw.servers.push(own);
  raw.voices[0].servers.push(own.name);
  assert.deepEqual(parseTenantText(stringify(raw)).servers.find((server) => server.name === own.name).readTools, ["list_*"]);
});
