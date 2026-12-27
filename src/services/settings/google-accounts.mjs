// The Google accounts an installation hosts, added from Settings (docs/develop/servers/settings.md, "A Google account from the catalog"). One account is a server of the tenant file that says
// `hosted: { kind: google-workspace }`, served by the `gws-accounts` container (docs/develop/servers/gws.md, "Several accounts"): its own process, its own loopback port, pinned to one Google
// account, signing in with the Google OAuth client of that account (a Desktop app the person makes in their own Google Cloud project).
//
// The connector wizard adds the server with an ordinary change (the catalog's `google-workspace` entry); this file is the three things a change cannot do:
//
//   the client file   `PUT /v1/google-accounts/client`: the JSON Google gives, checked, reduced to the two fields the container reads, and sealed by the vault under `<tenant>/<file>`. The value
//                     is in no answer, log, audit entry or job: what comes back is the file's name.
//   the sign-in       the account's container is asked for Google's authorization link (its own `start_google_auth` tool, with the pinned address), the person signs in on a browser's screen (or
//                     in their own browser) and Google redirects to `http://localhost:<port>/oauth2callback?...`. That address is only meaningful inside the install: the service reads it from
//                     the sign-in browser's tab (a tab that failed to load keeps the address it asked for) or takes it as pasted, checks it is this flow's (host `localhost`, the account's own
//                     port, path, the `state` of the link), and hands it to the account's own port from here. The code in it is single-use, is never written down and never logged.
//   the state         `GET /v1/google-accounts`: the accounts, which of them answer, the next free port and what the person may use to sign in.
//
// Who may: whoever holds the permission for a Google account of their own (`accounts.google`), or `connectors.add_supported` with `credentials.write` (the first adds the
// connector, the second makes the client file). Without either, a person still signs in again to the account they have. A sign-in is the
// caller's own: one open flow per account, and another person's is refused until it ends. Flows live in memory for ten minutes (a restart ends them).
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, rmSync } from "node:fs";
import { GWS_ACCOUNT_PORTS, googleClientFileFor, hostedOf, portOf } from "../../tenant/hosted-servers.mjs";
import { clientsDir as installClientsDir } from "../../tenant/install.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { MAX_CREDENTIAL_BYTES, credentialAad, isEnvelope, writeVaultCredential } from "../../secrets/vault.mjs";
import { ChangeError } from "./changes.mjs";
import { accountAccess } from "../../tenant/capabilities.mjs";
import { CAPABILITY } from "./fields.mjs";
import { refusedMessage } from "./own-accounts.mjs";
import { createClientUploads } from "./client-uploads.mjs";
import { assertGoogleRoom, isAdministrator } from "./member-limits.mjs";

/** A flow is open for this long. */
export const FLOW_TTL_MS = 10 * 60_000;
const KEEP_MS = 15 * 60_000;
const CALLBACK_TIMEOUT_MS = 45_000;
const ASK_TIMEOUT_MS = 20_000;
const MAX_ADDRESS = 4096;
const SERVER_NAME = /^[a-z][a-z0-9-]{1,39}$/;
const PROFILE_NAME = /^[a-z][a-z0-9-]{1,31}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LINK = /Authorization URL:\s*(\S+)/;
const USER_ID = /class="user-id">([^<]{1,254})</;
const CALLBACK_PATH = "/oauth2callback";
const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1"]);

const fail = (message, code, status) => new ChangeError(message, { code, status });
const lower = (text) => String(text ?? "").trim().toLowerCase();

/**
 * What a Google OAuth client file must hold: the `installed` section a Desktop app has, with an id and a secret. Returns the two values, or `{ code, message }` (never the text).
 * @param {unknown} text
 */
