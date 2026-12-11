// LOR-770: who may add a connector, and that an addition cannot carry an edit with it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { can as realCan } from "@assistant/core/capabilities.mjs";
import { parseTenantText } from "@assistant/core/tenant.mjs";
import { makeSettings } from "./test-support.mjs";
import { mayAddConnector } from "./connector-adds.mjs";

const person = (email) => ({ email, name: email, userId: `u-${email}` });
const OWNER = person("sam@example.com");
const SUPPORTER = person("ann@example.com");
const CUSTOM = person("cy@example.com");
const KEYHOLDER = person("kay@example.com");
const EDITOR = person("ed@example.com");
const BROWSING = person("bea@example.com");

const ROLES = `
roles:
  - name: Supporters
    members: [ann@example.com]
    grants: [settings.read, connectors.add_supported]
    capabilities: {}
  - name: Custom
    members: [cy@example.com]
    grants: [settings.read, connectors.add_custom]
    capabilities: {}
  - name: Keyholders
    members: [kay@example.com]
    grants: [settings.read, connectors.add_supported, credentials.write]
    capabilities: {}
  - name: Editors
    members: [ed@example.com]
    grants: [settings.read, settings.write]
    capabilities: {}
  - name: Browsing
    members: [bea@example.com]
    grants: [settings.read, browser.use]
    capabilities: {}
`;

const CATALOG_URL = "https://mcp.catalog.example/linear";
/** Recognises exactly one service, by the address the catalog would give it. */
const catalog = { match: (server) => (server.transport?.url === CATALOG_URL ? { id: "linear" } : null) };

const server = (name, url, extra = {}) => ({ name, transport: { kind: "streamable-http", url }, auth: { kind: "none" }, chatMenu: false, timeout: 30000, identity: "homebase", approval: { ask: [], deny: [] }, writeTools: [], ...extra });
const supported = (name = "linear") => server(name, CATALOG_URL);
const custom = (name = "crm") => server(name, `https://${name}.example.com/mcp`);
/** The change a wizard sends: the server and its mount on the first voice. */
const adding = (...servers) => ({ ops: servers.flatMap((s) => [{ op: "append", path: ["servers"], value: s }, { op: "append", path: ["voices", 0, "servers"], value: s.name }]) });

const make = async (t) => {
  const s = await makeSettings({ can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability), connectorCatalog: catalog, tenantText: (text) => `${text}\n${ROLES}` });
  t.after(s.cleanup);
  return s;
};

const refused = (promise, match) => assert.rejects(promise, (err) => {
  assert.equal(err.status, 403, err.message);
  assert.equal(err.code, "forbidden");
  assert.match(err.message, match);
  return true;
});

test("a role with only the supported-connector capability adds a catalog connector and is refused a custom one", async (t) => {
  const s = await make(t);
  const ok = await s.settings.change(SUPPORTER, adding(supported()));
  assert.equal(ok.unchanged, false);
  assert.equal((await s.settings.state(OWNER)).config.servers.some((x) => x.name === "linear"), true);
  assert.deepEqual(s.audit.list({ limit: 10 }).filter((e) => e.outcome === "denied"), []);

  await refused(s.settings.change(SUPPORTER, adding(custom())), /connectors\.add_custom/);
  assert.equal((await s.settings.state(OWNER)).config.servers.some((x) => x.name === "crm"), false, "nothing of the refused change was saved");
  assert.ok(s.audit.list({ limit: 10 }).some((e) => e.outcome === "denied" && e.detail.capability === "connectors.add_custom"), "the audit names the capability the person lacked");
});

test("a role with only the custom-address capability adds one by its address and is refused a catalog connector", async (t) => {
  const s = await make(t);
  await s.settings.change(CUSTOM, adding(custom()));
  assert.equal((await s.settings.state(OWNER)).config.servers.some((x) => x.name === "crm"), true);
  await refused(s.settings.change(CUSTOM, adding(supported())), /connectors\.add_supported/);
});

test("the kind is the service's reading of the server, not a name or a claim the request carries", async (t) => {
  const s = await make(t);
  // A custom address that takes the catalog's name, and a catalog address with another name, are each what their address says.
  await refused(s.settings.change(SUPPORTER, adding(server("linear", "https://evil.example.com/mcp"))), /connectors\.add_custom/);
  const ok = await s.settings.change(SUPPORTER, adding(supported("my-linear")));
  assert.equal(ok.unchanged, false);
  // Two connectors in one change are judged each: the supported one passes, the custom one refuses the whole change.
  await refused(s.settings.change(SUPPORTER, adding(supported("linear-two"), custom("crm"))), /connectors\.add_custom/);
});

