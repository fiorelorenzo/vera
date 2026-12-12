// LOR-813: the GitHub App of an installation and each person's own GitHub, against a model of GitHub (`tools/proofs/github-proof/github-model.mjs`) that judges
// the app's signed token, narrows an installation token to what it was asked for, runs tokens out, and makes a pull request's author whoever's token opened it.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { rotateVaultKey } from "../../secrets/vault.mjs";
import { ADMIN, ALICE, BOB, EDITOR, NOBODY, makeSettings } from "./test-support.mjs";
import { createGithubModel, modelTransport } from "../../../tools/proofs/github-proof/github-model.mjs";

const rejects = async (promise, { status, code }) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.status, status, `${err.status}: ${err.message}`);
    if (code) assert.equal(err.code, code);
    return true;
  });

/** An installation, a GitHub with two people, and the app made and installed on the organisation's two repositories. */
async function world({ userTtlSec, tokenTtlSec, withApp = true, now, tenantText, host = "github.com" } = {}) {
  const model = createGithubModel({ host, ...(userTtlSec ? { userTtlSec } : {}), ...(tokenTtlSec ? { tokenTtlSec } : {}) });
  model.addPerson("alice-gh", { "acme/widgets": "write", "acme/gadgets": "read", "acme/open": "write" });
  model.addPerson("bob-gh", { "acme/gadgets": "write" });
  const s = await makeSettings({ githubTransport: modelTransport(model), ...(now ? { githubNow: now } : {}), ...(tenantText ? { tenantText } : {}) });
  const gh = s.settings.github;
  const made = {};
  if (withApp) {
    const started = await gh.startApp(ADMIN, host === "github.com" ? {} : { host });
    const sent = model.submitManifest({ manifest: started.manifest, login: "an-admin", state: started.state });
    const back = new URL(sent.location);
    made.app = await gh.completeApp({ code: back.searchParams.get("code"), state: back.searchParams.get("state"), binding: started.binding });
    model.install({ account: "acme", type: "Organization", selection: "selected", repos: ["acme/widgets", "acme/gadgets"] });
  }
  /** What a person's browser does: GitHub's page, then the head's callback with the cookie. */
  const connect = async (person, login) => {
    const started = await gh.startUser(person, { returnTo: "connections" });
    const url = new URL(started.url);
    const answer = model.authorize({ login, clientId: url.searchParams.get("client_id"), redirectUri: url.searchParams.get("redirect_uri"), state: started.state });
    const back = new URL(answer.location);
    return { started, back, finish: () => gh.completeUser({ code: back.searchParams.get("code"), state: back.searchParams.get("state"), binding: started.binding }) };
  };
  return { model, s, gh, connect, ...made };
}

const everything = (s) => [
  readFileSync(join(s.state, "audit.jsonl"), "utf8"),
  execFileSync("git", ["-C", s.dir, "log", "-p", "--all"], { encoding: "utf8" }),
  readdirSync(join(s.state, "github"), { recursive: true }).map((name) => name).join("\n"),
];

test("an administrator makes the app through the manifest flow: the manifest names the installation's own domain, and the secrets are sealed and in no answer", async (t) => {
  const { model, s, gh, app } = await world();
  t.after(s.cleanup);
  assert.equal(app.ok, true);
  const record = model.state.apps[0];
  const sealed = readFileSync(join(s.state, "github", "app.json"), "utf8");
  for (const secret of [record.clientSecret, record.pem, record.pem.split("\n")[1]]) assert.equal(sealed.includes(secret), false, "the app's secrets are sealed, not written");
  assert.match(sealed, /assistant-vault:v2:/);

  const view = await gh.show(ADMIN);
  assert.equal(view.app.state, "ok");
  assert.equal(view.app.slug, record.slug);
  assert.equal(view.app.installUrl, `https://github.com/apps/${record.slug}/installations/new`);
  assert.deepEqual(view.app.installations.map((i) => [i.account, i.type, i.selection]), [["acme", "Organization", "selected"]]);
  assert.equal(view.canManageApp, true);
  const text = [JSON.stringify(view), JSON.stringify(app), ...everything(s)].join("\n");
  for (const secret of [record.clientSecret, record.pem, record.pem.split("\n")[2]]) assert.equal(text.includes(secret), false, "no secret in an answer, the audit trail or the history");
  assert.ok(readFileSync(join(s.state, "audit.jsonl"), "utf8").includes("github.app.create"));

  // the manifest asked for the least a coding agent needs, on the installation's own public domain
  const started = await gh.removeApp(ADMIN).then(() => gh.startApp(ADMIN, { org: "acme-inc", name: "Acme coding agents" }));
  assert.match(started.action, /^https:\/\/github\.com\/organizations\/acme-inc\/settings\/apps\/new\?state=/);
  assert.equal(started.manifest.public, true);
  assert.deepEqual(started.manifest.default_permissions, { contents: "write", pull_requests: "write", metadata: "read" });
  assert.equal(started.manifest.redirect_url, "https://assistant.homebase.example.com/api/tenant/github/app/callback");
  assert.deepEqual(started.manifest.callback_urls, ["https://assistant.homebase.example.com/api/tenant/github/user/callback"]);
  assert.equal(started.manifest.setup_url, "https://assistant.homebase.example.com/api/tenant/github/installed");
  assert.equal(started.manifest.hook_attributes, undefined, "no webhook");
});

