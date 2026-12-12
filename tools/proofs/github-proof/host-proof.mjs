#!/usr/bin/env node
// LOR-813: the GitHub App flow end to end on one machine with no Docker and no root: the pieces of the product that make it, wired as they are in an installation, against the stand-in for GitHub
// (`stub-github.mjs`, over plain HTTP on a loopback port) of the Docker-in-Docker proof (`tools/proofs/github-proof.mjs`, which also runs the images, the head's callbacks and `gh`).
//
//   node tools/proofs/github-proof/host-proof.mjs [--log <file>]
//
// What is the product (real code, nothing faked):
//   the Settings service    `src/services/settings` core and its HTTP server (`http.mjs`), the real vault, the real signed identities, the real audit trail and tenant history: the manifest flow, the
//                           two callbacks and their states, the sealed secrets and tokens, the renewal of a person's token, the access check, the installation tokens, the pull request
//   the dispatch side       `src/tenant/github-settings.mjs` (the client of those routes), `src/services/dispatch/run-github.mjs` (the reservation check, a run's first token, the route a run's
//                           credential helper asks, `open_pull_request`) and `run-key.mjs`, `repo-sync.mjs`'s `runGit` for the clone
//   the run's git channel   `src/services/dispatch/git-bridge.mjs`: the agent's `git` reaches the stand-in for GitHub through it, with the run's write token, which the agent never holds (LOR-1162)
//   the worker image's      `deploy/install/git-credential-assistant-github`, run by the real `git`: it answers for the run's channel with the run's key, and for GitHub with nothing
//   helper
// What is not: the stand-in for GitHub (a model of the parts the app touches, with installation tokens that run out after seconds and a person's token that runs out after 45), the browser (this
// script follows the redirects the stand-in answers), the head (its callback routes are `apps/librechat/api/server/routes/tenantGithub.js`, proven by its own specs), the container the agent runs in and
// `gh` (the Docker-in-Docker proof), and the agent, which is this script running `git`.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { signIdentity, verifyIdentity } from "../../../src/secrets/identity.mjs";
import { createGithubSettings } from "../../../src/tenant/github-settings.mjs";
import { parseTenantText } from "../../../src/tenant/tenant.mjs";
import { createGitBridge } from "../../../src/services/dispatch/git-bridge.mjs";
import { createRunGithub } from "../../../src/services/dispatch/run-github.mjs";
import { runGithubEnv } from "../../../src/agents/github-run-env.mjs";
import { runKeyFor } from "../../../src/services/dispatch/run-key.mjs";
import { runGit } from "../../../src/services/dispatch/repo-sync.mjs";
import { createServer as createSettingsServer } from "../../../src/services/settings/http.mjs";
import { githubFetch } from "../../../src/services/settings/github.mjs";
import { ADMIN, ALICE, BOB, can as testCan, makeSettings } from "../../../src/services/settings/test-support.mjs";
import { createGithubModel } from "./github-model.mjs";
import { createHandler, seed } from "./stub-github.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HELPER = join(REPO, "deploy", "install", "git-credential-assistant-github");
const HOST = "git.stub.test";
const TOKEN_TTL_SEC = 6;
const USER_TTL_SEC = 45;
const OWNER = "sam@example.com";

