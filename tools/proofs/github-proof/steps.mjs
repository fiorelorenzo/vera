// LOR-813: what the GitHub proof (`tools/proofs/github-proof.mjs`) does INSIDE the installation, in a container of the services image with the installation's root mounted
// at its own path, as `isolation-steps.mjs` does. Every request goes through a door a person or the head uses: the Settings service's HTTP API (the bearer the head holds and the
// signed identity of the person), the head's own callback routes for the two GitHub flows (with the cookie the head set), the dispatch service's MCP endpoint (the bearer and the
// signed identity) and the run's own channel (the stub agent calls `open_pull_request` as a model's client would). The "browser" is this script: it does what GitHub's pages do for a
// signed-in person by asking the stand-in, which names the person by a header, and follows the redirects the stand-in answers.
//
//   node tools/proofs/github-proof/steps.mjs <phase> --root <dir> [--tenant <id>]
//
//   tenant-trim   the tenant file without the services the proof does not use, the one host the stand-in answers on, and two roles with a person each
//   app           an administrator makes the app through the manifest flow (the head's callback, a state spent by a wrong browser, a replay), it is installed on an organisation
//   people        two people connect their own GitHub (a state of another person's flow completes nothing), their tokens are renewed, the repositories are added and cloned
//   task          a run for the first person on the first repository: push, a push after the first token ran out, `gh`, the pull request through the run's channel
//   refusals      the same person on a repository she can only read, one the app is not installed on, and the second person who has no access, each refused at reservation with words
//   disconnect    the first person disconnects; the next run is refused with the words that say what to do
//   answers       none of the answers of the routes held a secret
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseDocument, parse as parseYaml } from "yaml";
import { layoutFor } from "../../../src/install/install.mjs";
import { signIdentity } from "../../../src/secrets/identity.mjs";
import { identityKeyFile } from "../../../src/secrets/identity-key.mjs";
import { dispatchPort, dispatchTokenFile } from "../../../src/services/dispatch/channel.mjs";
import { declareRoles, setRepoHost, trimTenant } from "./tenant-edit.mjs";

export const HOST = "git.stub.test";
const PROOF = "/proof";
const HEAD = "http://127.0.0.1:3080";
const SETTINGS_PORT = 8328;
const ROLES = [
  { name: "team", members: ["alice@example.test"], grants: ["dispatch.use"] },
  { name: "others", members: ["bob@example.test"], grants: ["dispatch.use"] },
];
/** Who exists on the stand-in ("GitHub") before the product is involved: their logins, and what each may do on the three repositories. */
const GITHUB_PEOPLE = {
  "an-admin": {},
  "alice-gh": { "acme/widgets": "write", "acme/gadgets": "read", "acme/open": "write" },
  "bob-gh": { "acme/gadgets": "write" },
};

const log = (line) => process.stdout.write(`${line}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const must = (ok, what) => {
  if (!ok) throw new Error(`NOT AS EXPECTED: ${what}`);
};

async function until(what, fn, { timeoutMs, everyMs = 2000 }) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    if (Date.now() >= deadline) throw new Error(`${what}: not after ${Math.round(timeoutMs / 1000)} s${last ? ` (last error: ${last.message})` : ""}`);
    await sleep(everyMs);
  }
}

const tenantOf = (L) => parseYaml(readFileSync(join(L.tenantDir, "tenant.yaml"), "utf8"));
const readState = () => (existsSync(`${PROOF}/state.json`) ? JSON.parse(readFileSync(`${PROOF}/state.json`, "utf8")) : {});
const writeState = (patch) => writeFileSync(`${PROOF}/state.json`, JSON.stringify({ ...readState(), ...patch }, null, 2));

/** Every answer this phase read, so the end of the phase can say none held a secret the stand-in issued (`/_stub/secrets`, fetched at that moment). */
const seen = [];
const record = (text) => {
  seen.push(String(text));
  return text;
};

// ---- the stand-in's controls -----------------------------------------------------------------------------------------------------------

const control = () => readFileSync(`${PROOF}/control`, "utf8").trim();
async function stub(method, path, body) {
  const res = await fetch(`https://${HOST}${path}`, { method, headers: { "x-stub-control": control(), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  return res.json();
}

// ---- who is calling ------------------------------------------------------------------------------------------------------------------

const PEOPLE = { owner: null, alice: { uid: "u-alice", email: "alice@example.test" }, bob: { uid: "u-bob", email: "bob@example.test" } };
function who(L, tenant, name) {
  if (name === "owner") return { uid: tenant.access.ownerUserId ?? "u-owner", email: tenant.access.owner };
  return PEOPLE[name];
}

