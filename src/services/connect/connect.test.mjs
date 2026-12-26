// The connect service run as it is deployed, with a provider double: two tenants sign in through one app, what must be refused is, and nothing it keeps or
// prints holds a token.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { keyringFile } from "../../secrets/identity-key.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";
import { parseConfig } from "./config.mjs";
import { createConnect, SIGN_IN_MS } from "./connect.mjs";
import { createFlowStore } from "./flows.mjs";
import { CLIENT_ID, CLIENT_SECRET, fakeProvider } from "./provider.fixture.mjs";

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));
const PERSON = { uid: "a".repeat(24), email: "alice@example.com" };
const OTHER = { uid: "b".repeat(24), email: "bob@example.com" };
const SERVER_URL = "https://mcp.example.com/mcp";

/** Two tenants, one provider app, and the files the service reads them from. */
async function world(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR, "connect-"));
  const provider = await fakeProvider();
  t.after(provider.close);
  const tenants = {};
  for (const id of ["acme", "globex"]) tenants[id] = testIdentity(id, { home: join(dir, id) });
  writeFileSync(join(dir, "app.secret"), `${CLIENT_SECRET}\n`);
  const port = await new Promise((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const free = probe.address().port;
      probe.close(() => done(free));
    });
  });
  const url = `http://127.0.0.1:${port}`;
  const config = {
    publicUrl: url,
    port,
    stateDir: "state",
    keyFile: "connect.key",
    tenants: Object.fromEntries(Object.keys(tenants).map((id) => [id, { url: `https://${id}.example.com`, keyring: keyringFile(id, join(dir, id)) }])),
    providers: {
      tracker: { clientId: CLIENT_ID, clientSecretFile: "app.secret", authorizationUrl: `${provider.url}/authorize`, tokenUrl: `${provider.url}/token`, revocationUrl: `${provider.url}/revoke`, scopes: "read write", params: { prompt: "consent" }, servers: [SERVER_URL] },
    },
  };
  writeFileSync(join(dir, "connect.json"), JSON.stringify(config));
  return { dir, url, config, provider, tenants };
}

async function deployed(t) {
  const w = await world(t);
  const child = spawn(process.execPath, [SERVER, "--config", join(w.dir, "connect.json")], { stdio: ["ignore", "pipe", "pipe"] });
  const output = [];
  t.after(() => child.kill());
  await new Promise((done, failed) => {
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        output.push(String(chunk));
        if (output.join("").includes('"listening"')) done();
      });
    }
    child.on("exit", (code) => failed(new Error(`the service left with ${code}: ${output.join("")}`)));
  });
  return { ...w, output };
}

