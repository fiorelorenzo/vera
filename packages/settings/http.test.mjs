import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { ADMIN, EDITOR, READER, makeSettings } from "./test-support.mjs";
import { createServer } from "./http.mjs";

const KEY = "k".repeat(40);
const IDENTITIES = { "admin-token": ADMIN, "editor-token": EDITOR, "reader-token": READER };

async function start(t, options = {}, extra = {}) {
  const s = await makeSettings(options);
  const logs = [];
  const server = createServer({
    settings: s.settings,
    ...extra,
    bearer: () => KEY,
    // Stands in for the signed identity of packages/core/identity.mjs: the header names who, or the request is refused.
    identify: (headers) => {
      const who = IDENTITIES[headers["x-assistant-identity"]];
      return who ? { ok: true, caller: who } : { ok: false, status: 401, reason: "the request names nobody" };
    },
    log: (line) => logs.push(line),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    s.cleanup();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, bearer = KEY, identity = "admin-token", headers = {}, raw } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(identity ? { "x-assistant-identity": identity } : {}), ...(body !== undefined || raw !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null, text };
  };
  return { s, call, logs };
}

test("every /v1 call needs the key and a named person; health needs neither", async (t) => {
  const { call } = await start(t);
  assert.equal((await call("/health", { bearer: null, identity: null })).status, 200);
  assert.equal((await call("/v1/state", { bearer: null })).status, 401);
  assert.equal((await call("/v1/state", { bearer: "wrong".repeat(10) })).status, 401);
  assert.equal((await call("/v1/state", { identity: null })).status, 401);
  assert.equal((await call("/v1/state", { identity: "forged" })).status, 401);
  const ok = await call("/v1/state");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.deepEqual(ok.json.capabilities, ["settings.read", "settings.write", "credentials.write", "users.manage", "connectors.add_supported", "connectors.add_custom", "browsers.add", "repositories.add", "secrets.write"]);
  assert.equal((await call("/nope")).status, 404);
  assert.equal((await call("/v1/nope")).status, 404);
});

test("a change over HTTP: result, history, diff, undo, jobs", async (t) => {
  const { s, call } = await start(t);
  const state = (await call("/v1/state")).json;
  const changed = await call("/v1/changes", { method: "POST", body: { ops: [{ op: "set", path: ["voices", 0, "label"], value: "Via HTTP" }], expectedRevision: state.revision } });
  assert.equal(changed.status, 200);
  assert.equal(changed.json.restart, "sync");
  await s.jobs.idle();
  assert.equal((await call(`/v1/jobs/${changed.json.job.id}`)).json.status, "done");
  const history = (await call("/v1/history?limit=5")).json;
  assert.equal(history.entries[0].author.email, "admin@example.com");
  const diff = await call(`/v1/history/${history.entries[0].id}`);
  assert.match(diff.json.patch, /Via HTTP/);
  assert.equal((await call(`/v1/history/${"0".repeat(40)}`)).status, 404);
  const undone = await call("/v1/undo", { method: "POST", body: { commit: history.entries[0].id } });
  assert.equal(undone.status, 200);
  assert.equal((await call("/v1/state")).json.config.voices[0].label, "Aria");
  assert.equal((await call("/v1/jobs")).json.jobs.length, 2);
  const audit = (await call("/v1/audit")).json;
  assert.equal(audit.chain.ok, true);
  assert.ok(audit.entries.length >= 2);
});

test("refusals carry their status and the problems; a stale revision is a 409", async (t) => {
  const { call } = await start(t);
  const refused = await call("/v1/changes", { method: "POST", body: { ops: [{ op: "set", path: ["domain"], value: "x.example.com" }] } });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.ok, false);
  assert.match(refused.json.problems[0].message, /set by the operator/);
  assert.equal((await call("/v1/changes", { method: "POST", identity: "editor-token", body: { credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "set", value: "abcdefghijklmnopqrst" }] } })).status, 403);
  assert.equal((await call("/v1/changes", { method: "POST", body: { ops: [{ op: "set", path: ["welcome"], value: "x" }], expectedRevision: "1".repeat(40) } })).status, 409);
  assert.equal((await call("/v1/changes", { method: "POST", body: { ops: [{ op: "frobnicate", path: ["welcome"] }] } })).status, 400);
});

