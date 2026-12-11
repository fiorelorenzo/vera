// LOR-813: the installation's GitHub App, and each person's own GitHub, as the Settings service holds them.
//
// One app per installation (public, so an organisation can install it), made from the Repositories area by GitHub's manifest flow: an administrator's browser posts a
// manifest to GitHub, GitHub sends the browser back to the head with a one-time code, the head hands the code to this service and this service converts it into
// the app's id, client id, client secret and private key. Those secrets are sealed by the vault (`packages/core/vault.mjs`) and read only here. Each person then
// connects their own GitHub account through the app's user authorization (the web flow); their access and refresh tokens are sealed per person, refreshed here
// when they are about to run out, and are never given to the head, a model or an agent's container.
//
//   what a run gets    an installation access token of the app narrowed to ONE repository (`repositories: [name]`) with `contents` and `pull_requests` write
//                      (`run-token`), after the person's own token has said they can push to it (`access`). The clone and the fetch of the installation's repository
//                      folder get one with `contents` read (`clone-token`).
//   the pull request   opened here with the PERSON's user token (`pull-request`), so GitHub shows the person as its author; the agent only asks, through its run's
//                      channel, and never holds that token.
//   the state          `<state>/settings/github/app.json` (the app: public facts and one sealed blob) and `users/<hash>.json` (a person: login and one sealed blob). Not in
//                      the tenant file and not in its history, so a connection made or a token refreshed is no change of the configuration and restarts nothing.
//   the two flows      a `state` that is random, single-use, expires in ten minutes and is recorded with the person who started it; a second random value, the `binding`,
//                      which the head keeps in a cookie of the browser that started the flow and gives back with the code, so a link followed in another browser
//                      completes nothing. The callbacks carry no signed identity (the head has no signed-in person at that moment): the person is the one the state
//                      names, judged again against the tenant file when the code arrives.
//
// What GitHub's own words become here is a code and a sentence of ours: nothing GitHub returned, but a login, an app's name and the repository names, reaches an
// answer, an audit line or a log. An answer never holds a token, a secret or a state.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { canUseRepo } from "@assistant/core/capabilities.mjs";
import { GITHUB_HOST, allowedRepoHosts, parseRepoUrl } from "@assistant/core/repo-url.mjs";
import { CLONE_PERMISSIONS, MAX_APP_NAME, RUN_PERMISSIONS, RUN_READ_PERMISSIONS, SKILLS_PERMISSIONS, apiBaseOf, appJwt, appNameOf, appUrlOf, installUrlOf, manifestFor, orgOf, splitRepo, webOrigin } from "@assistant/core/github-app.mjs";
import { credentialAad, loadVaultKey, openSealed, seal, writeFileAtomic } from "@assistant/core/vault.mjs";
import { CAPABILITY } from "./fields.mjs";
import { ChangeError } from "./changes.mjs";
import { isPersonalRepo, repoOwners } from "./personal.mjs";

export const GITHUB_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PAGE = 100;
const MAX_PAGES = 3;
/** A person can reach more repositories than an installation list holds (LOR-941): pages read of each list. */
const REACH_PAGES = 10;
/** How long a start is good for: a person at GitHub's page takes a minute or two. */
export const STATE_TTL_MS = 10 * 60_000;
const MAX_PENDING = 200;
const MAX_PENDING_PER_PERSON = 5;
/** How long the app's own state (GET /app and its installations) is reused: the area asks for several things at once. */
const REUSE_MS = 4000;
/** How long what GitHub said of a person on a repository, and of the app on a repository, is reused. */
const ACCESS_TTL_MS = 60_000;
const INSTALLATION_TTL_MS = 5 * 60_000;
/** A user token that runs out within this long is renewed before it is used. */
const RENEW_BEFORE_MS = 60_000;
const CODE = /^[A-Za-z0-9._~-]{1,200}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const RETURN_TO = ["connections", "settings"];
const MAX_TITLE = 256;
const MAX_PR_BODY = 60_000;

/** What a request to GitHub is: `{ status, json, next }`; rejects with the transport error. The default speaks HTTPS with `fetch`, no redirect followed, the body capped. */
export function githubFetch(fetchImpl = fetch) {
  return async ({ method = "GET", url, headers = {}, body }) => {
    const response = await fetchImpl(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "assistant-settings", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await readCapped(response);
    let json = null;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    const link = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "");
    return { status: response.status, json, next: link ? link[1] : null };
  };
}

async function readCapped(response) {
  if (!response.body) return "";
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) break;
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

const digest = (text) => createHash("sha256").update(String(text)).digest();
const sameSecret = (a, b) => timingSafeEqual(digest(a), digest(b));
const fail = (message, code, status, extra = {}) => new ChangeError(message, { code, status, ...extra });
/** A line GitHub sent, reduced to what is safe to show: one line, no control characters, bounded. */
const sentence = (text) => String(text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);

/** The words a person reads when a repository is not usable to them, by code (`use.code`). */
const words = (code, repo, host, slug) => {
  const owner = String(repo).split("/")[0];
  switch (code) {
    case "no_app":
      return "An administrator has not created this installation's GitHub app yet. Ask them to create it in Settings, Connections, Repositories, then ask again.";
    case "not_connected":
      return "Your GitHub account is not connected. Connect it in Connections, Repositories, then ask again.";
    case "expired":
      return "Your GitHub connection has run out. Connect it again in Connections, Repositories, then ask again.";
    case "not_installed":
      return `The GitHub app is not installed on ${repo}. Ask an owner of ${owner} to install it${slug ? ` (${installUrlOf(host, slug)})` : ""}, then ask again.`;
    case "no_push":
      return `Your GitHub account cannot push to ${repo}. Ask an owner of the repository for write access, then ask again.`;
    case "read_only":
      return `${repo} is public, so agents can read it and work on it here, but they cannot push or open a pull request until the GitHub app is installed on it${slug ? ` (ask an owner of ${owner} to install it: ${installUrlOf(host, slug)})` : " (an administrator creates the app in Settings, Connections, Repositories)"} and you have connected your GitHub in Connections, Repositories. The work stays as a diff in the run's worktree and its final message.`;
    case "unreachable":
      return "GitHub could not be reached just now. Try again in a minute.";
    default:
      return "";
  }
};

