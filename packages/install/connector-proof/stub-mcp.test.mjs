// LOR-772, LOR-773: the connector proof's stand-in MCP server, against a real HTTPS client with a throwaway CA: the OAuth flow of the MCP authorization spec (discovery, dynamic
// registration, authorization code with PKCE S256, refresh), the strictness that makes a wrong client fail, the key site, and what the log says. No Docker.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createStub, listenTls, redirectUriProblem } from "./stub-mcp.mjs";

const OAUTH_HOST = "oauth-stub.example.test";
const KEY_HOST = "mcp.keyed.example.test";
const PRIVATE_HOST = "private-stub.example.test";
const CALLBACK = "https://proof.example.test/api/mcp/notes/oauth/callback";

/** A CA made now and a certificate of it for each name; returns the CA's certificate and the server's. The CA's key is thrown away with the directory. */
function makePki(names) {
  const dir = mkdtempSync(join(tmpdir(), "stub-mcp-pki-"));
  const openssl = (args) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=stub-mcp test CA"]);
  openssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", `/CN=${names[0]}`]);
  writeFileSync(join(dir, "san.cnf"), `subjectAltName=${names.map((n) => `DNS:${n}`).join(",")}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.crt", "-days", "2", "-extfile", "san.cnf"]);
  const pki = { ca: readFileSync(join(dir, "ca.crt")), cert: readFileSync(join(dir, "server.crt")), key: readFileSync(join(dir, "server.key")) };
  rmSync(dir, { recursive: true, force: true });
  return pki;
}

const pki = makePki([OAUTH_HOST, KEY_HOST, PRIVATE_HOST]);

/** What each test gets: a stub on a loopback port, a client that asks for a name (SNI and Host) and trusts the CA, and the key the key site accepts. */
async function start(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stub-mcp-"));
  const key = `key-${randomBytes(18).toString("hex")}`;
  writeFileSync(join(dir, "key"), `${key}\n`);
  const stub = createStub({
    oauthHost: OAUTH_HOST,
    aliases: { [PRIVATE_HOST]: "oauth" },
    keyServer: { host: KEY_HOST, path: "/v2/mcp", header: "Authorization", scheme: "Bearer", checkTool: "list_things", checkItems: 3 },
    keyFile: join(dir, "key"),
    logFile: join(dir, "log.jsonl"),
    ...options,
  });
  const listening = await listenTls(stub, { cert: pki.cert, key: pki.key, listen: [{ address: "127.0.0.1", port: 0 }] });
  t.after(async () => {
    await listening.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const port = listening.ports[0];
  /** One request to `https://<host><path>` served by the stub (the connection goes to loopback, the certificate is checked against the name). */
  const call = (host, path, { method = "GET", headers = {}, body, servername } = {}) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
      const req = httpsRequest({ host: "127.0.0.1", port, path, method, servername: servername ?? host, ca: pki.ca, headers: { host, ...(payload !== undefined && typeof body !== "string" ? { "content-type": "application/json" } : {}), ...headers, ...(payload !== undefined ? { "content-length": Buffer.byteLength(payload) } : {}) } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on("error", reject);
      req.end(payload);
    });
  return { stub, call, key, dir, port, oauth: (path, o) => call(OAUTH_HOST, path, o) };
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};
const form = (fields) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
const rpc = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const MCP_HEADERS = { accept: "application/json, text/event-stream" };
const bearer = (value) => ({ ...MCP_HEADERS, authorization: `Bearer ${value}` });

/** Registers the way a client with a redirect address does, and walks the authorization request: returns what is needed to ask for the token. */
async function signIn(s, { clientBody = { redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], client_name: "head" }, state = randomBytes(8).toString("hex") } = {}) {
  const registered = await s.oauth("/register", { method: "POST", body: clientBody });
  assert.equal(registered.status, 201, registered.text);
  const client = registered.json;
  const { verifier, challenge } = pkce();
  const authorize = new URL(`https://${OAUTH_HOST}/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state, scope: "notes", resource: `https://${OAUTH_HOST}/mcp` })) authorize.searchParams.set(k, v);
  const redirected = await s.oauth(authorize.pathname + authorize.search);
  assert.equal(redirected.status, 302, redirected.text);
  const back = new URL(redirected.headers.location);
  return { client, verifier, challenge, state, back, code: back.searchParams.get("code"), authorize };
}
const exchange = (s, flow, over = {}) => s.oauth("/token", form(Object.fromEntries(Object.entries({ grant_type: "authorization_code", code: flow.code, redirect_uri: CALLBACK, client_id: flow.client.client_id, code_verifier: flow.verifier, ...over }).filter(([, v]) => v !== undefined))));

test("a client with no credential is sent to the protected resource metadata, which leads to an authorization server with a registration endpoint", async (t) => {
  const s = await start(t);
  const unauth = await s.oauth("/mcp", { method: "POST", headers: MCP_HEADERS, body: rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }) });
  assert.equal(unauth.status, 401);
  const challenge = unauth.headers["www-authenticate"];
  const metadataUrl = /^Bearer resource_metadata="([^"]+)"$/.exec(challenge)?.[1];
  assert.equal(metadataUrl, `https://${OAUTH_HOST}/.well-known/oauth-protected-resource`, challenge);
  const resource = await s.oauth(new URL(metadataUrl).pathname);
  assert.equal(resource.status, 200);
  assert.equal(resource.json.resource, `https://${OAUTH_HOST}/mcp`);
  assert.deepEqual(resource.json.authorization_servers, [`https://${OAUTH_HOST}`]);
  // The path-inserted form of the same document, which a client that derives it from the resource URL asks for.
  assert.deepEqual((await s.oauth("/.well-known/oauth-protected-resource/mcp")).json, resource.json);
  const server = await s.oauth("/.well-known/oauth-authorization-server");
  assert.equal(server.json.issuer, `https://${OAUTH_HOST}`);
  assert.equal(server.json.registration_endpoint, `https://${OAUTH_HOST}/register`);
  assert.deepEqual(server.json.code_challenge_methods_supported, ["S256"]);
  const entry = s.stub.entries.find((e) => e.kind === "mcp");
  assert.equal(s.stub.entries.some((e) => e.kind === "tcp" && e.local === "127.0.0.1"), true, "the connection itself is logged, with the address it came to");
  assert.deepEqual({ kind: entry.kind, credential: entry.credential, status: entry.status }, { kind: "mcp", credential: "none", status: 401 });
});

