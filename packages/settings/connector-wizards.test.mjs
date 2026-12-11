// LOR-772, LOR-773, LOR-785: the service side of the two connector wizards, through the HTTP surface: the catalog, the probe by address, what a
// door lets a person do, the last check, the classification of a custom connector's tools.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { can as realCan } from "@assistant/core/capabilities.mjs";
import { makeSettings } from "./test-support.mjs";
import { createServer } from "./http.mjs";
import { createConnectorCatalog } from "./connector-catalog/index.mjs";

const person = (email) => ({ email, name: email, userId: `u-${email}` });
const OWNER = person("sam@example.com");
const SUPPORTER = person("ann@example.com");
const CUSTOM = person("cy@example.com");
const CUSTOM_TWO = person("cleo@example.com");
const BOTH = person("bo@example.com");
const EDITOR = person("ed@example.com");
const READER = person("rae@example.com");
const PEOPLE = { owner: OWNER, supporter: SUPPORTER, custom: CUSTOM, "custom-two": CUSTOM_TWO, both: BOTH, editor: EDITOR, reader: READER };

const ROLES = `
roles:
  - name: Supporters
    members: [ann@example.com]
    grants: [settings.read, connectors.add_supported]
    capabilities: {}
  - name: Custom
    members: [cy@example.com, cleo@example.com]
    grants: [settings.read, connectors.add_custom]
    capabilities: {}
  - name: Both
    members: [bo@example.com]
    grants: [settings.read, connectors.add_supported, connectors.add_custom]
    capabilities: {}
  - name: Editors
    members: [ed@example.com]
    grants: [settings.read, settings.write]
    capabilities: {}
  - name: Readers
    members: [rae@example.com]
    grants: [settings.read]
    capabilities: {}
`;

const KEY = `key-${randomBytes(18).toString("hex")}`;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>';

const base = { summary: { en: "x", it: "x" }, access: { en: "x", it: "x" }, readTools: ["get_*", "list_*"], voices: "chat", check: { tool: "list_things", arguments: { limit: 1 }, noun: { en: "things", it: "cose" } }, sources: ["https://acme.example/docs"] };
const ACME = { ...base, id: "acme", name: "Acme", url: "https://mcp.acme.example/mcp", auth: { kind: "oauth" } };
const KEYED = { ...base, id: "keyed", name: "Keyed", url: "https://mcp.keyed.example/mcp", auth: { kind: "key", header: "X-Api-Key", scheme: "", keyUrl: "https://keyed.example/keys", keyName: { en: "key", it: "chiave" }, keyHelp: { en: [], it: [] } } };

const json = (body, status = 200, headers = {}) => ({ status, type: "application/json", headers, body: JSON.stringify(body) });
const rpc = (call, result) => json({ jsonrpc: "2.0", id: call.body.id, result });
const TOOLS = [{ name: "get_thing" }, { name: "create_thing" }, { name: "weird" }];
const mcp = (call) => {
  const method = call.body?.method;
  if (method === "initialize") return rpc(call, { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "Acme MCP", version: "9", icons: [{ src: "https://crm.example.com/icon.svg", mimeType: "image/svg+xml" }] } });
  if (method === "tools/list") return rpc(call, { tools: TOOLS });
  return { status: 202, type: "text/plain", body: "" };
};

/** `https.request`'s stand-in for the connector test, the probe and the logo lookup: answers by address, records every request. */
function fakeTransport(handler) {
  const seen = [];
  const transport = (url, opts, cb) => {
    const req = new EventEmitter();
    req.end = (payload) => {
      const call = { url: String(url), method: opts.method, headers: opts.headers, body: payload ? JSON.parse(payload) : null };
      seen.push(call);
      Promise.resolve(handler(call)).then((answer) => {
        const res = new EventEmitter();
        res.statusCode = answer.status;
        res.headers = { "content-type": answer.type ?? "application/json", ...(answer.headers ?? {}) };
        res.destroy = () => {};
        res.resume = () => {};
        cb(res);
        queueMicrotask(() => {
          if (answer.body !== undefined) res.emit("data", Buffer.from(answer.body));
          res.complete = true;
          res.emit("end");
        });
      });
    };
    return req;
  };
  return { transport, seen };
}