function settingsClient(L, tenant, tenantId) {
  const bearer = readFileSync(join(L.credentialDir, tenant.credentials.SETTINGS_API_KEY), "utf8").trim();
  const key = readFileSync(identityKeyFile(tenantId), "utf8").trim();
  return async (person, method, path, body) => {
    const headers = { authorization: `Bearer ${bearer}`, "x-assistant-identity": signIdentity({ ...who(L, tenant, person), aud: "settings" }, key), "content-type": "application/json" };
    const res = await fetch(`http://127.0.0.1:${tenant.settings?.port ?? SETTINGS_PORT}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const text = record(await res.text());
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  };
}

/** One JSON-RPC call to the dispatch service as `person` (the bearer, and a fresh signed identity per request). */
async function dispatchClient(L, tenant, tenantId, person) {
  const bearer = readFileSync(dispatchTokenFile(tenant, L.clientsDir), "utf8").trim();
  const key = readFileSync(identityKeyFile(tenantId), "utf8").trim();
  const url = `http://127.0.0.1:${dispatchPort(tenant.dispatch)}/mcp`;
  const headersNow = () => ({ authorization: `Bearer ${bearer}`, "x-assistant-identity": signIdentity({ ...who(L, tenant, person), aud: "dispatch" }, key), "content-type": "application/json", accept: "application/json, text/event-stream" });
  let id = 0;
  let sessionId;
  const rpc = async (method, params) => {
    const res = await fetch(url, { method: "POST", headers: { ...headersNow(), ...(sessionId ? { "mcp-session-id": sessionId } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(60_000) });
    sessionId = res.headers.get("mcp-session-id") ?? sessionId;
    const text = record(await res.text());
    const line = text.split("\n").find((l) => l.startsWith("data: ")) ?? text;
    const body = JSON.parse(line.replace(/^data: /, ""));
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  };
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "github-proof", version: "1" } });
  /** `{ ok, value }`: a tool's answer parsed, `ok: false` for a refusal (`isError`), with its words. */
  return async (name, args) => {
    const result = await rpc("tools/call", { name, arguments: args });
    const text = result.content?.map((c) => c.text ?? "").join("") ?? "";
    let value = text;
    try {
      value = JSON.parse(text);
    } catch {
      // plain text
    }
    return { ok: !result.isError, value };
  };
}

// ---- the tenant file ------------------------------------------------------------------------------------------------------------------

function commitTenant(L, message) {
  const git = (...args) => execFileSync("git", ["-c", "user.name=github-proof", "-c", "user.email=proof@example.test", "-C", L.tenantsRoot, ...args], { encoding: "utf8" });
  git("add", "-A", L.tenantDir);
  const staged = git("diff", "--cached", "--name-only").trim();
  if (staged !== "") git("commit", "-q", "-m", message);
  return staged !== "";
}

function editTenant(L, edit, message) {
  const file = join(L.tenantDir, "tenant.yaml");
  const doc = parseDocument(readFileSync(file, "utf8"));
  edit(doc);
  writeFileSync(file, String(doc));
  commitTenant(L, message);
}

function phaseTenantTrim(L) {
  editTenant(L, (doc) => declareRoles(setRepoHost(trimTenant(doc), HOST), ROLES), "proof: only dispatch and Settings, repository host git.stub.test, two roles");
  const tenant = tenantOf(L);
  log(`tenant: features on: ${Object.entries(tenant.features).filter(([, on]) => on).map(([k]) => k).join(", ")}; servers: ${tenant.servers.map((s) => s.name).join(", ")}; dispatch.repoHost: ${tenant.dispatch.repoHost}; domain: ${tenant.domain}`);
  log(`tenant roles: ${ROLES.map((r) => `${r.name} (${r.members.join(", ")}; ${r.grants.join(", ")})`).join("; ")}`);
}

// ---- what a browser does -----------------------------------------------------------------------------------------------------------------

/**
 * The head's callback as the browser reaches it: GitHub sent the browser to the installation's public domain, and the proof's installation has no ingress, so the same path and query
 * are asked of the head on loopback. `cookie` is what the browser that started the flow holds. Answers `{ status, to }` (the redirect the head answers, with the code and state not shown).
 */
async function headCallback(address, cookie) {
  const back = new URL(address);
  const res = await fetch(`${HEAD}${back.pathname}${back.search}`, { redirect: "manual", headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(60_000) });
  const text = record(await res.text());
  return { status: res.status, to: res.headers.get("location") ?? "", setCookie: res.headers.get("set-cookie") ?? "", text };
}

/** What a person's browser is told by the head to do next after a flow ended, with nothing a person's eyes should not see. */
const describe = (to) => {
  const target = new URL(to, HEAD);
  return `${target.pathname}${target.search}`;
};

// ---- phase: app ---------------------------------------------------------------------------------------------------------------------

async function phaseApp(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  log("== 1. there is no GitHub app yet");
  const before = await settings("owner", "GET", "/v1/github");
  must(before.status === 200 && before.json.app === null, `GET /v1/github: ${before.status} ${before.text.slice(0, 200)}`);
  log(`GET /v1/github (the owner) -> ${before.status} ${JSON.stringify({ enabled: before.json.enabled, host: before.json.host, hosts: before.json.hosts, canManageApp: before.json.canManageApp, canConnect: before.json.canConnect, app: before.json.app, me: before.json.me })}`);
  const alice = await settings("alice", "GET", "/v1/github");
  log(`GET /v1/github (alice, a member) -> ${alice.status} ${JSON.stringify({ canManageApp: alice.json.canManageApp, canConnect: alice.json.canConnect, app: alice.json.app })}`);
  must(alice.json.canManageApp === false, "a member may manage the app");
  const denied = await settings("alice", "POST", "/v1/github/app/start", { host: HOST });
  log(`POST /v1/github/app/start (alice) -> ${denied.status} ${denied.json?.code}`);
  must(denied.status === 403, "a member started the creation of the app");
  const noApp = await settings("alice", "POST", "/v1/github/user/start", {});
  log(`POST /v1/github/user/start (alice, no app yet) -> ${noApp.status} ${noApp.json?.code}: ${noApp.json?.message}`);
  must(noApp.status === 409 && noApp.json.code === "no_app", "a person could start connecting GitHub with no app");

  log("== 2. the administrator makes the app through GitHub's manifest flow");
  for (const name of Object.keys(GITHUB_PEOPLE)) await stub("POST", "/_stub/person", { login: name, repos: GITHUB_PEOPLE[name] });
  log(`on the stand-in before the product is involved: ${Object.entries(GITHUB_PEOPLE).map(([login, repos]) => `${login} ${JSON.stringify(repos)}`).join("; ")}`);
  const start = async (label) => {
    const started = await settings("owner", "POST", "/v1/github/app/start", { host: HOST, org: "acme", name: "Proof coding agents" });
    must(started.status === 200, `app/start answered ${started.status}: ${started.text.slice(0, 300)}`);
    const manifest = started.json.manifest;
    if (label === "first") {
      log(`POST /v1/github/app/start {host ${HOST}, org acme} -> 200: the form is posted to ${new URL(started.json.action).origin}${new URL(started.json.action).pathname}; the manifest:`);
      log(`  name ${JSON.stringify(manifest.name)}, public ${manifest.public}, permissions ${JSON.stringify(manifest.default_permissions)}, events ${JSON.stringify(manifest.default_events)}, webhook ${manifest.hook_attributes === undefined ? "none" : "SET"}`);
      log(`  redirect_url ${manifest.redirect_url}`);
      log(`  callback_urls ${JSON.stringify(manifest.callback_urls)}, setup_url ${manifest.setup_url}`);
      must(manifest.public === true && manifest.redirect_url.startsWith(`https://${tenant.domain}/`) && manifest.hook_attributes === undefined, "the manifest is not public, not on the installation's domain, or has a webhook");
      must(JSON.stringify(manifest.default_permissions) === JSON.stringify({ contents: "write", pull_requests: "write", metadata: "read" }), "the manifest asks for other permissions");
      must(/\/organizations\/acme\/settings\/apps\/new\?state=/.test(started.json.action), "the form's address is not the organisation's");
      must(!JSON.stringify(started.json).includes("binding\":\"\""), "no binding");
    }
    // The browser posts the manifest to GitHub, signed in as the person who owns acme.
    const posted = await fetch(started.json.action, { method: "POST", redirect: "manual", headers: { "x-stub-login": "an-admin", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ manifest: JSON.stringify(manifest) }) });
    must(posted.status === 302, `GitHub's manifest page answered ${posted.status}`);
    return { location: posted.headers.get("location"), cookie: `assistant_gh_app=${started.json.binding}` };
  };
  const spoiled = await start("first");
  const real = await start("second");
  log(`GitHub answered the form with a redirect to ${new URL(real.location).origin}${new URL(real.location).pathname} carrying a one-time code and the state (two forms were posted: a first one for the wrong browser, a second for the real one)`);

  // A browser that does not hold the cookie of the flow it follows (the link was opened elsewhere) completes nothing, and the state is spent by the attempt.
  const stranger = await headCallback(spoiled.location, "assistant_gh_app=not-the-binding-of-this-flow");
  log(`the head's callback, followed by a browser with another binding -> ${stranger.status} to ${describe(stranger.to)}`);
  must(stranger.status === 302 && /github=error/.test(stranger.to), "a callback with another browser's cookie did not end in the error notice");
  const spent = await headCallback(spoiled.location, spoiled.cookie);
  log(`the same link, followed again by the browser that started it -> ${spent.status} to ${describe(spent.to)} (the first attempt spent the state)`);
  must(/github=error/.test(spent.to), "a spent state was accepted");
  const bare = await headCallback(real.location, "");
  log(`the second form's link with no cookie at all -> ${bare.status} to ${describe(bare.to)}`);
  must(/github=error/.test(bare.to), "a callback with no cookie was accepted");
  const none = await settings("owner", "GET", "/v1/github");
  must(none.json.app === null, "an app exists after only refused callbacks");
  log("GET /v1/github after those three refusals: app null (nothing was converted at GitHub, nothing stored)");

  const ok = await headCallback(real.location, real.cookie);
  log(`the second form's link, followed by the browser that started it -> ${ok.status} to ${describe(ok.to)}; the cookie is ${/assistant_gh_app=;|Max-Age=0|expires=/i.test(ok.setCookie) ? "cleared" : "NOT cleared"}`);
  must(ok.status === 302 && /github=app/.test(ok.to) && !/github=error/.test(ok.to), `the callback did not make the app (${ok.to})`);
  must(/assistant_gh_app=;|Max-Age=0|expires=/i.test(ok.setCookie), "the head did not clear the cookie");
  const replay = await headCallback(real.location, real.cookie);
  log(`the same link once more (a replay) -> ${replay.status} to ${describe(replay.to)}`);
  must(/github=error/.test(replay.to), "a replayed callback was accepted");

  log("== 3. what the area shows, and where the secrets are");
  await stub("POST", "/_stub/install", { account: "acme", type: "Organization", selection: "selected", repos: ["acme/widgets", "acme/gadgets"] });
  const view = await settings("owner", "GET", "/v1/github");
  const app = view.json.app;
  log(`GET /v1/github (the owner) -> ${JSON.stringify({ state: app.state, name: app.name, slug: app.slug, htmlUrl: app.htmlUrl, installUrl: app.installUrl, ownerLogin: app.ownerLogin, installations: app.installations })}`);
  must(app.state === "ok" && app.installations?.some((i) => i.account === "acme" && i.type === "Organization"), "the app is not ok or not installed on acme");
  must(app.installUrl === `https://${HOST}/apps/${app.slug}/installations/new`, "the install address is not the app's page on the host");
  const file = join(L.state, "settings", "github", "app.json");
  const sealed = readFileSync(file, "utf8");
  log(`<state>/settings/github/app.json: ${statSync(file).size} bytes, mode ${(statSync(file).mode & 0o777).toString(8)}; the secrets are in one blob that begins "${/assistant-vault:v[12]:[A-Za-z0-9_-]{6}/.exec(sealed)?.[0]}…"; the keys of the file: ${Object.keys(JSON.parse(sealed)).join(", ")}`);
  must(/assistant-vault:v[12]:/.test(sealed) && !/BEGIN RSA PRIVATE KEY|clientSecret|client_secret/.test(sealed), "the app's file is not sealed");
  const state = await stub("GET", "/_stub/state");
  log(`the stand-in made ${state.apps.length} app (${state.apps.map((a) => `${a.slug}, owner ${a.owner.login} (${a.owner.type}), callback ${JSON.stringify(a.callbackUrls)}`).join("; ")})`);
  must(state.apps.length === 1, "GitHub made more than one app");
  const installed = await fetch(`${HEAD}/api/tenant/github/installed?installation_id=1&setup_action=install`, { redirect: "manual" });
  log(`the app's setup address on the head (GitHub's redirect after an install) -> ${installed.status} to ${describe(installed.headers.get("location") ?? "")}`);
  must(installed.status === 302 && /area=repositories/.test(installed.headers.get("location") ?? ""), "the setup address does not lead to the Repositories area");
  const again = await settings("owner", "POST", "/v1/github/app/start", { host: HOST });
  log(`POST /v1/github/app/start while the app stands -> ${again.status} ${again.json?.code}`);
  must(again.status === 409 && again.json.code === "app_exists", "a second app could be started");
}