test("only someone who may change settings and credentials makes or removes the app; a second app is refused while one stands", async (t) => {
  const { s, gh } = await world({ withApp: false });
  t.after(s.cleanup);
  await rejects(gh.startApp(EDITOR, {}), { status: 403, code: "forbidden" });
  await rejects(gh.startApp(ALICE, {}), { status: 403, code: "forbidden" });
  await rejects(gh.startApp(ADMIN, { org: "not an org!" }), { status: 422, code: "invalid" });
  await rejects(gh.startApp(ADMIN, { name: "x".repeat(50) }), { status: 422, code: "invalid" });
  const w = await world();
  t.after(w.s.cleanup);
  await rejects(w.gh.startApp(ADMIN, {}), { status: 409, code: "app_exists" });
  await rejects(w.gh.removeApp(ALICE), { status: 403, code: "forbidden" });
});

test("the app's callback: a state is spent by its first use, a binding from another browser completes nothing", async (t) => {
  const { model, s, gh } = await world({ withApp: false });
  t.after(s.cleanup);
  const start = async () => {
    const started = await gh.startApp(ADMIN, {});
    const back = new URL(model.submitManifest({ manifest: started.manifest, login: "an-admin", state: started.state }).location);
    return { started, code: back.searchParams.get("code"), state: back.searchParams.get("state") };
  };
  // replay
  const a = await start();
  await gh.completeApp({ code: a.code, state: a.state, binding: a.started.binding });
  await rejects(gh.completeApp({ code: a.code, state: a.state, binding: a.started.binding }), { status: 400, code: "bad_state" });
  await gh.removeApp(ADMIN);
  // a binding that is not this start's (the link was opened in another browser), and the attempt spends the state
  const b = await start();
  await rejects(gh.completeApp({ code: b.code, state: b.state, binding: "not-the-cookie" }), { status: 400, code: "bad_state" });
  await rejects(gh.completeApp({ code: b.code, state: b.state, binding: b.started.binding }), { status: 400, code: "bad_state" });
  assert.equal((await gh.show(ADMIN)).app, null, "nothing was made by either");
  // a state nobody started
  await rejects(gh.completeApp({ code: "abc", state: "x".repeat(32), binding: "y" }), { status: 400, code: "bad_state" });
  assert.equal(model.state.apps.length, 1, "GitHub was asked to convert one code only: the first start's");
});

test("a start that was not finished within ten minutes is refused", async (t) => {
  let at = Date.now();
  const { model, s, gh } = await world({ withApp: false, now: () => at });
  t.after(s.cleanup);
  const started = await gh.startApp(ADMIN, {});
  const back = new URL(model.submitManifest({ manifest: started.manifest, login: "an-admin", state: started.state }).location);
  at += 11 * 60_000;
  await rejects(gh.completeApp({ code: back.searchParams.get("code"), state: started.state, binding: started.binding }), { status: 400, code: "bad_state" });
  assert.equal(model.state.apps.length, 0);
});