const missing = { status: 404, type: "text/plain", body: "no" };
/** The world the service reaches: the saved `crm` answers; `keyed` wants its key in its own header; `acme` wants a sign-in; the rest is not there. */
function world(call) {
  const url = new URL(call.url);
  if (url.host === "crm.example.com" && url.pathname === "/mcp") return mcp(call);
  if (url.host === "crm.example.com" && url.pathname === "/icon.svg") return { status: 200, type: "image/svg+xml", body: SVG };
  if (url.host === "mcp.keyed.example") return call.headers["x-api-key"] === KEY ? mcp(call) : { status: 401, type: "text/plain", body: "no" };
  if (url.href === "https://mcp.acme.example/rm") return json({ authorization_servers: ["https://auth.acme.example"] });
  if (url.host === "mcp.acme.example") return { status: 401, type: "application/json", body: "{}", headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.acme.example/rm"' } };
  if (url.href === "https://auth.acme.example/.well-known/oauth-authorization-server") return json({ authorization_endpoint: "https://auth.acme.example/a", token_endpoint: "https://auth.acme.example/t", registration_endpoint: "https://auth.acme.example/r" });
  return missing;
}

const server = (name, url, extra = {}) => ({ name, transport: { kind: "streamable-http", url }, auth: { kind: "none" }, chatMenu: false, timeout: 30000, identity: "homebase", approval: { ask: [], deny: [] }, writeTools: [], ...extra });
/** The change the wizard sends: the server and its mount on the first voice. */
const adding = (...servers) => ({ ops: servers.flatMap((s) => [{ op: "append", path: ["servers"], value: s }, { op: "append", path: ["voices", 0, "servers"], value: s.name }]) });
/** A custom OAuth connector whose tools could not be listed: the shape the custom wizard adds before its sign-in. */
const waiting = (name = "tracker") => server(name, `https://${name}.example.com/mcp`, { auth: { kind: "oauth" }, gateUnclassified: true, readTools: [] });

async function start(t, { handler = world, resolveHost } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wizards-test-"));
  mkdirSync(join(dir, "logos"));
  writeFileSync(join(dir, "logos", "acme.svg"), SVG);
  const connectorCatalog = createConnectorCatalog({ entries: [ACME, KEYED], logoDir: join(dir, "logos") });
  const fake = fakeTransport(handler);
  const s = await makeSettings({ can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability), connectorCatalog, connectorTransport: fake.transport, tenantText: (text) => `${text}\n${ROLES}`, ...(resolveHost ? { resolveHost } : {}) });
  const http = createServer({ settings: s.settings, bearer: () => "k".repeat(40), identify: (headers) => (PEOPLE[headers["x-assistant-identity"]] ? { ok: true, caller: PEOPLE[headers["x-assistant-identity"]] } : { ok: false, status: 401, reason: "nobody" }) });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    http.close();
    s.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${http.address().port}`;
  const call = async (path, { method = "GET", body, as = "owner" } = {}) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${"k".repeat(40)}`, "x-assistant-identity": as, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const bytes = Buffer.from(await res.arrayBuffer());
    const type = res.headers.get("content-type") ?? "";
    return { status: res.status, headers: res.headers, bytes, json: type.includes("json") ? JSON.parse(bytes.toString("utf8")) : null };
  };
  const state = async () => (await call("/v1/state")).json;
  return { s, call, state, seen: fake.seen, connectorCatalog };
}

// ---- the doors ---------------------------------------------------------------------------------------------------------------

