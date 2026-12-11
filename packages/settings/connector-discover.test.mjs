// LOR-773: the probe behind the custom connector wizard, against a transport that answers by address (no network), and the classification of tools.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { classifyTools, createDiscover, metadataCandidates, nameWords, parseChallenges, resourceMetadataOf, shapeTools } from "./connector-discover.mjs";

const KEY = `key-${randomBytes(18).toString("hex")}`;
const SERVER = "https://mcp.example.com/mcp";
const PRIVATE_HOSTS = new Set(["internal.example", "10.0.0.5", "metadata.example"]);
const resolveHost = async (host) => (PRIVATE_HOSTS.has(host) ? [{ address: "10.0.0.5", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]);

const json = (body, status = 200, headers = {}) => ({ status, type: "application/json", headers, body: JSON.stringify(body) });
const missing = () => ({ status: 404, type: "text/plain", body: "not here" });

/** A stand-in for `https.request` that answers by what `handler({ url, method, headers, body })` returns (or an Error to fail the request). */
function fakeTransport(handler) {
  const seen = [];
  const transport = (url, opts, cb) => {
    const req = new EventEmitter();
    req.end = (payload) => {
      const call = { url: String(url), method: opts.method, headers: opts.headers, body: payload ? JSON.parse(payload) : null };
      seen.push(call);
      Promise.resolve(handler(call)).then((answer) => {
        if (answer instanceof Error) return req.emit("error", answer);
        const res = new EventEmitter();
        res.statusCode = answer.status;
        res.headers = { "content-type": answer.type ?? "application/json", ...(answer.headers ?? {}) };
        res.destroy = () => {};
        cb(res);
        queueMicrotask(() => {
          if (answer.body !== undefined) res.emit("data", Buffer.from(answer.body));
          res.emit("end");
        });
        return undefined;
      });
    };
    return req;
  };
  return { transport, seen };
}

const rpc = (call, result) => json({ jsonrpc: "2.0", id: call.body.id, result });
const initialized = (call, extra = {}) => rpc(call, { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "Fake Server", title: "Fake", version: "1.2.3", ...extra } });
const TOOLS = [
  { name: "get_user", description: "Reads a user" },
  { name: "list_items", annotations: { readOnlyHint: true } },
  { name: "create_item", description: "Makes one" },
  { name: "ping" },
  { name: "get_or_create_user" },
  { name: "refresh", annotations: { readOnlyHint: true } },
  { name: "wipe_it", annotations: { readOnlyHint: false } },
];

/** The MCP endpoint's own answers, by method. */
function mcp(call, { tools = TOOLS, init = initialized } = {}) {
  if (call.body?.method === "initialize") return init(call);
  if (call.body?.method === "notifications/initialized") return { status: 202, type: "text/plain", body: "" };
  if (call.body?.method === "tools/list") return rpc(call, { tools });
  return { status: 400, type: "text/plain", body: "" };
}

const run = async (handler, input = { url: SERVER }, options = {}) => {
  const fake = fakeTransport(handler);
  const answer = await createDiscover({ resolveHost, transport: fake.transport, ...options })(input);
  return { answer, seen: fake.seen };
};
const line = (answer, id) => answer.checks.find((check) => check.id === id);
const fetched = (seen, host) => seen.filter((call) => new URL(call.url).host === host);

test("a server that needs nothing: it answers, its tools are listed and each has a default; the answer carries no body of the server's", async () => {
  const { answer, seen } = await run((call) => mcp(call));
  assert.equal(answer.ok, true);
  assert.equal(answer.host, "mcp.example.com");
  assert.deepEqual(answer.checks, [{ id: "public", ok: true }, { id: "mcp", ok: true }, { id: "auth", ok: true }, { id: "tools", ok: true }]);
  assert.deepEqual(answer.auth, { kind: "none" });
  assert.deepEqual(answer.server, { name: "Fake Server", title: "Fake", version: "1.2.3" });
  assert.deepEqual(answer.tools.map((tool) => [tool.name, tool.readOnly]), [["get_user", null], ["list_items", true], ["create_item", null], ["ping", null], ["get_or_create_user", null], ["refresh", true], ["wipe_it", false]]);
  assert.deepEqual(answer.proposal, { get_user: "free", list_items: "free", create_item: "asks", ping: "asks", get_or_create_user: "asks", refresh: "free", wipe_it: "asks" });
  assert.deepEqual(seen.map((call) => call.body.method), ["initialize", "notifications/initialized", "tools/list"]);
  assert.ok(seen.every((call) => call.headers.authorization === undefined), "no key typed, none sent");
  assert.equal(seen[2].headers["mcp-protocol-version"], "2025-06-18");
});