export function readClientFile(text) {
  if (typeof text !== "string" || text.trim() === "") return { code: "not_json", message: "That file is empty. Choose the JSON file Google gave you for the client." };
  if (Buffer.byteLength(text) > MAX_CREDENTIAL_BYTES) return { code: "not_json", message: "That file is too big to be a Google client file." };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { code: "not_json", message: "That file is not the JSON file Google gives for a client." };
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return { code: "not_json", message: "That file is not the JSON file Google gives for a client." };
  if (data.installed === undefined && data.web !== undefined) {
    return { code: "not_desktop", message: "That is a web client. Make a client of type Desktop app: Google only lets a Desktop app come back to this installation's address." };
  }
  const section = data.installed;
  if (section === null || typeof section !== "object" || Array.isArray(section)) return { code: "no_client", message: "That file has no Desktop app client in it. Download the JSON from the client's page in Google Cloud." };
  const id = typeof section.client_id === "string" ? section.client_id.trim() : "";
  const secret = typeof section.client_secret === "string" ? section.client_secret.trim() : "";
  if (id === "" || secret === "") return { code: "no_client", message: "That file has no client id or no client secret. Download the JSON from the client's page in Google Cloud." };
  return { id, secret };
}

/** The authorization link in the text the account's own `start_google_auth` tool answers with ("Authorization URL: <link>"), or null. */
export const linkIn = (text) => {
  const found = LINK.exec(String(text ?? ""));
  return found ? found[1].replace(/[)\]>.,;]+$/, "") : null;
};

/**
 * @param {{
 *   audit: { record: Function },
 *   can: (tenant: object|null, email: string|null, capability: string) => boolean,
 *   tenantNow: () => Promise<object|null>,
 *   browserProfilesFor?: (tenant: object) => Promise<object>|object,
 *   profilesOf?: (caller: object) => Promise<Array<{ name: string }>>,
 *   keepCheck?: (server: string, check: { ok: boolean, code?: string, reason?: string }) => unknown,
 *   env?: NodeJS.ProcessEnv,
 *   fetch?: typeof fetch,
 *   now?: () => number, ttlMs?: number, log?: (line: object) => void,
 * }} options `browserProfilesFor` is the harness's `BrowserProfiles` (its `readSession` reads the sign-in browser's tabs, its `closePages` closes this flow's tabs when it ends, its `list` says whether there are browsers at all); `profilesOf` the
 *   profiles the caller may manage (`settings.browsers.list`), which is the only set a sign-in may be opened on; `nameTaken` whether an account name was another's before (`settings.googleNameTaken`).
 */