// ---- phase: people -------------------------------------------------------------------------------------------------------------------

const rowOf = (view, name) => (view.repos ?? []).find((r) => r.name === name);

/** A person connects their own GitHub: Settings gives the address, the "browser" signs in at GitHub as `login`, the head's callback completes it. Returns what the browser followed. */
async function connect(settings, person, login, { returnTo = "account" } = {}) {
  const started = await settings(person, "POST", "/v1/github/user/start", { returnTo });
  must(started.status === 200, `user/start answered ${started.status}: ${started.text.slice(0, 200)}`);
  const authorized = await fetch(started.json.url, { redirect: "manual", headers: { "x-stub-login": login } });
  must(authorized.status === 302, `GitHub's page answered ${authorized.status}`);
  return { location: authorized.headers.get("location"), cookie: `assistant_gh_user=${started.json.binding}`, start: started.json.url };
}

async function phasePeople(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  log("== 4. two people connect their own GitHub");
  const a = await connect(settings, "alice", "alice-gh");
  const b = await connect(settings, "bob", "bob-gh");
  const authorize = new URL(a.start);
  log(`alice's address at GitHub: ${authorize.origin}${authorize.pathname}?client_id=<the app's>&redirect_uri=${authorize.searchParams.get("redirect_uri")}&state=<single use>`);
  // Bob's browser follows the link GitHub sent Alice's browser to: it holds Bob's binding, not Alice's.
  const crossed = await headCallback(a.location, b.cookie);
  log(`alice's callback followed by bob's browser (bob's cookie) -> ${crossed.status} to ${describe(crossed.to)}`);
  must(/github=error/.test(crossed.to), "another person's state was completed");
  const spent = await headCallback(a.location, a.cookie);
  log(`alice's own browser then follows it -> ${spent.status} to ${describe(spent.to)} (the state was spent by the attempt)`);
  must(/github=error/.test(spent.to), "a spent state was accepted");
  const noOne = await settings("alice", "GET", "/v1/github");
  must(noOne.json.me.state === "not_connected", "alice is connected after a refused callback");
  log(`GET /v1/github (alice) -> me ${JSON.stringify(noOne.json.me)}: nothing stored for her`);
  const second = await connect(settings, "alice", "alice-gh");
  const done = await headCallback(second.location, second.cookie);
  log(`alice starts again and her browser follows the link -> ${done.status} to ${describe(done.to)}`);
  must(/github=connected/.test(done.to) && !/error/.test(done.to), `alice's callback did not connect her (${done.to})`);
  const replay = await headCallback(second.location, second.cookie);
  must(/github=error/.test(replay.to), "a replay of alice's callback was accepted");
  log(`the same link once more -> ${replay.status} to ${describe(replay.to)}`);
  const bobsOwn = await headCallback(b.location, b.cookie);
  log(`bob's browser follows his own link -> ${bobsOwn.status} to ${describe(bobsOwn.to)}`);
  // Bob's flow was started after Alice's state was spent; his own state is his and still stands
  must(/github=connected/.test(bobsOwn.to), `bob's callback did not connect him (${bobsOwn.to})`);
  for (const person of ["alice", "bob"]) {
    const view = await settings(person, "GET", "/v1/github");
    log(`GET /v1/github (${person}) -> me ${JSON.stringify(view.json.me)}`);
  }
  const files = readdirSync(join(L.state, "settings", "github", "users"));
  log(`<state>/settings/github/users: ${files.length} files, one per person, each ${files.map((f) => `${statSync(join(L.state, "settings", "github", "users", f)).size} bytes`).join(", ")}; sealed: ${files.every((f) => readFileSync(join(L.state, "settings", "github", "users", f), "utf8").includes("assistant-vault:v[12]:"))}`);

  log("== 5. who may use which repository (the app is installed on widgets and gadgets; GitHub says what each person can push to)");
  const asked = async (person, repo) => {
    const answer = await settings(person, "POST", "/v1/github/access", { repo, host: HOST });
    must(answer.status === 200, `access answered ${answer.status}`);
    log(`POST /v1/github/access (${person}, ${repo}) -> ${JSON.stringify(answer.json)}`);
    return answer.json;
  };
  must((await asked("alice", "acme/widgets")).allowed === true, "alice cannot use widgets");
  const gadgets = await asked("alice", "acme/gadgets");
  must(gadgets.allowed === false && gadgets.code === "no_push", "alice, who can only read gadgets, is allowed on it");
  const open = await asked("alice", "acme/open");
  must(open.allowed === false && open.code === "not_installed", "alice is allowed on a repository the app is not installed on");
  must((await asked("bob", "acme/widgets")).code === "no_push", "bob can use widgets");
  must((await asked("bob", "acme/gadgets")).allowed === true, "bob cannot use gadgets");

  log("== 6. the repositories are added, and the installation clones them with a token of the app");
  for (const name of ["widgets", "gadgets", "open"]) {
    const added = await settings("owner", "POST", "/v1/repos", { url: `https://${HOST}/acme/${name}`, shared: true });
    must(added.status === 200 || added.status === 201, `adding ${name} answered ${added.status}: ${added.text.slice(0, 300)}`);
    log(`POST /v1/repos {url https://${HOST}/acme/${name}} -> ${added.status} ${JSON.stringify(added.json.repo)}`);
  }
  const ready = await until("the three repositories ready", async () => {
    const list = await settings("owner", "GET", "/v1/repos");
    const rows = ["widgets", "gadgets", "open"].map((n) => rowOf(list.json, n));
    log(`  GET /v1/repos: ${rows.map((r, i) => `${["widgets", "gadgets", "open"][i]} ${r ? r.state + (r.error ? ` (${r.error.code})` : "") : "not listed"}`).join(", ")}`);
    return rows.every((r) => r?.state === "ready") ? list : null;
  }, { timeoutMs: 300_000, everyMs: 5000 });
  const asOwner = ready.json;
  for (const name of ["widgets", "gadgets", "open"]) {
    const r = rowOf(asOwner, name);
    log(`GET /v1/repos (the owner, who has not connected) -> ${name} ${JSON.stringify({ state: r.state, installed: r.installed, use: r.use, setup: r.setup })}`);
  }
  must(rowOf(asOwner, "widgets").installed === true && rowOf(asOwner, "open").installed === false, "the area does not say where the app is installed");
  must(rowOf(asOwner, "widgets").use.code === "not_connected", "the owner, who has not connected GitHub, is not told to");
  must(rowOf(asOwner, "widgets").setup?.command === "pnpm install", "the setup command was not read from the clone");
  const mine = rowOf((await settings("owner", "GET", "/v1/repos")).json, "widgets");
  must(!("hasKey" in mine) && !("access" in mine), "a repository still has a key of its own");
  const call = await dispatchClient(L, tenant, tenantId, "alice");
  const listed = await call("list_repos", {});
  log(`list_repos (alice) -> ${JSON.stringify(listed.value).slice(0, 700)}`);
  must(listed.ok, "list_repos was refused");
}

