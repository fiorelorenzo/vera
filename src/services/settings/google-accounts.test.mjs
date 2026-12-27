// adding a Google account from Settings. The account's container is a stand-in HTTP server on a real port (its MCP endpoint answers `start_google_auth` with a link, its
// `/oauth2callback` answers as the real one does), the vault and the files are real, the browser is a fake adapter. What this proves: the client file never leaves the vault's file
// (no answer, audit entry or log line holds it), a redirect is handed to the account only when it is this flow's, and who may do what.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { can as realCan } from "../../tenant/capabilities.mjs";
import { credentialAad, openSealed, isEnvelope } from "../../secrets/vault.mjs";
import { GWS_ACCOUNT_PORTS } from "../../tenant/hosted-servers.mjs";
import { createGoogleAccounts, readClientFile, linkIn } from "./google-accounts.mjs";
import { catalog } from "./connector-catalog/index.mjs";
import { makeSettings } from "./test-support.mjs";
import { startDeadPort } from "../../shared/listening-server.fixture.mjs";

const person = (email) => ({ email, name: email, userId: `u-${email}` });
const ADMIN = person("ada@example.com");
const OTHER = person("bo@example.com");
const SUPPORTER = person("ann@example.com");
const KEYHOLDER = person("kay@example.com");
const HELD = { [ADMIN.email]: ["connectors.add_supported", "credentials.write", "browsers.add"], [OTHER.email]: ["connectors.add_supported", "credentials.write"], [SUPPORTER.email]: ["connectors.add_supported"], [KEYHOLDER.email]: ["credentials.write"] };
const can = (tenant, email, capability) => tenant !== null && (HELD[email] ?? []).includes(capability);

// Built at run time: nothing here is a literal that looks like a credential.
const hex = (n) => randomBytes(n).toString("hex");
const CLIENT_ID = `${hex(6)}-${hex(8)}.apps.googleusercontent.com`;
const CLIENT_SECRET = `client-secret-${hex(12)}`;
const CODE = `auth-code-${hex(10)}`;
const clientFile = (extra = {}) => JSON.stringify({ installed: { client_id: CLIENT_ID, project_id: "p", auth_uri: "https://accounts.google.com/o/oauth2/auth", token_uri: "https://oauth2.googleapis.com/token", client_secret: CLIENT_SECRET, redirect_uris: ["http://localhost"], ...extra } });

/** The Google account's container, as far as the sign-in uses it. `signedInAs` is who the callback page says signed in. */
async function fakeAccount({ email = "work@example.com" } = {}) {
  const world = { email, signedInAs: email, state: hex(8), calls: [], callbacks: [], down: false, status: 200 };
  const http = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    world.calls.push(`${req.method} ${url.pathname}`);
    if (req.method === "GET" && url.pathname === "/health") return res.writeHead(200).end("ok");
    if (req.method === "GET" && url.pathname === "/oauth2callback") {
      world.callbacks.push(Object.fromEntries(url.searchParams));
      const good = url.searchParams.get("state") === world.state && url.searchParams.get("code") === CODE;
      res.writeHead(good ? world.status : 400, { "content-type": "text/html" });
      return res.end(good ? `<html><h1>Authentication Successful</h1><p>You've been authenticated as <span class="user-id">${world.signedInAs}</span></p></html>` : "<html>Authentication Error</html>");
    }
    if (req.method === "POST" && url.pathname === "/mcp") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const message = JSON.parse(Buffer.concat(chunks));
      if (message.method === "initialize") return res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s1" }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "gws", version: "1" } } })}\n\n`);
      if (message.method === "tools/call") {
        world.asked = message.params;
        const link = `https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=${CLIENT_ID}&redirect_uri=http%3A%2F%2Flocalhost%3A${world.port}%2Foauth2callback&state=${world.state}&login_hint=${encodeURIComponent(message.params.arguments.user_google_email)}`;
        const text = `**ACTION REQUIRED: Google Authentication Needed**\n\n1. Open this URL in your browser:\n   Authorization URL: ${link}\n2. After successful authorization, retry.`;
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }] } }));
      }
      return res.writeHead(202).end();
    }
    return res.writeHead(404).end();
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  world.port = http.address().port;
  world.close = () => new Promise((resolve, reject) => http.close((err) => (err ? reject(err) : resolve())));
  return world;
}