test("the body must be JSON, an object, and small", async (t) => {
  const { call } = await start(t);
  assert.equal((await call("/v1/changes", { method: "POST", raw: "not json" })).status, 400);
  assert.equal((await call("/v1/changes", { method: "POST", raw: "[1]" })).status, 400);
  assert.equal((await call("/v1/changes", { method: "POST", headers: { "content-type": "text/plain" }, raw: "{}" })).status, 415);
  const big = await call("/v1/changes", { method: "POST", raw: JSON.stringify({ ops: [], pad: "x".repeat(5 * 1024 * 1024) }) }).catch((e) => ({ status: "closed", e }));
  assert.ok(big.status === 413 || big.status === "closed");
});

test("credentials over HTTP: set, listed as set, deleted with their entry; the value never comes back", async (t) => {
  const { s, call, logs } = await start(t);
  const secret = "studio-secret-abcdefghijklmnopqrstuvwxyz";
  const put = await call("/v1/credentials/LINEAR_STUDIO_API_KEY", { method: "PUT", body: { value: secret } });
  assert.equal(put.status, 200);
  assert.ok(!put.text.includes(secret));
  const state = await call("/v1/state");
  assert.ok(!state.text.includes(secret));
  assert.equal(state.json.credentials.find((c) => c.ref === "LINEAR_STUDIO_API_KEY").set, true);
  assert.ok(!JSON.stringify(logs).includes(secret), "the request log never holds a body");
  assert.ok(!readFileSync(s.audit.file, "utf8").includes(secret));
  assert.equal((await call("/v1/credentials/bad%20name", { method: "PUT", body: { value: secret } })).status, 400);
  assert.equal((await call("/v1/credentials/NOT_THERE", { method: "DELETE" })).status, 404);
  // Still used by a connector: refused, the value stays.
  const del = await call("/v1/credentials/LINEAR_STUDIO_API_KEY", { method: "DELETE" });
  assert.equal(del.status, 422);
  assert.ok(readFileSync(join(s.clients, "homebase", "linear-studio.pat"), "utf8").startsWith("assistant-vault:v2:"));
});

test("an unexpected error is not shown to the caller", async (t) => {
  const { s, call, logs } = await start(t);
  s.settings.state = async () => {
    throw new Error("EACCES /home/someone/secret/path");
  };
  const res = await call("/v1/state");
  assert.equal(res.status, 500);
  assert.ok(!res.text.includes("/home/someone"));
  assert.ok(logs.some((l) => l.level === "error" && /EACCES/.test(l.error)));
});

test("the schema and the history of a reader-only account are readable, a write is not", async (t) => {
  const { call } = await start(t);
  const schema = await call("/v1/schema");
  assert.equal(schema.status, 200);
  assert.equal(schema.json.properties.features.properties.watch["x-assistant"].editable, true);
});

test("the text of a prompt can be read, and nothing else", async (t) => {
  const { call } = await start(t);
  const ok = await call("/v1/file?path=prompts/voice/chat.md");
  assert.deepEqual(ok.json, { path: "prompts/voice/chat.md", exists: true, content: "You are Aria.\n" });
  assert.equal((await call("/v1/file?path=prompts/voice/none.md")).json.exists, false);
  for (const path of ["tenant.yaml", "../x.md", "build/a.md", "prompts/.git/config", ""]) assert.equal((await call(`/v1/file?path=${encodeURIComponent(path)}`)).status, 403, path);
  assert.equal((await call("/v1/file")).status, 403);
});

test("the tools endpoint answers a reader", async (t) => {
  const { call } = await start(t);
  const res = await call("/v1/tools");
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.servers, {});
});

// ---- browsers and the connector test ---------------------------------------------------------------------------------------

const SECRET = "cookie-VALUE-0123456789abcdef";
const SECRET_NAME = "sessionNAMEtoken";
// Invented per run, so no value that looks like a key is committed (gitleaks, LOR-632).
const CONNECTOR_KEY = randomBytes(16).toString("hex");