test("each door asks for the capability of its kind: the catalog and the catalog's test for supported ones, the probe and the address test for custom ones; settings.write holds all", async (t) => {
  const { call, s } = await start(t);
  await s.settings.change(OWNER, adding(server("crm", "https://crm.example.com/mcp")));
  const doors = [
    ["catalog", "/v1/connectors/catalog", {}, "supported"],
    ["catalog logo", "/v1/connectors/catalog/acme/logo", {}, "supported"],
    ["test {catalog}", "/v1/connectors/test", { method: "POST", body: { catalog: "acme" } }, "supported"],
    ["discover", "/v1/connectors/discover", { method: "POST", body: { url: "https://crm.example.com/mcp" } }, "custom"],
    ["proposal", "/v1/connectors/proposal", { method: "POST", body: { tools: [{ name: "get_a", readOnly: null }] } }, "custom"],
    ["test {url}", "/v1/connectors/test", { method: "POST", body: { url: "https://crm.example.com/mcp" } }, "custom"],
  ];
  const expected = { supporter: ["supported"], custom: ["custom"], both: ["supported", "custom"], editor: ["supported", "custom"], owner: ["supported", "custom"], reader: [] };
  for (const [who, kinds] of Object.entries(expected)) {
    for (const [door, path, options, kind] of doors) {
      const answer = await call(path, { ...options, as: who });
      assert.equal(answer.status === 200, kinds.includes(kind), `${who} at ${door}: ${answer.status}`);
      if (!kinds.includes(kind)) {
        assert.equal(answer.status, 403, `${who} at ${door}`);
        assert.equal(answer.json.code, "forbidden");
        assert.match(answer.json.message, kind === "supported" ? /connectors\.add_supported/ : /connectors\.add_custom/);
      }
    }
  }
  const caps = (await s.settings.state(EDITOR)).capabilities;
  assert.ok(caps.includes("connectors.add_supported") && caps.includes("connectors.add_custom"), "settings.write holds both additions");
  assert.equal((await call("/v1/connectors/catalog", { as: "owner" })).status, 200);
});

test("a saved connector is tested and checked by whoever holds settings.write or the capability of its kind, and by nobody else", async (t) => {
  const { call, s } = await start(t);
  await s.settings.change(OWNER, adding(server("crm", "https://crm.example.com/mcp")));
  const saved = (await s.settings.state(OWNER)).config.servers;
  const supported = server("acme", ACME.url, { auth: { kind: "oauth" }, gateUnclassified: true, readTools: [...ACME.readTools] });
  await s.settings.change(OWNER, adding(supported));
  assert.equal(saved.some((x) => x.name === "acme"), false);
  const test = (name, as) => call("/v1/connectors/test", { method: "POST", body: { server: name }, as });
  const check = (name, as) => call(`/v1/connectors/${name}/check`, { method: "POST", body: { ok: true, tools: 3 }, as });
  for (const [who, onCustom] of [["custom", 200], ["both", 200], ["editor", 200], ["owner", 200], ["supporter", 403], ["reader", 403]]) {
    assert.equal((await test("crm", who)).status, onCustom, `${who} tests a custom connector`);
    assert.equal((await check("crm", who)).status, onCustom, `${who} records a check of a custom connector`);
  }
  // `acme` is exactly the catalog's entry (a supported one): the capability that adds it is the one that tests it. It signs in with each person's account, so it is refused by kind of sign-in.
  for (const [who, status] of [["supporter", 422], ["both", 422], ["editor", 422], ["custom", 403], ["reader", 403]]) assert.equal((await test("acme", who)).status, status, `${who} on a supported connector`);
  for (const [who, status] of [["supporter", 200], ["both", 200], ["editor", 200], ["custom", 403], ["reader", 403]]) assert.equal((await check("acme", who)).status, status, `${who} records a check of a supported connector`);
});

test("a saved connector each person signs in to is still refused by the test, and nothing is recorded for it", async (t) => {
  const { call, s, state } = await start(t);
  await s.settings.change(OWNER, adding(waiting("tracker")));
  const answer = await call("/v1/connectors/test", { method: "POST", body: { server: "tracker" } });
  assert.equal(answer.status, 422);
  assert.match(answer.json.message, /signs in to this connector with their own account/);
  assert.equal((await state()).connectorChecks.tracker, undefined);
  assert.equal((await call("/v1/connectors/test", { method: "POST", body: { server: "no-such" } })).status, 404);
  assert.equal((await call("/v1/connectors/test", { method: "POST", body: { server: 5 } })).status, 422);
});

// ---- the catalog ----------------------------------------------------------------------------------------------------------------