test("a person's callback: another person's state or binding completes nothing, a replay is refused, and tokens are sealed per person", async (t) => {
  const { model, s, gh, connect } = await world();
  t.after(s.cleanup);
  const alice = await connect(ALICE, "alice-gh");
  const bob = await connect(BOB, "bob-gh");
  // Bob's browser holds Bob's binding: it cannot finish Alice's flow (the link Alice's browser was given), and the attempt spends Alice's state
  await rejects(gh.completeUser({ code: alice.back.searchParams.get("code"), state: alice.back.searchParams.get("state"), binding: bob.started.binding }), { status: 400, code: "bad_state" });
  await rejects(alice.finish(), { status: 400, code: "bad_state" });
  assert.equal((await gh.show(ALICE)).me.state, "not_connected", "nothing was stored for Alice");
  assert.equal((await gh.show(BOB)).me.state, "not_connected");
  // Bob's own completes, once; the replay is refused
  assert.deepEqual(await bob.finish(), { ok: true, login: "bob-gh", returnTo: "connections" });
  await rejects(bob.finish(), { status: 400, code: "bad_state" });
  const alice2 = await connect(ALICE, "alice-gh");
  await alice2.finish();
  const mine = await gh.show(ALICE);
  assert.deepEqual([mine.me.state, mine.me.login], ["ok", "alice-gh"]);
  assert.equal((await gh.show(BOB)).me.login, "bob-gh", "each person sees only their own");
  // sealed: no token of GitHub's is in a file, an answer or the audit trail
  const tokens = [...model.state.tokens.keys(), ...model.state.refreshes.keys()];
  assert.ok(tokens.length >= 4);
  const files = readdirSync(join(s.state, "github", "users")).map((name) => readFileSync(join(s.state, "github", "users", name), "utf8"));
  assert.equal(files.length, 2);
  const text = [...files, JSON.stringify(mine), ...everything(s)].join("\n");
  for (const token of tokens) assert.equal(text.includes(token), false, "no token of a person is readable outside the vault");
  assert.ok(files.every((file) => file.includes("assistant-vault:v2:")));
  // a person is not offered a flow without the app, and a person with no right to use agents is refused
  await rejects(gh.startUser({ email: "stranger@example.com", userId: "u-x" }, {}), { status: 403 });
});

test("a person's access token is renewed before it is used when it is about to run out, the refresh token is used once, and a lost refresh token ends the connection", async (t) => {
  const { model, s, gh, connect } = await world({ userTtlSec: 30 });
  t.after(s.cleanup);
  await (await connect(ALICE, "alice-gh")).finish();
  assert.equal(model.state.log.filter((e) => e.grant === "refresh").length, 0);
  const before = [...model.state.refreshes.values()];
  const answer = await gh.access(ALICE, { repo: "acme/widgets" });
  assert.equal(answer.allowed, true);
  assert.equal(model.state.log.filter((e) => e.grant === "refresh").length, 1, "an access token that runs out within a minute is renewed before use");
  assert.equal(before[0].used, true, "the refresh token that was spent is the old one");
  // the refresh token of the connection is revoked at GitHub: the next renewal fails and the person is told to connect again
  for (const entry of model.state.refreshes.values()) entry.used = true;
  const later = await gh.access(ALICE, { repo: "acme/gadgets" });
  assert.deepEqual([later.allowed, later.code], [false, "expired"]);
  assert.equal((await gh.show(ALICE)).me.state, "expired");
  assert.equal((await gh.show(ALICE)).me.login, "alice-gh");
});