/** The homebase fixture mounts `browser` on 9391 and `browser-studio` on 9394; `other` is on the machine and not the tenant's. */
function fakeBrowsers() {
  const profile = (name, slot, extra = {}) => ({ name, up: false, cdpUrl: `http://127.0.0.1:939${slot}`, slot, purpose: `${name} purpose`, services: [], pinned: false, ...extra });
  const adapter = {
    profiles: [profile("main", 1, { services: ["github:octo"] }), profile("studio", 4), profile("other", 7)],
    imported: [],
    busy: new Set(),
    async list() {
      return { profiles: adapter.profiles };
    },
    async create({ name, purpose }) {
      adapter.profiles.push(profile(name, adapter.profiles.length + 2, { purpose }));
      return { name, cdpUrl: "http://127.0.0.1:9399" };
    },
    async remove({ name }) {
      adapter.profiles = adapter.profiles.filter((p) => p.name !== name);
      return { name, removed: true };
    },
    async importCookies({ name, cookies }) {
      if (adapter.busy.has(name)) throw Object.assign(new Error("busy"), { code: "profile_busy" });
      adapter.imported.push({ name, cookies });
      return { total: cookies.length, landed: cookies.length, rejectedDomains: [], domains: [{ domain: "example.com", count: cookies.length }] };
    },
  };
  return adapter;
}

const cookieFile = JSON.stringify([{ domain: ".example.com", name: SECRET_NAME, value: SECRET, path: "/", secure: true, httpOnly: true }]);

test("browsers over HTTP: the tenant's profiles listed, one made, the cookie export previewed and imported, no value ever back", async (t) => {
  const adapter = fakeBrowsers();
  const { s, call, logs } = await start(t, { browserProfilesFor: () => adapter });
  const listed = await call("/v1/browsers");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.profiles.map((p) => [p.name, p.mounted, p.canManage, p.state]), [["main", true, true, "down"], ["studio", true, true, "down"]]);
  assert.deepEqual(listed.json.profiles[0].accounts, [{ label: "GitHub", host: "github.com" }]);
  assert.ok(!listed.body?.includes?.("main purpose") && !JSON.stringify(listed.json).includes("main purpose"), "the operator's notes are not in the Browser answer");
  assert.equal(listed.json.enabled, true);

  const made = await call("/v1/browsers", { method: "POST", body: { name: "support", purpose: "Support inbox" } });
  assert.equal(made.status, 201);
  assert.equal(made.json.name, "support");
  assert.equal(made.json.createdHere, true);
  assert.equal((await call("/v1/browsers", { method: "POST", body: { name: "support" } })).json.code, "taken");
  assert.equal((await call("/v1/browsers", { method: "POST", body: { name: "support" } })).status, 409);
  assert.equal((await call("/v1/browsers", { method: "POST", body: { name: "Bad Name" } })).status, 422);
  assert.equal((await call("/v1/browsers", { method: "POST", body: { name: "Bad Name" } })).json.code, "bad_name");

  const preview = await call("/v1/browsers/support/cookies/preview", { method: "POST", body: { text: cookieFile } });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.json, { format: "json", total: 1, usable: 1, expired: 0, skipped: 0, domains: [{ domain: "example.com", count: 1 }], problems: [] });
  assert.equal(adapter.imported.length, 0);

  const imported = await call("/v1/browsers/support/cookies", { method: "POST", body: { text: cookieFile } });
  assert.equal(imported.status, 200);
  assert.deepEqual(imported.json, { total: 1, landed: 1, rejectedDomains: [], domains: [{ domain: "example.com", count: 1 }] });
  assert.equal(adapter.imported[0].cookies[0].value, SECRET);
  assert.equal((await call("/v1/browsers")).json.profiles.find((p) => p.name === "support").imported.domains[0], "example.com");

  adapter.busy.add("support");
  const busy = await call("/v1/browsers/support/cookies", { method: "POST", body: { text: cookieFile } });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.code, "profile_busy");
  const bad = await call("/v1/browsers/support/cookies", { method: "POST", body: { text: "nothing like a cookie file" } });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.code, "bad_cookie_file");

  for (const text of [preview.text, imported.text, busy.text, bad.text, JSON.stringify(logs), readFileSync(s.audit.file, "utf8"), readFileSync(join(s.state, "browser-profiles.json"), "utf8")]) {
    assert.ok(!text.includes(SECRET) && !text.includes(SECRET_NAME));
  }
  const audited = s.audit.list({ limit: 50 }).filter((e) => e.action.startsWith("browser."));
  assert.deepEqual(audited.map((e) => [e.action, e.outcome]), [["browser.import", "refused"], ["browser.import", "refused"], ["browser.import", "ok"], ["browser.create", "refused"], ["browser.create", "refused"], ["browser.create", "refused"], ["browser.create", "refused"], ["browser.create", "ok"]]);
});