/**
 * @param {{
 *   current: () => Promise<{ tenant: object | null, config: object }>,
 *   need: (caller: object, tenant: object | null, capability: string, action: string) => void,
 *   can: (tenant: object | null, email: string | null, capability: string) => boolean,
 *   head: () => Promise<string>,
 *   audit: { record: (entry: object) => void },
 *   tenantId: string,
 *   dir: string,
 *   env?: NodeJS.ProcessEnv,
 *   transport?: ReturnType<typeof githubFetch>,
 *   now?: () => number,
 *   log?: (line: object) => void,
 * }} deps `dir` is where the app's and the people's records are kept (`<state>/settings/github`).
 */
export function createGithub({ current, need, can, head, audit, tenantId, dir, env = process.env, transport = githubFetch(), now = Date.now, log = () => {} }) {
  const appFile = join(dir, "app.json");
  const usersDir = join(dir, "users");
  const key = () => loadVaultKey({ env, create: true });
  const appAad = credentialAad(tenantId, "github-app");
  const userAad = (uid) => credentialAad(tenantId, `github-user/${uid}`);

  // ---- the records ----------------------------------------------------------------------------------------------------

  /** The app's record, or null: `{ host, id, slug, name, clientId, ownerLogin, createdAt, secrets }` (`secrets` sealed). Never throws on a missing or damaged file. */
  function readApp() {
    try {
      const record = JSON.parse(readFileSync(appFile, "utf8"));
      return record && typeof record.secrets === "string" && typeof record.clientId === "string" ? record : null;
    } catch {
      return null;
    }
  }
  /** What is sealed with the app: `{ clientSecret, privateKey }`. Throws when it cannot be opened (the vault key is not the one that sealed it). */
  const appSecrets = (record) => JSON.parse(openSealed(record.secrets, { aad: appAad, env }));

  const userFile = (uid) => join(usersDir, `${createHash("sha256").update(String(uid)).digest("hex").slice(0, 40)}.json`);
  function readUser(uid) {
    try {
      const record = JSON.parse(readFileSync(userFile(uid), "utf8"));
      return record && record.uid === uid ? record : null;
    } catch {
      return null;
    }
  }
  const writeUser = (record, tokens) => writeFileAtomic(userFile(record.uid), `${JSON.stringify({ version: 1, ...record, tokens: tokens === undefined ? record.tokens : tokens === null ? null : seal(JSON.stringify(tokens), { key: key(), aad: userAad(record.uid) }) }, null, 2)}\n`);
  const userTokens = (record) => (record.tokens ? JSON.parse(openSealed(record.tokens, { aad: userAad(record.uid), env })) : null);

  // ---- caches ---------------------------------------------------------------------------------------------------------

  /** `{ at, promise }` of the app's own state. */
  let appView = null;
  /** `<host>/<owner>/<name>` -> `{ at, value }` */
  const installations = new Map();
  /** `<uid>|<host>/<owner>/<name>` -> `{ at, value }` */
  const accesses = new Map();
  /** `<host>/<owner>/<name>` -> `{ at, value }`: whether GitHub itself says the repository is public (an unauthenticated read). */
  const publics = new Map();
  /** uid -> `{ at, promise }` of what their own GitHub says they can push to, through the app's installations (`reachable`, LOR-941). */
  const reachables = new Map();
  /** uid -> the refresh in flight, so two callers never spend one refresh token twice. */
  const refreshing = new Map();
  const forgetAll = () => {
    appView = null;
    installations.clear();
    accesses.clear();
    reachables.clear();
  };

  // ---- the two flows' states ------------------------------------------------------------------------------------------

  /** state -> `{ kind, uid, email, bindingHash, returnTo, host, org, name, expires }` */
  const pending = new Map();
  function begin(kind, caller, extra = {}) {
    for (const [state, entry] of pending) if (entry.expires <= now()) pending.delete(state);
    const mine = [...pending.values()].filter((entry) => entry.uid === caller.userId && entry.kind === kind).length;
    if (pending.size >= MAX_PENDING || mine >= MAX_PENDING_PER_PERSON) throw fail("too many starts are open; wait a few minutes and start again", "busy", 429);
    const state = randomBytes(24).toString("base64url");
    const binding = randomBytes(24).toString("base64url");
    pending.set(state, { kind, uid: caller.userId, email: caller.email, binding, expires: now() + STATE_TTL_MS, ...extra });
    return { state, binding };
  }
  /** Takes the start back, once: a state is spent by the first callback whatever happens after it. Every refusal says the same thing. */
  function take(kind, state, binding) {
    const entry = typeof state === "string" ? pending.get(state) : undefined;
    if (entry) pending.delete(state);
    const bad = fail("this link is not valid any more (it was used, it expired, or it was opened in another browser): start again from Settings", "bad_state", 400);
    if (!entry || entry.kind !== kind || entry.expires <= now() || typeof binding !== "string" || !sameSecret(binding, entry.binding)) throw bad;
    return entry;
  }

  // ---- GitHub ---------------------------------------------------------------------------------------------------------

  /** One call. Never throws: a transport failure is `{ status: 0, json: null }`. */
  async function call(request) {
    try {
      return await transport(request);
    } catch (error) {
      log({ level: "warn", msg: "github unreachable", error: /certificate|CERT_|SSL|TLS/i.test(String(error?.cause?.code ?? error?.code ?? error?.message ?? "")) ? "certificate" : "network" });
      return { status: 0, json: null, next: null };
    }
  }
  const asApp = (app) => ({ authorization: `Bearer ${appJwt({ issuer: app.clientId, privateKey: appSecrets(app).privateKey, now: now() })}` });
  const asUser = (token) => ({ authorization: `Bearer ${token}` });

  const hostsOf = (tenant) => allowedRepoHosts(tenant.dispatch.repoHost);
  const callbackOf = (tenant, which) => `https://${tenant.domain}/api/tenant/github/${which}/callback`;

  /** The app's own state at GitHub: `{ state: "ok" | "failed", error?, installations }`. */
  async function appState(app) {
    const base = apiBaseOf(app.host);
    let secrets;
    try {
      secrets = { headers: asApp(app) };
    } catch {
      return { state: "failed", error: { code: "auth", message: "this installation cannot open the app's key (the vault's key changed): remove the app here and create it again" }, installations: null };
    }
    const me = await call({ url: `${base}/app`, headers: secrets.headers });
    if (me.status === 0) return { state: "failed", error: { code: "network", message: "GitHub could not be reached from this installation" }, installations: null };
    if (me.status === 401 || me.status === 404) return { state: "failed", error: { code: "auth", message: "GitHub no longer accepts this app (it was deleted there, or its key was removed): remove it here and create it again" }, installations: null };
    if (me.status !== 200) return { state: "failed", error: { code: "failed", message: "GitHub answered something this installation did not expect" }, installations: null };
    const found = [];
    let url = `${base}/app/installations?per_page=${PAGE}`;
    for (let page = 0; page < MAX_PAGES && url; page += 1) {
      const answer = await call({ url, headers: asApp(app) });
      if (answer.status !== 200 || !Array.isArray(answer.json)) return { state: "ok", installations: null };
      for (const entry of answer.json) {
        if (typeof entry?.id !== "number" || typeof entry?.account?.login !== "string") continue;
        found.push({
          id: entry.id,
          account: entry.account.login,
          type: entry.account.type === "Organization" ? "Organization" : "User",
          selection: entry.repository_selection === "selected" ? "selected" : "all",
          manageUrl: typeof entry.html_url === "string" && entry.html_url.startsWith(`${webOrigin(app.host)}/`) ? entry.html_url : `${webOrigin(app.host)}/settings/installations/${entry.id}`,
        });
      }
      url = answer.next && answer.next.startsWith(`${base}/`) ? answer.next : null;
    }
    return { state: "ok", installations: found };
  }

  const checkedApp = (app) => {
    if (appView !== null && appView.id === app.id && now() - appView.at < REUSE_MS) return appView.promise;
    const promise = appState(app);
    appView = { id: app.id, at: now(), promise };
    return promise;
  };

  const meOf = (record) => (record === null ? { state: "not_connected", login: null, connectedAt: null } : { state: record.expired ? "expired" : "ok", login: record.login ?? null, connectedAt: record.connectedAt ?? null });

  const mayUse = (tenant, caller) => Boolean(caller?.email) && (can(tenant, caller.email, "dispatch.use") || can(tenant, caller.email, CAPABILITY.read));
  const needUse = (caller, tenant, action) => {
    if (!mayUse(tenant, caller)) need(caller, tenant, "dispatch.use", action);
  };
  const canManage = (tenant, caller) => can(tenant, caller.email, CAPABILITY.write) && can(tenant, caller.email, CAPABILITY.credentials);

  async function show(caller) {
    const cur = await current();
    needUse(caller, cur.tenant, "github.read");
    const tenant = cur.tenant;
    const hosts = hostsOf(tenant);
    const base = { enabled: tenant.features.dispatch, host: hosts[0], hosts, canManageApp: canManage(tenant, caller), canConnect: true };
    const app = readApp();
    const me = meOf(caller.userId ? readUser(caller.userId) : null);
    if (app === null) return { ...base, revision: await head(), app: null, me };
    const live = await checkedApp(app);
    return {
      ...base,
      host: app.host,
      revision: await head(),
      app: {
        state: live.state,
        ...(live.error ? { error: live.error } : {}),
        name: app.name,
        slug: app.slug,
        htmlUrl: appUrlOf(app.host, app.slug),
        installUrl: installUrlOf(app.host, app.slug),
        ownerLogin: app.ownerLogin ?? null,
        createdAt: app.createdAt,
        installations: live.installations ?? null,
      },
      me,
    };
  }

  // ---- making the app -------------------------------------------------------------------------------------------------

  /** A name for the app that is the installation's own and unlikely to be taken (GitHub app names are unique across GitHub): the persona's, then four hex digits. */
  function defaultName(tenant) {
    const persona = typeof tenant.persona?.name === "string" ? tenant.persona.name.replace(/[^\p{L}\p{N} ]+/gu, "").trim().slice(0, MAX_APP_NAME - 5) : "";
    return `${persona || "Assistant"} ${randomBytes(2).toString("hex")}`;
  }

  /**
   * Starts the creation of the app: the manifest an administrator's browser posts to GitHub, and the single-use state and binding the callback will check.
   * @param {{ email: string, userId?: string }} caller
   * @param {{ org?: unknown, name?: unknown, host?: unknown }} body
   */
  async function startApp(caller, body = {}) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.write, "github.app.start");
    need(caller, cur.tenant, CAPABILITY.credentials, "github.app.start");
    const tenant = cur.tenant;
    if (!tenant.features.dispatch) throw fail("this installation has no coding agents, so there is no GitHub app to make", "invalid", 422);
    if (!caller.userId) throw fail("sign in to the head first: a GitHub app is made by a signed-in person", "forbidden", 403);
    const invalid = (path, message) => fail(message, "invalid", 422, { problems: [{ path, message }] });
    if (readApp() !== null) throw fail("this installation already has a GitHub app: remove it first to make another", "app_exists", 409);
    const hosts = hostsOf(tenant);
    const host = body.host === undefined || body.host === null || body.host === "" ? hosts[0] : body.host;
    if (typeof host !== "string" || !hosts.includes(host)) throw invalid("host", `the app is made on ${hosts.join(" or ")}`);
    let org = null;
    if (body.org !== undefined && body.org !== null && String(body.org).trim() !== "") {
      org = orgOf(body.org);
      if (org === null) throw invalid("org", "that is not an organisation's name on GitHub (letters, digits and hyphens)");
    }
    let name = defaultName(tenant);
    if (body.name !== undefined && body.name !== null && String(body.name).trim() !== "") {
      name = appNameOf(body.name);
      if (name === null) throw invalid("name", `an app's name is at most ${MAX_APP_NAME} letters, digits and spaces`);
    }
    const { state, binding } = begin("app", caller, { host, org, name });
    const action = `${webOrigin(host)}${org ? `/organizations/${org}` : ""}/settings/apps/new?state=${encodeURIComponent(state)}`;
    audit.record({ actor: caller, action: "github.app.start", target: host, outcome: "ok", detail: { org } });
    return { action, manifest: manifestFor({ name, domain: tenant.domain }), state, binding, expiresInSec: STATE_TTL_MS / 1000 };
  }

  /**
   * The head's callback after GitHub made the app: converts the one-time code into the app and seals what it carries. No signed identity: the person is the one the state names.
   * @param {{ code?: unknown, state?: unknown, binding?: unknown }} body
   */
  async function completeApp(body = {}) {
    const entry = take("app", body.state, body.binding);
    const actor = { email: entry.email, userId: entry.uid };
    const cur = await current();
    // The person may have lost the right in the minutes since: judged again, as a change would be.
    if (cur.tenant === null || !canManage(cur.tenant, actor)) {
      audit.record({ actor, action: "github.app.create", target: entry.host, outcome: "denied", detail: { reason: "no longer allowed" } });
      throw fail("this account may no longer make the GitHub app", "forbidden", 403);
    }
    if (readApp() !== null) throw fail("this installation already has a GitHub app", "app_exists", 409);
    if (typeof body.code !== "string" || !CODE.test(body.code)) throw fail("GitHub sent no usable code: start again from Settings", "bad_code", 400);
    const made = await call({ method: "POST", url: `${apiBaseOf(entry.host)}/app-manifests/${encodeURIComponent(body.code)}/conversions`, body: undefined });
    const converted = made.json;
    const usable = made.status === 201 && converted && typeof converted.id === "number" && typeof converted.slug === "string" && typeof converted.client_id === "string" && typeof converted.client_secret === "string" && typeof converted.pem === "string";
    if (!usable) {
      audit.record({ actor, action: "github.app.create", target: entry.host, outcome: made.status === 0 ? "unreachable" : "refused", detail: { status: made.status } });
      throw made.status === 0
        ? fail("GitHub could not be reached from this installation; start again in a minute", "unreachable", 502)
        : fail("GitHub did not give the app back (the code may have been used already): start again from Settings", "refused", 422);
    }
    const record = {
      host: entry.host,
      id: converted.id,
      slug: converted.slug,
      name: typeof converted.name === "string" ? converted.name.slice(0, 80) : entry.name,
      clientId: converted.client_id,
      ownerLogin: typeof converted.owner?.login === "string" ? converted.owner.login.slice(0, 100) : null,
      createdAt: new Date(now()).toISOString(),
      secrets: seal(JSON.stringify({ clientSecret: converted.client_secret, privateKey: converted.pem }), { key: key(), aad: appAad }),
    };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(appFile, `${JSON.stringify({ version: 1, ...record }, null, 2)}\n`);
    forgetAll();
    audit.record({ actor, action: "github.app.create", target: record.slug, outcome: "ok", detail: { host: record.host } });
    return { ok: true, slug: record.slug, name: record.name, returnTo: "settings" };
  }

  /**
   * Asks GitHub afresh: forgets the app's own state, where it is installed (a "not installed" answer too) and what each person may do. The area calls it when the
   * person comes back from GitHub's install page and when they press "check again"; ordinary polling keeps the caches.
   */
  async function recheck(caller) {
    const cur = await current();
    needUse(caller, cur.tenant, "github.recheck");
    forgetAll();
    publics.clear();
    return { rechecked: true };
  }

  /** Forgets the app and every person's tokens. The app itself stays on GitHub (it is deleted there, by its owner). */
  async function removeApp(caller) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.write, "github.app.remove");
    need(caller, cur.tenant, CAPABILITY.credentials, "github.app.remove");
    const app = readApp();
    if (app === null) throw fail("this installation has no GitHub app", "not_found", 404);
    rmSync(appFile, { force: true });
    rmSync(usersDir, { recursive: true, force: true });
    forgetAll();
    audit.record({ actor: caller, action: "github.app.remove", target: app.slug, outcome: "ok", detail: {} });
    return { removed: true };
  }

  // ---- a person's own GitHub ------------------------------------------------------------------------------------------

  /** The token endpoint of the app's host (the OAuth part of GitHub, on the web origin, not on the API). */
  const tokenEndpoint = (host) => `${webOrigin(host)}/login/oauth/access_token`;

  /** What GitHub's token endpoint answered, as the record's tokens: `{ access, accessExpiresAt, refresh, refreshExpiresAt }`, or null. */
  function tokensOf(json) {
    if (!json || typeof json.access_token !== "string") return null;
    const at = now();
    return {
      access: json.access_token,
      accessExpiresAt: typeof json.expires_in === "number" ? at + json.expires_in * 1000 : null,
      refresh: typeof json.refresh_token === "string" ? json.refresh_token : null,
      refreshExpiresAt: typeof json.refresh_token_expires_in === "number" ? at + json.refresh_token_expires_in * 1000 : null,
    };
  }

  async function startUser(caller, body = {}) {
    const cur = await current();
    needUse(caller, cur.tenant, "github.user.start");
    if (!caller.userId) throw fail("sign in to the head first", "forbidden", 403);
    const app = readApp();
    if (app === null) throw fail(words("no_app"), "no_app", 409);
    const returnTo = RETURN_TO.includes(body.returnTo) ? body.returnTo : "connections";
    const { state, binding } = begin("user", caller, { returnTo });
    const query = new URLSearchParams({ client_id: app.clientId, redirect_uri: callbackOf(cur.tenant, "user"), state });
    return { url: `${webOrigin(app.host)}/login/oauth/authorize?${query.toString()}`, state, binding, expiresInSec: STATE_TTL_MS / 1000 };
  }

  async function completeUser(body = {}) {
    const entry = take("user", body.state, body.binding);
    const actor = { email: entry.email, userId: entry.uid };
    const cur = await current();
    if (cur.tenant === null || !mayUse(cur.tenant, actor)) {
      audit.record({ actor, action: "github.user.connect", target: "github", outcome: "denied", detail: { reason: "no longer allowed" } });
      throw fail("this account may no longer connect GitHub", "forbidden", 403);
    }
    const app = readApp();
    if (app === null) throw fail(words("no_app"), "no_app", 409);
    if (typeof body.code !== "string" || !CODE.test(body.code)) throw fail("GitHub sent no usable code: start again from Settings", "bad_code", 400);
    let secrets;
    try {
      secrets = appSecrets(app);
    } catch {
      throw fail("this installation cannot open the app's key: an administrator has to create the app again", "no_app", 409);
    }
    const exchanged = await call({ method: "POST", url: tokenEndpoint(app.host), headers: { accept: "application/json" }, body: { client_id: app.clientId, client_secret: secrets.clientSecret, code: body.code, redirect_uri: callbackOf(cur.tenant, "user") } });
    const tokens = exchanged.status === 200 ? tokensOf(exchanged.json) : null;
    if (tokens === null) {
      audit.record({ actor, action: "github.user.connect", target: "github", outcome: exchanged.status === 0 ? "unreachable" : "refused", detail: { code: typeof exchanged.json?.error === "string" ? exchanged.json.error.slice(0, 60) : null } });
      throw exchanged.status === 0
        ? fail("GitHub could not be reached from this installation; connect again in a minute", "unreachable", 502)
        : fail("GitHub did not accept the sign-in (the code may have been used already): connect again", "refused", 422);
    }
    const me = await call({ url: `${apiBaseOf(app.host)}/user`, headers: asUser(tokens.access) });
    if (me.status !== 200 || typeof me.json?.login !== "string") {
      audit.record({ actor, action: "github.user.connect", target: "github", outcome: "refused", detail: { status: me.status } });
      throw fail("GitHub would not say who signed in: connect again", "refused", 422);
    }
    const login = me.json.login.slice(0, 100);
    writeUser({ uid: entry.uid, email: entry.email, login, host: app.host, connectedAt: new Date(now()).toISOString() }, tokens);
    accesses.clear();
    audit.record({ actor, action: "github.user.connect", target: login, outcome: "ok", detail: {} });
    return { ok: true, login, returnTo: entry.returnTo };
  }

  async function disconnectUser(caller) {
    const cur = await current();
    needUse(caller, cur.tenant, "github.user.disconnect");
    const record = caller.userId ? readUser(caller.userId) : null;
    if (record === null) throw fail("your GitHub is not connected", "not_found", 404);
    // Best effort at GitHub, then ours: the person's token is revoked there so a copy of it is worth nothing, whether or not GitHub can be reached.
    const app = readApp();
    if (app !== null && record.tokens) {
      try {
        const tokens = userTokens(record);
        const secrets = appSecrets(app);
        if (tokens?.access) await call({ method: "DELETE", url: `${apiBaseOf(app.host)}/applications/${encodeURIComponent(app.clientId)}/token`, headers: { authorization: `Basic ${Buffer.from(`${app.clientId}:${secrets.clientSecret}`).toString("base64")}` }, body: { access_token: tokens.access } });
      } catch {
        /* the token goes from here whether or not GitHub heard */
      }
    }
    rmSync(userFile(caller.userId), { force: true });
    accesses.clear();
    reachables.delete(caller.userId);
    audit.record({ actor: caller, action: "github.user.disconnect", target: record.login ?? "github", outcome: "ok", detail: {} });
    return { disconnected: true };
  }

  /**
   * The person's access token, renewed first when it is about to run out. `{ token }`, or `{ code: "not_connected" | "expired" }`; `{ code: "unreachable" }` when GitHub could not be asked.
   * A refresh token is single-use at GitHub, so one refresh runs at a time per person and its result is written before it is used.
   */
  async function userToken(uid) {
    const record = uid ? readUser(uid) : null;
    if (record === null) return { code: "not_connected" };
    if (record.expired || !record.tokens) return { code: "expired" };
    let tokens;
    try {
      tokens = userTokens(record);
    } catch {
      return { code: "expired" };
    }
    if (tokens.accessExpiresAt === null || tokens.accessExpiresAt - now() > RENEW_BEFORE_MS) return { token: tokens.access, record };
    return renew(record, tokens);
  }

  async function renew(record, tokens, { force = false } = {}) {
    if (refreshing.has(record.uid)) return refreshing.get(record.uid);
    const run = (async () => {
      const app = readApp();
      // Nothing to renew with: an access token that has not run out yet is still good, one that has is the end of the connection.
      if (app === null || !tokens.refresh || (tokens.refreshExpiresAt !== null && tokens.refreshExpiresAt <= now())) {
        if (!force && tokens.accessExpiresAt !== null && tokens.accessExpiresAt > now()) return { token: tokens.access, record };
        writeUser({ ...record, expired: true }, null);
        return { code: "expired" };
      }
      let secrets;
      try {
        secrets = appSecrets(app);
      } catch {
        return { code: "expired" };
      }
      const answer = await call({ method: "POST", url: tokenEndpoint(app.host), headers: { accept: "application/json" }, body: { client_id: app.clientId, client_secret: secrets.clientSecret, grant_type: "refresh_token", refresh_token: tokens.refresh } });
      if (answer.status === 0 || answer.status >= 500) {
        if (!force && tokens.accessExpiresAt !== null && tokens.accessExpiresAt > now()) return { token: tokens.access, record };
        return { code: "unreachable" };
      }
      const next = answer.status === 200 ? tokensOf(answer.json) : null;
      if (next === null) {
        // GitHub says the refresh token is no good (used, expired or revoked): the person connects again. The login stays so the area can say whose it was.
        writeUser({ ...record, expired: true }, null);
        accesses.clear();
        log({ level: "info", msg: "a GitHub connection could not be renewed", uid: record.uid });
        return { code: "expired" };
      }
      writeUser(record, next);
      return { token: next.access, record };
    })().finally(() => refreshing.delete(record.uid));
    refreshing.set(record.uid, run);
    return run;
  }

  // ---- what a person may do on a repository ---------------------------------------------------------------------------

  /** The repository as `{ host, owner, name, full }`, or a refusal's words: the host must be GitHub's or the operator's one, and the app's. */
  function target(tenant, body) {
    const parts = splitRepo(body?.repo);
    if (parts === null) throw fail("name the repository as owner/name", "invalid", 422, { problems: [{ path: "repo", message: "name the repository as owner/name" }] });
    const host = body?.host === undefined || body.host === null || body.host === "" ? GITHUB_HOST : body.host;
    if (typeof host !== "string" || !hostsOf(tenant).includes(host)) throw fail(`the repository is on ${hostsOf(tenant).join(" or ")}`, "invalid", 422, { problems: [{ path: "host", message: "not a host of this installation" }] });
    return { host, ...parts };
  }

  /** The installation of the app on a repository: `{ id }`, `null` (not installed), or `undefined` (could not be asked). Reused five minutes. */
  async function installationOf(app, repo) {
    const cacheKey = `${app.host}/${repo.full.toLowerCase()}`;
    const hit = installations.get(cacheKey);
    if (hit && now() - hit.at < INSTALLATION_TTL_MS) return hit.value;
    const answer = await call({ url: `${apiBaseOf(app.host)}/repos/${repo.owner}/${repo.name}/installation`, headers: asApp(app) });
    let value;
    if (answer.status === 200 && typeof answer.json?.id === "number") value = { id: answer.json.id };
    else if (answer.status === 404) value = null;
    else value = undefined;
    if (value !== undefined) installations.set(cacheKey, { at: now(), value });
    return value;
  }

  const verdict = (code, repo, app, extra = {}) => ({ allowed: code === "ok", code, message: words(code, repo.full, app?.host ?? repo.host, app?.slug), ...extra });

  /**
   * Whether `caller` may have a run on the repository: the app is installed on it and the person's own GitHub says they can push to it.
   * `{ allowed, code, message, defaultBranch? }`; reused a minute per person and repository.
   */
  async function accessOf(caller, repo) {
    const value = await accessWithApp(caller, repo);
    // A repository the app does not cover (no app, another host, not installed there) that GitHub itself serves to anyone is still read by agents: it is "read only", not refused.
    const app = readApp();
    // A person who has not connected is told so first by the access check; where the app is not installed on a public repository there is nothing to connect for, so it is read only for them too.
    const uncovered = value.code === "no_app" || value.code === "not_installed" || ((value.code === "not_connected" || value.code === "expired") && app !== null && app.host === repo.host && (await installationOf(app, repo)) === null);
    if (!value.allowed && uncovered && (await isPublic(repo))) {
      return { allowed: false, code: "read_only", message: words("read_only", repo.full, app?.host ?? repo.host, app?.host === repo.host ? app?.slug : undefined) };
    }
    return value;
  }

  /** Whether the host says the repository is public: an unauthenticated `GET /repos/{o}/{r}` that answers 200 with `private: false`. What the trusted side saw, never what a request claims. Reused five minutes. */
  async function isPublic(repo) {
    const cacheKey = `${repo.host}/${repo.full.toLowerCase()}`;
    const hit = publics.get(cacheKey);
    if (hit && now() - hit.at < INSTALLATION_TTL_MS) return hit.value;
    const answer = await call({ url: `${apiBaseOf(repo.host)}/repos/${repo.owner}/${repo.name}` });
    if (answer.status === 0 || answer.status >= 500) return false;
    const value = answer.status === 200 && answer.json?.private === false;
    publics.set(cacheKey, { at: now(), value });
    return value;
  }

  async function accessWithApp(caller, repo) {
    const app = readApp();
    if (app === null) return verdict("no_app", repo, null);
    if (app.host !== repo.host) return { allowed: false, code: "not_installed", message: `This installation's GitHub app is on ${app.host}, not on ${repo.host}.` };
    const cacheKey = `${caller.userId}|${repo.host}/${repo.full.toLowerCase()}`;
    const hit = accesses.get(cacheKey);
    if (hit && now() - hit.at < ACCESS_TTL_MS) return hit.value;
    const value = await judge(caller, repo, app);
    // A failure to reach GitHub is not remembered: the next ask tries again.
    if (value.code !== "unreachable") accesses.set(cacheKey, { at: now(), value });
    return value;
  }

  async function judge(caller, repo, app) {
    const first = await userToken(caller.userId);
    if (!first.token) return verdict(first.code, repo, app);
    const installed = await installationOf(app, repo);
    if (installed === undefined) return verdict("unreachable", repo, app);
    if (installed === null) return verdict("not_installed", repo, app);
    let asking = first;
    let answer = await call({ url: `${apiBaseOf(app.host)}/repos/${repo.owner}/${repo.name}`, headers: asUser(asking.token) });
    if (answer.status === 401) {
      // Revoked or expired earlier than we thought: one renewal, then the person connects again.
      const record = asking.record;
      const tokens = userTokens(record);
      const renewed = await renew(record, tokens, { force: true });
      if (!renewed.token) return verdict(renewed.code, repo, app);
      asking = renewed;
      answer = await call({ url: `${apiBaseOf(app.host)}/repos/${repo.owner}/${repo.name}`, headers: asUser(asking.token) });
    }
    if (answer.status === 0 || answer.status >= 500) return verdict("unreachable", repo, app);
    if (answer.status === 401) return verdict("expired", repo, app);
    if (answer.status !== 200) return verdict("no_push", repo, app);
    if (answer.json?.permissions?.push !== true) return verdict("no_push", repo, app);
    return { ...verdict("ok", repo, app), defaultBranch: typeof answer.json?.default_branch === "string" ? answer.json.default_branch : "main" };
  }

  /** `POST /v1/github/access` */
  async function access(caller, body = {}) {
    const cur = await current();
    need(caller, cur.tenant, "dispatch.use", "github.access");
    const repo = target(cur.tenant, body);
    const result = await accessOf(caller, repo);
    return { allowed: result.allowed, code: result.code, message: result.message };
  }

  /** An installation access token of the app narrowed to the one repository, with `permissions`. `{ token, expiresAt }`, or the refusal's `{ code, message }`. */
  async function installationToken(app, repo, permissions) {
    const installed = await installationOf(app, repo);
    if (installed === undefined) return { code: "unreachable", message: words("unreachable") };
    if (installed === null) return { code: "not_installed", message: words("not_installed", repo.full, app.host, app.slug) };
    const answer = await call({ method: "POST", url: `${apiBaseOf(app.host)}/app/installations/${installed.id}/access_tokens`, headers: asApp(app), body: { repositories: [repo.name], permissions } });
    if (answer.status === 0 || answer.status >= 500) return { code: "unreachable", message: words("unreachable") };
    if (answer.status === 404) {
      installations.delete(`${app.host}/${repo.full.toLowerCase()}`);
      return { code: "not_installed", message: words("not_installed", repo.full, app.host, app.slug) };
    }
    const json = answer.json;
    if (answer.status !== 201 || typeof json?.token !== "string") return { code: "no_app", message: "GitHub would not make a token for this repository: an administrator should look at the GitHub app in Settings, Connections, Repositories." };
    // The token is narrowed to one repository or it is not given: a token for more than was asked is refused, never handed on.
    const names = Array.isArray(json.repositories) ? json.repositories.map((entry) => String(entry?.name ?? "").toLowerCase()) : null;
    if (names !== null && (names.length !== 1 || names[0] !== repo.name.toLowerCase())) return { code: "no_app", message: "GitHub made a token for more than the one repository that was asked for, so it was not used" };
    return { token: json.token, expiresAt: typeof json.expires_at === "string" ? json.expires_at : new Date(now() + 3_600_000).toISOString() };
  }

  /**
   * `POST /v1/github/run-token` (`access`: `read` by default, or `write`). The write token pushes, so only the dispatch service asks for it, for its own bridge that checks every ref a run pushes
   * (LOR-1162); the read token is the one the run's agent can reach (`gh`, the credential helper's `token`): it can push and merge nothing.
   */
  async function runToken(caller, body = {}) {
    const cur = await current();
    need(caller, cur.tenant, "dispatch.use", "github.run_token");
    const access = body?.access === undefined || body.access === null ? "read" : body.access;
    if (access !== "read" && access !== "write") throw fail("access is read or write", "invalid", 422, { problems: [{ path: "access", message: "read or write" }] });
    const repo = target(cur.tenant, body);
    const result = await accessOf(caller, repo);
    if (!result.allowed) throw fail(result.message, result.code, 403);
    const app = readApp();
    const made = await installationToken(app, repo, access === "write" ? RUN_PERMISSIONS : RUN_READ_PERMISSIONS);
    audit.record({ actor: caller, action: "github.run_token", target: `${repo.host}/${repo.full}`, outcome: made.token ? "ok" : "refused", detail: { code: made.code ?? null, access } });
    if (!made.token) throw fail(made.message, made.code, made.code === "unreachable" ? 502 : 403);
    return made;
  }

  /** `POST /v1/github/clone-token`: read only, for the clone and the fetch of the repository folder; no person is asked about (the sync has none). */
  async function cloneToken(caller, body = {}) {
    const cur = await current();
    need(caller, cur.tenant, "dispatch.use", "github.clone_token");
    const repo = target(cur.tenant, body);
    const app = readApp();
    if (app === null) throw fail(words("no_app"), "no_app", 404);
    if (app.host !== repo.host) throw fail(`This installation's GitHub app is on ${app.host}, not on ${repo.host}.`, "not_installed", 404);
    const made = await installationToken(app, repo, CLONE_PERMISSIONS);
    if (!made.token) throw fail(made.message, made.code, made.code === "unreachable" ? 502 : 404);
    return made;
  }

  /** The last refusal of the skills token and when: a service that asks again every few minutes is refused for the same reason, and one audit line says so. */
  let lastSkillsRefusal = { code: null, at: 0 };
  const SKILLS_REFUSAL_WINDOW_MS = 5 * 60_000;

  /**
   * `POST /v1/github/skills-token` (no body, no person): `contents` write on the tenant's own `skills.repo`, for the skills service, which pushes the learned skills there. The caller is the
   * skills service's own bearer (`http.mjs`, which opens this route and no other to it): it acts for the installation, and the repository is the tenant's, never the caller's.
   */
  async function skillsToken() {
    const actor = { role: "skills-service" };
    const cur = await current();
    const name = cur.tenant?.skills?.repo;
    if (typeof name !== "string" || name === "") throw fail("this installation has no skills repository", "no_skills_repo", 404);
    const repo = target(cur.tenant, { repo: name });
    const record = (outcome, code) => {
      if (outcome !== "ok") {
        if (lastSkillsRefusal.code === code && now() - lastSkillsRefusal.at < SKILLS_REFUSAL_WINDOW_MS) return;
        lastSkillsRefusal = { code, at: now() };
      }
      audit.record({ actor, action: "github.skills_token", target: `${repo.host}/${repo.full}`, outcome, detail: { code: code ?? null } });
    };
    const app = readApp();
    if (app === null) {
      record("refused", "no_app");
      throw fail(words("no_app"), "no_app", 404);
    }
    if (app.host !== repo.host) {
      record("refused", "not_installed");
      throw fail(`This installation's GitHub app is on ${app.host}, not on ${repo.host}. An administrator should install the app on ${repo.full} there.`, "not_installed", 404);
    }
    const made = await installationToken(app, repo, SKILLS_PERMISSIONS);
    if (made.token) {
      record("ok", null);
      return made;
    }
    record("refused", made.code);
    throw fail(made.code === "not_installed" ? `${made.message} The learned skills are pushed to ${repo.full}: an administrator should install the app on that repository.` : made.message, made.code, made.code === "unreachable" ? 502 : 404);
  }

  /** `POST /v1/github/pull-request`: opened with the person's own token, so the person is its author. */
  async function pullRequest(caller, body = {}) {
    const cur = await current();
    need(caller, cur.tenant, "dispatch.use", "github.pull_request");
    const repo = target(cur.tenant, body);
    const invalid = (path, message) => fail(message, "invalid", 422, { problems: [{ path, message }] });
    if (typeof body.title !== "string" || body.title.trim() === "" || body.title.length > MAX_TITLE) throw invalid("title", `a pull request has a title of 1 to ${MAX_TITLE} characters`);
    if (typeof body.head !== "string" || !BRANCH.test(body.head)) throw invalid("head", "the branch to open it from is a plain branch name");
    if (body.base !== undefined && body.base !== null && (typeof body.base !== "string" || !BRANCH.test(body.base))) throw invalid("base", "the branch to merge into is a plain branch name");
    if (body.body !== undefined && body.body !== null && (typeof body.body !== "string" || body.body.length > MAX_PR_BODY)) throw invalid("body", "the description is text of at most 60,000 characters");
    const result = await accessOf(caller, repo);
    if (!result.allowed) throw fail(result.message, result.code, 403);
    const app = readApp();
    const asking = await userToken(caller.userId);
    if (!asking.token) throw fail(words(asking.code, repo.full, app.host, app.slug), asking.code, 403);
    const payload = { title: body.title.trim(), head: body.head, base: body.base || result.defaultBranch || "main", ...(body.body ? { body: body.body } : {}), ...(body.draft === true ? { draft: true } : {}) };
    const answer = await call({ method: "POST", url: `${apiBaseOf(app.host)}/repos/${repo.owner}/${repo.name}/pulls`, headers: asUser(asking.token), body: payload });
    audit.record({ actor: caller, action: "github.pull_request", target: `${repo.host}/${repo.full}`, outcome: answer.status === 201 ? "ok" : answer.status === 0 ? "unreachable" : "refused", detail: { status: answer.status, number: answer.json?.number ?? null } });
    if (answer.status === 201 && typeof answer.json?.number === "number") return { number: answer.json.number, url: String(answer.json.html_url ?? ""), state: String(answer.json.state ?? "open") };
    if (answer.status === 0 || answer.status >= 500) throw fail(words("unreachable"), "unreachable", 502);
    if (answer.status === 401) {
      accesses.clear();
      throw fail(words("expired", repo.full, app.host, app.slug), "expired", 403);
    }
    if (answer.status === 403 || answer.status === 404) throw fail(words("no_push", repo.full, app.host, app.slug), "no_push", 403);
    const why = sentence(answer.json?.errors?.[0]?.message ?? answer.json?.message);
    throw fail(`GitHub would not open the pull request${why ? `: ${why}` : ""}. Check that the branch ${body.head} was pushed and that it differs from ${payload.base}.`, "refused", 422);
  }

  // ---- the repositories' view -----------------------------------------------------------------------------------------

  /**
   * For each repository of the list (`{ name, host, owner, repo }`), whether the app is installed on it and what the caller may do on it, as the area shows them.
   * A bounded number are asked at once; what GitHub said a minute ago is reused. When GitHub cannot be asked the answer is "not known", never a refusal.
   * @returns {Promise<{ githubApp: boolean, rows: Map<string, { installed: boolean | null, use: { allowed: boolean, code: string, message: string } }> }>}
   */
  async function reposView(caller, parsed) {
    const app = readApp();
    const rows = new Map();
    const queue = [...parsed];
    const worker = async () => {
      for (let entry = queue.shift(); entry !== undefined; entry = queue.shift()) {
        const repo = { host: entry.host, owner: entry.owner, name: entry.repo, full: `${entry.owner}/${entry.repo}` };
        if (app === null) {
          rows.set(entry.name, { installed: null, use: (await isPublic(repo)) ? { allowed: false, code: "read_only", message: words("read_only", repo.full, repo.host) } : verdict("no_app", repo, null) });
          continue;
        }
        const installed = app.host === repo.host ? await installationOf(app, repo) : null;
        const use = caller?.userId ? await accessOf(caller, repo) : verdict("not_connected", repo, app);
        rows.set(entry.name, { installed: installed === undefined ? null : installed !== null, use: { allowed: use.allowed, code: use.code, message: use.message } });
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    return { githubApp: app !== null, rows };
  }

  // ---- what a person can pick (LOR-941) -------------------------------------------------------------------------------

  /** One read of GitHub as the person, renewed once on a 401: `{ answer }`, or `{ code }` when they cannot be asked as (`not_connected`, `expired`, `unreachable`). */
  async function asPerson(uid, url) {
    let asking = await userToken(uid);
    if (!asking.token) return { code: asking.code };
    let answer = await call({ url, headers: asUser(asking.token) });
    if (answer.status === 401) {
      const renewed = await renew(asking.record, userTokens(asking.record), { force: true });
      if (!renewed.token) return { code: renewed.code };
      asking = renewed;
      answer = await call({ url, headers: asUser(asking.token) });
    }
    if (answer.status === 0 || answer.status >= 500) return { code: "unreachable" };
    if (answer.status === 401) return { code: "expired" };
    return { answer };
  }

  /** Every item of one list of GitHub's (`key` of each page's object), as the person; `{ items }` or `{ code }`. */
  async function listAsPerson(uid, base, first, key) {
    const items = [];
    for (let url = first, page = 0; url && page < REACH_PAGES; page += 1) {
      const got = await asPerson(uid, url);
      if (got.code) return got;
      if (got.answer.status !== 200 || !Array.isArray(got.answer.json?.[key])) return { code: "failed" };
      items.push(...got.answer.json[key]);
      url = got.answer.next && got.answer.next.startsWith(`${base}/`) ? got.answer.next : null;
    }
    return { items };
  }

  /** What the person's own GitHub says they can push to among the repositories the app is installed on: `[{ name, fullName, url, private }]`, sorted; `{ code }` when it could not be read. */
  async function readReachable(app, uid, repoHost) {
    const base = apiBaseOf(app.host);
    const installed = await listAsPerson(uid, base, `${base}/user/installations?per_page=${PAGE}`, "installations");
    if (installed.code) return installed;
    const found = new Map();
    for (const installation of installed.items) {
      if (typeof installation?.id !== "number") continue;
      const listed = await listAsPerson(uid, base, `${base}/user/installations/${installation.id}/repositories?per_page=${PAGE}`, "repositories");
      if (listed.code) return listed;
      for (const entry of listed.items) {
        const parts = splitRepo(entry?.full_name);
        if (parts === null || entry.permissions?.push !== true) continue;
        const parsed = parseRepoUrl(`${webOrigin(app.host)}/${parts.full}`, { host: repoHost });
        if (!parsed.ok) continue;
        found.set(parts.full.toLowerCase(), { name: parsed.name, fullName: parts.full, url: parsed.url, private: entry.private !== false });
      }
    }
    return { repositories: [...found.values()].sort((a, b) => a.fullName.toLowerCase().localeCompare(b.fullName.toLowerCase())) };
  }

  /**
   * `GET /v1/github/repositories[?fresh=1]`: the repositories the app is installed on and the signed-in person's own GitHub can push to, across the installations they reach, each marked against
   * the list: `added` (theirs already), `shared` (an administrator shares it with them) or `available` (nothing offered yet: a personal repository of someone else, or one an administrator shares with
   * roles they do not hold, which adding refuses with its own words). What GitHub said is reused a minute per person; `fresh` asks again. The marks are read from the list each time.
   * 409 `no_app` when the installation has no GitHub app, `not_connected` (or `expired`) when the person has not connected theirs.
   * @returns {Promise<{ checkedAt: string, repositories: Array<{ name: string, fullName: string, url: string, private: boolean, mark: "added" | "shared" | "available" }> }>}
   */
  async function reachable(caller, { fresh = false } = {}) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.addRepo, "github.reachable");
    const tenant = cur.tenant;
    const app = readApp();
    if (app === null) throw fail(words("no_app"), "no_app", 409);
    const uid = caller.userId;
    const hit = reachables.get(uid);
    let entry = hit && !fresh && now() - hit.at < ACCESS_TTL_MS ? hit : null;
    if (entry === null) {
      entry = { at: now(), promise: readReachable(app, uid, tenant.dispatch.repoHost).catch(() => ({ code: "unreachable" })) };
      reachables.set(uid, entry);
    }
    const read = await entry.promise;
    // A failure is not remembered: the next ask tries again.
    if (read.code) {
      if (reachables.get(uid) === entry) reachables.delete(uid);
      if (read.code === "failed") throw fail("GitHub answered something this installation did not expect", "failed", 502);
      throw fail(words(read.code, "", app.host, app.slug), read.code, read.code === "unreachable" ? 502 : 409);
    }
    const me = String(caller.email ?? "").trim().toLowerCase();
    const marks = new Map();
    for (const listed of tenant.dispatch.repos) {
      const parsed = parseRepoUrl(listed.url, { host: tenant.dispatch.repoHost });
      if (!parsed.ok) continue;
      const same = (url) => url.toLowerCase();
      marks.set(parsed.name, { url: same(parsed.url), mark: isPersonalRepo(listed) ? (repoOwners(listed).includes(me) ? "added" : "available") : canUseRepo(tenant, me, parsed.name) ? "shared" : "available" });
    }
    return {
      checkedAt: new Date(entry.at).toISOString(),
      // A listed folder of the same name that is another repository's is not this one: adding it is refused as a name already used.
      repositories: read.repositories.map((repo) => {
        const known = marks.get(repo.name);
        return { ...repo, mark: known && known.url === repo.url.toLowerCase() ? known.mark : "available" };
      }),
    };
  }

  /** Which people have connected, for a test to read and nothing else: no tokens, no secrets. */
  const connectedCount = () => (existsSync(usersDir) ? readdirSync(usersDir).filter((name) => name.endsWith(".json")).length : 0);

  return { show, recheck, startApp, completeApp, removeApp, startUser, completeUser, disconnectUser, access, runToken, cloneToken, skillsToken, pullRequest, reposView, reachable, connectedCount };
}