const callbackAddress = (world, { host = "localhost", port = world.port, path = "/oauth2callback", state = world.state, code = CODE, extra = "" } = {}) => `http://${host}:${port}${path}?state=${state}&code=${code}&scope=email%20openid${extra}`;

async function rig(t, { account, profiles = [], pagesOf = () => [], servers, closePages } = {}) {
  const world = account ?? (await fakeAccount());
  const dir = mkdtempSync(join(tmpdir(), "google-accounts-"));
  const clients = join(dir, "credentials");
  mkdirSync(join(clients, "homebase"), { recursive: true });
  const env = { ...process.env, VERA_CLIENTS_DIR: clients, VERA_VAULT_KEY_FILE: join(dir, "vault.key") };
  const tenant = {
    id: "homebase",
    servers: servers ?? [{ name: "gws-work", transport: { kind: "streamable-http", url: `http://127.0.0.1:${world.port}/mcp` }, auth: { kind: "none" }, hosted: { kind: "google-workspace", clientFile: "google-client-gws-work.secret", email: world.email } }],
  };
  const audited = [];
  const logged = [];
  const reads = [];
  const closes = [];
  const kept = [];
  let at = 1_000_000;
  const accounts = createGoogleAccounts({
    audit: { record: (entry) => audited.push(entry) },
    can,
    tenantNow: async () => tenant,
    browserProfilesFor: async () => ({
      list: async () => ({ enabled: true, profiles: [] }),
      readSession: async ({ name }) => {
        reads.push(name);
        return { up: true, cookies: [], pages: pagesOf(reads.length) };
      },
      closePages: async (args) => {
        closes.push(args);
        return closePages ? closePages(args) : { up: true, closed: 1 };
      },
    }),
    profilesOf: async () => profiles.map((name) => ({ name })),
    keepCheck: (server, check) => kept.push({ server, check }),
    env,
    now: () => at,
    log: (line) => logged.push(line),
  });
  t.after(async () => {
    accounts.close();
    await world.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const everything = () => JSON.stringify({ audited, logged });
  return { world, accounts, tenant, clients, env, audited, logged, reads, closes, kept, everything, tick: (ms) => (at += ms), root: join(clients, "homebase") };
}

/** Lets the best-effort tab closing a flow's end starts run to its end. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

// ---- the client file -----------------------------------------------------------------------------------------------------------

test("a client file is sealed by the vault and neither its text nor its secret is in an answer, an audit entry or a log line", async (t) => {
  const r = await rig(t);
  const answer = await r.accounts.saveClient(ADMIN, { server: "gws-new", file: clientFile() });
  assert.deepEqual(answer, { saved: true, clientFile: "google-client-gws-new.secret" });
  const path = join(r.root, "google-client-gws-new.secret");
  const stored = readFileSync(path, "utf8");
  assert.ok(isEnvelope(stored), "the file on disk is the vault's envelope");
  assert.ok(!stored.includes(CLIENT_SECRET) && !stored.includes(CLIENT_ID));
  const opened = JSON.parse(openSealed(stored, { aad: credentialAad("homebase", "google-client-gws-new.secret"), tenant: { id: "homebase" }, env: r.env }));
  assert.deepEqual(opened, { installed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }, "only what the container reads is kept");
  assert.ok(!JSON.stringify(answer).includes(CLIENT_SECRET));
  assert.ok(!r.everything().includes(CLIENT_SECRET) && !r.everything().includes(CLIENT_ID));
  assert.equal(r.audited.at(-1).action, "google-account.client");
  // Sealed to one name: copied under another, it does not open.
  assert.throws(() => openSealed(stored, { aad: credentialAad("homebase", "google-client-other.secret"), tenant: { id: "homebase" }, env: r.env }));
});

test("a file that is not a Desktop app's client is refused with its reason, and nothing is written", async (t) => {
  const r = await rig(t);
  const refused = async (file, code) => {
    await assert.rejects(r.accounts.saveClient(ADMIN, { server: "gws-new", file }), (err) => err.code === code && err.status === 422 && !String(err.message).includes(CLIENT_SECRET), `${code}`);
  };
  await refused(JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }), "not_desktop");
  await refused("not json", "not_json");
  await refused("", "not_json");
  await refused(undefined, "not_json");
  await refused("[]", "not_json");
  await refused(JSON.stringify({ installed: { client_id: CLIENT_ID } }), "no_client");
  await refused(JSON.stringify({ installed: { client_secret: CLIENT_SECRET } }), "no_client");
  await refused(JSON.stringify({ type: "service_account", private_key: CLIENT_SECRET }), "no_client");
  await refused(JSON.stringify({ installed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, pad: "x".repeat(20_000) } }), "not_json");
  await assert.rejects(r.accounts.saveClient(ADMIN, { server: "Bad Name", file: clientFile() }), (err) => err.code === "bad_server");
  assert.deepEqual(readdirSync(r.root), [], "nothing was written");
  assert.ok(!r.everything().includes(CLIENT_SECRET));
  assert.equal(readClientFile(clientFile()).id, CLIENT_ID);
});

test("saving a client needs connectors.add_supported and credentials.write both, refuses a name that is taken, and never writes over a file it did not make", async (t) => {
  const r = await rig(t);
  for (const who of [SUPPORTER, KEYHOLDER, person("nobody@example.com")]) {
    await assert.rejects(r.accounts.saveClient(who, { server: "gws-new", file: clientFile() }), (err) => err.status === 403 && /capability|takes a permission/.test(err.message), who.email);
  }
  assert.deepEqual(readdirSync(r.root), []);
  await assert.rejects(r.accounts.saveClient(ADMIN, { server: "gws-work", file: clientFile() }), (err) => err.code === "exists" && err.status === 409);
  writeFileSync(join(r.root, "google-client-gws-mine.secret"), "a hand-made file\n");
  await assert.rejects(r.accounts.saveClient(ADMIN, { server: "gws-mine", file: clientFile() }), (err) => err.code === "exists");
  assert.equal(readFileSync(join(r.root, "google-client-gws-mine.secret"), "utf8"), "a hand-made file\n");
  // A file this made may be made again before the account is added (the person chose another file).
  await r.accounts.saveClient(ADMIN, { server: "gws-new", file: clientFile() });
  await r.accounts.saveClient(ADMIN, { server: "gws-new", file: clientFile({ client_secret: `${CLIENT_SECRET}-2` }) });
});

test("a client file taken back is removed only when no account uses it and only when this made it", async (t) => {
  const r = await rig(t);
  await r.accounts.saveClient(ADMIN, { server: "gws-new", file: clientFile() });
  assert.deepEqual(await r.accounts.removeClient(ADMIN, "gws-new"), { removed: true });
  assert.equal(existsSync(join(r.root, "google-client-gws-new.secret")), false);
  assert.deepEqual(await r.accounts.removeClient(ADMIN, "gws-new"), { removed: false });
  writeFileSync(join(r.root, "google-client-gws-work.secret"), "kept\n");
  await assert.rejects(r.accounts.removeClient(ADMIN, "gws-work"), (err) => err.code === "in_use");
  writeFileSync(join(r.root, "google-client-gws-mine.secret"), "kept\n");
  await assert.rejects(r.accounts.removeClient(ADMIN, "gws-mine"), (err) => err.code === "not_ours");
  await assert.rejects(r.accounts.removeClient(SUPPORTER, "gws-new"), (err) => err.status === 403);
});

// ---- the state -------------------------------------------------------------------------------------------------------------------

test("the list says which accounts answer, the next free port of the range and whether there are browsers; another kind of install gets none", async (t) => {
  const r = await rig(t);
  // A port the test holds and that answers nobody: one probed and released could be taken by another process before it is used.
  const dead = await startDeadPort();
  t.after(() => dead.close());
  const closed = dead.port;
  r.tenant.servers.push({ name: "gws-other", transport: { kind: "streamable-http", url: `http://127.0.0.1:${GWS_ACCOUNT_PORTS.from}/mcp` }, hosted: { kind: "google-workspace", clientFile: "x.secret" } });
  r.tenant.servers.push({ name: "gws-down", transport: { kind: "streamable-http", url: `http://127.0.0.1:${closed}/mcp` }, hosted: { kind: "google-workspace", clientFile: "y.secret" } });
  const state = await r.accounts.list(ADMIN);
  assert.equal(state.enabled, true);
  assert.equal(state.nextPort, GWS_ACCOUNT_PORTS.from + 1);
  assert.deepEqual(state.accounts[0], { server: "gws-work", email: "work@example.com", port: r.world.port, ready: true });
  assert.equal(state.accounts[2].ready, false, "nothing answers on that port");
  assert.deepEqual(state.taken, ["gws-work", "gws-other", "gws-down"]);
  assert.deepEqual(state.browsers, { enabled: true, canMake: true });
  assert.equal((await r.accounts.list(OTHER)).browsers.canMake, false);
  for (let port = GWS_ACCOUNT_PORTS.from; port <= GWS_ACCOUNT_PORTS.to; port += 1) r.tenant.servers.push({ name: `gws-${port}`, transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` } });
  assert.equal((await r.accounts.list(ADMIN)).nextPort, null, "every port of the range is taken");
});

// ---- the sign-in -----------------------------------------------------------------------------------------------------------------

test("a sign-in asks the account for its link as the pinned address, and the address the person pasted is handed to the account's own port", async (t) => {
  const r = await rig(t);
  const { flow } = await r.accounts.start(ADMIN, { server: "gws-work" });
  assert.equal(flow.status, "waiting");
  assert.equal(flow.email, "work@example.com");
  assert.match(flow.link, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
  assert.equal(new URL(flow.link).searchParams.get("login_hint"), "work@example.com");
  assert.deepEqual(r.world.asked, { name: "start_google_auth", arguments: { service_name: "Google Workspace", user_google_email: "work@example.com" } });
  const after = await r.accounts.address(ADMIN, flow.id, { address: callbackAddress(r.world) });
  assert.equal(after.flow.status, "signed-in");
  assert.equal(after.flow.as, "work@example.com");
  assert.equal(after.flow.link, null, "the link is shown only while the flow waits");
  assert.equal(r.world.callbacks.length, 1);
  assert.equal(r.world.callbacks[0].code, CODE);
  assert.equal(r.world.callbacks[0].state, r.world.state);
  const read = await r.accounts.status(ADMIN, flow.id);
  assert.equal(read.flow.status, "signed-in");
  assert.ok(!JSON.stringify([after, read]).includes(CODE), "the code is in no answer");
  assert.ok(!r.everything().includes(CODE) && !r.everything().includes(r.world.state), "nor in an audit entry or a log line");
});

test("an address that is not this sign-in's redirect is told so, nothing is handed over, and the sign-in goes on waiting", async (t) => {
  const r = await rig(t);
  const { flow } = await r.accounts.start(ADMIN, { server: "gws-work" });
  const wrong = [
    callbackAddress(r.world, { host: "evil.example.com" }),
    callbackAddress(r.world, { host: "localhost.evil.example.com" }),
    callbackAddress(r.world, { port: r.world.port + 1 }),
    callbackAddress(r.world, { path: "/other" }),
    callbackAddress(r.world, { state: "0".repeat(16) }),
    callbackAddress(r.world).replace("http:", "https:"),
    `http://localhost:${r.world.port}/oauth2callback?state=${r.world.state}`,
    "not an address",
    "",
    `${callbackAddress(r.world)}${"x".repeat(5000)}`,
  ];
  for (const address of wrong) {
    const { flow: now } = await r.accounts.address(ADMIN, flow.id, { address });
    assert.equal(now.status, "waiting", address.slice(0, 60));
    assert.equal(now.code, "bad_address");
    assert.ok(now.link, "the link stays, so the person can go again");
  }
  assert.deepEqual(r.world.callbacks, [], "the account saw no callback");
  const good = await r.accounts.address(ADMIN, flow.id, { address: callbackAddress(r.world, { host: "127.0.0.1" }) });
  assert.equal(good.flow.status, "signed-in");
  assert.equal(good.flow.code, null);
  assert.deepEqual(r.kept, [{ server: "gws-work", check: { ok: true } }], "a good sign-in is the account's last check, so an earlier wrong account is cleared");
});

test("signing in as another Google account than the one the account is pinned to fails and says who signed in; Google's refusal is its own code", async (t) => {
  const r = await rig(t);
  r.world.signedInAs = "someone.else@example.com";
  const { flow } = await r.accounts.start(ADMIN, { server: "gws-work" });
  const wrongAccount = await r.accounts.address(ADMIN, flow.id, { address: callbackAddress(r.world) });
  assert.equal(wrongAccount.flow.status, "failed");
  assert.equal(wrongAccount.flow.code, "wrong_account");
  assert.equal(wrongAccount.flow.as, "someone.else@example.com");
  assert.deepEqual(r.kept.map((k) => [k.server, k.check.ok, k.check.code]), [["gws-work", false, "wrong_account"]], "the row keeps saying so after the flow is gone");
  const { flow: second } = await r.accounts.start(ADMIN, { server: "gws-work" });
  const denied = await r.accounts.address(ADMIN, second.id, { address: `http://localhost:${r.world.port}/oauth2callback?error=access_denied&state=${r.world.state}` });
  assert.equal(denied.flow.status, "failed");
  assert.equal(denied.flow.code, "denied");
  assert.equal(r.world.callbacks.length, 1, "a refusal is not handed to the account");
  assert.equal(r.kept.length, 1, "a refusal is not a wrong account");
  const { flow: third } = await r.accounts.start(ADMIN, { server: "gws-work" });
  r.world.status = 500;
  const broke = await r.accounts.address(ADMIN, third.id, { address: callbackAddress(r.world) });
  assert.equal(broke.flow.code, "failed");
});

test("the sign-in browser's tab is read: the redirect a tab kept is handed over once, a tab of another site or flow is not", async (t) => {
  const world = await fakeAccount();
  let page = null;
  const r = await rig(t, { account: world, profiles: ["google-ab12"], pagesOf: () => [{ url: "https://example.com/", title: "x" }, ...(page ? [{ url: page, title: "localhost" }] : [])] });
  const { flow } = await r.accounts.start(ADMIN, { server: "gws-work", profile: "google-ab12" });
  assert.equal(flow.profile, "google-ab12");
  assert.equal((await r.accounts.status(ADMIN, flow.id)).flow.status, "waiting", "Google's own page is no redirect");
  page = callbackAddress(world, { state: "f".repeat(16) });
  assert.equal((await r.accounts.status(ADMIN, flow.id)).flow.status, "waiting", "a redirect of another flow is left alone");
  page = callbackAddress(world);
  const done = await r.accounts.status(ADMIN, flow.id);
  assert.equal(done.flow.status, "signed-in");
  await r.accounts.status(ADMIN, flow.id);
  assert.equal(world.callbacks.length, 1, "handed over once");
  assert.deepEqual([...new Set(r.reads)], ["google-ab12"]);
});

test("when a flow with a browser ends, in any of the four ways, the browser is asked once to close this flow's tabs; a flow without one asks nothing", async (t) => {
  const r = await rig(t, { profiles: ["google-ab12"] });
  const state = r.world.state;
  const expected = (n) => assert.deepEqual(r.closes.slice(n - 1), [{ name: "google-ab12", state }], `closed once after ending ${n}`);

  const signedIn = await r.accounts.start(ADMIN, { server: "gws-work", profile: "google-ab12" });
  assert.equal(r.closes.length, 0, "nothing is closed while the sign-in is open");
  await r.accounts.address(ADMIN, signedIn.flow.id, { address: callbackAddress(r.world) });
  await settle();
  assert.equal((await r.accounts.status(ADMIN, signedIn.flow.id)).flow.status, "signed-in");
  await r.accounts.cancel(ADMIN, signedIn.flow.id);
  await r.accounts.status(ADMIN, signedIn.flow.id);
  await settle();
  assert.equal(r.closes.length, 1, "an ended flow is not closed for again");
  expected(1);

  r.world.signedInAs = "someone-else@example.com";
  const wrong = await r.accounts.start(ADMIN, { server: "gws-work", profile: "google-ab12" });
  await r.accounts.address(ADMIN, wrong.flow.id, { address: callbackAddress(r.world) });
  await settle();
  assert.equal((await r.accounts.status(ADMIN, wrong.flow.id)).flow.code, "wrong_account");
  assert.equal(r.closes.length, 2);
  expected(2);

  const denied = await r.accounts.start(ADMIN, { server: "gws-work", profile: "google-ab12" });
  await r.accounts.address(ADMIN, denied.flow.id, { address: `http://localhost:${r.world.port}/oauth2callback?state=${state}&error=access_denied` });
  await settle();
  assert.equal(r.closes.length, 3);
  expected(3);

  const expiring = await r.accounts.start(ADMIN, { server: "gws-work", profile: "google-ab12" });
  r.tick(11 * 60 * 1000);
  assert.equal((await r.accounts.status(ADMIN, expiring.flow.id)).flow.status, "expired");
  await settle();
  assert.equal(r.closes.length, 4);
  expected(4);

  const cancelled = await r.accounts.start(ADMIN, { server: "gws-work", profile: "google-ab12" });
  await r.accounts.cancel(ADMIN, cancelled.flow.id);
  await settle();
  assert.equal(r.closes.length, 5);
  expected(5);

  const plain = await r.accounts.start(ADMIN, { server: "gws-work" });
  await r.accounts.address(ADMIN, plain.flow.id, { address: callbackAddress(r.world) });
  await r.accounts.cancel(ADMIN, plain.flow.id);
  await settle();
  assert.equal(r.closes.length, 5, "a flow without a browser closes nothing");
});

test("a browser that will not close the tabs changes nothing of the outcome and leaves no address or code in the log", async (t) => {
  for (const failure of [() => Promise.reject(Object.assign(new Error(`down ${CODE}`), { code: "ECONNREFUSED" })), () => ({ enabled: false, reason: "no" })]) {
    const r = await rig(t, { profiles: ["google-ab12"], closePages: failure });
    const { flow } = await r.accounts.start(ADMIN, { server: "gws-work", profile: "google-ab12" });
    const answered = await r.accounts.address(ADMIN, flow.id, { address: callbackAddress(r.world) });
    await settle();
    assert.equal(answered.flow.status, "signed-in");
    assert.equal((await r.accounts.status(ADMIN, flow.id)).flow.status, "signed-in");
    assert.equal(r.audited.at(-1).outcome, "ok");
    assert.equal(r.closes.length, 1);
    assert.ok(r.logged.length >= 1);
    assert.ok(!r.everything().includes(CODE) && !r.everything().includes(r.world.state), "no code, state or address in a log line");
  }
});

test("a sign-in opens only on a browser profile the person may manage, and the other person's sign-in is theirs alone", async (t) => {
  const r = await rig(t, { profiles: ["mine-one"] });
  await assert.rejects(r.accounts.start(ADMIN, { server: "gws-work", profile: "someone-elses" }), (err) => err.code === "bad_profile");
  await assert.rejects(r.accounts.start(ADMIN, { server: "gws-work", profile: "Bad Name" }), (err) => err.code === "bad_profile");
  const { flow } = await r.accounts.start(ADMIN, { server: "gws-work", profile: "mine-one" });
  await assert.rejects(r.accounts.status(OTHER, flow.id), (err) => err.status === 404);
  await assert.rejects(r.accounts.address(OTHER, flow.id, { address: callbackAddress(r.world) }), (err) => err.status === 404);
  await assert.rejects(r.accounts.cancel(OTHER, flow.id), (err) => err.status === 404);
  await assert.rejects(r.accounts.start(OTHER, { server: "gws-work" }), (err) => err.code === "flow_busy" && err.status === 409);
  assert.equal((await r.accounts.cancel(ADMIN, flow.id)).flow.status, "cancelled");
  // Once it ended, the other person may start; the same person starting again ends the first.
  const second = await r.accounts.start(OTHER, { server: "gws-work" });
  const third = await r.accounts.start(OTHER, { server: "gws-work" });
  assert.equal((await r.accounts.status(OTHER, second.flow.id)).flow.status, "cancelled");
  assert.equal(third.flow.status, "waiting");
});

test("a sign-in needs both capabilities, an account of this installation with an address, and a container that answers", async (t) => {
  const r = await rig(t);
  for (const who of [SUPPORTER, KEYHOLDER]) await assert.rejects(r.accounts.start(who, { server: "gws-work" }), (err) => err.status === 403);
  await assert.rejects(r.accounts.start(ADMIN, { server: "gws-nope" }), (err) => err.status === 404);
  r.tenant.servers.push({ name: "gws-bare", transport: { kind: "streamable-http", url: `http://127.0.0.1:${r.world.port}/mcp` }, hosted: { kind: "google-workspace", clientFile: "x.secret" } });
  await assert.rejects(r.accounts.start(ADMIN, { server: "gws-bare" }), (err) => err.code === "no_email");
  const down = await rig(t, { account: await fakeAccount() });
  await down.world.close();
  await assert.rejects(down.accounts.start(ADMIN, { server: "gws-work" }), (err) => err.code === "not_ready" && err.status === 409);
});

test("a flow ends by itself after ten minutes", async (t) => {
  const r = await rig(t);
  const { flow } = await r.accounts.start(ADMIN, { server: "gws-work" });
  r.tick(10 * 60_000 + 1);
  const { flow: later } = await r.accounts.status(ADMIN, flow.id);
  assert.equal(later.status, "expired");
  assert.equal(later.code, "timeout");
  await assert.rejects(r.accounts.address(ADMIN, flow.id, { address: callbackAddress(r.world) }), (err) => err.code === "not_waiting");
});

test("the link is only read from the account's own answer and only when it is Google's", async () => {
  assert.equal(linkIn("1. Open:\n   Authorization URL: https://accounts.google.com/o/oauth2/auth?a=b&state=s\n2. Then"), "https://accounts.google.com/o/oauth2/auth?a=b&state=s");
  assert.equal(linkIn("no link here"), null);
});

// ---- over HTTP -------------------------------------------------------------------------------------------------------------------

test("the routes answer as the module does", async (t) => {
  const r = await rig(t);
  const { createServer: createSettingsServer } = await import("./http.mjs");
  const http = createSettingsServer({ settings: {}, googleAccounts: r.accounts, bearer: () => "k".repeat(40), identify: (headers) => (headers["x-vera-identity"] === "ada" ? { ok: true, caller: ADMIN } : { ok: false, status: 401, reason: "nobody" }) });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());
  const call = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${http.address().port}${path}`, { method, headers: { authorization: `Bearer ${"k".repeat(40)}`, "x-vera-identity": "ada", ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  assert.equal((await call("/v1/google-accounts")).json.accounts[0].server, "gws-work");
  const saved = await call("/v1/google-accounts/client", { method: "PUT", body: { server: "gws-new", file: clientFile() } });
  assert.deepEqual([saved.status, saved.json], [200, { saved: true, clientFile: "google-client-gws-new.secret" }]);
  const refused = await call("/v1/google-accounts/client", { method: "PUT", body: { server: "gws-new", file: JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }) } });
  assert.deepEqual([refused.status, refused.json.code], [422, "not_desktop"]);
  assert.ok(!JSON.stringify(refused.json).includes(CLIENT_SECRET));
  const started = await call("/v1/google-accounts/sign-ins", { method: "POST", body: { server: "gws-work" } });
  assert.equal(started.status, 200);
  const id = started.json.flow.id;
  assert.equal((await call(`/v1/google-accounts/sign-ins/${id}`)).json.flow.status, "waiting");
  const pasted = await call(`/v1/google-accounts/sign-ins/${id}/address`, { method: "POST", body: { address: callbackAddress(r.world) } });
  assert.equal(pasted.json.flow.status, "signed-in");
  assert.equal((await call("/v1/google-accounts/sign-ins/not-a-flow")).status, 404);
  assert.equal((await call(`/v1/google-accounts/sign-ins/${id}`, { method: "DELETE" })).json.flow.status, "signed-in", "an ended sign-in stays as it ended");
  assert.deepEqual((await call("/v1/google-accounts/client/gws-new", { method: "DELETE" })).json, { removed: true });
});

// ---- adding the account: the change the wizard sends -----------------------------------------------------------------------------

const ROLES = `
roles:
  - name: Supporters
    members: [ann@example.com]
    grants: [settings.read, connectors.add_supported]
    capabilities: {}
  - name: Keyholders
    members: [kay@example.com]
    grants: [settings.read, connectors.add_supported, credentials.write]
    capabilities: {}
  - name: Customers
    members: [cy@example.com]
    grants: [settings.read, connectors.add_custom, credentials.write]
    capabilities: {}
`;
const SUPPORT = person("ann@example.com");
const KEY_PERSON = person("kay@example.com");
const CUSTOM_PERSON = person("cy@example.com");
const PEOPLE = [SUPPORT, KEY_PERSON, CUSTOM_PERSON];
const entry = catalog.get("google-workspace");
const accountServer = (name, port, extra = {}) => ({ ...catalog.serverFor(entry, { name, port, email: `${name}@example.com`, label: "Work" }), ...extra });
const adding = (server) => ({ ops: [{ op: "append", path: ["servers"], value: server }, { op: "append", path: ["voices", 0, "servers"], value: server.name }] });

async function changes(t) {
  const s = await makeSettings({ can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability), connectorCatalog: catalog, tenantText: (text) => `${text}\n${ROLES}` });
  t.after(() => s.cleanup());
  return s;
}

test("the account the catalog's entry produces is added by whoever holds connectors.add_supported and credentials.write, and is then a connector that entry's own", async (t) => {
  const s = await changes(t);
  const server = accountServer("gws-work", 8775);
  assert.equal(catalog.match(server), "google-workspace");
  const needs = await s.settings.change(SUPPORT, adding(server)).then(() => null, (err) => err);
  assert.equal(needs?.status, 403, "a person without credentials.write cannot add an account, which carries a client file");
  assert.match(String(needs?.message), /credentials\.write/);
  await assert.rejects(s.settings.change(CUSTOM_PERSON, adding(server)), (err) => err.status === 403 && /connectors\.add_supported/.test(err.message));
  const done = await s.settings.change(KEY_PERSON, adding(server));
  assert.ok(done.revision);
  const state = await s.settings.state(KEY_PERSON);
  const saved = state.config.servers.find((each) => each.name === "gws-work");
  assert.equal(saved.hosted.clientFile, "google-client-gws-work.secret");
  assert.equal(catalog.match(saved), "google-workspace");
  assert.ok(state.config.voices[0].servers.includes("gws-work"));
  // It is a connector a person manages (its check is recorded), not one of the installation's own services.
  const checked = await s.settings.recordConnectorCheck(KEY_PERSON, "gws-work", { ok: true, tools: 87, asks: 51, call: { ok: true } });
  assert.equal(checked.ok, true);
  assert.equal((await s.settings.state(KEY_PERSON)).connectorChecks["gws-work"].ok, true);
});

test("an account that is not exactly what the entry produces is custom: another port, another client file, another door, another field", async (t) => {
  const s = await changes(t);
  const base = accountServer("gws-work", 8775);
  const kinds = {
    "a port outside the range": { ...base, transport: { kind: "streamable-http", url: "http://127.0.0.1:8319/mcp" } },
    "the per-user server's port": { ...base, transport: { kind: "streamable-http", url: "http://127.0.0.1:8780/mcp" } },
    "another credential file of the installation": { ...base, hosted: { ...base.hosted, clientFile: "anthropic.secret" } },
    "another account's client file": { ...base, hosted: { ...base.hosted, clientFile: "google-client-gws-other.secret" } },
    "a door": { ...base, auth: { kind: "header", header: "Authorization", ref: "CONN_X", scheme: "Bearer" } },
    "another kind of hosting": { ...base, hosted: { kind: "openwa" } },
    "a tool that runs freely": { ...base, readTools: [...base.readTools, "send_gmail_message"] },
    "a file link elsewhere": { ...base, fileLinks: ["/other/"] },
    "an extra field": { ...base, memory: "group" },
  };
  for (const [what, server] of Object.entries(kinds)) {
    assert.equal(catalog.match(server), null, what);
    // Not the entry's, so not the supported door's: it falls to the custom door's rules, whose address policy refuses a loopback address.
    await assert.rejects(s.settings.change(KEY_PERSON, adding(server)), (err) => err.status === 403, what);
  }
  await assert.rejects(s.settings.change(CUSTOM_PERSON, adding(kinds["a port outside the range"])), (err) => err.status === 403 && /https/.test(JSON.stringify(err.problems ?? err.message)), "the custom door does not take a loopback address either");
});

test("the catalog lists the Google entry with no address of its own, and refuses to test it by address", async (t) => {
  const compose = await changes(t);
  const view = await compose.settings.connectorCatalogView(KEY_PERSON);
  const google = view.entries.find((each) => each.id === "google-workspace");
  assert.equal(google?.url, null);
  assert.equal(google?.host, null);
  assert.equal(google?.auth.kind, "hosted");
  assert.deepEqual(google?.added, []);
  await assert.rejects(compose.settings.testConnector(KEY_PERSON, { catalog: "google-workspace" }), (err) => err.status === 422);
});
