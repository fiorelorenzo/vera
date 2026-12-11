// LOR-813: what dispatch does with GitHub for a run, against a fake of the Settings service (`github-settings.fixture.mjs`; no GitHub): the reservation's refusal in the service's own words,
// a run's token narrowed to its one repository, the route's key and expiry rules, `open_pull_request` as the run's person and nobody else, and `list_repos`'s per-person marks.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createGithubSettings } from "@assistant/core/github-settings.mjs";
import { createRunGithub } from "./run-github.mjs";
import { runKeyFor, runKeyMatches } from "./run-key.mjs";
import { APP_SECRET, SETTINGS_KEY, USER_TOKEN, startFakeSettings } from "./github-settings.fixture.mjs";

const IDENTITY_KEY = "i".repeat(64);
const BEARER = "the-dispatch-bearer";
const ALICE = { userId: "u-alice", email: "alice@example.com" };
const BOB = { userId: "u-bob", email: "bob@example.com" };
const OWNER = { userId: "u-owner", email: "owner@example.com" };
const COVER = { host: "github.com", repo: "acme/widgets" };
const MINUTE = 60_000;

let fake;
let clock = Date.parse("2026-11-03T10:00:00Z");
before(async () => {
  fake = await startFakeSettings({ identityKey: IDENTITY_KEY, now: () => clock });
});
after(() => fake.close());

const tenant = () => ({ id: "homebase", settings: { url: fake.url }, access: { owner: OWNER.email, ownerUserId: OWNER.userId }, inbox: { senders: [] }, credentials: {} });

/** The GitHub side of runs over `records` (a Map of the run files), with the fake Settings service and a clock a test moves. */
function make(records = new Map(), options = {}) {
  const settings = createGithubSettings({ tenant: tenant(), key: () => SETTINGS_KEY, identityKey: () => IDENTITY_KEY });
  return createRunGithub({
    settings,
    tenant,
    bearer: () => BEARER,
    readRun: (identifier) => records.get(identifier) ?? null,
    noteRun: (identifier, patch) => records.set(identifier, { ...records.get(identifier), ...patch }),
    now: () => clock,
    ...options,
  });
}

const run = (identifier, person, extra = {}) => ({
  identifier, runId: `run_${identifier}`, state: "running", branch: `dispatch/${identifier.toLowerCase()}`, github: COVER, ...(person ? { userId: person.userId, userEmail: person.email } : {}), ...extra,
});

test.beforeEach(() => fake.reset());

test("the reservation is refused with the Settings service's own words, unchanged, for the person who asked; nothing else is asked", async () => {
  const words = "Connect your own GitHub from Settings, Repositories, before an agent can work on acme/widgets for you.";
  fake.rules.access = () => ({ allowed: false, code: "not_connected", message: words });
  const github = make();
  await assert.rejects(() => github.reserve({ ...BOB, isOwner: false }, COVER), (error) => error.message === words);
  assert.equal(fake.requests.length, 1);
  assert.deepEqual(fake.requests[0], { path: "/v1/github/access", body: { repo: "acme/widgets", host: "github.com" }, uid: BOB.userId, email: BOB.email });
  // The same call for an allowed person returns, and with no caller (the command line) it is the owner who is asked about.
  fake.rules.access = (request) => (request.uid === OWNER.userId ? { allowed: true, code: "ok", message: "" } : { allowed: false, code: "no_push", message: "you cannot push there" });
  await github.reserve(null, COVER);
  assert.equal(fake.requests.at(-1).uid, OWNER.userId);
  assert.equal(fake.requests.at(-1).email, OWNER.email);
});

test("when the Settings service cannot be asked, the reservation is refused and says so: a run is never started on a guess", async () => {
  const settings = createGithubSettings({ tenant: { ...tenant(), settings: { url: "http://127.0.0.1:9" } }, key: () => SETTINGS_KEY, identityKey: () => IDENTITY_KEY, timeoutMs: 500 });
  const github = createRunGithub({ settings, tenant, bearer: () => BEARER, readRun: () => null, noteRun() {} });
  await assert.rejects(() => github.reserve(ALICE, COVER), /could not be reached/);
});