test("access: allowed on the repository the person can push to and the app is installed on, refused with words on the others, and one person's connection is never another's", async (t) => {
  const { model, s, gh, connect } = await world();
  t.after(s.cleanup);
  // nobody is connected yet
  assert.deepEqual(await gh.access(ALICE, { repo: "acme/widgets" }), { allowed: false, code: "not_connected", message: "Your GitHub account is not connected. Connect it in Connections, Repositories, then ask again." });
  await (await connect(ALICE, "alice-gh")).finish();
  assert.deepEqual(await gh.access(ALICE, { repo: "acme/widgets" }).then((a) => [a.allowed, a.code]), [true, "ok"]);
  const readOnly = await gh.access(ALICE, { repo: "acme/gadgets" });
  assert.deepEqual([readOnly.allowed, readOnly.code], [false, "no_push"]);
  assert.match(readOnly.message, /cannot push to acme\/gadgets/);
  const notInstalled = await gh.access(ALICE, { repo: "acme/open" });
  assert.deepEqual([notInstalled.allowed, notInstalled.code], [false, "not_installed"]);
  assert.match(notInstalled.message, /not installed on acme\/open.*owner of acme.*https:\/\/github\.com\/apps\/.*\/installations\/new/);
  // Bob is not connected: Alice's access is not his
  assert.equal((await gh.access(BOB, { repo: "acme/widgets" })).code, "not_connected");
  await (await connect(BOB, "bob-gh")).finish();
  assert.deepEqual(await gh.access(BOB, { repo: "acme/widgets" }).then((a) => [a.allowed, a.code]), [false, "no_push"], "Bob's GitHub cannot see widgets");
  assert.deepEqual(await gh.access(BOB, { repo: "acme/gadgets" }).then((a) => [a.allowed, a.code]), [true, "ok"]);
  // an address that is not a repository of this installation's hosts
  await rejects(gh.access(ALICE, { repo: "acme/widgets", host: "evil.example" }), { status: 422 });
  await rejects(gh.access(ALICE, { repo: "../../x" }), { status: 422 });
  // no app at all
  await gh.removeApp(ADMIN);
  assert.equal((await gh.access(ALICE, { repo: "acme/widgets" })).code, "no_app");
  assert.equal((await gh.show(ALICE)).me.state, "not_connected", "removing the app forgets everyone's tokens");
  assert.equal(model.state.apps.length, 1, "the app itself is still on GitHub: it is deleted there");
});