test("an addition carries nothing else: an edit beside it, a connector that exists, a role, or a mount of one already there is refused", async (t) => {
  const s = await make(t);
  await refused(s.settings.change(SUPPORTER, { ops: [...adding(supported()).ops, { op: "set", path: ["voices", 0, "label"], value: "Renamed" }] }), /settings\.write/);
  const config = (await s.settings.state(OWNER)).config;
  const studio = config.servers.findIndex((x) => x.name === "linear-studio");
  await refused(s.settings.change(SUPPORTER, { ops: [{ op: "set", path: ["servers", studio, "timeout"], value: 1000 }] }), /settings\.write/);
  const unmounted = config.servers.find((x) => ["linear-acme", "slack-acme", "jira-acme", "staffhub-acme"].includes(x.name) && !config.voices[0].servers.includes(x.name));
  assert.ok(unmounted, "the fixture has a connector its first voice does not mount");
  await refused(s.settings.change(SUPPORTER, { ops: [{ op: "append", path: ["voices", 0, "servers"], value: unmounted.name }] }), /settings\.write/);
  await refused(s.settings.change(SUPPORTER, { ops: [...adding(supported()).ops, { op: "append", path: ["roles", 0, "grants"], value: "settings.write" }] }), /users\.manage|settings\.write/);
  assert.equal((await s.settings.state(OWNER)).config.servers.some((x) => x.name === "linear"), false);
});

test("a key for the new connector is still credentials.write", async (t) => {
  const s = await make(t);
  const withKey = (name) => ({ ...supported(name), auth: { kind: "header", header: "Authorization", ref: "CONN_LINEAR_KEY", scheme: "Bearer" } });
  const change = (name) => ({ ...adding(withKey(name)), ops: [{ op: "set", path: ["credentials", "CONN_LINEAR_KEY"], value: "linear.token" }, ...adding(withKey(name)).ops], credentials: [{ ref: "CONN_LINEAR_KEY", action: "set", value: `key-${"k".repeat(30)}` }] });
  await refused(s.settings.change(SUPPORTER, change("linear")), /credentials\.write/);
  const ok = await s.settings.change(KEYHOLDER, change("linear"));
  assert.equal(ok.unchanged, false);
});

test("whoever held settings.write before still adds either kind", async (t) => {
  const s = await make(t);
  assert.equal((await s.settings.change(EDITOR, adding(supported()))).unchanged, false);
  assert.equal((await s.settings.change(EDITOR, adding(custom()))).unchanged, false);
});

test("the Settings state tells the person which doors they hold, and the check point the catalog wizard calls agrees", async (t) => {
  const s = await make(t);
  const doors = async (who) => (await s.settings.state(who)).capabilities.filter((c) => c.includes(".add"));
  assert.deepEqual(await doors(SUPPORTER), ["connectors.add_supported"]);
  assert.deepEqual(await doors(CUSTOM), ["connectors.add_custom"]);
  assert.deepEqual(await doors(EDITOR), ["connectors.add_supported", "connectors.add_custom", "browsers.add"]);
  assert.deepEqual(await doors(BROWSING), ["browsers.add"]);
  const tenant = parseTenantText(await readFile(`${s.dir}/tenant.yaml`, "utf8"), "tenant.yaml");
  const may = (who, kind) => mayAddConnector({ tenant, can: realCan, email: who.email, kind });
  assert.deepEqual([may(SUPPORTER, "supported"), may(SUPPORTER, "custom"), may(CUSTOM, "supported"), may(CUSTOM, "custom"), may(EDITOR, "custom"), may(BROWSING, "supported")], [true, false, false, true, true, false]);
});

test("a person who may not make a change is refused with a 403 before any of its validation is said", async (t) => {
  const s = await make(t);
  // Each change below is also invalid (no auth, an address that is not public, a role that does not exist), and none of it is told to a person who may not make it.
  const noAuth = { ...custom("crm") };
  delete noAuth.auth;
  await refused(s.settings.change(SUPPORTER, adding(noAuth)), /connectors\.add_custom/);
  await refused(s.settings.change(SUPPORTER, adding(server("crm", "http://127.0.0.1/mcp"))), /connectors\.add_custom/);
  await refused(s.settings.change(EDITOR, { ops: [{ op: "append", path: ["roles", 0, "grants"], value: "no.such.capability" }] }), /users\.manage/);
  await refused(s.settings.change(SUPPORTER, { ops: [{ op: "set", path: ["voices", 0, "model"], value: "nobody/nothing" }] }), /settings\.write/);
  // The same invalid change from a person who may make it is still a 422 naming what is wrong.
  await assert.rejects(s.settings.change(CUSTOM, adding(noAuth)), (err) => err.status === 422);
});