const { values: opts } = parseArgs({ options: { log: { type: "string" } } });
const logFile = opts.log ? createWriteStream(opts.log, { flags: "w" }) : null;
const started = Date.now();
const stamp = () => `${String(Math.floor((Date.now() - started) / 60000)).padStart(2, "0")}:${String(Math.floor(((Date.now() - started) % 60000) / 1000)).padStart(2, "0")}`;
const out = (line) => {
  const text = `[${stamp()}] ${line}`;
  process.stdout.write(`${text}\n`);
  logFile?.write(`${text}\n`);
};
const heading = (title) => out(`== ${title}`);
const must = (ok, what) => {
  if (!ok) throw new Error(`NOT AS EXPECTED: ${what}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rejection = async (promise) => promise.then(() => null, (error) => error);

const cleanups = [];
async function main() {
  // ---- the stand-in for GitHub, over HTTP on a loopback port --------------------------------------------------------------------
  const work = mkdtempSync(join(tmpdir(), "github-host-proof-"));
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));
  const control = `control-${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`;
  const model = createGithubModel({ host: HOST, tokenTtlSec: TOKEN_TTL_SEC, userTtlSec: USER_TTL_SEC });
  const root = join(work, "git");
  seed(root);
  const stubLogFile = join(work, "stub-requests.jsonl");
  const stub = createServer(createHandler({ root, logFile: stubLogFile, host: HOST, control, model }));
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => stub.close());
  const stubBase = `http://127.0.0.1:${stub.address().port}`;
  const stubHostPort = `127.0.0.1:${stub.address().port}`;
  /** The product speaks HTTPS to `git.stub.test`; this process answers by asking the loopback stand-in the same path (the proof's one rewrite). */
  const viaStub = (url, init) => fetch(String(url).replace(/^https:\/\/git\.stub\.test/, stubBase), init);
  const stubCall = async (method, path, body) => (await fetch(`${stubBase}${path}`, { method, headers: { "x-stub-control": control, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })).json();
  const stubLog = () => (existsSync(stubLogFile) ? readFileSync(stubLogFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  let shown = 0;
  const showLog = (title, filter = () => true) => {
    const all = stubLog();
    const fresh = all.slice(shown).filter(filter);
    shown = all.length;
    out(`the stand-in's log, ${title}: ${fresh.length} requests`);
    for (const e of fresh) {
      const what = e.method === "git" ? `git ${e.op} ${e.path}` : `${e.method} ${e.path}${e.grant ? ` (${e.grant})` : ""}${e.narrowedTo ? ` narrowed to ${e.narrowedTo}, ${e.permissions}` : ""}${e.pull ? ` pull request by ${e.pull.author} through a ${e.pull.via} token` : ""}`;
      out(`  stub| ${what}: ${e.auth}${e.as ? ` as ${e.as}` : ""} -> ${e.status}`);
    }
    return fresh;
  };
  out(`github host proof: the stand-in on ${stubBase} plays ${HOST}; installation tokens live ${TOKEN_TTL_SEC} s, a person's access token ${USER_TTL_SEC} s (an hour and eight hours on GitHub)`);

  // ---- the Settings service, real, over HTTP ------------------------------------------------------------------------------------
  const settingsKey = `settings-key-${"k".repeat(30)}`;
  const identityKey = `identity-key-${"i".repeat(30)}`;
  const s = await makeSettings({
    githubTransport: githubFetch(viaStub),
    can: (tenant, email, capability) => email === OWNER || testCan(tenant, email, capability),
  });
  cleanups.push(s.cleanup);
  writeFileSync(join(s.dir, "tenant.yaml"), `${readFileSync(join(s.dir, "tenant.yaml"), "utf8")}  repoHost: ${HOST}\n`);
  const people = { [ADMIN.email]: ADMIN, [ALICE.email]: ALICE, [BOB.email]: BOB, [OWNER]: { email: OWNER, userId: "u-owner" } };
  const server = createSettingsServer({
    settings: s.settings,
    bearer: () => settingsKey,
    identify: (headers) => {
      const checked = verifyIdentity(headers["x-assistant-identity"], identityKey, { aud: "settings" });
      return checked.ok ? { ok: true, caller: { email: checked.identity.email, userId: checked.identity.userId } } : { ok: false, status: 401, reason: "no identity" };
    },
    log: () => {},
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  const settingsBase = `http://127.0.0.1:${server.address().port}`;
  const asPerson = (person) => ({ authorization: `Bearer ${settingsKey}`, "x-assistant-identity": signIdentity({ uid: person.userId, email: person.email, aud: "settings" }, identityKey), "content-type": "application/json" });
  const seen = [];
  const settings = async (person, method, path, body) => {
    const res = await fetch(`${settingsBase}${path}`, { method, headers: asPerson(person), body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    seen.push(text);
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const callbacks = async (kind, body) => {
    const res = await fetch(`${settingsBase}/v1/github/callbacks/${kind}`, { method: "POST", headers: { authorization: `Bearer ${settingsKey}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    seen.push(text);
    return { status: res.status, json: JSON.parse(text) };
  };
  out(`the Settings service listens on ${settingsBase} (real http.mjs, real vault, real signed identities); the tenant's domain is ${parseTenantText(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), "tenant.yaml").domain}`);

  // ---- 1. the app ---------------------------------------------------------------------------------------------------------------
  heading("1. an administrator makes the app through GitHub's manifest flow");
  await stubCall("POST", "/_stub/person", { login: "an-admin", repos: {} });
  await stubCall("POST", "/_stub/person", { login: "alice-gh", repos: { "acme/widgets": "write", "acme/gadgets": "read", "acme/open": "write" } });
  await stubCall("POST", "/_stub/person", { login: "bob-gh", repos: { "acme/gadgets": "write" } });
  const member = await settings(ALICE, "POST", "/v1/github/app/start", { host: HOST });
  out(`POST /v1/github/app/start as a member (alice) -> ${member.status} ${member.json.code}`);
  must(member.status === 403, "a member started the creation of the app");
  const post = async () => {
    const started1 = await settings(ADMIN, "POST", "/v1/github/app/start", { host: HOST, org: "acme", name: "Proof coding agents" });
    must(started1.status === 200, `app/start answered ${started1.status} ${JSON.stringify(started1.json)}`);
    const sent = await fetch(started1.json.action.replace(/^https:\/\/git\.stub\.test/, stubBase), { method: "POST", redirect: "manual", headers: { "x-stub-login": "an-admin", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ manifest: JSON.stringify(started1.json.manifest) }) });
    must(sent.status === 302, `GitHub's manifest page answered ${sent.status}`);
    const back = new URL(sent.headers.get("location"));
    return { started: started1.json, code: back.searchParams.get("code"), state: back.searchParams.get("state"), back };
  };
  const first = await post();
  const m = first.started.manifest;
  out(`POST /v1/github/app/start {host ${HOST}, org acme} -> 200: the form is posted to ${new URL(first.started.action).origin}${new URL(first.started.action).pathname}`);
  out(`  manifest: name ${JSON.stringify(m.name)}, public ${m.public}, permissions ${JSON.stringify(m.default_permissions)}, events ${JSON.stringify(m.default_events)}, webhook ${m.hook_attributes === undefined ? "none" : "SET"}`);
  out(`  redirect_url ${m.redirect_url}; callback_urls ${JSON.stringify(m.callback_urls)}; setup_url ${m.setup_url}`);
  must(m.public === true && m.hook_attributes === undefined && JSON.stringify(m.default_permissions) === JSON.stringify({ contents: "write", pull_requests: "write", metadata: "read" }), "the manifest is not public with the three permissions and no webhook");
  const second = await post();
  out(`GitHub redirected the browser to ${first.back.origin}${first.back.pathname} with a one-time code and the state (two forms were posted: a first, for a browser that will hold the wrong binding, and a second, for the real one)`);
  const wrong = await callbacks("app", { code: first.code, state: first.state, binding: "not-the-binding-of-this-flow" });
  out(`callback of the first form with another browser's binding -> ${wrong.status} ${wrong.json.code}`);
  const spent = await callbacks("app", { code: first.code, state: first.state, binding: first.started.binding });
  out(`the same callback with its own binding afterwards -> ${spent.status} ${spent.json.code} (the first attempt spent the state)`);
  must(wrong.status === 400 && spent.status === 400, "a wrong binding or a spent state was accepted");
  must((await settings(ADMIN, "GET", "/v1/github")).json.app === null, "an app exists after refused callbacks");
  must(model.state.apps.length === 0, "GitHub was asked to convert a code that a refused callback carried");
  out("GET /v1/github: app null; the stand-in made no app (nothing was converted at GitHub)");
  const made = await callbacks("app", { code: second.code, state: second.state, binding: second.started.binding });
  out(`the second form's callback with its own binding -> ${made.status} ${JSON.stringify({ ok: made.json.ok, slug: made.json.slug, returnTo: made.json.returnTo })}`);
  must(made.status === 200 && made.json.ok === true, "the app was not made");
  const replay = await callbacks("app", { code: second.code, state: second.state, binding: second.started.binding });
  out(`a replay of that callback -> ${replay.status} ${replay.json.code}`);
  must(replay.status === 400, "a replay was accepted");
  must((await settings(ADMIN, "POST", "/v1/github/app/start", { host: HOST })).status === 409, "a second app could be started");
  await stubCall("POST", "/_stub/install", { account: "acme", type: "Organization", selection: "selected", repos: ["acme/widgets", "acme/gadgets"] });
  const view = (await settings(ADMIN, "GET", "/v1/github")).json;
  out(`GET /v1/github (the administrator) -> app ${JSON.stringify({ state: view.app.state, name: view.app.name, slug: view.app.slug, installUrl: view.app.installUrl, ownerLogin: view.app.ownerLogin, installations: view.app.installations })}`);
  must(view.app.state === "ok" && view.app.installations?.some((i) => i.account === "acme" && i.type === "Organization"), "the app is not ok or not installed on acme");
  const appFile = readFileSync(join(s.state, "github", "app.json"), "utf8");
  out(`<state>/settings/github/app.json: ${appFile.length} bytes; the secrets are one sealed blob "${/assistant-vault:v[12]:[A-Za-z0-9_-]{6}/.exec(appFile)?.[0]}..."; keys of the file: ${Object.keys(JSON.parse(appFile)).join(", ")}`);
  must(/assistant-vault:v[12]:/.test(appFile) && !/BEGIN RSA PRIVATE KEY|clientSecret|client_secret/.test(appFile), "the app's file is not sealed");
  showLog("after the app was made", (e) => e.kind === "manifest" || e.kind === "manifest-form" || e.auth === "app");

  // ---- 2. the people ------------------------------------------------------------------------------------------------------------
  heading("2. two people connect their own GitHub; a state of another person's flow completes nothing");
  const connect = async (person, login) => {
    const startedUser = await settings(person, "POST", "/v1/github/user/start", { returnTo: "account" });
    must(startedUser.status === 200, `user/start answered ${startedUser.status}`);
    const authorized = await fetch(startedUser.json.url.replace(/^https:\/\/git\.stub\.test/, stubBase), { redirect: "manual", headers: { "x-stub-login": login } });
    must(authorized.status === 302, "GitHub's authorize page did not redirect");
    const back = new URL(authorized.headers.get("location"));
    return { binding: startedUser.json.binding, code: back.searchParams.get("code"), state: back.searchParams.get("state"), url: new URL(startedUser.json.url) };
  };
  const a = await connect(ALICE, "alice-gh");
  const b = await connect(BOB, "bob-gh");
  out(`alice's address at GitHub: ${a.url.origin}${a.url.pathname}?client_id=<the app's>&redirect_uri=${a.url.searchParams.get("redirect_uri")}&state=<single use>`);
  const crossed = await callbacks("user", { code: a.code, state: a.state, binding: b.binding });
  out(`alice's callback completed with bob's binding -> ${crossed.status} ${crossed.json.code}`);
  const afterwards = await callbacks("user", { code: a.code, state: a.state, binding: a.binding });
  out(`alice's own binding afterwards -> ${afterwards.status} ${afterwards.json.code} (the attempt spent her state)`);
  must(crossed.status === 400 && afterwards.status === 400, "another person's state was completed");
  must((await settings(ALICE, "GET", "/v1/github")).json.me.state === "not_connected", "alice is connected after refused callbacks");
  const a2 = await connect(ALICE, "alice-gh");
  const done = await callbacks("user", { code: a2.code, state: a2.state, binding: a2.binding });
  out(`alice starts again and completes -> ${done.status} ${JSON.stringify({ ok: done.json.ok, login: done.json.login, returnTo: done.json.returnTo })}`);
  must(done.status === 200 && done.json.login === "alice-gh", "alice did not connect");
  must((await callbacks("user", { code: a2.code, state: a2.state, binding: a2.binding })).status === 400, "a replay of alice's callback was accepted");
  const bobs = await callbacks("user", { code: b.code, state: b.state, binding: b.binding });
  out(`bob completes his own -> ${bobs.status} ${JSON.stringify({ ok: bobs.json.ok, login: bobs.json.login })}`);
  must(bobs.status === 200, "bob did not connect");
  for (const [name, person] of [["alice", ALICE], ["bob", BOB]]) out(`GET /v1/github (${name}) -> me ${JSON.stringify((await settings(person, "GET", "/v1/github")).json.me)}`);
  const files = readdirSync(join(s.state, "github", "users"));
  out(`<state>/settings/github/users: ${files.length} files, one per person, each sealed: ${files.every((f) => readFileSync(join(s.state, "github", "users", f), "utf8").includes("assistant-vault:v[12]:"))}`);

  heading("3. who may use which repository (the app is installed on widgets and gadgets; GitHub says what each person can push to), and the words of a refusal");
  const dispatchTenant = parseTenantText(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), "tenant.yaml");
  dispatchTenant.settings = { ...dispatchTenant.settings, url: settingsBase };
  const github = createGithubSettings({ tenant: dispatchTenant, key: () => settingsKey, identityKey: () => identityKey });
  const bearer = `dispatch-bearer-${"d".repeat(24)}`;
  const records = new Map();
  const dispatchSide = createRunGithub({ settings: github, tenant: () => dispatchTenant, bearer: () => bearer, readRun: (id) => records.get(id), noteRun: (id, patch) => records.set(id, { ...records.get(id), ...patch }), renewMarginMs: 2000 });
  const cover = (repo) => ({ host: HOST, repo });
  const reserve = async (person, repo) => {
    const error = await rejection(dispatchSide.reserve(person, cover(repo)));
    out(`reservation of a run on ${repo} for ${person.email}: ${error ? `refused: ${error.message}` : "allowed"}`);
    return error;
  };
  must((await reserve(ALICE, "acme/widgets")) === null, "alice cannot reserve widgets");
  must(/cannot push to acme\/gadgets.*write access/.test((await reserve(ALICE, "acme/gadgets"))?.message ?? ""), "the words of a repository alice can only read do not say what to do");
  must(/not installed on acme\/open.*owner of acme.*\/apps\/.*\/installations\/new/.test((await reserve(ALICE, "acme/open"))?.message ?? ""), "the words of a repository the app is not on do not say who to ask and where");
  must(/cannot push to acme\/widgets/.test((await reserve(BOB, "acme/widgets"))?.message ?? ""), "bob can reserve widgets");
  must((await reserve(BOB, "acme/gadgets")) === null, "bob cannot reserve gadgets");
  const refreshed = showLog("after the people connected and were asked about", (e) => e.kind === "oauth").filter((e) => e.grant === "refresh");
  out(`renewals of a person's access token by their refresh token: ${refreshed.length} (it lives ${USER_TTL_SEC} s, so it is renewed before its next use)`);
  must(refreshed.length > 0 && refreshed.every((e) => e.status === 200), "no access token was renewed");

  // ---- 4. the clone -------------------------------------------------------------------------------------------------------------
  heading("4. the repository folder is cloned with a read-only token of the app, narrowed to the repository");
  const clone = await github.cloneToken({ host: HOST, repo: "acme/widgets" });
  must(clone.ok, `no clone token: ${clone.message}`);
  const cloneDir = join(work, "projects", "widgets");
  mkdirSync(dirname(cloneDir), { recursive: true });
  const cloned = await runGit(["clone", "--quiet", "--no-recurse-submodules", "--", `${stubBase}/acme/widgets`, cloneDir], { auth: { origin: stubBase, token: clone.token }, timeoutMs: 60_000 });
  must(cloned.ok, `the clone failed: ${cloned.output}`);
  const cloneEntry = model.state.tokens.get(clone.token);
  out(`the clone token: kind ${cloneEntry.kind}, narrowed to ${JSON.stringify(cloneEntry.repos)}, permissions ${JSON.stringify(cloneEntry.permissions)}; git clone of acme/widgets: ok`);
  must(cloneEntry.kind === "installation" && cloneEntry.repos.length === 1 && cloneEntry.permissions.contents === "read", "the clone token is not a read-only installation token for one repository");
  const pushWithClone = await runGit(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-q", "-m", "x"], { cwd: cloneDir });
  must(pushWithClone.ok, "could not commit");
  const denied = await runGit(["push", "origin", "HEAD:refs/heads/should-not-exist"], { cwd: cloneDir, auth: { origin: stubBase, token: clone.token }, timeoutMs: 60_000 });
  out(`a push with the clone token -> ${denied.ok ? "ACCEPTED" : "refused"}`);
  must(!denied.ok, "a read-only clone token pushed");
  const open = await github.cloneToken({ host: HOST, repo: "acme/open" });
  out(`the clone token for acme/open (the app is not installed there) -> ${open.ok ? "made" : `${open.code}: ${open.message}`}`);
  must(!open.ok && open.code === "not_installed", "a clone token was made for a repository the app is not installed on");

  // ---- 5. a run ----------------------------------------------------------------------------------------------------------------
  heading("5. alice's run on widgets: its token runs out while it works, and it still pushes; the pull request is opened as alice");
  const record = { identifier: "task-proof", runId: "run_proof0001", userId: ALICE.userId, userEmail: ALICE.email, branch: "dispatch/task-proof", state: "running", github: { host: HOST, repo: "acme/widgets" } };
  records.set(record.identifier, record);
  // The run's own channel: `GET /worker/<id>/github-token` around `runToken` (the READ-ONLY token) and `/worker/<id>/git/...`, the bridge, which forwards to the stand-in with the write token.
  const bridge = createGitBridge({ github: dispatchSide, origin: () => stubBase, log: (line) => out(`  [the channel] ${line}`) });
  const channelServer = createServer(async (req, res) => {
    const git = /^\/worker\/([A-Za-z0-9._-]+)\/git(\/[^?]*)(\?.*)?$/.exec(req.url ?? "");
    if (git) return bridge.handle(req, res, git[1], `${git[2]}${git[3] ?? ""}`);
    const m2 = /^\/worker\/([A-Za-z0-9._-]+)\/github-token$/.exec(req.url ?? "");
    const answer = m2 ? await dispatchSide.runToken(m2[1], String(req.headers.authorization ?? "").replace(/^Bearer /, "")) : { status: 404, error: "not found" };
    res.writeHead(answer.status, { "content-type": answer.status === 200 ? "text/plain" : "application/json" });
    res.end(answer.status === 200 ? answer.token : JSON.stringify({ error: answer.error }));
  });
  await new Promise((resolve) => channelServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => channelServer.close());
  const channel = `http://127.0.0.1:${channelServer.address().port}/worker/${record.identifier}`;
  const start = await dispatchSide.runStart(record, { channel });
  const first1 = model.state.tokens.get((await dispatchSide.tokenFor(record, "write")).token);
  out(`the run's start: key ${start.key.length} hex characters (an HMAC of the run, not the dispatch bearer), host ${start.host}, repository ${start.repo}; the first WRITE token (held by the dispatch side, never given to the agent) is narrowed to ${JSON.stringify(first1.repos)} with ${JSON.stringify(first1.permissions)}`);
  must(first1.repos.length === 1 && first1.repos[0] === "acme/widgets" && first1.kind === "installation" && first1.permissions.contents === "write" && first1.permissions.pull_requests === "write", "the first token is not narrowed to the one repository");
  must(start.key !== bearer && !start.key.includes(bearer), "the run's key is the bearer");
  must(!("token" in start), "the run's start hands a token to the agent");
  const wrongKey = await fetch(`${channel}/github-token`, { headers: { authorization: "Bearer nope" } });
  out(`GET <channel>/github-token with a wrong key -> ${wrongKey.status}`);
  must(wrongKey.status === 401, "the route answered a wrong key");
  const reachable = await (await fetch(`${channel}/github-token`, { headers: { authorization: `Bearer ${start.key}` } })).text();
  const reachableEntry = model.state.tokens.get(reachable);
  out(`GET <channel>/github-token with the run's key -> a token narrowed to ${JSON.stringify(reachableEntry.repos)} with ${JSON.stringify(reachableEntry.permissions)}: the one an agent can reach is read-only`);
  must(reachableEntry.permissions.contents === "read" && reachableEntry.permissions.pull_requests === "read", "the token an agent can reach is not read-only");

  const agentEnv = { PATH: process.env.PATH, HOME: work, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...runGithubEnv({ channel, key: start.key, host: HOST, repo: record.github.repo }) };
  // Asynchronous on purpose: the run's channel answers from this very process, so a blocking git would wait for an answer it is stopping.
  const git = async (args, cwd, env = agentEnv) => (await promisify(execFile)("git", ["-c", "credential.helper=", "-c", `credential.helper=!sh ${HELPER}`, "-c", "user.name=Stub agent", "-c", "user.email=agent@example.test", ...args], { cwd, env, encoding: "utf8" })).stdout;
  const gitFails = async (args, cwd, env = agentEnv) => promisify(execFile)("git", ["-c", "credential.helper=", "-c", `credential.helper=!sh ${HELPER}`, ...args], { cwd, env, encoding: "utf8" }).then(() => null, (error) => `${error.stdout ?? ""}${error.stderr ?? ""}`.trim());
  const worktree = join(work, "worktree");
  await git(["clone", "-q", `https://${HOST}/acme/widgets.git`, worktree]);
  await git(["checkout", "-q", "-b", record.branch], worktree);
  out(`the agent's environment: ASSISTANT_RUN_CHANNEL, ASSISTANT_RUN_KEY, ASSISTANT_GITHUB_HOST and GIT_CONFIG_* pointing https://${HOST}/acme/widgets at the channel: no token of either kind; its clone and its pushes go through the channel (the image's helper answers for the channel with the key)`);
  writeFileSync(join(worktree, "PROOF.md"), "proof run one\n");
  await git(["add", "PROOF.md"], worktree);
  await git(["commit", "-q", "-m", "proof: the stub agent edits PROOF.md"], worktree);
  const pushed1 = await git(["push", "origin", "HEAD"], worktree);
  out(`git push origin HEAD (the first token): ok${pushed1.trim() === "" ? "" : ` ${pushed1.trim().split("\n").at(-1)}`}`);
  out(`waiting ${TOKEN_TTL_SEC + 3} s while the first installation token runs out (it lives ${TOKEN_TTL_SEC} s on the stand-in)`);
  await sleep((TOKEN_TTL_SEC + 3) * 1000);
  writeFileSync(join(worktree, "PROOF.md"), "proof run one\nproof run two\n");
  await git(["commit", "-q", "-am", "proof: the stub agent works on"], worktree);
  await git(["push", "origin", "HEAD"], worktree);
  out("git push origin HEAD (after the first token ran out): ok");
  const pushes = showLog("after the run's pushes", (e) => e.method === "git" && e.op === "push" && e.path === "acme/widgets" && e.status === 200);
  const prints = [...new Set(pushes.map((e) => e.auth))];
  must(prints.length === 2 && pushes.every((e) => e.auth.startsWith("installation:")), `the pushes did not use two different installation tokens: ${prints.join(", ")}`);
  out(`the run's pushes (each is two requests: the advertisement and the pack): ${prints.join(" then ")}: two installation tokens, the second made after the first ran out`);
  const oldest = [...model.state.tokens].find(([, v]) => v.kind === "installation" && v.repos.includes("acme/widgets") && v.permissions.contents === "write")[0];
  const replayOld = model.judgeGit(`Basic ${Buffer.from(`x-access-token:${oldest}`).toString("base64")}`, "acme/widgets", true);
  out(`a replay of the run's first installation token (${model.fingerprint(oldest)}) against acme/widgets now -> HTTP ${replayOld.status} (${replayOld.kind})`);
  must(replayOld.status === 401, "the first token is still good");
  // The token of the run opens its one repository and no other.
  const other = model.judgeGit(`Basic ${Buffer.from(`x-access-token:${(await dispatchSide.runToken(record.identifier, start.key)).token}`).toString("base64")}`, "acme/gadgets", false);
  out(`the run's current token against acme/gadgets (the app is installed there too) -> HTTP ${other.status}`);
  must(other.status === 404, "the run's token opened another repository");

  // The ways to another ref, all of them with git as the agent's shell has it.
  writeFileSync(join(worktree, "SHIP.sh"), `#!/bin/sh\ngit -c credential.helper= -c 'credential.helper=!sh ${HELPER}' push origin HEAD:refs/heads/main\n`);
  const refusals = {
    "git push origin HEAD:main": await gitFails(["push", "origin", "HEAD:refs/heads/main"], worktree),
    "a script that pushes to main": await promisify(execFile)("sh", ["./SHIP.sh"], { cwd: worktree, env: agentEnv, encoding: "utf8" }).then(() => null, (error) => String(error.stderr ?? "")),
    "git -c remote.origin.push=...": await gitFails(["-c", "remote.origin.push=HEAD:refs/heads/main", "push", "origin"], worktree),
    "a push by the repository's address": await gitFails(["push", `https://${HOST}/acme/widgets`, "HEAD:refs/heads/main"], worktree),
    "a tag": await gitFails(["push", "origin", "HEAD:refs/tags/v9"], worktree),
    "deleting the run's branch": await gitFails(["push", "origin", `:${record.branch}`], worktree),
  };
  for (const [how, said] of Object.entries(refusals)) {
    out(`${how} -> ${said === null ? "ACCEPTED" : "refused"}${said ? `: ${said.split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 200)}` : ""}`);
    must(said !== null, `${how} was accepted`);
  }
  const freshReachable = await (await fetch(`${channel}/github-token`, { headers: { authorization: `Bearer ${start.key}` } })).text();
  const viaReachable = await gitFails(["push", `${stubBase.replace("http://", `http://x-access-token:${freshReachable}@`)}/acme/widgets.git`, "HEAD:refs/heads/main"], worktree, { ...agentEnv, GIT_CONFIG_COUNT: "0" });
  out(`git push straight to GitHub's address with the token the agent can reach -> ${viaReachable === null ? "ACCEPTED" : `refused (${viaReachable.split("\n").filter(Boolean).at(-1)})`}`);
  must(viaReachable !== null, "the read-only token pushed");
  const withoutRoute = await gitFails(["push", "origin", "HEAD:refs/heads/main"], worktree, { ...agentEnv, GIT_CONFIG_COUNT: "0" });
  out(`git push origin with the channel's address taken out of git's environment -> ${withoutRoute === null ? "ACCEPTED" : "refused (no credential for the repository's own address)"}`);
  must(withoutRoute !== null, "a push went to GitHub with no credential");
  const refs = (await promisify(execFile)("git", ["-C", join(root, "acme", "widgets.git"), "for-each-ref", "--format=%(refname)"], { encoding: "utf8" })).stdout.trim().split("\n").sort();
  out(`what GitHub holds after all of that: ${refs.join(", ")}`);
  must(refs.length === 2 && refs.includes("refs/heads/main") && refs.includes(`refs/heads/${record.branch}`), "GitHub holds a ref other than main and the run's own branch");
  const pr = await dispatchSide.openPullRequest(record.identifier, { title: "Proof: the stub agent edits PROOF.md", body: "Made through the run's channel.", repo: "acme/gadgets", head: "main" });
  out(`open_pull_request (the agent also passed repo acme/gadgets and head main: not read) -> ${JSON.stringify(pr)}`);
  must(!pr.isError, `the pull request was not opened: ${pr.text}`);
  const opened = model.state.pulls.at(-1);
  out(`the stand-in's pull request record: ${JSON.stringify(opened)}`);
  must(opened.repo === "acme/widgets" && opened.head === "dispatch/task-proof" && opened.author === "alice-gh" && opened.via === "user", "the pull request is not alice's, from the run's branch, with her own token");
  out(`the run's record now carries the pull request: ${JSON.stringify(records.get(record.identifier).pullRequest)}`);
  const bobRecord = { identifier: "task-bob", runId: "run_proof0002", userId: BOB.userId, userEmail: BOB.email, branch: "dispatch/task-bob", state: "running", github: { host: HOST, repo: "acme/gadgets" } };
  records.set(bobRecord.identifier, bobRecord);
  const bobPr = await dispatchSide.openPullRequest(bobRecord.identifier, { title: "Bob's change" });
  must(!bobPr.isError && model.state.pulls.at(-1).author === "bob-gh", "bob's pull request is not bob's");
  out(`a run of bob's on gadgets opens its pull request as ${model.state.pulls.at(-1).author} (${model.state.pulls.at(-1).via} token), not as alice`);
  must(model.state.pulls.every((p) => p.via === "user"), "a pull request was opened with something other than a person's token");
  showLog("after the pull requests", (e) => e.method === "POST" && /\/pulls$/.test(e.path));

  // ---- 6. the helper fails closed, the run ends ---------------------------------------------------------------------------------
  heading("6. the key is useless once the run ends; a person disconnects");
  records.set(record.identifier, { ...records.get(record.identifier), state: "finished" });
  const late = await fetch(channel + "/github-token", { headers: { authorization: `Bearer ${start.key}` } });
  out(`GET <channel>/github-token with the run's own key after the run finished -> ${late.status}`);
  must(late.status === 410, "a finished run was given a token");
  const before = model.state.revoked.length;
  const gone = await settings(ALICE, "DELETE", "/v1/github/user");
  out(`DELETE /v1/github/user (alice) -> ${gone.status} ${JSON.stringify(gone.json)}; tokens revoked at GitHub: ${model.state.revoked.length - before}`);
  must(gone.status === 200 && model.state.revoked.length > before, "her token was not revoked at GitHub");
  const after = await rejection(dispatchSide.reserve(ALICE, cover("acme/widgets")));
  out(`reservation of a run on widgets for alice after she disconnected: refused: ${after?.message}`);
  must(/not connected/.test(after?.message ?? "") && /Connections, Repositories/.test(after.message), "the words after a disconnect do not say to connect GitHub");

  // ---- 7. where the secrets are -----------------------------------------------------------------------------------------------
  heading("7. where the secrets and the tokens are");
  const issued = await stubCall("GET", "/_stub/secrets");
  const needles = [...issued.apps.flatMap((x) => [x.clientSecret, x.privateKeyLine]), ...issued.tokens.map((t) => t.token), ...issued.refreshTokens].filter((n) => typeof n === "string" && n.length >= 16);
  out(`looking for ${needles.length} strings the stand-in issued: the app's client secret and a line of its private key, every access, refresh and installation token`);
  const count = (text) => needles.reduce((sum, n) => sum + (text.split(n).length - 1), 0);
  const filesUnder = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath ?? d.path, d.name)) : []);
  const places = {
    "the Settings service's github directory (the sealed records)": filesUnder(join(s.state, "github")).map((f) => readFileSync(f, "utf8")).join("\n"),
    "the audit trail": readFileSync(join(s.state, "audit.jsonl"), "utf8"),
    "the tenant's git history and file": `${execFileSync("git", ["-C", s.dir, "log", "-p", "--all"], { encoding: "utf8" })}${readFileSync(join(s.dir, "tenant.yaml"), "utf8")}`,
    "the Settings jobs": filesUnder(join(s.state, "jobs")).map((f) => readFileSync(f, "utf8")).join("\n"),
    [`every answer of the Settings service seen by this proof (${seen.length})`]: seen.join("\n"),
    "the dispatch side's run records": JSON.stringify([...records.values()]),
    "the agent's environment": JSON.stringify(agentEnv),
    "the agent's worktree (.git and files)": filesUnder(worktree).map((f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } }).join("\n"),
    "the clone of the repository folder": filesUnder(join(cloneDir, ".git")).filter((f) => !/\/objects\//.test(f)).map((f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } }).join("\n"),
    "the stand-in's own request log": readFileSync(stubLogFile, "utf8"),
  };
  // Positive control: the same count must find a needle put where it can be found.
  must(count(`xx${needles[0]}yy`) === 1, "the count is blind");
  out(`  ${String(count(`xx${needles[0]}yy`)).padStart(4)}  positive control: a string holding one of them (the count is not blind)`);
  for (const [place, text] of Object.entries(places)) {
    const n = count(text);
    out(`  ${String(n).padStart(4)}  ${place}${n === 0 ? "" : "   <- must be 0"}`);
    must(n === 0, `${place} holds a secret or a token`);
  }
  out(`none of the ${needles.length} secrets and tokens is in any of those places (the read-only token an agent can reach is in the answer of its channel's route and in the memory of the process that asked; the write token is in the dispatch side's memory and on the wire to GitHub, and nowhere else)`);
}

let failure = null;
try {
  await main();
} catch (error) {
  failure = error;
  out(`FAILED: ${error.message}`);
}
for (const cleanup of cleanups.reverse()) {
  try {
    await cleanup();
  } catch {
    /* already gone */
  }
}
out(failure ? `RESULT: FAILED after ${stamp()}` : `RESULT: PASSED after ${stamp()}`);
await new Promise((resolve) => (logFile ? logFile.end(resolve) : resolve()));
process.exit(failure ? 1 : 0);