test("a run's start asks for the write token (to prove the run can push), and what the run is given is its channel, key, host and repository: no token, never anything of the person's own", async () => {
  const records = new Map([["task-a", run("task-a", ALICE)]]);
  const github = make(records);
  const start = await github.runStart(records.get("task-a"), { channel: "http://127.0.0.1:8319/worker/task-a" });
  assert.deepEqual(fake.requests.map((r) => ({ path: r.path, body: r.body, uid: r.uid })), [{ path: "/v1/github/run-token", body: { repo: "acme/widgets", host: "github.com", access: "write" }, uid: ALICE.userId }], "one repository, for the run's person");
  assert.deepEqual(Object.keys(start).sort(), ["channel", "egressKey", "host", "key", "repo"]);
  assert.notEqual(start.egressKey, start.key, "the run's egress proxy asks with a key of its own (LOR-1170)");
  assert.equal(start.repo, "acme/widgets");
  assert.equal(JSON.stringify(start).includes("ghs_"), false, "the agent is given no token, of either access");
  assert.equal(start.key, runKeyFor(BEARER, { identifier: "task-a", runId: "run_task-a" }));
  assert.equal(start.key.includes(BEARER), false, "the key is derived from the bearer, not the bearer");
  for (const secret of [USER_TOKEN, APP_SECRET, BEARER, SETTINGS_KEY]) assert.equal(JSON.stringify(start).includes(secret), false);
});

test("a start whose token cannot be made fails with the service's sentence, so no worktree is cut for a run that cannot push", async () => {
  fake.rules.token = () => ({ status: 403, body: { ok: false, code: "not_installed", message: "Install the app on acme/widgets." } });
  const records = new Map([["task-a", run("task-a", ALICE)]]);
  await assert.rejects(() => make(records).runStart(records.get("task-a"), { channel: "c" }), (error) => error.message === "Install the app on acme/widgets.");
});

test("the github-token route: a wrong key, another run's key and an unknown run are all refused alike; a finished run is told so; a good key gets the READ-ONLY narrowed token", async () => {
  const records = new Map([["task-a", run("task-a", ALICE)], ["task-b", run("task-b", BOB)], ["task-old", run("task-old", ALICE, { state: "done" })], ["task-none", run("task-none", ALICE, { github: undefined })]]);
  const github = make(records);
  const keyOf = (identifier) => runKeyFor(BEARER, records.get(identifier));
  assert.equal((await github.runToken("task-a", "wrong")).status, 401);
  assert.equal((await github.runToken("task-a", "")).status, 401);
  assert.equal((await github.runToken("task-a", BEARER)).status, 401, "the bearer itself opens nothing here");
  assert.equal((await github.runToken("task-a", keyOf("task-b"))).status, 401, "another run's key");
  assert.equal((await github.runToken("task-nobody", keyOf("task-a"))).status, 401, "a run that does not exist");
  assert.equal(fake.requests.length, 0, "nothing was asked of Settings for any of them");
  assert.equal((await github.runToken("task-old", keyOf("task-old"))).status, 410, "a finished run is given no more tokens");
  assert.equal((await github.runToken("task-none", keyOf("task-none"))).status, 404, "a run with no covered repository has none to give");
  const good = await github.runToken("task-a", keyOf("task-a"));
  assert.deepEqual(good, { status: 200, token: "ghs_read_1_acme_widgets" }, "the token an agent can reach cannot push (LOR-1162): the write one stays in the dispatch service");
  assert.equal(fake.requests[0].uid, ALICE.userId);
  assert.deepEqual(fake.requests[0].body, { repo: "acme/widgets", host: "github.com", access: "read" });
  assert.equal(JSON.stringify(good).includes(USER_TOKEN), false);
  // Once the run has ended its key is useless.
  records.set("task-a", { ...records.get("task-a"), state: "failed" });
  assert.equal((await github.runToken("task-a", keyOf("task-a"))).status, 410);
});

test("a run key is the same for the same run, differs per run and per re-dispatch, and is compared whole", () => {
  const a = { identifier: "LOR-1", runId: "run_1" };
  assert.equal(runKeyFor(BEARER, a), runKeyFor(BEARER, { ...a }));
  assert.notEqual(runKeyFor(BEARER, a), runKeyFor(BEARER, { identifier: "LOR-1", runId: "run_2" }), "the same issue dispatched again has a new run id and a new key");
  assert.notEqual(runKeyFor(BEARER, a), runKeyFor("another-bearer", a));
  assert.equal(runKeyMatches(BEARER, a, runKeyFor(BEARER, a)), true);
  assert.equal(runKeyMatches(BEARER, a, runKeyFor(BEARER, a).slice(0, 63)), false);
  assert.equal(runKeyMatches(BEARER, a, undefined), false);
  assert.equal(runKeyMatches(BEARER, { identifier: "LOR-1" }, "x"), false);
});