test("the whole flow: register, authorize with PKCE, token, then the tools; the log has the credential classes and no secret", async (t) => {
  const s = await start(t);
  const flow = await signIn(s);
  assert.equal(flow.back.origin + flow.back.pathname, CALLBACK, "redirected to the registered address");
  assert.equal(flow.back.searchParams.get("state"), flow.state, "state echoed");
  assert.ok(flow.code);
  const got = await exchange(s, flow);
  assert.equal(got.status, 200, got.text);
  assert.equal(got.json.token_type, "Bearer");
  assert.equal(got.headers["cache-control"], "no-store");
  const at = got.json.access_token;

  const init = await s.oauth("/mcp", { method: "POST", headers: bearer(at), body: rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }) });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, "2025-06-18");
  assert.equal((await s.oauth("/mcp", { method: "POST", headers: bearer(at), body: { jsonrpc: "2.0", method: "notifications/initialized" } })).status, 202);
  const listed = await s.oauth("/mcp", { method: "POST", headers: bearer(at), body: rpc("tools/list", {}, 2) });
  const tools = Object.fromEntries(listed.json.result.tools.map((x) => [x.name, x]));
  assert.deepEqual(Object.keys(tools), ["list_notes", "get_note", "create_note", "delete_note"]);
  assert.equal(tools.list_notes.annotations.readOnlyHint, true);
  assert.equal(tools.get_note.annotations.readOnlyHint, true);
  assert.equal(tools.create_note.annotations.readOnlyHint, false);
  assert.equal(Object.hasOwn(tools.delete_note, "annotations"), false, "delete_note says nothing about itself");

  const call = (name, args, id) => s.oauth("/mcp", { method: "POST", headers: bearer(at), body: rpc("tools/call", { name, arguments: args }, id) });
  const list = await call("list_notes", {}, 3);
  assert.equal(JSON.parse(list.json.result.content[0].text).length, 3);
  const made = await call("create_note", { title: "from the test" }, 4);
  assert.equal(made.json.result.isError, false);
  assert.equal(s.stub.notes().at(-1).title, "from the test", "the write happened");
  await call("delete_note", { id: "n1" }, 5);
  assert.equal((await call("nope", {}, 6)).json.error.code, -32602);
  assert.equal((await s.oauth("/mcp", { headers: bearer(at) })).status, 405, "no stream to open");

  const calls = s.stub.entries.filter((e) => e.rpc === "tools/call");
  assert.deepEqual(calls.map((e) => [e.tool, e.write, e.credential]), [["list_notes", false, "ok"], ["create_note", true, "ok"], ["delete_note", true, "ok"], ["nope", null, "ok"]]);
  const logged = s.stub.entries.filter((e) => e.step === "register");
  assert.deepEqual(logged[0].redirectUris, [CALLBACK]);
  const everything = readFileSync(join(s.dir, "log.jsonl"), "utf8");
  for (const secret of [at, got.json.refresh_token, flow.code, flow.verifier, flow.challenge, flow.client.client_id]) assert.equal(everything.includes(secret), false, "the log holds no token, code, verifier or client id");
});