export function createGoogleAccounts({ audit, can, tenantNow, browserProfilesFor = async () => ({ list: async () => ({ enabled: false }) }), profilesOf = async () => [], keepCheck = () => {}, nameTaken = async () => false, uploads = createClientUploads(), env = process.env, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(), ttlMs = FLOW_TTL_MS, log = () => {} }) {
  /** flow id -> the open or recently ended flow (process memory only). */
  const flows = new Map();

  async function tenantOrThrow(caller, action) {
    const tenant = await tenantNow();
    if (tenant === null) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { reason: "the configuration does not load" } });
      throw fail("the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `veractl config undo`", "broken", 409);
    }
    return tenant;
  }

  /**
   * Adding an account: everybody's, else `connectors.add_supported` for the account and `credentials.write` for the client file it carries. With `again` (the list and a
   * sign-in) who already has a Google account of their own passes too.
   */
  function need(tenant, caller, action, target, { again = false } = {}) {
    const email = caller?.email ?? null;
    if (email && accountAccess(tenant, email, "google") === "open") return;
    if (again && email && hostedOf(tenant, "google-workspace").some((server) => lower(server.owner) === lower(email))) return;
    for (const capability of [CAPABILITY.addSupported, CAPABILITY.credentials]) {
      if (can(tenant, caller?.email ?? null, capability)) continue;
      audit.record({ actor: caller, action, target, outcome: "denied", detail: { capability } });
      // Without the permission to add one at all, the person is told who gives it.
      throw fail(capability === CAPABILITY.addSupported ? refusedMessage(tenant, "google") : `this needs the ${capability} capability`, "forbidden", 403);
    }
  }

  const fileOf = (tenant, name) => resolveCredentialPath(installClientsDir(env), tenant, name);
  const ownerOf = (caller) => lower(caller?.email);

  /** The first free port of the range the catalog gives, or null when every one is taken (by any server of the tenant, not only a Google account). */
  function nextPortOf(tenant) {
    const used = new Set((tenant.servers ?? []).map((server) => portOf(server)).filter((port) => port !== null));
    for (let port = GWS_ACCOUNT_PORTS.from; port <= GWS_ACCOUNT_PORTS.to; port += 1) if (!used.has(port)) return port;
    return null;
  }

  async function answers(port) {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function browsersOf(tenant, caller) {
    const canMake = can(tenant, caller?.email ?? null, CAPABILITY.addBrowser);
    try {
      const adapter = await browserProfilesFor(tenant);
      const listed = await adapter.list();
      return { enabled: listed?.enabled !== false, canMake };
    } catch {
      return { enabled: false, canMake };
    }
  }

  // ---- the state --------------------------------------------------------------------------------------------------------

  /** The accounts, the next free port and what a sign-in can use. `enabled` is true: the installation runs its own containers. */
  async function list(caller) {
    const action = "google-account.list";
    const tenant = await tenantOrThrow(caller, action);
    need(tenant, caller, action, undefined, { again: true });
    // An account a person added for themselves is theirs alone, in the list too (an administrator is shown it by name and owner in Settings, not here).
    const visible = (server) => lower(server.owner) === "" || lower(server.owner) === ownerOf(caller);
    const accounts = await Promise.all(
      hostedOf(tenant, "google-workspace").filter(visible).map(async (server) => ({ server: server.name, email: server.hosted.email ?? null, port: portOf(server), ready: await answers(portOf(server)) })),
    );
    return { enabled: true, nextPort: nextPortOf(tenant), taken: (tenant.servers ?? []).filter(visible).map((server) => server.name), accounts, browsers: await browsersOf(tenant, caller) };
  }

  // ---- the client file --------------------------------------------------------------------------------------------------

  /** Whether `path` holds a file that is not one of the vault's (a hand-made credential, which this never overwrites). */
  function handMade(path) {
    let fd;
    try {
      fd = openSync(path, "r");
    } catch {
      return false;
    }
    try {
      const head = Buffer.alloc(32);
      const read = readSync(fd, head, 0, head.length, 0);
      return read > 0 && !isEnvelope(head.subarray(0, read).toString("utf8"));
    } finally {
      closeSync(fd);
    }
  }

  /** Stores the client file of an account about to be added, sealed by the vault. The answer is the file's name; the text is not kept, returned, logged or audited. */
  async function saveClient(caller, body = {}) {
    const action = "google-account.client";
    const tenant = await tenantOrThrow(caller, action);
    const server = typeof body.server === "string" ? body.server : "";
    need(tenant, caller, action, server || null);
    if (!SERVER_NAME.test(server)) throw fail("Name the account with lower-case letters, digits and hyphens, starting with a letter.", "bad_server", 422);
    if ((tenant.servers ?? []).some((each) => each.name === server) || (await nameTaken(server, caller?.email))) throw fail("A server with that name already exists. Choose another name for this account.", "exists", 409);
    assertGoogleRoom(tenant, caller.email);
    const read = readClientFile(body.file);
    if (read.code) {
      audit.record({ actor: caller, action, target: server, outcome: "refused", detail: { code: read.code } });
      throw fail(read.message, read.code, 422);
    }
    const clientFile = googleClientFileFor(server);
    const path = fileOf(tenant, clientFile);
    if (handMade(path)) throw fail("A credential file of that name is already there and was not made from here. Choose another name for this account.", "exists", 409);
    if (existsSync(path) && !sentBy(tenant, caller, server)) throw fail("A server with that name already exists. Choose another name for this account.", "exists", 409);
    // Only what the container reads (`sidecars/gws/accounts.py`): the rest of Google's file (its project, its addresses) is not kept.
    writeVaultCredential(path, JSON.stringify({ installed: { client_id: read.id, client_secret: read.secret } }), { aad: credentialAad(tenant.id, clientFile), tenant, env });
    uploads.record(server, caller.email);
    audit.record({ actor: caller, action, target: server, outcome: "ok", detail: {} });
    return { saved: true, clientFile };
  }

  /** Whether the file of the account `server` is the caller's to write over or remove: they sent it, or they administer the installation. */
  const sentBy = (tenant, caller, server) => uploads.holderOf(server) === lower(caller?.email) || isAdministrator(tenant, caller?.email);

  /** Takes back a client file made for an account that was never added (the wizard was left). */
  async function removeClient(caller, server) {
    const action = "google-account.client.remove";
    const tenant = await tenantOrThrow(caller, action);
    need(tenant, caller, action, typeof server === "string" ? server : null);
    if (!SERVER_NAME.test(String(server))) throw fail("Name the account with lower-case letters, digits and hyphens, starting with a letter.", "bad_server", 422);
    const clientFile = googleClientFileFor(server);
    if (hostedOf(tenant, "google-workspace").some((each) => each.hosted.clientFile === clientFile)) throw fail("An account of this installation uses that file.", "in_use", 409);
    const path = fileOf(tenant, clientFile);
    if (handMade(path)) throw fail("That file was not made from here, so it is not removed from here.", "not_ours", 409);
    if (existsSync(path) && !sentBy(tenant, caller, server)) throw fail("Another person sent that file.", "not_ours", 409);
    let removed = true;
    try {
      rmSync(path);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      removed = false;
    }
    uploads.forget(server);
    audit.record({ actor: caller, action, target: server, outcome: "ok", detail: { removed } });
    return { removed };
  }

  // ---- the sign-in ------------------------------------------------------------------------------------------------------

  /** One call of a tool of the account's own MCP server, as a client does it: initialize, initialized, the call. Returns the text of the first content block. */
  async function callTool(port, name, args) {
    const url = `http://127.0.0.1:${port}/mcp`;
    const base = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    let session = null;
    const post = async (message) => {
      const res = await fetchImpl(url, { method: "POST", headers: { ...base, ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(message), signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
      session = res.headers.get("mcp-session-id") ?? session;
      const text = await res.text();
      if (!res.ok && res.status !== 202) throw new Error(`status ${res.status}`);
      if (text.trim() === "") return null;
      const data = /^\s*[{[]/.test(text) ? text : (text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).at(-1) ?? "");
      return data === "" ? null : JSON.parse(data);
    };
    await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vera-settings", version: "1" } } });
    await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    const answer = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
    const text = answer?.result?.content?.find((block) => block?.type === "text")?.text;
    if (answer?.error || answer?.result?.isError || typeof text !== "string") throw new Error("the account did not answer the call");
    return text;
  }

  /** Google's authorization link of the account, asked of the account itself: the one thing that holds the state and the PKCE verifier the redirect will be checked against. */
  async function authorizationLink(port, email) {
    let text;
    try {
      text = await callTool(port, "start_google_auth", { service_name: "Google Workspace", user_google_email: email });
    } catch {
      throw fail("This account is not answering yet. It starts a few seconds after it is added; try again in a moment.", "not_ready", 409);
    }
    const link = linkIn(text);
    let url = null;
    try {
      url = link === null ? null : new URL(link);
    } catch {
      url = null;
    }
    if (url === null || url.protocol !== "https:" || url.hostname !== "accounts.google.com") {
      // The server said something else (for instance that its client file is not usable): the words are its own and say nothing of a value, but it is not shown as a link.
      throw fail("This account could not start the Google sign-in. Its client file may be wrong: add the account again with the file Google gave you.", "not_ready", 409);
    }
    const state = url.searchParams.get("state");
    if (!state) throw fail("This account could not start the Google sign-in.", "not_ready", 409);
    return { link: url.toString(), state };
  }

  const openFlow = (server) => [...flows.values()].find((entry) => entry.server === server && entry.endedAt === null) ?? null;

  /**
   * Closes in the sign-in browser the tabs of THIS flow (the redirect page that kept the one-time code and Google's sign-in pages, found by the flow's `state`), once it is over.
   * Best effort: a browser that is not running is not started, and a failure is logged without an address (it carries a code) and changes nothing of the outcome.
   */
  async function closeTabs(entry) {
    try {
      const adapter = await browserProfilesFor(entry.tenant);
      const closed = await adapter.closePages({ name: entry.profile, state: entry.state });
      if (closed?.enabled === false) log({ level: "info", msg: "google sign-in: the sign-in browser's tabs were left open, this harness does not close them" });
    } catch (err) {
      log({ level: "info", msg: "google sign-in: the sign-in browser's tabs could not be closed", error: String(err?.code ?? err?.name ?? "error").slice(0, 60) });
    }
  }

  /** The one place a flow ends: signed in, failed, expired or cancelled. */
  function end(entry, status, code = null) {
    if (entry.endedAt !== null) return;
    entry.status = status;
    entry.code = code;
    entry.endedAt = now();
    entry.link = null;
    clearTimeout(entry.timer);
    if (entry.profile !== null) void closeTabs(entry);
  }

  function purge() {
    const at = now();
    for (const [id, entry] of flows) {
      if (entry.endedAt === null && at > entry.expiresAt) end(entry, "expired", "timeout");
      if (entry.endedAt !== null && at - entry.endedAt > KEEP_MS) flows.delete(id);
    }
  }

  const view = (entry) => ({
    id: entry.id,
    server: entry.server,
    email: entry.email,
    status: entry.status,
    link: entry.status === "waiting" ? entry.link : null,
    profile: entry.profile,
    code: entry.code,
    as: entry.as,
    expiresAt: new Date(entry.expiresAt).toISOString(),
  });

  function own(caller, id) {
    purge();
    const entry = flows.get(id);
    if (!entry || entry.owner !== ownerOf(caller)) throw fail("There is no such sign-in.", "not_found", 404);
    return entry;
  }

  /**
   * Whether `address` is this flow's redirect: Google's own `localhost` address of the account's port and path, carrying the `state` of the link. Returns the query to hand to the account,
   * `{ denied: true }` for Google's refusal, or null.
   */
  function redirectOf(entry, address) {
    if (typeof address !== "string" || address.length > MAX_ADDRESS) return null;
    let url;
    try {
      url = new URL(address.trim());
    } catch {
      return null;
    }
    if (url.protocol !== "http:" || !LOOPBACK_NAMES.has(url.hostname) || Number(url.port) !== entry.port || url.pathname !== CALLBACK_PATH) return null;
    if (url.searchParams.get("state") !== entry.state) return null;
    if (url.searchParams.get("error")) return { denied: true };
    if (!url.searchParams.get("code")) return null;
    return { query: url.searchParams.toString() };
  }

  /** How long a request that handed the redirect over waits for the account's answer before it says the sign-in is `linking` (the head's proxy gives up at 30 seconds; the account's token exchange can take longer). */
  const SETTLE_MS = 2500;

  /** Hands Google's redirect to the account's own port from inside the install, and reads who signed in from the page the account answers with. Settles the flow; never throws. */
  async function finish(entry, redirect) {
    let res;
    let page = "";
    try {
      res = await fetchImpl(`http://127.0.0.1:${entry.port}${CALLBACK_PATH}?${redirect.query}`, { redirect: "manual", signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS) });
      page = (await res.text()).slice(0, 64 * 1024);
    } catch {
      end(entry, "failed", "failed");
      return;
    }
    const found = USER_ID.exec(page);
    const as = res.ok && found ? found[1].trim() : null;
    if (as === null) {
      end(entry, "failed", "failed");
    } else {
      entry.as = as;
      if (lower(as) === lower(entry.email)) end(entry, "signed-in");
      else end(entry, "failed", "wrong_account");
    }
    if (entry.status === "signed-in") keepCheck(entry.server, { ok: true });
    else if (entry.code === "wrong_account") keepCheck(entry.server, { ok: false, code: "wrong_account", reason: "Signed in as another Google account than the one this account is pinned to." });
    audit.record({ actor: { email: entry.owner }, action: "google-account.sign-in.end", target: entry.server, outcome: entry.status === "signed-in" ? "ok" : "failed", detail: entry.code === null ? {} : { code: entry.code } });
  }

  /** Starts handing the redirect over and waits a moment for the outcome: a quick account answers in the same request, a slow one is read by the next poll. */
  async function deliver(entry, redirect) {
    if (redirect.denied) {
      end(entry, "failed", "denied");
      return;
    }
    entry.status = "linking";
    entry.code = null;
    const pending = finish(entry, redirect);
    await Promise.race([pending, new Promise((done) => setTimeout(done, SETTLE_MS).unref?.())]);
  }

  /** Looks at the tabs of the sign-in browser: the page Google sent the browser to failed to load (nothing listens on its port there) and the tab keeps that address. */
  async function watch(tenant, entry) {
    if (entry.profile === null || entry.watching || entry.status !== "waiting") return;
    entry.watching = true;
    try {
      const adapter = await browserProfilesFor(tenant);
      const read = await adapter.readSession({ name: entry.profile });
      for (const page of read?.pages ?? []) {
        const redirect = redirectOf(entry, page.url);
        if (redirect === null) continue;
        if (entry.status === "waiting") await deliver(entry, redirect);
        break;
      }
    } catch (err) {
      log({ level: "info", msg: "google sign-in: the browser's tabs could not be read", error: String(err?.code ?? err?.name ?? "error").slice(0, 60) });
    } finally {
      entry.watching = false;
    }
  }

  /** Starts the sign-in of one account of the tenant: its link, and (with `profile`) the browser whose screen the person signs in on. */
  async function start(caller, body = {}) {
    const action = "google-account.sign-in.start";
    const tenant = await tenantOrThrow(caller, action);
    const name = typeof body.server === "string" ? body.server : "";
    need(tenant, caller, action, name || null, { again: true });
    purge();
    // Another person's own account is "not there" for everyone else, an administrator included: its sign-in is its owner's.
    const server = hostedOf(tenant, "google-workspace").find((each) => each.name === name && (lower(each.owner) === "" || lower(each.owner) === ownerOf(caller)));
    if (!server) throw fail("There is no Google account with that name in this installation yet.", "not_found", 404);
    const email = server.hosted.email ?? "";
    if (!EMAIL.test(email)) throw fail("This account has no Google address to sign in as. Add it again with the address of the Google account.", "no_email", 409);
    let profile = null;
    if (body.profile !== undefined && body.profile !== null) {
      if (typeof body.profile !== "string" || !PROFILE_NAME.test(body.profile)) throw fail("That is not a browser profile name.", "bad_profile", 422);
      const mine = await profilesOf(caller);
      if (!mine.some((each) => each.name === body.profile)) throw fail("There is no browser profile of yours with that name.", "bad_profile", 404);
      profile = body.profile;
    }
    const prior = openFlow(name);
    if (prior) {
      if (prior.owner === ownerOf(caller)) end(prior, "cancelled");
      else {
        audit.record({ actor: caller, action, target: name, outcome: "refused", detail: { reason: "someone else is signing in" } });
        throw fail("Someone else is signing in to this account right now. Try again in a few minutes.", "flow_busy", 409);
      }
    }
    const { link, state } = await authorizationLink(portOf(server), email);
    const entry = { id: randomBytes(12).toString("hex"), owner: ownerOf(caller), tenant, server: name, port: portOf(server), email, state, link, profile, status: "waiting", code: null, as: null, watching: false, endedAt: null, expiresAt: now() + ttlMs, timer: null };
    entry.timer = setTimeout(() => purge(), ttlMs + 50);
    entry.timer.unref?.();
    flows.set(entry.id, entry);
    audit.record({ actor: caller, action, target: name, outcome: "ok", detail: { screen: profile !== null } });
    return { flow: view(entry) };
  }

  async function status(caller, id) {
    const tenant = await tenantOrThrow(caller, "google-account.sign-in.status");
    const entry = own(caller, id);
    need(tenant, caller, "google-account.sign-in.status", entry.server, { again: true });
    await watch(tenant, entry);
    return { flow: view(entry) };
  }

  /** The address the person's own browser ended on. One that is not this flow's redirect is told so and the flow goes on waiting. */
  async function address(caller, id, body = {}) {
    const action = "google-account.sign-in.address";
    const tenant = await tenantOrThrow(caller, action);
    const entry = own(caller, id);
    need(tenant, caller, action, entry.server, { again: true });
    if (entry.status !== "waiting") throw fail("This sign-in is not waiting for an address.", "not_waiting", 409);
    const redirect = redirectOf(entry, body.address);
    if (redirect === null) {
      entry.code = "bad_address";
      return { flow: view(entry) };
    }
    entry.code = null;
    await deliver(entry, redirect);
    return { flow: view(entry) };
  }

  async function cancel(caller, id) {
    const action = "google-account.sign-in.cancel";
    const tenant = await tenantOrThrow(caller, action);
    const entry = own(caller, id);
    need(tenant, caller, action, entry.server, { again: true });
    if (entry.endedAt === null) {
      end(entry, "cancelled");
      audit.record({ actor: caller, action, target: entry.server, outcome: "ok", detail: {} });
    }
    return { flow: view(entry) };
  }

  function close() {
    for (const entry of flows.values()) {
      clearTimeout(entry.timer);
      end(entry, "cancelled");
    }
  }

  return { list, saveClient, removeClient, start, status, address, cancel, close };
}