test("the run's token is held until ten minutes before it expires and asked for again after: a run longer than an hour keeps pushing", async () => {
  const records = new Map([["task-a", run("task-a", ALICE)]]);
  const github = make(records);
  const key = runKeyFor(BEARER, records.get("task-a"));
  const first = (await github.runToken("task-a", key)).token;
  const write = await github.tokenFor(records.get("task-a"), "write");
  assert.equal(write.token, "ghs_narrow_2_acme_widgets", "the bridge's write token is made and held apart from the read one");
  clock += 49 * MINUTE;
  assert.equal((await github.runToken("task-a", key)).token, first, "49 minutes in: still the same token, no new request");
  assert.equal(fake.only("/v1/github/run-token").length, 2, "one read, one write");
  clock += 2 * MINUTE;
  const second = (await github.runToken("task-a", key)).token;
  assert.notEqual(second, first, "51 minutes in: inside the last ten, a new one");
  assert.equal(fake.only("/v1/github/run-token").length, 3);
  clock += 70 * MINUTE;
  assert.equal((await github.runToken("task-a", key)).token, "ghs_read_4_acme_widgets", "and again, long after the first has expired");
});

test("a refusal of the token request is told with the service's words and is not held: the next ask goes to Settings again", async () => {
  const records = new Map([["task-a", run("task-a", ALICE)]]);
  const github = make(records);
  const key = runKeyFor(BEARER, records.get("task-a"));
  fake.rules.token = () => ({ status: 403, body: { ok: false, code: "not_connected", message: "Your GitHub is not connected." } });
  assert.deepEqual(await github.runToken("task-a", key), { status: 403, error: "Your GitHub is not connected." });
  fake.rules.token = () => null;
  assert.equal((await github.runToken("task-a", key)).status, 200);
});

test("open_pull_request is the run's person's and the run's repository and branch, whatever the agent passes", async () => {
  const records = new Map([["task-a", run("task-a", ALICE)], ["task-b", run("task-b", BOB, { branch: "dispatch/bob-work" })]]);
  const github = make(records);
  const hostile = { title: "  Fix the widget  ", body: "What changed.", draft: true, base: "release", head: "main", repo: "evil/other", host: "evil.example.com", userId: BOB.userId, email: BOB.email, token: "ghp_mine" };
  const a = await github.openPullRequest("task-a", hostile);
  assert.equal(a.isError, false);
  assert.deepEqual(JSON.parse(a.text), { number: 7, url: "https://github.com/acme/widgets/pull/7" });
  const b = await github.openPullRequest("task-b", { title: "Bob's change" });
  assert.equal(b.isError, false);
  const [one, two] = fake.only("/v1/github/pull-request");
  assert.deepEqual({ uid: one.uid, email: one.email, body: one.body }, { uid: ALICE.userId, email: ALICE.email, body: { repo: "acme/widgets", host: "github.com", head: "dispatch/task-a", base: "release", title: "Fix the widget", body: "What changed.", draft: true } });
  assert.deepEqual({ uid: two.uid, email: two.email, body: two.body }, { uid: BOB.userId, email: BOB.email, body: { repo: "acme/widgets", host: "github.com", head: "dispatch/bob-work", title: "Bob's change" } }, "Bob's run is Bob's, with its own branch, and no base unless asked");
  assert.equal(records.get("task-a").pullRequest.url, "https://github.com/acme/widgets/pull/7", "the address is on the run's record");
  assert.equal(records.get("task-b").pullRequest.number, 7);
  assert.equal(JSON.stringify([a, b]).includes(USER_TOKEN), false, "the agent never sees a token");
});

test("a run with no stamp opens its pull request as the owner; a refusal reaches the agent as the service's sentence", async () => {
  const records = new Map([["task-o", run("task-o", null)]]);
  const github = make(records);
  await github.openPullRequest("task-o", { title: "T" });
  assert.equal(fake.requests[0].uid, OWNER.userId);
  assert.equal(fake.requests[0].email, OWNER.email);
  fake.rules.pullRequest = () => ({ status: 422, body: { ok: false, code: "pr_exists", message: "A pull request for this branch already exists." } });
  assert.deepEqual(await github.openPullRequest("task-o", { title: "T" }), { isError: true, text: "A pull request for this branch already exists." });
});

test("open_pull_request needs a title, and exists only on a live run with a covered repository", async () => {
  const records = new Map([["task-a", run("task-a", ALICE)], ["task-end", run("task-end", ALICE, { state: "done" })], ["task-no", run("task-no", ALICE, { github: undefined })]]);
  const github = make(records);
  assert.match((await github.openPullRequest("task-a", {})).text, /needs a title/);
  assert.match((await github.openPullRequest("task-a", { title: "t", base: "a b" })).text, /branch name/);
  assert.match((await github.openPullRequest("task-end", { title: "t" })).text, /no repository/);
  assert.match((await github.openPullRequest("task-no", { title: "t" })).text, /no repository/);
  assert.equal(fake.requests.length, 0);
  assert.deepEqual(["task-a", "task-end", "task-no", "task-missing"].map((id) => github.hasRepository(id)), [true, false, false, false]);
});