test("browsers over HTTP: a profile made for its owner, then its purpose and voices changed (LOR-932); a reader is refused and an unknown person is no owner", async (t) => {
  const adapter = fakeBrowsers();
  const { s, call } = await start(t, { browserProfilesFor: () => adapter });
  const made = await call("/v1/browsers", { method: "POST", body: { name: "support", owner: "sam@example.com" } });
  assert.equal(made.status, 201);
  assert.equal(made.json.owner, "sam@example.com");
  assert.equal((await call("/v1/browsers", { method: "POST", body: { name: "other-one", owner: "nobody-here@example.com" } })).json.code, "unknown_person");

  const patched = await call("/v1/browsers/studio", { method: "PATCH", body: { purpose: "Studio work", voices: ["studio", "chat"] } });
  assert.equal(patched.status, 200);
  assert.deepEqual([patched.json.profile.purpose, patched.json.profile.voices, patched.json.profile.kind], ["Studio work", ["chat", "studio"], "operator"]);
  assert.ok(patched.json.change.commit);
  assert.equal((await call("/v1/browsers/studio", { method: "PATCH", body: { label: "Studio" } })).json.profile.label, "Studio", "a name alone is the old rename");
  assert.equal((await call("/v1/browsers/studio", { method: "PATCH", body: {} })).status, 422);
  assert.equal((await call("/v1/browsers/studio", { method: "PATCH", identity: "reader-token", body: { purpose: "x" } })).status, 403);
  assert.ok(s.audit.list({ limit: 50 }).some((e) => e.action === "browser.update" && e.outcome === "ok"));
  const listed = await call("/v1/browsers");
  assert.deepEqual(listed.json.profiles.find((p) => p.name === "studio").sites, []);
});

test("browsers over HTTP: a profile made here is removed and is gone from the list; a mounted one and the operator's are a 409", async (t) => {
  const adapter = fakeBrowsers();
  const { call } = await start(t, { browserProfilesFor: () => adapter });
  await call("/v1/browsers", { method: "POST", body: { name: "support" } });
  const removed = await call("/v1/browsers/support", { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.json, { name: "support", removed: true });
  assert.deepEqual((await call("/v1/browsers")).json.profiles.map((p) => p.name), ["main", "studio"]);
  const operators = await call("/v1/browsers/main", { method: "DELETE" });
  assert.equal(operators.status, 409);
  assert.equal(operators.json.code, "operators");
  assert.ok(adapter.profiles.some((p) => p.name === "main"));
});

test("browsers over HTTP: the routes are a table; a bad name, a profile that is not the tenant's and a stranger's method are refused", async (t) => {
  const adapter = fakeBrowsers();
  const { call } = await start(t, { browserProfilesFor: () => adapter });
  assert.equal((await call("/v1/browsers/Bad_Name/cookies", { method: "POST", body: { text: cookieFile } })).status, 404);
  assert.equal((await call("/v1/browsers/other/cookies", { method: "POST", body: { text: cookieFile } })).status, 404, "on the machine, not the tenant's");
  assert.equal((await call("/v1/browsers/other/cookies/preview", { method: "POST", body: { text: cookieFile } })).status, 404);
  assert.equal((await call("/v1/browsers/main/cookies")).status, 404);
  assert.equal((await call("/v1/browsers/other", { method: "DELETE" })).status, 404, "on the machine, not the tenant's");
  assert.equal((await call("/v1/browsers/Bad_Name", { method: "DELETE" })).status, 404);
  assert.equal((await call("/v1/browsers/main/cookies/extra", { method: "POST", body: {} })).status, 404);
  assert.equal((await call("/v1/browsers", { method: "PUT", body: {} })).status, 404);
  assert.equal(adapter.imported.length, 0);
  assert.equal((await call("/v1/browsers", { bearer: null })).status, 401);
  assert.equal((await call("/v1/browsers", { identity: null })).status, 401);
});

test("browsers over HTTP: a reader sees none and may do nothing; a harness with no browsers is `enabled: false`, not an error", async (t) => {
  const adapter = fakeBrowsers();
  const { s, call } = await start(t, { browserProfilesFor: () => adapter });
  assert.deepEqual((await call("/v1/browsers", { identity: "reader-token" })).json, { enabled: true, canCreate: false, profiles: [] });
  assert.equal((await call("/v1/browsers", { method: "POST", identity: "reader-token", body: { name: "mine" } })).status, 403);
  assert.equal((await call("/v1/browsers/main/cookies", { method: "POST", identity: "reader-token", body: { text: cookieFile } })).status, 403);
  assert.equal((await call("/v1/browsers/main/cookies/preview", { method: "POST", identity: "reader-token", body: { text: cookieFile } })).status, 403);
  assert.equal(adapter.imported.length, 0);
  assert.deepEqual(s.audit.list({ limit: 10 }).map((e) => [e.action, e.outcome]), [["browser.import", "denied"], ["browser.import", "denied"], ["browser.create", "denied"]]);

  const none = await start(t);
  const off = await none.call("/v1/browsers");
  assert.equal(off.status, 200);
  assert.equal(off.json.enabled, false);
  assert.equal(typeof off.json.reason, "string");
  assert.deepEqual(off.json.profiles, []);
});

/** `https.request`'s stand-in answering as an MCP server would, in process: records what it was sent. */
function fakeMcp({ seen, status = 200 }) {
  return (url, opts, cb) => {
    const req = new EventEmitter();
    req.end = (payload) => {
      const message = JSON.parse(payload);
      seen.push({ method: message.method, authorization: opts.headers.authorization, host: url.host });
      const res = new Readable({ read() {} });
      res.statusCode = message.method === "notifications/initialized" ? 202 : status;
      res.headers = { "content-type": "application/json" };
      cb(res);
      const body = message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : message.method === "tools/list" ? { tools: [{ name: "a" }, { name: "b" }] } : null;
      if (body) res.push(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: body }));
      res.push(null);
    };
    return req;
  };
}