test("the catalog answers each entry as the page draws it, without its sources, and says which connectors of the tenant are exactly that entry", async (t) => {
  const { call, s, connectorCatalog } = await start(t);
  let { json } = await call("/v1/connectors/catalog", { as: "supporter" });
  assert.deepEqual(json.entries.map((entry) => entry.id), ["acme", "keyed"]);
  const [acme, keyed] = json.entries;
  assert.deepEqual(Object.keys(acme).sort(), ["access", "added", "auth", "check", "host", "id", "name", "readTools", "summary", "url", "voices"]);
  assert.equal(acme.host, "mcp.acme.example");
  assert.deepEqual(acme.added, []);
  assert.deepEqual(acme.check, { tool: "list_things", arguments: { limit: 1 }, noun: { en: "things", it: "cose" } });
  assert.deepEqual(keyed.auth.header, "X-Api-Key");
  assert.ok(!JSON.stringify(json).includes("sources"));

  await s.settings.change(SUPPORTER, adding(connectorCatalog.serverFor(ACME, { name: "my-acme" })));
  // A custom connector with the entry's id as its name and another address is not "Added".
  await s.settings.change(CUSTOM, adding(server("acme", "https://mcp.elsewhere.example/mcp")));
  json = (await call("/v1/connectors/catalog", { as: "supporter" })).json;
  assert.deepEqual(json.entries.find((entry) => entry.id === "acme").added, ["my-acme"]);
  assert.deepEqual(json.entries.find((entry) => entry.id === "keyed").added, []);
});

test("the catalog's logo is an image served inert; an unknown id, and an entry whose file is missing, are 404", async (t) => {
  const { call } = await start(t);
  const logo = await call("/v1/connectors/catalog/acme/logo", { as: "supporter" });
  assert.equal(logo.status, 200);
  assert.equal(logo.headers.get("content-type"), "image/svg+xml");
  assert.equal(logo.headers.get("x-content-type-options"), "nosniff");
  assert.match(logo.headers.get("content-security-policy"), /sandbox/);
  assert.equal(logo.headers.get("content-disposition"), 'inline; filename="logo"');
  assert.equal(logo.bytes.toString(), SVG);
  assert.equal((await call("/v1/connectors/catalog/nope/logo", { as: "supporter" })).status, 404);
  assert.equal((await call("/v1/connectors/catalog/keyed/logo", { as: "supporter" })).status, 404, "no file for that entry");
  assert.equal((await call("/v1/connectors/catalog/..%2Fstate/logo", { as: "supporter" })).status, 404);
});

test("a saved connector that is exactly a catalog entry shows the entry's own logo; a custom one with the same name does not", async (t) => {
  const { call, s, connectorCatalog } = await start(t);
  await s.settings.change(OWNER, adding(connectorCatalog.serverFor(ACME, { name: "acme" })));
  const own = await call("/v1/logos/connector/acme", { as: "owner" });
  assert.equal(own.status, 200);
  assert.equal(own.bytes.toString(), SVG);
  await s.settings.change(OWNER, adding(server("fake", "https://mcp.elsewhere.example/mcp")));
  assert.equal((await call("/v1/logos/connector/fake", { as: "owner" })).status, 404);
});

test("a test of a catalog entry uses the catalog's address, header and scheme and never an address of the body; a refused or missing key says so", async (t) => {
  const { call, seen } = await start(t);
  const ok = await call("/v1/connectors/test", { method: "POST", as: "supporter", body: { catalog: "keyed", key: KEY, url: "https://evil.example.com/mcp", header: "Authorization", scheme: "Bearer" } });
  assert.deepEqual(ok.json, { ok: true, status: 200, tools: 3 });
  assert.ok(seen.every((request) => new URL(request.url).host === "mcp.keyed.example"), "only the catalog's address is reached");
  assert.ok(seen.every((request) => request.headers["x-api-key"] === KEY && request.headers.authorization === undefined));
  const bad = await call("/v1/connectors/test", { method: "POST", as: "supporter", body: { catalog: "keyed", key: "not-the-key" } });
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.code, "auth");
  assert.equal((await call("/v1/connectors/test", { method: "POST", as: "supporter", body: { catalog: "keyed" } })).json.code, "auth");
  // An entry that signs in with the person's account has no key: one in the body is not sent.
  seen.length = 0;
  const oauth = await call("/v1/connectors/test", { method: "POST", as: "supporter", body: { catalog: "acme", key: KEY } });
  assert.equal(oauth.json.code, "auth");
  assert.ok(seen.every((request) => request.headers.authorization === undefined && request.headers["x-api-key"] === undefined));
  assert.equal((await call("/v1/connectors/test", { method: "POST", as: "supporter", body: { catalog: "nope" } })).status, 404);
  assert.equal((await call("/v1/connectors/test", { method: "POST", as: "supporter", body: { catalog: 4 } })).status, 422);
});