// ---- runs ---------------------------------------------------------------------------------------------------------------------------

/** What the stub agent printed for a run: the text of each command it ran (`exit N` and what it wrote), from the run's own event log, which the supervisor writes. */
function agentOutputs(L, identifier) {
  const file = join(L.svcHome, ".local", "state", "agent-pickup", "runs", `${identifier}.events.jsonl`);
  const events = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return events.filter((e) => e.type === "tool" && (e.status === "completed" || e.status === "failed")).flatMap((e) => (e.content ?? []).map((c) => c.text ?? "")).filter(Boolean);
}

async function startRun(L, tenant, tenantId, person, repo, label) {
  const call = await dispatchClient(L, tenant, tenantId, person);
  return call("dispatch_repo_task", { repo, task: `Proof run ${randomBytes(3).toString("hex")} (${label}): the stub agent edits PROOF.md, commits, pushes the branch and opens a pull request. Nothing else.`, reason: `github proof: ${label}` });
}

async function runOn(L, tenant, tenantId, person, repo, label) {
  const call = await dispatchClient(L, tenant, tenantId, person);
  const started = await startRun(L, tenant, tenantId, person, repo, label);
  must(started.ok && typeof started.value?.identifier === "string", `the assignment on ${repo} was not started: ${JSON.stringify(started.value).slice(0, 400)}`);
  const { identifier, branch } = started.value;
  log(`dispatch_repo_task {repo ${repo}} as ${person} -> ${identifier} on branch ${branch}`);
  const run = await until(`${identifier} to finish`, async () => {
    const listed = await call("list_runs", {});
    const rows = Array.isArray(listed.value) ? listed.value : listed.value?.runs ?? [];
    const row = rows.find((r) => r.identifier === identifier);
    return row && !["running", "starting", "queued", "waiting", "reserved"].includes(row.state) ? row : null;
  }, { timeoutMs: 420_000, everyMs: 4000 });
  log(`${identifier}: state ${run.state}${run.exitCode === undefined || run.exitCode === null ? "" : `, exit ${run.exitCode}`}`);
  const outputs = agentOutputs(L, identifier);
  for (const text of outputs) for (const line of text.split("\n").slice(0, 80)) if (line.trim() !== "") log(`  agent | ${line.slice(0, 300)}`);
  return { identifier, branch, run, outputs };
}