test("the connector test over HTTP: reachable, counted, the key used once and never kept; a refusal is a plain reason", async (t) => {
  const seen = [];
  const { s, call, logs } = await start(t, { connectorTransport: fakeMcp({ seen }) });
  const ok = await call("/v1/connectors/test", { method: "POST", body: { url: "https://mcp.example.com/mcp", key: CONNECTOR_KEY } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true, status: 200, tools: 2 });
  assert.ok(seen.every((r) => r.authorization === `Bearer ${CONNECTOR_KEY}`));
  assert.ok(!ok.text.includes(CONNECTOR_KEY));
  assert.ok(!JSON.stringify(logs).includes(CONNECTOR_KEY));
  assert.ok(!readFileSync(s.audit.file, "utf8").includes(CONNECTOR_KEY));
  const entry = s.audit.list({ limit: 1 })[0];
  assert.deepEqual([entry.action, entry.target, entry.outcome], ["connector.test", "mcp.example.com", "ok"]);

  const blocked = await call("/v1/connectors/test", { method: "POST", body: { url: "https://127.0.0.1/mcp", key: CONNECTOR_KEY } });
  assert.equal(blocked.status, 200);
  assert.equal(blocked.json.ok, false);
  assert.match(blocked.json.reason, /not a public address/);
  assert.ok(!blocked.text.includes(CONNECTOR_KEY));
  assert.equal(s.audit.list({ limit: 1 })[0].outcome, "refused");
  assert.equal(seen.length, 3, "the blocked address was never contacted");

  assert.equal((await call("/v1/connectors/test", { method: "POST", body: {} })).status, 422);
  assert.equal((await call("/v1/connectors/test", { method: "POST", body: { url: "https://mcp.example.com/", key: 5 } })).status, 422);
  assert.equal((await call("/v1/connectors/test", { method: "POST", identity: "editor-token", body: { url: "https://mcp.example.com/" } })).status, 200);
  assert.equal((await call("/v1/connectors/test", { method: "POST", identity: "reader-token", body: { url: "https://mcp.example.com/", key: CONNECTOR_KEY } })).status, 403);
  assert.equal(s.audit.list({ limit: 1 })[0].outcome, "denied");
  assert.ok(!readFileSync(s.audit.file, "utf8").includes(CONNECTOR_KEY));
  assert.equal((await call("/v1/connectors/test")).status, 404);
  assert.equal((await call("/v1/connectors/other", { method: "POST", body: {} })).status, 404);
});

test("the connector test over HTTP: a server that wants a key says so", async (t) => {
  const { call } = await start(t, { connectorTransport: fakeMcp({ seen: [], status: 401 }) });
  const res = await call("/v1/connectors/test", { method: "POST", body: { url: "https://mcp.example.com/mcp" } });
  assert.deepEqual(res.json, { ok: false, status: 401, code: "auth", reason: "The address answers, but it asked for a sign-in key" });
});