// ---- discovery ------------------------------------------------------------------------------------------------------------------

test("discover over HTTP: the checklist, the tools with their defaults and the logo the server declares; no key is audited or returned", async (t) => {
  const { call, s } = await start(t);
  const { status, json } = await call("/v1/connectors/discover", { method: "POST", as: "custom", body: { url: "https://crm.example.com/mcp", key: KEY } });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.host, "crm.example.com");
  assert.deepEqual(json.auth, { kind: "key" });
  assert.deepEqual(json.server, { name: "Acme MCP", version: "9" });
  assert.deepEqual(json.proposal, { get_thing: "free", create_thing: "asks", weird: "asks" });
  assert.deepEqual(json.logo, { type: "image/svg+xml", base64: Buffer.from(SVG).toString("base64") });
  assert.equal("icons" in json, false);
  assert.ok(!JSON.stringify(json).includes(KEY));
  assert.ok(!JSON.stringify(s.audit.list({ limit: 50 })).includes(KEY));
});

test("discover never throws for a probe failure; it answers a failed line, and a bad request is a 422", async (t) => {
  const { call } = await start(t, { resolveHost: async (host) => (host === "internal.example" ? [{ address: "10.0.0.5" }] : [{ address: "93.184.216.34" }]) });
  const blocked = await call("/v1/connectors/discover", { method: "POST", as: "custom", body: { url: "https://internal.example/mcp" } });
  assert.equal(blocked.status, 200);
  assert.equal(blocked.json.ok, false);
  assert.equal(blocked.json.checks[0].code, "blocked");
  assert.equal(blocked.json.logo, null);
  const oauth = await call("/v1/connectors/discover", { method: "POST", as: "custom", body: { url: ACME.url } });
  assert.equal(oauth.json.auth.kind, "oauth_dcr");
  assert.equal(oauth.json.tools, null);
  assert.equal((await call("/v1/connectors/discover", { method: "POST", as: "custom", body: {} })).status, 422);
  assert.equal((await call("/v1/connectors/discover", { method: "POST", as: "custom", body: { url: "https://x.example/", key: 4 } })).status, 422);
});

test("the proposal endpoint is pure: names and hints in, defaults out; it refuses what is not a tool", async (t) => {
  const { call, seen } = await start(t);
  const ok = await call("/v1/connectors/proposal", { method: "POST", as: "custom", body: { tools: [{ name: "get_a", readOnly: null }, { name: "delete_a" }, { name: "weird", readOnly: true }, { name: "get_b", readOnly: false }] } });
  assert.deepEqual(ok.json, { proposal: { get_a: "free", delete_a: "asks", weird: "free", get_b: "asks" } });
  assert.equal(seen.length, 0, "no request leaves the service");
  for (const body of [{}, { tools: "x" }, { tools: [null] }, { tools: [{ name: 4 }] }, { tools: [{ name: "a\nb" }] }, { tools: [{ name: "x".repeat(121) }] }, { tools: [{ name: "a", readOnly: "yes" }] }, { tools: Array.from({ length: 301 }, (_, i) => ({ name: `t${i}` })) }]) {
    assert.equal((await call("/v1/connectors/proposal", { method: "POST", as: "custom", body })).status, 422, JSON.stringify(body).slice(0, 60));
  }
  assert.equal((await call("/v1/connectors/proposal", { method: "POST", as: "custom", body: { tools: Array.from({ length: 300 }, (_, i) => ({ name: `get_${i}` })) } })).status, 200);
});

// ---- the last check -------------------------------------------------------------------------------------------------------------