test("a 401 with no OAuth information at all is a key; nothing the server named is fetched, and every look for OAuth information is a plain GET", async () => {
  const { answer, seen } = await run((call) => (call.url === SERVER ? { status: 401, type: "application/json", body: '{"error":"unauthorized"}', headers: { "www-authenticate": 'Basic realm="x"' } } : missing()));
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.auth, { kind: "key" });
  assert.deepEqual(answer.checks, [{ id: "public", ok: true }, { id: "mcp", ok: true }, { id: "auth", ok: true }, { id: "tools", ok: null }]);
  assert.equal(answer.tools, null);
  assert.deepEqual(answer.proposal, {});
  for (const call of seen.slice(1)) {
    assert.equal(call.method, "GET");
    assert.equal(new URL(call.url).host, "mcp.example.com");
    assert.match(call.url, /\/\.well-known\//);
  }
});

test("a key that is accepted: its tools are listed with it, auth is a key; the key goes to the server's address and nowhere else", async () => {
  const { answer, seen } = await run((call) => (call.headers.authorization === `Bearer ${KEY}` ? mcp(call) : { status: 401, type: "text/plain", body: "no" }), { url: SERVER, key: KEY });
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.auth, { kind: "key" });
  assert.equal(answer.tools.length, TOOLS.length);
  assert.equal(line(answer, "tools").ok, true);
  assert.ok(seen.every((call) => call.headers.authorization === `Bearer ${KEY}`));
  assert.ok(!JSON.stringify(answer).includes(KEY));
});

test("a key that is refused is `bad_key` on the auth line, and the metadata requests never carry it", async () => {
  const { answer, seen } = await run((call) => (call.url === SERVER ? { status: 401, type: "text/plain", body: "no" } : missing()), { url: SERVER, key: KEY, header: "X-Api-Key", scheme: "" });
  assert.equal(answer.ok, false);
  assert.deepEqual(line(answer, "auth"), { id: "auth", ok: false, code: "bad_key", detail: "The address answers, but it did not accept that key" });
  assert.deepEqual(answer.auth, { kind: "key" });
  assert.equal(seen[0].headers["x-api-key"], KEY, "the header the connector names, with an empty scheme");
  for (const call of seen.slice(1)) assert.equal(call.headers["x-api-key"], undefined, call.url);
  assert.ok(!JSON.stringify(answer).includes(KEY));
});

test("a key with a control character, or a header the probe would not set, is refused before any request", async () => {
  let asked = 0;
  const handler = () => (asked++, missing());
  assert.equal(line((await run(handler, { url: SERVER, key: "a\nb" })).answer, "auth").code, "bad_key");
  assert.equal(line((await run(handler, { url: SERVER, key: "abc", header: "Host" })).answer, "auth").code, "bad_header");
  assert.equal(asked, 0);
});

const DCR_SERVER = {
  issuer: "https://auth.example.com/tenant1",
  authorization_endpoint: "https://auth.example.com/tenant1/authorize",
  token_endpoint: "https://auth.example.com/tenant1/token",
  registration_endpoint: "https://auth.example.com/tenant1/register",
  scopes_supported: ["read", "write"],
};

test("OAuth with dynamic registration, found through the WWW-Authenticate header, over several challenges, with the issuer's path inserted after the well-known part", async () => {
  const header = `Basic realm="x", BEARER realm="mcp", error="invalid_token", resource_metadata="https://meta.example.com/rm/mcp"`;
  const { answer, seen } = await run((call) => {
    if (call.url === SERVER) return { status: 401, type: "application/json", body: "{}", headers: { "www-authenticate": header } };
    if (call.url === "https://meta.example.com/rm/mcp") return json({ resource: SERVER, authorization_servers: ["https://auth.example.com/tenant1", "https://other.example.com"] });
    if (call.url === "https://auth.example.com/.well-known/oauth-authorization-server/tenant1") return json(DCR_SERVER);
    return missing();
  });
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.auth, { kind: "oauth_dcr", scopes: ["read", "write"] });
  assert.deepEqual(answer.checks.map((check) => check.ok), [true, true, true, null]);
  assert.deepEqual(seen.map((call) => call.url), [SERVER, "https://meta.example.com/rm/mcp", "https://auth.example.com/.well-known/oauth-authorization-server/tenant1"], "the address of the header is the first looked at, the first authorization server the only one");
  assert.equal(answer.tools, null);
});