async function phaseTask(L, tenantId) {
  const tenant = tenantOf(L);
  log("== 7. alice's run on widgets: the token it is given runs out while it works, and it still pushes and opens its pull request");
  const done = await runOn(L, tenant, tenantId, "alice", "widgets", "covered");
  must(done.run.state !== "failed" && !(done.run.exitCode > 0), `the run did not end well: ${JSON.stringify(done.run)}`);
  const text = done.outputs.join("\n");
  const names = /env names:(.*)/.exec(text)?.[1]?.trim().split(/\s+/).filter(Boolean) ?? null;
  log(`the agent's environment, ASSISTANT_*/GH_*/GITHUB_* names only: ${JSON.stringify(names)}`);
  must(names !== null && names.includes("ASSISTANT_RUN_CHANNEL") && names.includes("ASSISTANT_RUN_KEY"), "the agent did not get its run channel and key");
  must(!names.includes("GH_TOKEN") && !names.includes("GH_ENTERPRISE_TOKEN") && !names.some((n) => /SECRET|PRIVATE|CLIENT|USER_TOKEN/.test(n)), "the agent was given a token variable or a secret");
  must(done.outputs.filter((t) => /\* \[new branch\]|->\s+dispatch\//.test(t) || /dispatch\//.test(t)).length > 0, "the agent's push does not show");
  must((text.match(/git push origin HEAD/g) ?? []).length >= 2, "the agent did not push twice");
  must(/"number":\s*\d+/.test(text) || /open_pull_request/.test(text), "the agent's pull request tool answer does not show");
  must(/acme\/widgets/.test(text.split("gh api")[1] ?? ""), "gh did not answer after the first token ran out");
  const state = await stub("GET", "/_stub/state");
  const pr = state.pulls.at(-1);
  log(`the stand-in's pull request record: ${JSON.stringify(pr)}`);
  must(pr?.repo === "acme/widgets" && pr.author === "alice-gh" && pr.via === "user", "the pull request was not opened as alice with her own token");
  must(pr.head === `dispatch/${done.branch}`, `the pull request is not from the run's branch (${pr.head} against dispatch/${done.branch})`);
  writeState({ run: { identifier: done.identifier, branch: done.branch } });
}

async function phaseRefusals(L, tenantId) {
  const tenant = tenantOf(L);
  log("== 8. runs the person may not have, refused at reservation with words that say what to do");
  const before = readdirSync(join(L.svcHome, ".local", "state", "agent-pickup", "runs")).filter((f) => f.endsWith(".json")).length;
  const refuse = async (person, repo, code) => {
    const started = await startRun(L, tenant, tenantId, person, repo, `refused: ${code}`);
    log(`dispatch_repo_task {repo ${repo}} as ${person} -> ${started.ok ? "STARTED" : "refused"}: ${JSON.stringify(started.value).slice(0, 360)}`);
    must(!started.ok, `${person} started a run on ${repo}`);
    return String(typeof started.value === "string" ? started.value : JSON.stringify(started.value));
  };
  const readOnly = await refuse("alice", "gadgets", "no_push");
  must(/cannot push to acme\/gadgets/.test(readOnly) && /write access/.test(readOnly), "the words of a repository she can only read do not say what to do");
  const notInstalled = await refuse("alice", "open", "not_installed");
  must(/not installed on acme\/open/.test(notInstalled) && /owner of acme/.test(notInstalled) && new RegExp(`https://${HOST}/apps/`).test(notInstalled), "the words of a repository the app is not on do not say who to ask and where");
  const noGithub = await refuse("bob", "widgets", "no_push");
  must(/cannot push to acme\/widgets/.test(noGithub), "bob's words do not say what is wrong");
  const after = readdirSync(join(L.svcHome, ".local", "state", "agent-pickup", "runs")).filter((f) => f.endsWith(".json")).length;
  log(`run records before and after the three refusals: ${before} and ${after} (nothing was reserved)`);
  must(before === after, "a refused run left a record");
  const bob = await startRun(L, tenant, tenantId, "bob", "gadgets", "allowed");
  log(`dispatch_repo_task {repo gadgets} as bob (who can push to it) -> ${bob.ok ? "started" : "REFUSED"}: ${JSON.stringify(bob.value).slice(0, 200)}`);
  must(bob.ok, "bob, who can push to gadgets, was refused");
  // Nobody else's connection is used: a run for bob opens a pull request as bob, not as alice.
  const call = await dispatchClient(L, tenant, tenantId, "bob");
  await until("bob's run to finish", async () => {
    const listed = await call("list_runs", {});
    const rows = Array.isArray(listed.value) ? listed.value : listed.value?.runs ?? [];
    const row = rows.find((r) => r.identifier === bob.value.identifier);
    return row && !["running", "starting", "queued", "waiting", "reserved"].includes(row.state) ? row : null;
  }, { timeoutMs: 420_000, everyMs: 4000 });
  const prs = (await stub("GET", "/_stub/state")).pulls;
  log(`the stand-in's pull requests: ${prs.map((p) => `${p.repo}#${p.number} by ${p.author} (${p.via})`).join("; ")}`);
  const bobs = prs.find((p) => p.repo === "acme/gadgets");
  must(bobs?.author === "bob-gh" && bobs.via === "user", "bob's pull request was not opened as bob");
}

async function phaseDisconnect(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  log("== 9. alice disconnects her GitHub");
  const before = await stub("GET", "/_stub/state");
  const res = await settings("alice", "DELETE", "/v1/github/user");
  log(`DELETE /v1/github/user (alice) -> ${res.status} ${JSON.stringify(res.json)}`);
  must(res.status === 200, "disconnecting failed");
  const after = await stub("GET", "/_stub/state");
  log(`tokens revoked at GitHub: ${before.revoked} before, ${after.revoked} after`);
  must(after.revoked > before.revoked, "her token was not revoked at GitHub");
  const view = await settings("alice", "GET", "/v1/github");
  must(view.json.me.state === "not_connected", "she is still connected");
  const bob = await settings("bob", "GET", "/v1/github");
  must(bob.json.me.state === "ok", "bob's connection went with hers");
  log(`GET /v1/github -> alice ${JSON.stringify(view.json.me)}, bob ${JSON.stringify(bob.json.me)}`);
  const started = await startRun(L, tenant, tenantId, "alice", "widgets", "after disconnect");
  log(`dispatch_repo_task {repo widgets} as alice -> ${started.ok ? "STARTED" : "refused"}: ${JSON.stringify(started.value).slice(0, 300)}`);
  must(!started.ok && /not connected/.test(JSON.stringify(started.value)) && /Connections, Repositories/.test(JSON.stringify(started.value)), "the words after a disconnect do not say to connect GitHub");
}

// ---- phase: answers -----------------------------------------------------------------------------------------------------------------

async function phaseAnswers(L, tenantId) {
  const tenant = tenantOf(L);
  const settings = settingsClient(L, tenant, tenantId);
  for (const path of ["/v1/github", "/v1/repos", "/v1/history?limit=50", "/v1/audit?limit=200", "/v1/state"]) {
    const res = await settings("owner", "GET", path);
    log(`GET ${path} -> ${res.status} (${res.text.length} bytes)`);
  }
  const call = await dispatchClient(L, tenant, tenantId, "owner");
  await call("list_repos", {});
  await call("list_runs", {});
  const audit = readFileSync(join(L.state, "settings", "audit.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const actions = [...new Set(audit.map((e) => e.action).filter((a) => /github/.test(a)))].sort();
  log(`the audit trail's GitHub entries (${audit.filter((e) => /github/.test(e.action)).length}): ${actions.join(", ")}`);
}

const PHASES = { "tenant-trim": phaseTenantTrim, app: phaseApp, people: phasePeople, task: phaseTask, refusals: phaseRefusals, disconnect: phaseDisconnect, answers: phaseAnswers };

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { root: { type: "string" }, tenant: { type: "string", default: "assistant" } } });
  const phase = PHASES[positionals[0]];
  if (!phase || !values.root) {
    process.stderr.write(`usage: steps.mjs <${Object.keys(PHASES).join("|")}> --root <dir> [--tenant <id>]\n`);
    process.exit(2);
  }
  try {
    const L = layoutFor(values.root, values.tenant);
    await phase(L, values.tenant);
    // What this phase's answers held, counted against everything the stand-in has issued so far.
    if (positionals[0] !== "tenant-trim" && existsSync(`${PROOF}/control`)) {
      const secrets = await stub("GET", "/_stub/secrets");
      const needles = [...secrets.apps.flatMap((a) => [a.clientSecret, a.privateKeyLine]), ...secrets.tokens.map((t) => t.token), ...secrets.refreshTokens].filter(Boolean);
      const holding = seen.filter((text) => needles.some((needle) => text.includes(needle))).length;
      log(`(${seen.length} answers read in this phase; ${needles.length} secrets the stand-in has issued so far; answers holding one: ${holding})`);
      must(holding === 0, "a secret appeared in an answer of this phase");
    }
  } catch (e) {
    process.stderr.write(`FAILED: ${e.message}\n`);
    process.exit(1);
  }
}