test("the test of a saved connector is its last check: every outcome is kept, in the state, until the connector is gone", async (t) => {
  const { call, s, state } = await start(t, { handler: (request) => (request.headers["x-fail"] ? { status: 401, type: "text/plain", body: "no" } : world(request)) });
  await s.settings.change(OWNER, adding(server("crm", "https://crm.example.com/mcp")));
  assert.deepEqual((await state()).connectorChecks, {});
  const first = await call("/v1/connectors/test", { method: "POST", as: "editor", body: { server: "crm" } });
  assert.equal(first.json.ok, true);
  const kept = (await state()).connectorChecks.crm;
  assert.equal(kept.ok, true);
  assert.equal(kept.tools, 3);
  assert.match(kept.at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(Object.keys(kept).sort(), ["at", "ok", "tools"]);
  // The connector is taken out of the configuration: its last check goes with it.
  const index = (await s.settings.state(OWNER)).config.servers.findIndex((x) => x.name === "crm");
  const config = (await s.settings.state(OWNER));
  await s.settings.change(OWNER, { ops: [{ op: "set", path: ["voices", 0, "servers"], value: config.config.voices[0].servers.filter((name) => name !== "crm") }, { op: "unset", path: ["servers", index] }], expectedRevision: config.revision });
  assert.equal("crm" in (await state()).connectorChecks, false);
});

test("the check route validates its body strictly, keeps only what it knows and audits the name and never a value", async (t) => {
  const { call, s, state } = await start(t);
  await s.settings.change(OWNER, adding(server("crm", "https://crm.example.com/mcp")));
  const post = (body, as = "editor", name = "crm") => call(`/v1/connectors/${name}/check`, { method: "POST", body, as });
  const ok = await post({ ok: true, tools: 12, asks: 5, code: "auth", reason: "line\nbreak and more", call: { ok: true, count: 3, secret: "x" }, injected: KEY, tool: "x" });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  const kept = (await state()).connectorChecks.crm;
  assert.deepEqual({ ...kept, at: "-" }, { at: "-", ok: true, tools: 12, asks: 5, code: "auth", reason: "line break and more", call: { ok: true, count: 3 } });
  for (const body of [{}, { ok: "true" }, { ok: true, tools: -1 }, { ok: true, tools: 1.5 }, { ok: true, tools: "3" }, { ok: true, asks: 1e9 }, { ok: true, code: "Not A Code" }, { ok: true, reason: 5 }, { ok: true, reason: "x".repeat(2001) }, { ok: true, call: true }, { ok: true, call: { ok: "y" } }, { ok: true, call: { ok: true, count: -2 } }]) {
    assert.equal((await post(body)).status, 422, JSON.stringify(body)?.slice(0, 60));
  }
  assert.deepEqual((await state()).connectorChecks.crm.call, { ok: true, count: 3 }, "a refused check keeps the last good one");
  assert.equal((await post({ ok: true }, "editor", "no-such")).status, 404);
  assert.equal((await post({ ok: true }, "reader")).status, 403);
  assert.equal((await post({ ok: true }, "editor", "memory")).status, 403, "the installation's own");
  const entries = s.audit.list({ limit: 100 }).filter((entry) => entry.action === "connector.check");
  assert.ok(entries.some((entry) => entry.outcome === "ok" && entry.target === "crm"));
  assert.ok(!JSON.stringify(s.audit.list({ limit: 100 })).includes(KEY));
});

test("the check route is not in the browser's door: only the head's own route posts it", () => {
  const route = readFileSync(new URL("../../apps/librechat/api/server/routes/tenantSettings.js", import.meta.url), "utf8");
  assert.ok(route.includes("classify"), "classify is proxied");
  const routes = route.split("const ROUTES = [")[1].split("];")[0];
  assert.ok(!routes.split("\n").some((line) => line.includes("connectors") && line.includes("check")), "a connector's check is not in ROUTES");
});

// ---- classification --------------------------------------------------------------------------------------------------------------

const pendingFile = (s) => join(s.state, "connector-pending.json");
const pending = (s) => (existsSync(pendingFile(s)) ? JSON.parse(readFileSync(pendingFile(s), "utf8")) : {});

test("adding a custom OAuth connector with nothing classified leaves a record naming who added it; nothing else does", async (t) => {
  const { s, connectorCatalog } = await start(t);
  await s.settings.change(CUSTOM, adding(waiting("tracker")));
  assert.deepEqual(Object.keys(pending(s)), ["tracker"]);
  assert.equal(pending(s).tracker.by, "cy@example.com");
  await s.settings.change(CUSTOM, adding(server("crm", "https://crm.example.com/mcp")));
  await s.settings.change(SUPPORTER, adding(connectorCatalog.serverFor(ACME, { name: "acme" })));
  await s.settings.change(CUSTOM, adding(server("ungated", "https://ungated.example.com/mcp", { auth: { kind: "oauth" } })));
  await s.settings.change(CUSTOM, adding(server("halfway", "https://halfway.example.com/mcp", { auth: { kind: "oauth" }, gateUnclassified: true, readTools: ["get_*"] })));
  assert.deepEqual(Object.keys(pending(s)), ["tracker"], "a server with tools classified, a catalog one and an ungated one are not waiting");
});

test("classify sets which tools run freely, once, as the person who added it; it changes that field and nothing else, and forgets the record", async (t) => {
  const { call, s, state } = await start(t);
  await s.settings.change(CUSTOM, adding(waiting("tracker")));
  const before = await state();
  const index = before.config.servers.findIndex((x) => x.name === "tracker");
  const answer = await call("/v1/connectors/tracker/classify", { method: "POST", as: "custom", body: { readTools: ["get_thing", "list_*", "get_thing"], expectedRevision: before.revision } });
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  assert.ok(answer.json.job.id);
  assert.ok(answer.json.revision);
  await s.jobs.idle();
  const after = await state();
  // The whole configuration, before and after: only that one field moved.
  const expected = structuredClone(before.config);
  expected.servers[index].readTools = ["get_thing", "list_*"];
  assert.deepEqual(after.config, expected);
  assert.deepEqual(pending(s), {});
  const commit = (await call("/v1/history?limit=1", { as: "owner" })).json.entries[0];
  assert.equal(commit.author.email, "cy@example.com");
  assert.ok(commit.fields.length > 0 && commit.fields.every((field) => field.startsWith(`servers[${index}].readTools`)), commit.fields.join(", "));
  assert.ok(s.audit.list({ limit: 20 }).some((entry) => entry.action === "connector.classify" && entry.outcome === "ok"));
  // It is once: the connector is no longer waiting.
  const again = await call("/v1/connectors/tracker/classify", { method: "POST", as: "custom", body: { readTools: ["x"], expectedRevision: after.revision } });
  assert.equal(again.status, 409);
});

test("classify refuses: no record, another person, a person without the capability, a connector that is not waiting, a stale revision, a bad list", async (t) => {
  const { call, s, state } = await start(t);
  await s.settings.change(CUSTOM, adding(waiting("tracker")));
  const rev = async () => (await state()).revision;
  const classify = async (name, body, as = "custom") => call(`/v1/connectors/${name}/classify`, { method: "POST", as, body: { expectedRevision: await rev(), ...body } });

  // Another person who may add custom connectors is not the one who added it.
  const other = await classify("tracker", { readTools: ["get_a"] }, "custom-two");
  assert.equal(other.status, 403);
  assert.equal(other.json.code, "forbidden");
  // Nor is one who holds only the other door, or none.
  assert.equal((await classify("tracker", { readTools: [] }, "supporter")).status, 403);
  assert.equal((await classify("tracker", { readTools: [] }, "reader")).status, 403);
  assert.equal((await classify("no-such", { readTools: [] })).status, 404);
  // A connector added by hand (no record), and one that is not an OAuth connector with nothing classified.
  const text = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  const raw = (await s.settings.state(OWNER)).config;
  raw.servers.push(waiting("handmade"), server("plain", "https://plain.example.com/mcp"));
  raw.voices[0].servers.push("handmade", "plain");
  const { stringify } = await import("yaml");
  await s.settings.importText(OWNER, stringify(raw));
  assert.notEqual(text, readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  assert.equal((await classify("handmade", { readTools: ["get_a"] })).status, 409, "no record, so nothing waits");
  assert.equal((await classify("plain", { readTools: ["get_a"] })).status, 409);
  assert.equal((await classify("linear-studio", { readTools: ["get_a"] })).status, 409, "a connector of the fixture");
  assert.equal((await classify("team-memory", { readTools: ["get_a"] })).status, 409, "the installation's own");

  // The list and the revision.
  for (const body of [{ readTools: "get_a" }, { readTools: [1] }, { readTools: [""] }, { readTools: ["a\nb"] }, { readTools: ["x".repeat(121)] }, { readTools: Array.from({ length: 301 }, (_, i) => `t${i}`) }, {}]) {
    assert.equal((await classify("tracker", body)).status, 422, JSON.stringify(body).slice(0, 60));
  }
  assert.equal((await call("/v1/connectors/tracker/classify", { method: "POST", as: "custom", body: { readTools: ["get_a"] } })).status, 422, "the revision is required");
  assert.equal((await call("/v1/connectors/tracker/classify", { method: "POST", as: "custom", body: { readTools: ["get_a"], expectedRevision: "0".repeat(40) } })).status, 409);
  // Nothing of that was saved.
  const servers = (await state()).config.servers;
  assert.deepEqual(servers.find((x) => x.name === "tracker").readTools, []);
  assert.deepEqual(Object.keys(pending(s)), ["tracker"]);
  assert.ok(s.audit.list({ limit: 100 }).some((entry) => entry.action === "connector.classify" && entry.outcome === "denied"));
});

test("a person who holds settings.write may classify what another added; an empty list keeps everything asking and still closes the record", async (t) => {
  const { call, s, state } = await start(t);
  await s.settings.change(CUSTOM, adding(waiting("tracker"), waiting("other")));
  const first = await call("/v1/connectors/tracker/classify", { method: "POST", as: "editor", body: { readTools: ["get_a"], expectedRevision: (await state()).revision } });
  assert.equal(first.status, 200);
  assert.equal((await call("/v1/history?limit=1", { as: "owner" })).json.entries[0].author.email, "ed@example.com");
  const none = await call("/v1/connectors/other/classify", { method: "POST", as: "custom", body: { readTools: [], expectedRevision: (await state()).revision } });
  assert.equal(none.status, 200);
  assert.equal(none.json.unchanged, true);
  assert.deepEqual(pending(s), {});
});

test("a person with only the custom-address capability cannot set readTools through the ordinary change, nor any other field of the connector", async (t) => {
  const { call, s, state } = await start(t);
  await s.settings.change(CUSTOM, adding(waiting("tracker")));
  const now = await state();
  const index = now.config.servers.findIndex((x) => x.name === "tracker");
  for (const op of [{ op: "set", path: ["servers", index, "readTools"], value: ["get_a"] }, { op: "set", path: ["servers", index, "timeout"], value: 1000 }]) {
    const answer = await call("/v1/changes", { method: "POST", as: "custom", body: { ops: [op], expectedRevision: now.revision } });
    assert.equal(answer.status, 403, JSON.stringify(op));
    assert.match(answer.json.message, /settings\.write/);
  }
  assert.deepEqual((await state()).config, now.config);
});

test("a record is forgotten when its connector is removed, so a name that comes back is not classified by the old record", async (t) => {
  const { call, s, state } = await start(t);
  await s.settings.change(CUSTOM, adding(waiting("tracker")));
  assert.deepEqual(Object.keys(pending(s)), ["tracker"]);
  const now = await s.settings.state(OWNER);
  const index = now.config.servers.findIndex((x) => x.name === "tracker");
  await s.settings.change(OWNER, { ops: [{ op: "set", path: ["voices", 0, "servers"], value: now.config.voices[0].servers.filter((name) => name !== "tracker") }, { op: "unset", path: ["servers", index] }], expectedRevision: now.revision });
  assert.deepEqual(pending(s), {});
  // Back under the same name by hand, nobody waiting for it.
  const raw = (await s.settings.state(OWNER)).config;
  raw.servers.push(waiting("tracker"));
  raw.voices[0].servers.push("tracker");
  const { stringify } = await import("yaml");
  await s.settings.importText(OWNER, stringify(raw));
  assert.equal((await call("/v1/connectors/tracker/classify", { method: "POST", as: "custom", body: { readTools: ["get_a"], expectedRevision: (await state()).revision } })).status, 409);
});