test("OAuth with dynamic registration, found by the well-known address when the header names none (with the path, then without), and OpenID metadata as the fallback", async () => {
  const { answer, seen } = await run((call) => {
    if (call.url === SERVER) return { status: 401, type: "application/json", body: "{}", headers: { "www-authenticate": "Bearer" } };
    if (call.url === "https://mcp.example.com/.well-known/oauth-protected-resource") return json({ authorization_servers: ["https://auth.example.com"] });
    if (call.url === "https://auth.example.com/.well-known/openid-configuration") return json({ ...DCR_SERVER, scopes_supported: undefined });
    return missing();
  });
  assert.deepEqual(answer.auth, { kind: "oauth_dcr" });
  assert.deepEqual(seen.map((call) => call.url), [
    SERVER,
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
    "https://mcp.example.com/.well-known/oauth-protected-resource",
    "https://auth.example.com/.well-known/oauth-authorization-server",
    "https://auth.example.com/.well-known/openid-configuration",
  ]);
});

test("OAuth without a registration endpoint is an app the person registers: both addresses and the scopes come back", async () => {
  const { answer } = await run((call) => {
    if (call.url === SERVER) return { status: 401, type: "application/json", body: "{}", headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"' } };
    if (call.url === "https://mcp.example.com/.well-known/oauth-protected-resource/mcp") return json({ authorization_servers: ["https://auth.example.com/"] });
    if (call.url === "https://auth.example.com/.well-known/oauth-authorization-server") return json({ authorization_endpoint: "https://auth.example.com/oauth/authorize", token_endpoint: "https://auth.example.com/oauth/token", scopes_supported: ["a", "b\u0007c"] });
    return missing();
  });
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.auth, { kind: "oauth_app", authorizationUrl: "https://auth.example.com/oauth/authorize", tokenUrl: "https://auth.example.com/oauth/token", scopes: ["a", "b c"] });
});

test("a server that is its own authorization server (no resource metadata at all) is read at its own origin", async () => {
  const { answer } = await run((call) => {
    if (call.url === SERVER) return { status: 401, type: "application/json", body: "{}" };
    if (call.url === "https://mcp.example.com/.well-known/oauth-authorization-server") return json({ ...DCR_SERVER });
    return missing();
  });
  assert.equal(answer.auth.kind, "oauth_dcr");
});

test("an authorization server on a private address, and a metadata address that is private or not https, are never fetched: a blocked line, no sign-in", async () => {
  for (const named of ["https://internal.example/rm", "https://10.0.0.5/rm", "http://meta.example.com/rm", "https://metadata.example/latest"]) {
    const { answer, seen } = await run((call) => (call.url === SERVER ? { status: 401, type: "application/json", body: "{}", headers: { "www-authenticate": `Bearer resource_metadata="${named}"` } } : missing()));
    assert.deepEqual(answer.auth, { kind: "unknown" }, named);
    assert.equal(line(answer, "auth").ok, false, named);
    assert.equal(line(answer, "auth").code, "blocked", named);
    assert.equal(answer.ok, false);
    assert.equal(seen.some((call) => call.url.startsWith(named)), false, `${named} was fetched`);
  }
  // The resource metadata is public and names a private authorization server.
  const { answer, seen } = await run((call) => {
    if (call.url === SERVER) return { status: 401, type: "application/json", body: "{}", headers: { "www-authenticate": 'Bearer resource_metadata="https://meta.example.com/rm"' } };
    if (call.url === "https://meta.example.com/rm") return json({ authorization_servers: ["https://internal.example/tenant"] });
    return missing();
  });
  assert.equal(line(answer, "auth").code, "blocked");
  assert.match(line(answer, "auth").detail, /sign-in address/);
  assert.deepEqual(fetched(seen, "internal.example"), [], "the private authorization server is not asked");
  assert.deepEqual(answer.auth, { kind: "unknown" });
});

test("an address that resolves to a private one is refused before anything is sent, and so is one that is not an address", async () => {
  const blocked = await run(() => assert.fail("no request"), { url: "https://internal.example/mcp" });
  assert.deepEqual(blocked.answer.checks.map((check) => [check.id, check.ok]), [["public", false], ["mcp", null], ["auth", null], ["tools", null]]);
  assert.equal(line(blocked.answer, "public").code, "blocked");
  assert.equal(blocked.answer.ok, false);
  assert.equal(blocked.seen.length, 0);
  const plain = await run(() => assert.fail("no request"), { url: "http://mcp.example.com/mcp" });
  assert.equal(line(plain.answer, "public").code, "blocked");
  for (const url of ["not a url", "", 5, undefined]) assert.equal(line((await run(() => assert.fail("no request"), { url })).answer, "public").code, "bad_url");
});