/** A call of a tenant's head, signed for one of its people. */
async function call(w, tenant, path, body, { person = PERSON, aud = "connect" } = {}) {
  const res = await fetch(`${w.url}${path}`, { method: "POST", headers: { [IDENTITY_HEADER]: signIdentity({ ...person, aud }, w.tenants[tenant].head) }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

/** A browser that keeps the service's cookies and follows nothing by itself. */
function browser() {
  const jar = new Map();
  return async (address) => {
    const res = await fetch(address, { redirect: "manual", headers: { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") } });
    for (const set of res.headers.getSetCookie()) {
      const [name, value] = set.split(";")[0].split("=");
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    await res.arrayBuffer();
    return { status: res.status, location: res.headers.get("location"), cookies: res.headers.getSetCookie() };
  };
}

async function started(w, tenant, opts) {
  const { status, body } = await call(w, tenant, "/v1/start", { provider: "tracker", server: "tracker", server_url: SERVER_URL, scope: "read" }, opts);
  assert.equal(status, 200);
  return body;
}

/** From the start to the tenant's own callback: what the provider sent back, carried there by the person's browser. */
async function consented(w, tenant, visit = browser(), opts) {
  const { url, state } = await started(w, tenant, opts);
  const out = await visit(url);
  assert.equal(out.status, 302);
  const back = await visit((await visit(out.location)).location);
  assert.equal(back.status, 302);
  const tenantCallback = new URL(back.location);
  return { url, state, code: tenantCallback.searchParams.get("code"), callback: tenantCallback };
}

const trade = (w, tenant, { state, code }, opts) => call(w, tenant, "/v1/token", { grant_type: "authorization_code", state, code, server_url: SERVER_URL }, opts);
const renew = (w, tenant, refresh_token, opts) => call(w, tenant, "/v1/token", { grant_type: "refresh_token", provider: "tracker", refresh_token, server_url: SERVER_URL }, opts);

const dump = (dir) =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");

test("two tenants connect the same provider through one app, renew and revoke, and the service keeps and prints no token", async (t) => {
  const w = await deployed(t);
  const held = {};
  for (const tenant of ["acme", "globex"]) {
    const flow = await consented(w, tenant);
    assert.equal(flow.callback.origin, `https://${tenant}.example.com`);
    assert.equal(flow.callback.pathname, "/api/mcp/tracker/oauth/callback");
    assert.equal(flow.callback.searchParams.get("state"), flow.state);
    const answer = await trade(w, tenant, flow);
    assert.equal(answer.status, 200);
    assert.deepEqual(Object.keys(answer.body).sort(), ["access_token", "expires_in", "refresh_token", "scope", "token_type"]);
    held[tenant] = { ...answer.body, ...flow };
  }
  assert.notEqual(held.acme.access_token, held.globex.access_token);
  const [first] = w.provider.seen.authorizations;
  assert.equal(first.client_id, CLIENT_ID);
  assert.equal(first.redirect_uri, `${w.url}/callback`);
  assert.equal(first.scope, "read");
  assert.equal(first.prompt, "consent");
  assert.equal(first.code_challenge_method, "S256");

  const renewed = await renew(w, "acme", held.acme.refresh_token);
  assert.equal(renewed.status, 200);
  assert.notEqual(renewed.body.access_token, held.acme.access_token);
  assert.notEqual(renewed.body.refresh_token, held.acme.refresh_token);

  // Another tenant, or another person of the same one, cannot renew it, and the provider is not even asked.
  const asked = w.provider.seen.grants.length;
  for (const answer of [await renew(w, "globex", renewed.body.refresh_token), await renew(w, "acme", renewed.body.refresh_token, { person: OTHER })]) {
    assert.deepEqual(answer, { status: 400, body: { error: "invalid_grant" } });
  }
  assert.equal(w.provider.seen.grants.length, asked);

  const revoked = await call(w, "acme", "/v1/revoke", { provider: "tracker", token: renewed.body.refresh_token, token_type_hint: "refresh_token" });
  assert.deepEqual(revoked, { status: 200, body: { revoked: true } });
  assert.equal(w.provider.seen.revoked[0], renewed.body.refresh_token.split(".")[2], "the provider is given its own token");

  const kept = `${dump(join(w.dir, "state"))}\n${w.output.join("")}`;
  assert.match(kept, /"used":true/);
  assert.match(kept, /"event":"revoke"/);
  for (const secret of [...w.provider.seen.issued, CLIENT_SECRET, held.acme.state, held.globex.state, PERSON.uid, PERSON.email]) {
    assert.ok(!kept.includes(secret), `the service kept or printed ${secret.slice(0, 12)}`);
  }
});

test("a provider's refusal is passed on by its code alone, at consent, at the trade and at a renewal", async (t) => {
  const w = await deployed(t);
  const visit = browser();
  const { url, state } = await started(w, "acme");
  await visit(url);
  const denied = await visit(`${w.url}/callback?state=${state}&error=access_denied&error_description=no+thanks`);
  const back = new URL(denied.location);
  assert.equal(back.searchParams.get("error"), "access_denied");
  assert.equal(back.searchParams.get("state"), state);
  assert.equal(back.searchParams.get("error_description"), null);
  assert.equal((await trade(w, "acme", { state, code: "made-up" })).status, 403);

  const flow = await consented(w, "acme");
  w.provider.next.refuse = "invalid_grant";
  assert.deepEqual(await trade(w, "acme", flow), { status: 400, body: { error: "invalid_grant" } });

  const again = await consented(w, "acme");
  const { body } = await trade(w, "acme", again);
  w.provider.next.refuse = "invalid_grant";
  assert.deepEqual(await renew(w, "acme", body.refresh_token), { status: 400, body: { error: "invalid_grant" } });
  // Our own app being refused is no reason for a tenant to forget a sign-in.
  w.provider.next.refuse = "invalid_client";
  assert.deepEqual(await renew(w, "acme", body.refresh_token), { status: 502, body: { error: "app_refused" } });
  assert.ok(!w.output.join("").includes("said by the provider"));
});

test("a forged, repeated or foreign sign-in is refused, and so is one carried to another browser", async (t) => {
  const w = await deployed(t);
  const visit = browser();
  const { url, state } = await started(w, "acme");
  const opened = await visit(url);
  assert.match(opened.cookies[0], /^__Host-vc-[A-Za-z0-9_-]+=.*; Path=\/; Secure; HttpOnly; SameSite=Lax/);

  // Another browser can neither open the same sign-in nor receive its answer.
  const stranger = browser();
  assert.equal((await stranger(url)).status, 403);
  const provided = (await visit(opened.location)).location;
  assert.equal((await stranger(provided)).status, 403);

  const [version, claims, mac] = state.split(".");
  const altered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(claims, "base64url")), t: "globex" })).toString("base64url");
  const forged = `${version}.${altered}.${mac}`;
  assert.equal((await visit(`${w.url}/start?state=${forged}`)).status, 403);
  assert.equal((await visit(provided.replace(state, forged))).status, 403);

  // Nothing is traded before the provider's answer came through here.
  assert.equal((await trade(w, "acme", { state, code: "early" })).status, 403);
  const back = new URL((await visit(provided)).location);
  const flow = { state, code: back.searchParams.get("code") };
  assert.equal((await visit(provided)).status, 403, "the answer is taken once");
  assert.equal((await visit(url)).status, 403, "the sign-in is not opened again");

  assert.equal((await trade(w, "globex", flow)).status, 403, "another tenant");
  assert.equal((await trade(w, "acme", flow, { person: OTHER })).status, 403, "another person");
  assert.equal((await trade(w, "acme", { state: forged, code: flow.code })).status, 403);
  assert.equal((await trade(w, "acme", { state, code: "another" })).status, 403, "a code that did not come back with it");
  assert.equal((await trade(w, "acme", flow)).status, 200);
  assert.equal((await trade(w, "acme", flow)).status, 403, "traded once");
  assert.equal(w.provider.seen.grants.length, 1, "the provider was asked for the one good trade");
});

test("a call that is not the tenant's own signed one is refused, and a tenant asks for no more than the app has", async (t) => {
  const w = await deployed(t);
  const start = { provider: "tracker", server: "tracker", server_url: SERVER_URL };
  assert.equal((await call(w, "acme", "/v1/start", start, { aud: "projects" })).status, 401);
  // A value that claims to be globex's, signed with acme's key.
  const res = await fetch(`${w.url}/v1/start`, { method: "POST", headers: { [IDENTITY_HEADER]: signIdentity({ ...PERSON, aud: "connect" }, { ...w.tenants.acme.head, tenant: "globex" }) }, body: JSON.stringify(start) });
  assert.equal(res.status, 401);
  assert.equal((await fetch(`${w.url}/v1/start`, { method: "POST", body: JSON.stringify(start) })).status, 401);
  // An expired one, and one a service of the tenant's signed with its own job key.
  const signed = [signIdentity({ ...PERSON, aud: "connect" }, w.tenants.acme.head, { now: Date.now() - 120_000 }), signIdentity({ ...PERSON, aud: "connect" }, w.tenants.acme.signer("skills"))];
  for (const value of signed) assert.equal((await fetch(`${w.url}/v1/start`, { method: "POST", headers: { [IDENTITY_HEADER]: value }, body: JSON.stringify(start) })).status, 401);
  assert.equal((await call(w, "acme", "/v1/start", { ...start, scope: "read admin" })).status, 400);
  assert.equal((await call(w, "acme", "/v1/start", { ...start, server: "../x" })).status, 400);
  assert.equal((await call(w, "acme", "/v1/start", { ...start, provider: "constructor" })).status, 400);
});

test("the app's tokens are for the listed server addresses alone, at the start, at the trade and at a renewal", async (t) => {
  const w = await deployed(t);
  const refused = { status: 403, body: { error: "server_not_allowed" } };
  const elsewhere = ["https://elsewhere.example.com/mcp", `${SERVER_URL}/more`, `${SERVER_URL}?to=elsewhere`, "not an address", undefined];
  for (const server_url of elsewhere) assert.deepEqual(await call(w, "acme", "/v1/start", { provider: "tracker", server: "tracker", server_url }), refused, String(server_url));

  const flow = await consented(w, "acme");
  for (const server_url of elsewhere) assert.deepEqual(await call(w, "acme", "/v1/token", { grant_type: "authorization_code", state: flow.state, code: flow.code, server_url }), refused, String(server_url));
  const { status, body } = await trade(w, "acme", flow);
  assert.equal(status, 200, "a refused address does not use the sign-in up");
  const asked = w.provider.seen.grants.length;
  for (const server_url of elsewhere) assert.deepEqual(await call(w, "acme", "/v1/token", { grant_type: "refresh_token", provider: "tracker", refresh_token: body.refresh_token, server_url }), refused, String(server_url));
  assert.equal(w.provider.seen.grants.length, asked, "the provider is not asked");
});

test("an app with no scopes or no server addresses is no configuration", async (t) => {
  const w = await world(t);
  for (const field of ["scopes", "servers"]) {
    const config = structuredClone(w.config);
    delete config.providers.tracker[field];
    assert.throws(() => parseConfig(JSON.stringify(config), join(w.dir, "connect.json")), new RegExp(field), field);
  }
});

test("a sign-in ends after its ten minutes, at every step, and what was used stays used across a restart", async (t) => {
  const w = await world(t);
  const config = parseConfig(JSON.stringify(w.config), join(w.dir, "connect.json"));
  let clock = Date.now();
  // A restart is the handler made again over what is on disk.
  const made = () => createConnect({ config: () => config, key: "k".repeat(64), store: createFlowStore(join(config.stateDir, "connect-flows.json"), { now: () => clock }), now: () => clock });
  let handle = made();
  const server = createServer((req, res) => handle(req, res));
  await new Promise((done) => server.listen(w.config.port, "127.0.0.1", done));
  t.after(() => (server.close(), server.closeAllConnections()));

  const late = await started(w, "acme");
  const visit = browser();
  const opened = await visit(late.url);
  const provided = (await visit(opened.location)).location;
  const unopened = await started(w, "acme");
  const returned = await consented(w, "acme");
  const spent = await consented(w, "globex");
  assert.equal((await trade(w, "globex", spent)).status, 200);

  handle = made();
  assert.equal((await trade(w, "globex", spent)).status, 403);

  clock += SIGN_IN_MS;
  // The identity is signed at the true time; the service's clock is what moved, so sign for its time.
  const later = (tenant, body) => fetch(`${w.url}/v1/token`, { method: "POST", headers: { [IDENTITY_HEADER]: signIdentity({ ...PERSON, aud: "connect" }, w.tenants[tenant].head, { now: clock }) }, body: JSON.stringify({ server_url: SERVER_URL, ...body }) });
  assert.equal((await visit(provided)).status, 403);
  assert.equal((await browser()(unopened.url)).status, 403);
  assert.equal((await later("acme", { grant_type: "authorization_code", state: returned.state, code: returned.code })).status, 403);
});