test("list_repos marks which repositories this person could use now, asks once per repository for a short while, and says 'unknown' when Settings cannot be asked, never a refusal", async () => {
  fake.rules.access = (request) => (request.body.repo === "acme/private" ? { allowed: false, code: "not_installed", message: "Install the app on acme/private." } : { allowed: true, code: "ok", message: "" });
  const github = make();
  const covers = [{ host: "github.com", repo: "acme/widgets" }, null, { host: "github.com", repo: "acme/private" }];
  assert.deepEqual(await github.usesOf(ALICE, covers), [{ state: "ready" }, null, { state: "blocked", code: "not_installed", message: "Install the app on acme/private." }]);
  assert.equal(fake.requests.length, 2, "one question per listed repository");
  await github.usesOf(ALICE, covers);
  assert.equal(fake.requests.length, 2, "held for a short while");
  await github.usesOf(BOB, covers);
  assert.equal(fake.requests.length, 4, "per person: Bob's answers are his own");
  clock += 21_000;
  await github.usesOf(ALICE, covers);
  assert.equal(fake.requests.length, 6, "and asked again after it");

  const down = createRunGithub({ settings: createGithubSettings({ tenant: { ...tenant(), settings: { url: "http://127.0.0.1:9" } }, key: () => SETTINGS_KEY, identityKey: () => IDENTITY_KEY, timeoutMs: 500 }), tenant, bearer: () => BEARER, readRun: () => null, noteRun() {} });
  assert.deepEqual(await down.usesOf(ALICE, [COVER]), [{ state: "unknown" }]);
});

test("at most a few repositories are asked about at a time", async () => {
  let open = 0;
  let most = 0;
  const settings = { access: async () => { open += 1; most = Math.max(most, open); await new Promise((r) => setTimeout(r, 10)); open -= 1; return { known: true, allowed: true, code: "ok", message: "" }; } };
  const github = createRunGithub({ settings, tenant, bearer: () => BEARER, readRun: () => null, noteRun() {}, concurrency: 3 });
  const covers = Array.from({ length: 12 }, (_, i) => ({ host: "github.com", repo: `acme/r${i}` }));
  const uses = await github.usesOf(ALICE, covers);
  assert.equal(uses.length, 12);
  assert.ok(most <= 3 && most >= 2, `concurrency was ${most}`);
});

test("a public repository the app does not cover is allowed read only: no token, no key, and the tool and list_repos say what is missing; a private one is still refused; a covered one is unchanged", async () => {
  const words = "acme/open is public, so agents can read it, but they cannot push until the GitHub app is installed on it.";
  const github = make();
  fake.rules.access = () => ({ allowed: false, code: "read_only", message: words });
  assert.deepEqual(await github.reserve(ALICE, COVER), { readOnly: { host: "github.com", repo: "acme/widgets", message: words } });
  assert.deepEqual(await github.usesOf(ALICE, [COVER]), [{ state: "readonly", message: words }]);
  // such a run holds no `github` on its record: it is given no token (its channel key, which every run has for its leases, opens no github-token route for it), the tool answers with the sentence, and nothing asked Settings for a token
  const records = new Map([["TASK-RO", { identifier: "TASK-RO", runId: "run_ro", state: "running", branch: "dispatch/task-ro", userId: ALICE.userId, githubReadOnly: { host: "github.com", repo: "acme/widgets", message: words } }]]);
  const readOnly = make(records);
  assert.equal(readOnly.hasRepository("TASK-RO"), false);
  assert.equal(readOnly.readOnlyOf("TASK-RO"), words);
  assert.deepEqual(await readOnly.openPullRequest("TASK-RO", { title: "t" }), { isError: true, text: words });
  assert.equal((await readOnly.runToken("TASK-RO", runKeyFor(BEARER, records.get("TASK-RO")))).status, 404);
  assert.equal(fake.requests.some((r) => /run-token|pull-request/.test(r.path)), false);
  // a private repository the app is not on keeps the refusal, and a covered one is allowed with no read-only mark
  fake.rules.access = () => ({ allowed: false, code: "not_installed", message: "Install the app on acme/widgets." });
  await assert.rejects(() => github.reserve(ALICE, COVER), /Install the app/);
  fake.rules.access = () => ({ allowed: true, code: "ok", message: "" });
  assert.deepEqual(await github.reserve(ALICE, COVER), { readOnly: null });
});