test("a code_verifier that does not match the challenge is refused, and the code is burned for the right one too", async (t) => {
  const s = await start(t);
  const flow = await signIn(s);
  const wrong = await exchange(s, flow, { code_verifier: pkce().verifier });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.json.error, "invalid_grant");
  const right = await exchange(s, flow);
  assert.equal(right.status, 400, "a failed attempt consumed the code");
  assert.deepEqual(s.stub.entries.filter((e) => e.step === "token").map((e) => e.outcome), ["pkce_mismatch", "code_reused"]);
  assert.equal((await exchange(s, await signIn(s), { code_verifier: undefined })).json.error, "invalid_request", "no verifier at all");
});

test("PKCE is required at the authorization endpoint, and only S256", async (t) => {
  const s = await start(t);
  const registered = (await s.oauth("/register", { method: "POST", body: { redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" } })).json;
  const ask = async (extra) => {
    const u = new URL(`https://${OAUTH_HOST}/authorize`);
    for (const [k, v] of Object.entries({ response_type: "code", client_id: registered.client_id, redirect_uri: CALLBACK, state: "st1", ...extra })) if (v !== undefined) u.searchParams.set(k, v);
    return s.oauth(u.pathname + u.search);
  };
  const none = await ask({});
  assert.equal(none.status, 302);
  assert.equal(new URL(none.headers.location).searchParams.get("error"), "invalid_request");
  assert.equal(new URL(none.headers.location).searchParams.get("state"), "st1");
  const plain = await ask({ code_challenge: randomBytes(32).toString("base64url"), code_challenge_method: "plain" });
  assert.equal(new URL(plain.headers.location).searchParams.get("error"), "invalid_request");
  const other = await ask({ code_challenge: pkce().challenge, code_challenge_method: "S256", resource: "https://elsewhere.example.test/mcp" });
  assert.equal(new URL(other.headers.location).searchParams.get("error"), "invalid_target");
});

test("an unknown client or a redirect address the client did not register is answered, never redirected to", async (t) => {
  const s = await start(t);
  const flow = await signIn(s);
  const u = new URL(flow.authorize);
  u.searchParams.set("redirect_uri", "https://evil.example.test/cb");
  const wrongRedirect = await s.oauth(u.pathname + u.search);
  assert.equal(wrongRedirect.status, 400);
  assert.equal(wrongRedirect.headers.location, undefined);
  u.searchParams.set("client_id", "client-unknown");
  u.searchParams.set("redirect_uri", CALLBACK);
  const unknown = await s.oauth(u.pathname + u.search);
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.location, undefined);
});

test("registration takes https and loopback addresses only, and a token request must repeat the redirect address of the authorization", async (t) => {
  const s = await start(t);
  for (const bad of ["http://example.com/cb", "ftp://example.com/cb", "not a uri", `${CALLBACK}#frag`]) {
    const r = await s.oauth("/register", { method: "POST", body: { redirect_uris: [bad] } });
    assert.equal(r.status, 400, bad);
    assert.equal(r.json.error, "invalid_redirect_uri");
  }
  assert.equal((await s.oauth("/register", { method: "POST", body: { redirect_uris: ["http://127.0.0.1:3080/cb"], token_endpoint_auth_method: "none" } })).status, 201);
  assert.equal((await s.oauth("/register", { method: "POST", body: { redirect_uris: [] } })).status, 400);
  assert.equal((await s.oauth("/register", { method: "POST", body: { redirect_uris: [CALLBACK], grant_types: ["password"] } })).status, 400);
  const flow = await signIn(s);
  const moved = await exchange(s, flow, { redirect_uri: "https://proof.example.test/api/mcp/other/oauth/callback" });
  assert.equal(moved.json.error, "invalid_grant");
  assert.equal(redirectUriProblem(CALLBACK), null);
});

test("a confidential client needs its secret, and a code is bound to the client it was given to", async (t) => {
  const s = await start(t);
  const flow = await signIn(s, { clientBody: { redirect_uris: [CALLBACK], token_endpoint_auth_method: "client_secret_post", grant_types: ["authorization_code"] } });
  assert.ok(flow.client.client_secret);
  const noSecret = await exchange(s, flow);
  assert.equal(noSecret.status, 401);
  assert.equal(noSecret.json.error, "invalid_client");
  const wrongSecret = await exchange(s, flow, { client_secret: `secret-${randomBytes(12).toString("hex")}` });
  assert.equal(wrongSecret.status, 401);
  // The two failures above stopped at the client: the code is still good for the client with its secret.
  const ok = await exchange(s, flow, { client_secret: flow.client.client_secret });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.refresh_token === undefined || typeof ok.json.refresh_token === "string", true);
  // A second client cannot use the first one's code.
  const mine = await signIn(s);
  const theirs = (await s.oauth("/register", { method: "POST", body: { redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" } })).json;
  assert.equal((await exchange(s, mine, { client_id: theirs.client_id })).json.error, "invalid_grant");
  // Basic authentication is read too.
  const viaBasic = await signIn(s, { clientBody: { redirect_uris: [CALLBACK], token_endpoint_auth_method: "client_secret_basic", grant_types: ["authorization_code"] } });
  const basic = Buffer.from(`${viaBasic.client.client_id}:${viaBasic.client.client_secret}`).toString("base64");
  const withBasic = await s.oauth("/token", { ...form({ grant_type: "authorization_code", code: viaBasic.code, redirect_uri: CALLBACK, code_verifier: viaBasic.verifier }), headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` } });
  assert.equal(withBasic.status, 200, withBasic.text);
});

test("a code used twice revokes what the first use gave; a refresh token rotates and the old one is refused", async (t) => {
  const s = await start(t);
  const flow = await signIn(s);
  const first = await exchange(s, flow);
  const at = first.json.access_token;
  const mcp = () => s.oauth("/mcp", { method: "POST", headers: bearer(at), body: rpc("tools/list", {}, 9) });
  assert.equal((await mcp()).status, 200);
  assert.equal((await exchange(s, flow)).json.error, "invalid_grant");
  const after = await mcp();
  assert.equal(after.status, 401, "the token the code gave is revoked");
  assert.match(after.headers["www-authenticate"], /error="invalid_token"/);
  assert.equal(s.stub.entries.at(-1).credential, "wrong");

  const second = await signIn(s);
  const tokens = (await exchange(s, second)).json;
  const refreshed = await s.oauth("/token", form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: second.client.client_id }));
  assert.equal(refreshed.status, 200, refreshed.text);
  assert.notEqual(refreshed.json.refresh_token, tokens.refresh_token);
  const reused = await s.oauth("/token", form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: second.client.client_id }));
  assert.equal(reused.json.error, "invalid_grant");
  const works = await s.oauth("/mcp", { method: "POST", headers: bearer(refreshed.json.access_token), body: rpc("tools/list", {}, 10) });
  assert.equal(works.status, 200);
});

test("an access token that has expired is a wrong credential", async (t) => {
  let clock = Date.parse("2026-11-01T10:00:00Z");
  const s = await start(t, { now: () => clock, accessTtlSeconds: 60 });
  const at = (await exchange(s, await signIn(s))).json.access_token;
  const asks = () => s.oauth("/mcp", { method: "POST", headers: bearer(at), body: rpc("tools/list", {}, 1) });
  assert.equal((await asks()).status, 200);
  clock += 61_000;
  assert.equal((await asks()).status, 401);
  assert.equal(s.stub.entries.at(-1).credential, "wrong");
});

test("the key site answers with the key and with nothing else, at its own path, and the key is never logged", async (t) => {
  const s = await start(t);
  const at = (path, headers = {}, body = rpc("tools/list", {}, 1)) => s.call(KEY_HOST, path, { method: "POST", headers: { ...MCP_HEADERS, ...headers }, body });
  const none = await at("/v2/mcp");
  assert.equal(none.status, 401);
  assert.equal(/resource_metadata/.test(none.headers["www-authenticate"]), false, "it advertises no OAuth: this is a key site");
  const wrong = await at("/v2/mcp", { authorization: `Bearer key-${"w".repeat(36)}` });
  assert.equal(wrong.status, 401);
  const noScheme = await at("/v2/mcp", { authorization: s.key });
  assert.equal(noScheme.status, 401, "the scheme is part of the header");
  const ok = await at("/v2/mcp", { authorization: `Bearer ${s.key}` });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.result.tools.map((x) => x.name), ["list_things", "proof_write_item"]);
  assert.equal(ok.json.result.tools[0].annotations.readOnlyHint, true);
  const called = await at("/v2/mcp", { authorization: `Bearer ${s.key}` }, rpc("tools/call", { name: "list_things", arguments: {} }, 2));
  assert.equal(JSON.parse(called.json.result.content[0].text).length, 3);
  assert.equal((await at("/other", { authorization: `Bearer ${s.key}` })).status, 404);
  assert.deepEqual(s.stub.entries.filter((e) => e.site === "key").map((e) => e.credential).slice(0, 4), ["none", "wrong", "wrong", "ok"]);
  assert.equal(readFileSync(join(s.dir, "log.jsonl"), "utf8").includes(s.key), false);
  assert.equal(s.stub.entries.some((e) => e.tool === "list_things" && e.write === false), true);
});

test("a name that is not the stub's is refused by the handshake and by the Host header, and the alias answers as itself", async (t) => {
  const s = await start(t);
  await assert.rejects(s.call("unknown.example.test", "/mcp", { servername: "unknown.example.test" }), /disconnected before secure TLS|alert|ECONNRESET|certificate|SSL/i);
  const other = await s.call("unknown.example.test", "/mcp", { servername: OAUTH_HOST });
  assert.equal(other.status, 421);
  const alias = await s.call(PRIVATE_HOST, "/.well-known/oauth-authorization-server");
  assert.equal(alias.json.issuer, `https://${PRIVATE_HOST}`);
  assert.equal(alias.json.registration_endpoint, `https://${PRIVATE_HOST}/register`);
});

test("a name with an MCP path of its own (a catalog entry's address) is protected at that path and says so in its metadata", async (t) => {
  const s = await start(t, { aliases: { [PRIVATE_HOST]: "oauth" }, mcpPaths: { [PRIVATE_HOST]: "/v2/mcp" } });
  assert.equal((await s.call(PRIVATE_HOST, "/v2/mcp", { method: "POST", headers: MCP_HEADERS, body: rpc("initialize", {}) })).status, 401);
  assert.equal((await s.call(PRIVATE_HOST, "/mcp", { method: "POST", headers: MCP_HEADERS, body: rpc("initialize", {}) })).status, 404);
  const resource = await s.call(PRIVATE_HOST, "/.well-known/oauth-protected-resource/v2/mcp");
  assert.equal(resource.json.resource, `https://${PRIVATE_HOST}/v2/mcp`);
});

// ---- the MCP SDK's own client, when this checkout has it (the head's client is that SDK) ------------------------------------------------

/** The SDK's root in the workspace's store, or null. */
function findSdk() {
  const store = new URL("../../../node_modules/.pnpm/", import.meta.url);
  if (!existsSync(store)) return null;
  const dir = readdirSync(store).find((n) => n.startsWith("@modelcontextprotocol+sdk@"));
  const root = dir && new URL(`${dir}/node_modules/@modelcontextprotocol/sdk/`, store);
  return root && existsSync(root) ? root : null;
}

test("the MCP SDK's client, with its own discovery, registration and PKCE, signs in to the stub and lists and calls its tools", { skip: findSdk() === null && "the MCP SDK is not in this checkout's store" }, async (t) => {
  const root = findSdk();
  const sdk = (path) => import(pathToFileURL(new URL(path, root).pathname).href);
  const { Client } = await sdk("dist/esm/client/index.js");
  const { StreamableHTTPClientTransport } = await sdk("dist/esm/client/streamableHttp.js");
  const { UnauthorizedError } = await sdk("dist/esm/client/auth.js");
  const s = await start(t);

  /** `fetch` over the stub's certificate and the loopback port: the SDK asks for the stub's names and gets the stub. */
  const fetchFn = async (input, init = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries());
    const body = init.body === undefined || init.body === null ? undefined : String(init.body);
    const res = await s.call(url.hostname, url.pathname + url.search, { method: init.method ?? "GET", headers, body: body ?? undefined });
    return new Response(res.status === 202 || res.status === 204 ? null : res.text, { status: res.status, headers: res.headers });
  };
  let code = null;
  let saved = {};
  const provider = {
    get redirectUrl() { return CALLBACK; },
    get clientMetadata() { return { client_name: "sdk-test", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }; },
    clientInformation: () => saved.client,
    saveClientInformation: (info) => { saved.client = info; },
    tokens: () => saved.tokens,
    saveTokens: (tokens) => { saved.tokens = tokens; },
    saveCodeVerifier: (v) => { saved.verifier = v; },
    codeVerifier: () => saved.verifier,
    redirectToAuthorization: async (authorizationUrl) => {
      const answered = await s.oauth(authorizationUrl.pathname + authorizationUrl.search);
      assert.equal(answered.status, 302, answered.text);
      code = new URL(answered.headers.location).searchParams.get("code");
    },
  };
  const transport = new StreamableHTTPClientTransport(new URL(`https://${OAUTH_HOST}/mcp`), { authProvider: provider, fetch: fetchFn });
  const client = new Client({ name: "sdk-test", version: "1" });
  await assert.rejects(client.connect(transport), (e) => e instanceof UnauthorizedError);
  assert.ok(code, "the SDK sent the person to the authorization endpoint");
  await transport.finishAuth(code);
  const second = new StreamableHTTPClientTransport(new URL(`https://${OAUTH_HOST}/mcp`), { authProvider: provider, fetch: fetchFn });
  const signed = new Client({ name: "sdk-test", version: "1" });
  await signed.connect(second);
  const listed = await signed.listTools();
  assert.deepEqual(listed.tools.map((x) => x.name), ["list_notes", "get_note", "create_note", "delete_note"]);
  const answer = await signed.callTool({ name: "list_notes", arguments: {} });
  assert.equal(JSON.parse(answer.content[0].text).length, 3);
  await signed.close();
  assert.equal(s.stub.entries.some((e) => e.step === "register" && e.outcome === "ok"), true);
  assert.equal(s.stub.entries.some((e) => e.step === "token" && e.outcome === "ok"), true);
});