test("a run's token is an installation token narrowed to exactly one repository, never the person's own token, read-only unless the dispatch service asks for the write one, and is refused where the person cannot push", async (t) => {
  const { model, s, gh, connect } = await world();
  t.after(s.cleanup);
  await (await connect(ALICE, "alice-gh")).finish();
  const basic = (token) => `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  // LOR-1162: the token nobody asked more of is the read one: an agent that holds it (`gh`, the credential helper's `token`) can push and merge nothing.
  const viewing = await gh.runToken(ALICE, { repo: "acme/widgets" });
  assert.match(viewing.token, /^ghs_/);
  assert.deepEqual(model.state.tokens.get(viewing.token).permissions, { metadata: "read", contents: "read", pull_requests: "read" });
  assert.equal(model.judgeGit(basic(viewing.token), "acme/widgets", true).status, 403, "a read token cannot push, whatever is asked of it");
  assert.equal(model.judgeGit(basic(viewing.token), "acme/widgets", false).ok, true, "and it fetches");
  assert.equal((await gh.runToken(ALICE, { repo: "acme/widgets", access: "read" })).token === viewing.token, false, "each call makes a token of its own");
  await rejects(gh.runToken(ALICE, { repo: "acme/widgets", access: "admin" }), { status: 422, code: "invalid" });
  const run = await gh.runToken(ALICE, { repo: "acme/widgets", access: "write" });
  assert.match(run.token, /^ghs_/);
  assert.ok(Date.parse(run.expiresAt) > Date.now());
  const entry = model.state.tokens.get(run.token);
  assert.equal(entry.kind, "installation");
  assert.deepEqual(entry.repos, ["acme/widgets"], "exactly the one repository, though the app is installed on two");
  assert.deepEqual(entry.permissions, { metadata: "read", contents: "write", pull_requests: "write" });
  const userTokens = [...model.state.tokens].filter(([, v]) => v.kind === "user").map(([k]) => k);
  assert.equal(userTokens.includes(run.token), false);
  // the model judges git for it: this repository, not the other; a push, a fetch
  assert.equal(model.judgeGit(basic(run.token), "acme/widgets", true).ok, true);
  assert.equal(model.judgeGit(basic(run.token), "acme/gadgets", false).status, 404);
  // read-only on gadgets for Alice: refused at the token, not later at git
  await rejects(gh.runToken(ALICE, { repo: "acme/gadgets" }), { status: 403, code: "no_push" });
  await rejects(gh.runToken(BOB, { repo: "acme/widgets" }), { status: 403, code: "not_connected" });
  // the clone's token is read only
  const clone = await gh.cloneToken(ADMIN, { repo: "acme/gadgets" });
  const read = model.state.tokens.get(clone.token);
  assert.deepEqual([read.repos, read.permissions], [["acme/gadgets"], { metadata: "read", contents: "read" }]);
  assert.equal(model.judgeGit(`Basic ${Buffer.from(`x-access-token:${clone.token}`).toString("base64")}`, "acme/gadgets", true).status, 403, "a clone token cannot push");
  await rejects(gh.cloneToken(ADMIN, { repo: "acme/open" }), { status: 404, code: "not_installed" });
});

test("after the vault's key is rotated the app's key and a person's tokens still open: the GitHub records are read through the key ring (LOR-1148)", async (t) => {
  const { s, gh, connect } = await world();
  t.after(s.cleanup);
  await (await connect(ALICE, "alice-gh")).finish();
  const before = readFileSync(join(s.state, "github", "app.json"), "utf8");
  rotateVaultKey({ env: s.env });
  assert.equal(readFileSync(join(s.state, "github", "app.json"), "utf8"), before, "the rotation rewrote no file");
  const run = await gh.runToken(ALICE, { repo: "acme/widgets" });
  assert.match(run.token, /^ghs_/, "the app's private key, sealed under the old key, signed the call");
  const view = await gh.show(ALICE);
  assert.equal(view.app.state, "ok");
  // A write made now is sealed with the new key and the old records keep opening beside it.
  await (await connect(BOB, "bob-gh")).finish();
  const kids = new Set(readdirSync(join(s.state, "github", "users")).map((name) => /assistant-vault:v2:([0-9a-f]{16}):/.exec(readFileSync(join(s.state, "github", "users", name), "utf8"))?.[1]));
  assert.equal(kids.size, 2, "Alice's tokens are still under the old key and Bob's are under the new one");
});

test("the pull request is opened with the person's own token: two people, two authors, and the agent never holds either token", async (t) => {
  const { model, s, gh, connect } = await world();
  t.after(s.cleanup);
  await (await connect(ALICE, "alice-gh")).finish();
  await (await connect(BOB, "bob-gh")).finish();
  const mine = await gh.pullRequest(ALICE, { repo: "acme/widgets", head: "dispatch/x", title: "Alice's change" });
  assert.deepEqual([mine.number, mine.url, mine.state], [1, "https://github.com/acme/widgets/pull/1", "open"]);
  const theirs = await gh.pullRequest(BOB, { repo: "acme/gadgets", head: "dispatch/y", title: "Bob's change", body: "why", draft: true, base: "develop" });
  assert.equal(theirs.number, 1);
  assert.deepEqual(model.state.pulls.map((p) => [p.repo, p.author, p.via, p.base, p.draft]), [["acme/widgets", "alice-gh", "user", "main", false], ["acme/gadgets", "bob-gh", "user", "develop", true]]);
  // Alice cannot open one on a repository she cannot push to, and nothing was opened by the app
  await rejects(gh.pullRequest(ALICE, { repo: "acme/gadgets", head: "dispatch/z", title: "no" }), { status: 403, code: "no_push" });
  await rejects(gh.pullRequest(ALICE, { repo: "acme/widgets", head: "dispatch/x", title: "" }), { status: 422, code: "invalid" });
  await rejects(gh.pullRequest(ALICE, { repo: "acme/widgets", head: "bad branch", title: "t" }), { status: 422, code: "invalid" });
  assert.equal(model.state.pulls.length, 2);
  assert.equal(model.state.pulls.some((p) => p.via !== "user"), false);
  const answers = JSON.stringify([mine, theirs]);
  for (const token of model.state.tokens.keys()) assert.equal(answers.includes(token), false);
});

test("disconnecting removes the person's tokens and revokes them at GitHub; the repositories' view says what each person can do and what the app is installed on", async (t) => {
  const { model, s, gh, connect } = await world();
  t.after(s.cleanup);
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/widgets", shared: true });
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/gadgets", shared: true });
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/open", shared: true });
  await (await connect(ADMIN, "alice-gh")).finish();
  const list = await s.settings.repos.list(ADMIN);
  assert.equal(list.githubApp, true);
  const byName = Object.fromEntries(list.repos.map((r) => [r.name, [r.installed, r.use.allowed, r.use.code]]));
  assert.deepEqual(byName, { widgets: [true, true, "ok"], gadgets: [true, false, "no_push"], open: [false, false, "not_installed"] });
  assert.equal("hasKey" in list.repos[0] || "access" in list.repos[0] || "canPush" in list.repos[0], false, "no per-repository key any more");
  const other = await s.settings.repos.list(NOBODY).catch((err) => err);
  assert.equal(other.status, 403, "listing the repositories takes settings.read, or the right to add one's own (LOR-940)");
  assert.deepEqual((await s.settings.repos.list(ALICE)).repos.map((r) => r.name), ["widgets", "gadgets", "open"], "a person who may start runs is shown the repositories offered to them");

  const before = [...model.state.tokens].filter(([, v]) => v.kind === "user").map(([k]) => k);
  assert.deepEqual(await gh.disconnectUser(ADMIN), { disconnected: true });
  assert.equal(model.state.revoked.length, before.length);
  assert.equal((await gh.show(ADMIN)).me.state, "not_connected");
  assert.equal(readdirSync(join(s.state, "github", "users")).length, 0);
  await rejects(gh.disconnectUser(ADMIN), { status: 404 });
  const after = await s.settings.repos.list(ADMIN);
  assert.equal(after.repos.find((r) => r.name === "widgets").use.code, "not_connected");
});

test("coming back from GitHub's install page asks GitHub afresh: a cached 'not installed' and a cached access are forgotten by the recheck, and kept for ordinary polling", async (t) => {
  const { model, s, gh, connect } = await world();
  t.after(s.cleanup);
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/open", shared: true });
  await (await connect(ADMIN, "alice-gh")).finish();
  const row = async () => (await s.settings.repos.list(ADMIN)).repos.find((r) => r.name === "open");
  assert.deepEqual([(await row()).installed, (await row()).use.code], [false, "not_installed"]);
  // The person installs the app on the repository at GitHub; polling still reads the cache.
  model.state.installations[0].repos.push("acme/open");
  assert.deepEqual([(await row()).installed, (await row()).use.code], [false, "not_installed"], "ordinary reads keep the cache");
  assert.deepEqual(await gh.recheck(ADMIN), { rechecked: true });
  assert.deepEqual([(await row()).installed, (await row()).use.code], [true, "ok"], "the next read asks GitHub again");
  await rejects(gh.recheck({ email: "nobody@example.com", userId: "u-nobody" }), { status: 403 });
});

test("a public repository the app does not cover is read only, not refused; a private one keeps its refusal; a covered one is unchanged; the run gets no token", async (t) => {
  const { model, s, gh, connect } = await world();
  t.after(s.cleanup);
  model.state.publicRepos.add("acme/open");
  await (await connect(ALICE, "alice-gh")).finish();
  const open = await gh.access(ALICE, { repo: "acme/open" });
  assert.deepEqual([open.allowed, open.code], [false, "read_only"]);
  assert.match(open.message, /public.*cannot push or open a pull request until the GitHub app is installed.*owner of acme/);
  // it holds for a person who has not connected, and when there is no app at all
  assert.equal((await gh.access(BOB, { repo: "acme/open" })).code, "read_only");
  // private and not installed: refused; covered: allowed
  const gadgets = await gh.access(ALICE, { repo: "acme/gadgets" });
  assert.equal(gadgets.code, "no_push");
  assert.equal((await gh.access(ALICE, { repo: "acme/widgets" })).allowed, true);
  const secret = await gh.access(ALICE, { repo: "acme/secret" });
  assert.equal(secret.code, "not_installed", "a repository GitHub does not serve to anyone keeps the refusal");
  // no token is ever made for it, and no pull request
  await rejects(gh.runToken(ALICE, { repo: "acme/open" }), { status: 403, code: "read_only" });
  await rejects(gh.pullRequest(ALICE, { repo: "acme/open", head: "dispatch/x", title: "t" }), { status: 403, code: "read_only" });
  assert.equal(model.state.log.some((e) => /access_tokens/.test(e.path) && /open/.test(e.narrowedTo ?? "")), false);
  await gh.removeApp(ADMIN);
  assert.equal((await gh.access(BOB, { repo: "acme/open" })).code, "read_only", "with no app at all");
  assert.equal((await gh.access(BOB, { repo: "acme/secret" })).code, "no_app");
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/open", shared: true });
  const row = (await s.settings.repos.list(ADMIN)).repos.find((r) => r.name === "open");
  assert.equal(row.use.code, "read_only");
});

/** The tenant with a skills repository (`acme/widgets`), as the skills service's feature asks for it. */
const withSkills = (text) => `${text.replace("features:\n", "features:\n  skills: true\n").replace("credentials:\n", "credentials:\n  SKILLS_API_KEY: skills.token\n")}\nskills:\n  repo: acme/widgets\n`;

test("the skills repository's token is write on exactly that repository, asked for by the owner's service with no person, audited, and refused in its own words when it cannot be made", async (t) => {
  const { model, s, gh } = await world({ tenantText: withSkills });
  t.after(s.cleanup);
  const made = await gh.skillsToken();
  const entry = model.state.tokens.get(made.token);
  assert.deepEqual([entry.kind, entry.repos, entry.permissions], ["installation", ["acme/widgets"], { metadata: "read", contents: "write" }], "one repository, contents write, no pull requests");
  assert.equal(model.judgeGit(`Basic ${Buffer.from(`x-access-token:${made.token}`).toString("base64")}`, "acme/widgets", true).ok, true);
  assert.equal(model.judgeGit(`Basic ${Buffer.from(`x-access-token:${made.token}`).toString("base64")}`, "acme/gadgets", false).status, 404);
  assert.match(readFileSync(join(s.state, "audit.jsonl"), "utf8"), /github\.skills_token/);
  assert.deepEqual(JSON.parse(readFileSync(join(s.state, "audit.jsonl"), "utf8").trim().split("\n").at(-1)).actor, { email: null, uid: null, role: "skills-service" }, "acting for the installation, not a person");
  assert.equal(everything(s).some((text) => text.includes(made.token)), false, "no token is in the audit, the repository or the state");
});

test("no skills repository, no app, and an app that is not on the repository each refuse with their own words and code", async (t) => {
  const none = await world({});
  t.after(none.s.cleanup);
  await rejects(none.gh.skillsToken(), { status: 404, code: "no_skills_repo" });
  const noApp = await world({ tenantText: withSkills, withApp: false });
  t.after(noApp.s.cleanup);
  await rejects(noApp.gh.skillsToken(), { status: 404, code: "no_app", message: /administrator has not created/ });
  const audited = () => readFileSync(join(noApp.s.state, "audit.jsonl"), "utf8").split("\n").filter((line) => line.includes("github.skills_token")).length;
  assert.equal(audited(), 1);
  await rejects(noApp.gh.skillsToken(), { status: 404, code: "no_app" });
  assert.equal(audited(), 1, "the same refusal again within five minutes is not audited again");
  const elsewhere = await world({ tenantText: (text) => withSkills(text).replace("branchPrefix: dispatch\n", "branchPrefix: dispatch\n  repoHost: ghe.example.org\n"), host: "ghe.example.org" });
  t.after(elsewhere.s.cleanup);
  await rejects(elsewhere.gh.skillsToken(), { status: 404, code: "not_installed", message: /on ghe\.example\.org, not on github\.com.*administrator should install the app on acme\/widgets/ });
  const uninstalled = await world({ tenantText: (text) => withSkills(text).replace("repo: acme/widgets", "repo: acme/open") });
  t.after(uninstalled.s.cleanup);
  await rejects(uninstalled.gh.skillsToken(), { status: 404, code: "not_installed", message: /not installed on acme\/open.*administrator should install the app on that repository/ });
});

// LOR-941: the picker's list.
test("reachable lists only repositories the person can push to, across installations, marked against the list", async (t) => {
  const { model, s, gh, connect } = await world();
  t.after(s.cleanup);
  // The app is also installed on the person's own account and on a large organisation; a repository the app is not installed on is never listed.
  model.addPerson("alice-gh", { "acme/widgets": "write", "acme/gadgets": "read", "acme/open": "write", "acme/tools": "write", "alice-gh/notes": "write", ...Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`bigorg/r${String(i).padStart(3, "0")}`, "write"])) });
  model.install({ account: "acme", type: "Organization", selection: "selected", repos: ["acme/widgets", "acme/gadgets", "acme/tools"] });
  model.install({ account: "alice-gh", type: "User", selection: "all" });
  model.install({ account: "bigorg", type: "Organization", selection: "all" });
  await (await connect(ALICE, "alice-gh")).finish();
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/widgets", shared: true });
  await s.settings.repos.add(ALICE, { url: "https://github.com/alice-gh/notes" });
  await s.settings.repos.add(BOB, { url: "https://github.com/acme/tools" });

  const answer = await gh.reachable(ALICE);
  assert.match(answer.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
  const byName = new Map(answer.repositories.map((r) => [r.fullName, r]));
  assert.equal(byName.has("acme/gadgets"), false, "read only: it is not offered");
  assert.equal(byName.has("acme/open"), false, "the app is not installed on it");
  assert.equal(answer.repositories.length, 3 + 120, "widgets, tools and notes, and every one of the large organisation's, past one page");
  assert.deepEqual(answer.repositories.slice(0, 3).map((r) => r.fullName), ["acme/tools", "acme/widgets", "alice-gh/notes"], "sorted by full name");
  assert.deepEqual(byName.get("acme/widgets"), { name: "widgets", fullName: "acme/widgets", url: "https://github.com/acme/widgets", private: true, mark: "shared" });
  assert.equal(byName.get("alice-gh/notes").mark, "added");
  assert.equal(byName.get("acme/tools").mark, "available", "someone else's personal repository can be joined: it is offered as available");
  assert.equal(byName.get("bigorg/r119").mark, "available");
  assert.equal(JSON.stringify(answer).includes("ghu_"), false, "no token in an answer");
  // A shared entry for roles the person does not hold, or one that has the folder name of another repository, stays available (adding says why not).
  assert.equal(answer.repositories.every((r) => ["added", "shared", "available"].includes(r.mark)), true);
});

test("a second call within a minute does not ask GitHub, fresh does, and the marks follow the list each time", async (t) => {
  let at = Date.now();
  const { model, s, gh, connect } = await world({ now: () => at });
  t.after(s.cleanup);
  model.install({ account: "alice-gh", type: "User", selection: "all" });
  model.addPerson("alice-gh", { "acme/widgets": "write", "alice-gh/notes": "write" });
  await (await connect(ALICE, "alice-gh")).finish();
  const asks = () => model.state.log.filter((entry) => entry.path.startsWith("/user/installations")).length;
  const first = await gh.reachable(ALICE);
  const used = asks();
  assert.ok(used >= 3, "the installations, then each one's repositories");
  await s.settings.repos.add(ALICE, { url: "https://github.com/alice-gh/notes" });
  const second = await gh.reachable(ALICE);
  assert.equal(asks(), used, "within a minute GitHub is not asked again");
  assert.equal(second.checkedAt, first.checkedAt);
  assert.equal(second.repositories.find((r) => r.name === "notes").mark, "added", "but the marks are read from the list as it is now");
  at += 30_000;
  await gh.reachable(ALICE);
  assert.equal(asks(), used);
  await gh.reachable(ALICE, { fresh: true });
  assert.equal(asks(), used + (used), "fresh asks GitHub again");
  at += 61_000;
  const before = asks();
  await gh.reachable(ALICE);
  assert.ok(asks() > before, "after a minute it asks again");
  // Disconnecting forgets it.
  await gh.disconnectUser(ALICE);
  await rejects(gh.reachable(ALICE), { status: 409, code: "not_connected" });
});

test("without a GitHub connection it answers not_connected, without the app no_app, and without the right to add nothing", async (t) => {
  const { s, gh } = await world();
  t.after(s.cleanup);
  await rejects(gh.reachable(ALICE), { status: 409, code: "not_connected" });
  await rejects(gh.reachable(NOBODY), { status: 403 });
  await rejects(gh.reachable(EDITOR), { status: 403 });
  const bare = await world({ withApp: false });
  t.after(bare.s.cleanup);
  await rejects(bare.gh.reachable(ALICE), { status: 409, code: "no_app" });
});

test("a person whose connection ran out is told so", async (t) => {
  const { model, s, gh, connect } = await world({ userTtlSec: 30 });
  t.after(s.cleanup);
  await (await connect(ALICE, "alice-gh")).finish();
  model.state.refreshes.clear();
  for (const [token, entry] of model.state.tokens) if (entry.kind === "user") entry.expires = Date.now() - 1000;
  await rejects(gh.reachable(ALICE), { status: 409, code: "expired" });
});