test("not MCP, redirect, certificate, unreachable, a refusal of the handshake: each a line of the checklist, never a throw", async () => {
  const code = async (handler) => line((await run(handler)).answer, "mcp").code;
  assert.equal(await code(() => missing()), "not_mcp");
  assert.equal(await code(() => ({ status: 302, type: "text/plain", body: "", headers: { location: "http://127.0.0.1/x" } })), "redirect");
  assert.equal(await code(() => ({ status: 200, type: "text/html", body: "<html>hi</html>" })), "not_speaking");
  assert.equal(await code((call) => json({ jsonrpc: "2.0", id: call.body.id, error: { code: -1, message: "no" } })), "handshake");
  assert.equal(await code(() => Object.assign(new Error("expired"), { code: "CERT_HAS_EXPIRED" })), "certificate");
  assert.equal(await code(() => Object.assign(new Error("refused"), { code: "ECONNREFUSED" })), "unreachable");
  const redirected = (await run(() => ({ status: 302, type: "text/plain", body: "", headers: { location: "https://internal.example/" } }))).seen;
  assert.equal(redirected.length, 1, "a redirect is not followed");
});

test("the probe has one budget: a server that never answers is an unreachable line after it", async () => {
  const transport = (url, opts) => {
    const req = new EventEmitter();
    req.end = () => opts.signal.addEventListener("abort", () => req.emit("error", Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" })));
    return req;
  };
  const answer = await createDiscover({ resolveHost, transport, timeoutMs: 40 })({ url: SERVER });
  assert.equal(line(answer, "mcp").code, "unreachable");
});

test("tools: at most 300, a description cut to 240 characters, control characters stripped, a name that is not plain text left out; the pages of a long list are followed", async () => {
  const many = Array.from({ length: 320 }, (_, i) => ({ name: `get_${i}` }));
  const cut = await run((call) => mcp(call, { tools: [{ name: "get_a", title: "T\u202e\u0000x", description: `${"d".repeat(300)}\n\u0007` }, { name: "bad\nname" }, { name: "" }, { name: 7 }, { name: "get_a" }, { name: "x".repeat(121) }, ...many] }));
  assert.equal(cut.answer.tools.length, 300);
  assert.equal(cut.answer.tools[0].name, "get_a");
  assert.equal(cut.answer.tools[0].description.length, 240);
  assert.equal(cut.answer.tools[0].title, "T x");
  assert.deepEqual(cut.answer.tools.slice(1, 3).map((tool) => tool.name), ["get_0", "get_1"]);
  assert.equal(Object.keys(cut.answer.proposal).length, 300);

  const pages = await run((call) => {
    if (call.body?.method !== "tools/list") return mcp(call);
    return call.body.params.cursor === undefined ? rpc(call, { tools: [{ name: "list_a" }], nextCursor: "p2" }) : rpc(call, { tools: [{ name: "list_b" }] });
  });
  assert.deepEqual(pages.answer.tools.map((tool) => tool.name), ["list_a", "list_b"]);
});

test("a server that answers the handshake but will not list its tools is a failed tools line, and the rest still stands", async () => {
  const { answer } = await run((call) => (call.body?.method === "tools/list" ? { status: 500, type: "text/plain", body: "boom" } : mcp(call)));
  assert.equal(answer.tools, null);
  assert.equal(line(answer, "tools").ok, false);
  assert.equal(line(answer, "mcp").ok, true);
  assert.equal(answer.ok, false);
});

test("the icons a server declares are handed back for the logo lookup, at most sixteen", async () => {
  const icons = Array.from({ length: 20 }, (_, i) => ({ src: `https://mcp.example.com/i${i}.png` }));
  const { answer } = await run((call) => mcp(call, { init: (c) => initialized(c, { icons }) }));
  assert.equal(answer.icons.length, 16);
});

// ---- the header, the metadata addresses ------------------------------------------------------------------------------

test("WWW-Authenticate: several challenges, case-insensitive scheme, quoted strings with commas and escapes, a token68", () => {
  const list = parseChallenges('Negotiate abcd==, Basic realm="a, b=c", bearer RESOURCE_METADATA = "https://x.example/rm", error=invalid_token, scope="a \\"b\\""');
  assert.deepEqual(list.map((challenge) => challenge.scheme), ["negotiate", "basic", "bearer"]);
  assert.equal(list[1].params.realm, "a, b=c");
  assert.equal(list[2].params.resource_metadata, "https://x.example/rm");
  assert.equal(list[2].params.error, "invalid_token");
  assert.equal(list[2].params.scope, 'a "b"');
  assert.equal(resourceMetadataOf('Basic resource_metadata="https://not-bearer.example/"'), null, "only a Bearer challenge names it");
  assert.equal(resourceMetadataOf(['Basic realm="x"', 'Bearer resource_metadata="https://a.example/rm"']), "https://a.example/rm");
  assert.equal(resourceMetadataOf(undefined), null);
  assert.equal(resourceMetadataOf(""), null);
  assert.equal(resourceMetadataOf('Bearer resource_metadata="'), null, "an unterminated string does not throw");
  assert.deepEqual(parseChallenges("=,,=="), []);
});

test("the metadata addresses of an issuer: RFC 8414 with the path inserted, then OpenID's, without repeats", () => {
  assert.deepEqual(metadataCandidates("https://a.example"), ["https://a.example/.well-known/oauth-authorization-server", "https://a.example/.well-known/openid-configuration"]);
  assert.deepEqual(metadataCandidates("https://a.example/t1/"), ["https://a.example/.well-known/oauth-authorization-server/t1", "https://a.example/.well-known/openid-configuration/t1", "https://a.example/t1/.well-known/openid-configuration"]);
  assert.deepEqual(metadataCandidates("nonsense"), []);
});

// ---- classifyTools ------------------------------------------------------------------------------------------------------------

test("classifyTools: a read verb and no write verb runs freely; a write verb anywhere wins over a read verb; an unknown name asks", () => {
  const names = ["get_user", "list_issues", "search_docs", "read_file", "find_x", "fetch_y", "describe_table", "show_me", "query_db", "lookup_id", "count_rows", "view_page", "browse_files", "check_status", "slack_search_public", "getUser", "listAll"];
  for (const name of names) assert.equal(classifyTools([{ name }])[name], "free", name);
  for (const name of ["get_or_create_user", "create_issue", "update_page", "delete_x", "remove_y", "send_mail", "post_message", "write_file", "set_flag", "add_member", "edit_doc", "run_query", "execute_sql", "publish_post", "move_file", "merge_pr", "close_issue", "cancel_order", "approve_pr", "reject_x", "invite_user", "upload_file", "import_data", "transfer_funds", "charge_card", "pay_bill", "refund_order", "listAndDelete", "fetchThenSend"]) {
    assert.equal(classifyTools([{ name }])[name], "asks", name);
  }
  for (const name of ["ping", "refresh", "do_it", "x", "whoami", "settings", "get_settings_page_x_set"]) assert.equal(classifyTools([{ name }])[name], "asks", name);
});

test("classifyTools: a server that says a tool only reads is believed; one that says it does not, asks; the hint wins over the name either way", () => {
  const out = classifyTools([
    { name: "get_or_create_user", readOnly: true },
    { name: "get_user", readOnly: false },
    { name: "refresh", annotations: { readOnlyHint: true } },
    { name: "drop_table", annotations: { readOnlyHint: false } },
    { name: "get_x", readOnly: null },
    { name: "delete_x", readOnly: null },
  ]);
  assert.deepEqual(out, { get_or_create_user: "free", get_user: "asks", refresh: "free", drop_table: "asks", get_x: "free", delete_x: "asks" });
});

test("classifyTools: pure, ignores what is not a tool, and a name like __proto__ is no key", () => {
  assert.deepEqual(classifyTools(undefined), {});
  assert.deepEqual(classifyTools([null, {}, { name: 3 }, { name: "" }, { name: "__proto__" }, { name: "get_a" }]), { get_a: "free" });
  const tools = [{ name: "get_a" }];
  classifyTools(tools);
  assert.deepEqual(tools, [{ name: "get_a" }]);
  assert.deepEqual(nameWords("getOrCreate_user-2"), ["get", "or", "create", "user", "2"]);
});

test("shapeTools keeps `readOnly` as the server said it and drops what is not plain text", () => {
  const shaped = shapeTools([{ name: "a", annotations: { readOnlyHint: true, title: "A\u0001B" } }, { name: "b", annotations: { readOnlyHint: "yes" } }, { name: " c" }]);
  assert.deepEqual(shaped, [{ name: "a", title: "A B", readOnly: true }, { name: "b", readOnly: null }]);
});