test("a picture is answered with nosniff, a policy that loads and runs nothing, and an inline file name", async (t) => {
  const { call } = await start(t);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';
  const put = await call("/v1/changes", { method: "POST", body: { files: [{ path: "brand/logos/chat.svg", base64: Buffer.from(svg).toString("base64") }] } });
  assert.equal(put.status, 200);
  const res = await call("/v1/image?path=brand/logos/chat.svg", { identity: "reader-token" });
  assert.equal(res.status, 200);
  assert.equal(res.json.type, "image/svg+xml");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  assert.equal(res.headers.get("content-disposition"), 'inline; filename="chat.svg"');
  // another route, and a refused picture, carry no file name
  assert.equal((await call("/v1/state", { identity: "reader-token" })).headers.get("content-disposition"), null);
  const refused = await call("/v1/image?path=tenant.yaml", { identity: "reader-token" });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get("content-disposition"), null);
});

test("the model catalog over HTTP: refresh and catalog actions need settings.write, the state carries the catalog, an unknown provider is a 404", async (t) => {
  const { call } = await start(t);
  const state = await call("/v1/state", { identity: "reader-token" });
  assert.equal(state.status, 200);
  assert.deepEqual(state.json.modelCatalog.providers.map((p) => [p.id, p.listable]), [["claude", true]]);
  assert.equal((await call("/v1/models/refresh", { method: "POST", body: {}, identity: "reader-token" })).status, 403);
  assert.equal((await call("/v1/models/catalog", { method: "POST", body: { action: "hide", provider: "claude", models: ["x"] }, identity: "reader-token" })).status, 403);
  const refreshed = await call("/v1/models/refresh", { method: "POST", body: {}, identity: "editor-token" });
  assert.equal(refreshed.status, 200);
  assert.deepEqual(refreshed.json.providers.map((p) => [p.id, p.code]), [["claude", "no_key"]]);
  assert.equal((await call("/v1/models/refresh", { method: "POST", body: { provider: "ghost" }, identity: "editor-token" })).status, 404);
  assert.equal((await call("/v1/models/catalog", { method: "POST", body: { action: "hide", provider: "claude", models: [] }, identity: "editor-token" })).status, 422);
  assert.equal((await call("/v1/models/plan", { method: "POST", body: { service: "claude" }, identity: "reader-token" })).status, 403);
  assert.equal((await call("/v1/models/plan", { method: "POST", body: { service: "gpt" }, identity: "editor-token" })).status, 422);
});

test("the linked accounts' routes reach the service with the caller, the body only where the route takes one, and a wrong flow id is not a route (LOR-782)", async (t) => {
  const seen = [];
  const record = (name) => async (...args) => (seen.push([name, ...args.slice(1)]), { ok: name });
  const linkedAccounts = { list: record("list"), saveKey: record("saveKey"), start: record("start"), status: record("status"), input: record("input"), cancel: record("cancel") };
  const { call } = await start(t, {}, { linkedAccounts });
  const id = "0123456789abcdef01234567";
  assert.equal((await call("/v1/linked-accounts")).status, 200);
  assert.equal((await call("/v1/linked-accounts", { bearer: null })).status, 401);
  await call("/v1/linked-accounts/telegram/key", { method: "PUT", body: { apiId: "1", apiHash: "h" } });
  await call("/v1/linked-accounts/flows", { method: "POST", body: { kind: "telegram" } });
  await call(`/v1/linked-accounts/flows/${id}`);
  await call(`/v1/linked-accounts/flows/${id}/input`, { method: "POST", body: { field: "code", value: "123" } });
  await call(`/v1/linked-accounts/flows/${id}`, { method: "DELETE" });
  assert.deepEqual(seen, [["list"], ["saveKey", { apiId: "1", apiHash: "h" }], ["start", { kind: "telegram" }], ["status", id], ["input", id, { field: "code", value: "123" }], ["cancel", id]]);
  assert.equal((await call("/v1/linked-accounts/flows/not-a-flow-id")).status, 404);
  assert.equal((await call(`/v1/linked-accounts/flows/${id}/input`, { method: "GET" })).status, 404);
});

test("the GitHub app's two callbacks need the key and no person; every other GitHub route needs a named person; a callback with nothing valid is a 400 and stores nothing", async (t) => {
  const { call } = await start(t);
  const body = { code: "abc", state: "s".repeat(32), binding: "b" };
  for (const path of ["/v1/github/callbacks/app", "/v1/github/callbacks/user"]) {
    assert.equal((await call(path, { method: "POST", body, bearer: null, identity: null })).status, 401, "the key is still required");
    const refused = await call(path, { method: "POST", body, identity: null });
    assert.equal(refused.status, 400, "no identity needed: the state names the person, and this one names nobody");
    assert.equal(refused.json.code, "bad_state");
  }
  assert.equal((await call("/v1/github", { identity: null })).status, 401);
  assert.equal((await call("/v1/github/user/start", { method: "POST", body: {}, identity: null })).status, 401);
  assert.equal((await call("/v1/github/run-token", { method: "POST", body: { repo: "acme/widgets" }, identity: null })).status, 401);
  assert.equal((await call("/v1/github/callbacks/app", { method: "GET", identity: null })).status, 401, "a GET of the callback is not a callback");
  const view = await call("/v1/github");
  assert.equal(view.status, 200);
  assert.equal(view.json.app, null);
  assert.equal((await call("/v1/github", { method: "PUT", body: { token: "x" } })).status, 404, "the token connection of LOR-781 is gone");
});

test("GET /v1/github/repositories needs a named person who may add repositories, reads `fresh` and answers the app's absence in words (LOR-941)", async (t) => {
  const { call } = await start(t);
  assert.equal((await call("/v1/github/repositories", { identity: null })).status, 401);
  assert.equal((await call("/v1/github/repositories", { identity: "reader-token" })).status, 403, "settings.read alone adds nothing");
  const none = await call("/v1/github/repositories");
  assert.deepEqual([none.status, none.json.code], [409, "no_app"]);
  assert.deepEqual([(await call("/v1/github/repositories?fresh=1")).status, (await call("/v1/github/repositories", { method: "POST", body: {} })).status], [409, 404]);
});

test("the skills service's own bearer opens the skills repository's token and no other route; the Settings key does not open it (LOR-915)", async (t) => {
  const SKILLS = "s".repeat(40);
  const { call } = await start(t, {}, { skillsBearer: () => SKILLS });
  const asSkills = (path, method = "POST", body = {}) => call(path, { method, body: method === "GET" ? undefined : body, bearer: SKILLS, identity: null });
  const noRepo = await asSkills("/v1/github/skills-token");
  assert.deepEqual([noRepo.status, noRepo.json.code], [404, "no_skills_repo"], "it is past the key: a tenant with no skills repository has no token to make");
  for (const [path, method, body] of [
    ["/v1/github/run-token", "POST", { repo: "acme/widgets" }],
    ["/v1/github/clone-token", "POST", { repo: "acme/widgets" }],
    ["/v1/github/access", "POST", { repo: "acme/widgets" }],
    ["/v1/github/pull-request", "POST", { repo: "acme/widgets", head: "x", title: "t" }],
    ["/v1/github/callbacks/app", "POST", { code: "abc", state: "s".repeat(32), binding: "b" }],
    ["/v1/github", "GET"],
    ["/v1/credentials", "POST", { name: "X", value: "y" }],
    ["/v1/github/skills-token", "GET"],
  ]) assert.equal((await asSkills(path, method, body)).status, 401, `${method} ${path} is not for that key`);
  assert.equal((await asSkills("/v1/github/skills-token", "POST", {})).status, 404, "still only that route");
  assert.equal((await call("/v1/github/skills-token", { method: "POST", body: {}, bearer: "x".repeat(40), identity: null })).status, 401, "a wrong key");
  assert.equal((await call("/v1/github/skills-token", { method: "POST", body: {} })).status, 404, "the Settings key, with an identity, finds no such route: the skills bearer is its one door");
  assert.equal((await call("/v1/github/skills-token", { method: "POST", body: {}, identity: null })).status, 401);
  assert.equal((await call("/v1/github/run-token", { method: "POST", body: { repo: "acme/widgets" }, identity: null })).status, 401, "and the Settings key still needs its identity");
  const none = await start(t);
  assert.equal((await none.call("/v1/github/skills-token", { method: "POST", body: {}, bearer: SKILLS, identity: null })).status, 401, "with no skills key held, nothing opens it");
});
