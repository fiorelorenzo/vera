// Each service's erasure with two people: everything of the one asked goes or is passed on, the other keeps everything. And the door they all open
// (`route.mjs`), which refuses whoever is not the head asking for an account that is not the owner's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signIdentity, IDENTITY_HEADER } from "../secrets/identity.mjs";
import { createArtifactStore } from "../services/artifacts/store.mjs";
import { eraseCodePerson } from "../services/code/erase.mjs";
import { createStore as createCodeStore } from "../services/code/store.mjs";
import { eraseEscalationPerson } from "../services/escalation/erase.mjs";
import { createGateBroker } from "../services/escalation/gate-store.mjs";
import { createMemoryEraser } from "../services/memory-gate/erase.mjs";
import { readState, writeState } from "../services/memory-gate/cleanup.mjs";
import { createPages } from "../services/pages/pages.mjs";
import { createPageStore } from "../services/pages/store.mjs";
import { eraseProjectsPerson } from "../services/projects/erase.mjs";
import { createProposals } from "../services/projects/proposals.mjs";
import { createStore as createProjectStore } from "../services/projects/store.mjs";
import { openLedger } from "../services/secrets-broker/ledger.mjs";
import { createBrowsers } from "../services/settings/browsers.mjs";
import { eraseConfigOps } from "../services/settings/erase-config.mjs";
import { createSettingsEraser } from "../services/settings/erase.mjs";
import { createStore as createSkillStore } from "../services/skills/store.mjs";
import { personActor } from "../services/skills/store.mjs";
import { openAudit } from "../services/settings/audit.mjs";
import { createEngine } from "../services/watch/engine.mjs";
import { createWatchStore } from "../services/watch/store.mjs";
import { createWorkspace } from "../services/workspace/workspace.mjs";
import { bankFor } from "../tenant/memory-bank.mjs";
import { forgetInHistory, opaqueIdOf, replacerOf } from "./forget.mjs";
import { createErasureRoute } from "./route.mjs";

const KEY = "k".repeat(64);
const ADA = "a".repeat(24);
const GRACE = "b".repeat(24);
const OWNER = "f".repeat(24);
const ada = { userId: ADA, email: "ada@example.com", opaque: opaqueIdOf(ADA, KEY) };
const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "erase-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("the replacement takes their address and id whole, never one that contains them", () => {
  const replace = replacerOf(ada);
  const text = `ADA@example.com nada@example.com ada@example.com.au ${ADA} x${ADA}`;
  assert.equal(replace(text), `${ada.opaque}@erased.invalid nada@example.com ada@example.com.au ${ada.opaque} x${ADA}`);
  assert.equal(replacerOf({ opaque: "x" })("nothing to take"), "nothing to take");
});

test("a history is rewritten so no commit, message or file of any age holds their address, and the other person's stays", async (t) => {
  const dir = temp(t);
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: "x@example.com", GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "x@example.com" } });
  git("init", "-q", "-b", "main");
  const commit = (text, author) => {
    writeFileSync(join(dir, "people.txt"), text);
    git("add", "-A");
    git("commit", "-q", "-m", `add ${author}`, `--author=Someone <${author}>`);
  };
  commit("ada@example.com\n", "ada@example.com");
  commit("ada@example.com\nnada@example.com\n", "nada@example.com");
  commit("nada@example.com\n", "nada@example.com");

  const done = await forgetInHistory({ dir, replace: replacerOf(ada) });
  assert.ok(done.rewritten > 0);
  const everything = git("log", "--all", "-p", "--format=%an %ae %B");
  assert.doesNotMatch(everything, /(?<![a-z])ada@example\.com/);
  assert.match(everything, /nada@example\.com/);
  assert.equal(readFileSync(join(dir, "people.txt"), "utf8"), "nada@example.com\n");
});

test("the erasure door opens only to the head's erasure identity, for an account that is not the owner's", async (t) => {
  const erased = [];
  const tenant = { access: { owner: "owner@example.com", ownerUserId: OWNER } };
  const route = createErasureRoute({ tenant: () => tenant, key: () => KEY, erase: async (person) => (erased.push(person), { memory: { state: "nothing" } }) });
  const server = createServer(async (req, res) => {
    if (!(await route(req, res))) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const ask = async (claims, key = KEY) =>
    (await fetch(`http://127.0.0.1:${server.address().port}/erase`, { method: "POST", headers: claims ? { [IDENTITY_HEADER]: signIdentity(claims, key) } : { authorization: `Bearer ${KEY}` } })).status;

  assert.equal(await ask(null), 401);
  assert.equal(await ask({ uid: ADA, email: ada.email }), 401, "an identity for no service");
  assert.equal(await ask({ uid: ADA, email: ada.email, aud: "memory-gate" }), 401, "an identity for another service");
  assert.equal(await ask({ uid: ADA, email: ada.email, aud: "erasure" }, "z".repeat(64)), 401);
  assert.equal(await ask({ uid: "uA", email: ada.email, aud: "erasure" }), 400);
  assert.equal(await ask({ uid: OWNER, email: ada.email, aud: "erasure" }), 403);
  assert.equal(await ask({ uid: ADA, email: "Owner@example.com", aud: "erasure" }), 403);
  assert.deepEqual(erased, []);
  assert.equal(await ask({ uid: ADA, email: ada.email, aud: "erasure" }), 200);
  assert.deepEqual(erased, [ada]);
});

test("artifacts: theirs alone goes, a shared one stays with no name, the other person's is untouched", async (t) => {
  const dir = temp(t);
  const store = createArtifactStore({ dir, access: { owns: () => true } });
  const put = (slug, manifest) => {
    mkdirSync(join(dir, slug), { recursive: true });
    writeFileSync(join(dir, slug, "index.html"), "<p>x</p>");
    writeFileSync(join(dir, slug, "artifact.json"), JSON.stringify({ slug, title: slug, createdAt: "2026-12-01T00:00:00Z", expiresAt: null, ...manifest }));
  };
  put("mine", { userId: ADA });
  put("shared", { userId: ADA, share: { users: [GRACE] }, publicToken: "t".repeat(20), seenBy: { [ADA]: "x", [GRACE]: "y" } });
  put("theirs", { userId: GRACE, share: { users: [ADA] } });
  put("other", { userId: GRACE });
  const before = readFileSync(join(dir, "other", "artifact.json"), "utf8");

  assert.deepEqual(await store.erase(ADA), { removed: 1, passedOn: 1, unnamed: 1 });
  assert.equal(existsSync(join(dir, "mine")), false);
  const shared = readFileSync(join(dir, "shared", "artifact.json"), "utf8");
  assert.doesNotMatch(shared, new RegExp(`${ADA}|publicToken`));
  assert.match(shared, new RegExp(GRACE));
  assert.doesNotMatch(readFileSync(join(dir, "theirs", "artifact.json"), "utf8"), new RegExp(ADA));
  assert.equal(readFileSync(join(dir, "other", "artifact.json"), "utf8"), before);
  assert.deepEqual(await store.erase(ADA), { removed: 0, passedOn: 0, unnamed: 0 });
  assert.throws(() => store.erase(""), /account id/);
});

test("delegated work: their cards, filings and preferences go, the other person's and the owner's unstamped card stay", (t) => {
  const store = createCodeStore(join(temp(t), "board.json"));
  store.update((state) => {
    state.cards = {
      a: { id: "a", installation: "i", person: ada.email },
      b: { id: "b", installation: "i", person: "nada@example.com" },
      c: { id: "c", installation: "i" },
    };
    state.filed = [{ person: ada.email }, { person: "nada@example.com" }];
    state.prefs = { [ada.email]: {}, "nada@example.com": {} };
  });
  assert.equal(eraseCodePerson({ store }, ada)["delegated-work"].state, "done");
  assert.deepEqual(Object.keys(store.state.cards), ["b", "c"]);
  assert.deepEqual(store.state.filed, [{ person: "nada@example.com" }]);
  assert.deepEqual(Object.keys(store.state.prefs), ["nada@example.com"]);
  assert.equal(eraseCodePerson({ store }, ada)["delegated-work"].state, "nothing");
});

test("questions: their waiting questions and handoffs go, the other person's and the owner's stay", async (t) => {
  const dir = temp(t);
  const gates = createGateBroker({ dir: () => join(dir, "gates") });
  await gates.create({ question: "theirs?", userId: ADA });
  await gates.create({ question: "another's?", userId: GRACE });
  await gates.create({ question: "the owner's?" });
  const handoffs = [{ profile: "browser-a", userId: ADA }, { profile: "browser-g", userId: GRACE }];
  for (const record of handoffs) writeFileSync(join(dir, record.profile), "{}");
  const cancelled = [];

  const result = await eraseEscalationPerson(
    { gates, secrets: { cancelFor: (userId) => (cancelled.push(userId), 0) }, handoffs: { list: () => handoffs, file: (profile) => join(dir, profile) } },
    ada,
  );
  assert.equal(result.questions.state, "done");
  assert.deepEqual(cancelled, [ADA]);
  assert.deepEqual((await gates.list()).gates.map((gate) => gate.question).sort(), ["another's?", "the owner's?"]);
  assert.equal(existsSync(join(dir, "browser-a")), false);
  assert.equal(existsSync(join(dir, "browser-g")), true);
});

test("memory: their own archive and what the cleanup keeps of it go; the owner's, the group's and another person's stay", async (t) => {
  const tenant = { access: { owner: "owner@example.com" }, servers: [{ name: "memory", memory: "personal", identity: "owner" }] };
  const theirs = bankFor(tenant, { userId: ADA });
  const other = bankFor(tenant, { userId: GRACE });
  const banks = new Set(["owner", "group", theirs, other]);
  const hindsight = createServer((req, res) => {
    if (req.method === "DELETE") {
      banks.delete(decodeURIComponent(req.url.split("/").pop()));
      return res.writeHead(200).end("{}");
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ banks: [...banks].map((bank_id) => ({ bank_id })) }));
  });
  await new Promise((resolve) => hindsight.listen(0, "127.0.0.1", resolve));
  t.after(() => hindsight.close());
  const cleanupDir = temp(t);
  mkdirSync(join(cleanupDir, "themes"), { recursive: true });
  for (const bank of [theirs, other]) writeFileSync(join(cleanupDir, "themes", `${bank}.json`), "{}");
  writeState(cleanupDir, { banks: { [theirs]: {}, [other]: {} }, lastScheduled: null });

  const erase = createMemoryEraser({ tenant: () => tenant, hindsightUrl: `http://127.0.0.1:${hindsight.address().port}`, hindsightKey: "x", cleanupDir, pauses: { isPaused: () => false, set: () => {} } });
  assert.equal((await erase(ada)).memory.state, "done");
  assert.deepEqual([...banks].sort(), ["group", other, "owner"].sort());
  assert.equal(existsSync(join(cleanupDir, "themes", `${theirs}.json`)), false);
  assert.equal(existsSync(join(cleanupDir, "themes", `${other}.json`)), true);
  assert.deepEqual(Object.keys(readState(cleanupDir).banks), [other]);
  assert.equal((await erase(ada)).memory.state, "nothing");
});

test("workspace files: their folders go, the other person's stay, and no id removes anything", async (t) => {
  const dir = temp(t);
  const workspace = createWorkspace({ dir });
  for (const userId of [ADA, GRACE]) {
    mkdirSync(join(dir, "people", `u-${userId}`, "vera"), { recursive: true });
    writeFileSync(join(dir, "people", `u-${userId}`, "vera", "note.txt"), "x");
  }
  for (const bad of ["", "..", ".", "a/b", undefined]) await assert.rejects(workspace.erasePerson(bad), /account id/);
  assert.equal(await workspace.erasePerson(ADA), true);
  assert.equal(existsSync(join(dir, "people", `u-${ADA}`)), false);
  assert.equal(existsSync(join(dir, "people", `u-${GRACE}`, "vera", "note.txt")), true);
  assert.equal(await workspace.erasePerson(ADA), false);
});

test("the tenant file: their address, their own connector and its credential leave; everyone else's entries stay as they were", () => {
  const config = {
    access: { owner: "owner@example.com", ownerUserId: OWNER, member: {} },
    roles: [{ name: "staff", members: [ada.email, "nada@example.com"] }],
    inbox: { senders: [{ name: "a", email: ada.email, tokenRef: "A_TOKEN" }, { name: "g", email: "nada@example.com", tokenRef: "G_TOKEN" }] },
    voices: [{ id: "vera", servers: ["mail-a", "mail-g"] }],
    servers: [
      { name: "mail-a", owner: ada.email, headers: { authorization: "Bearer {{A_MAIL}}" } },
      { name: "mail-g", owner: "nada@example.com", headers: { authorization: "Bearer {{G_MAIL}}" } },
    ],
    credentials: { A_TOKEN: { path: "a" }, G_TOKEN: { path: "g" }, A_MAIL: { path: "am" }, G_MAIL: { path: "gm" } },
  };
  const { ops, connectors, roster } = eraseConfigOps(config, "Ada@example.com");
  assert.equal(connectors, 1);
  assert.equal(roster, 2);
  const after = structuredClone(config);
  for (const { op, path, value } of ops) {
    const node = path.slice(0, -1).reduce((at, key) => at[key], after);
    if (op === "set") node[path.at(-1)] = value;
    else if (Array.isArray(node)) node.splice(path.at(-1), 1);
    else delete node[path.at(-1)];
  }
  assert.doesNotMatch(JSON.stringify(after), /(?<![a-z])ada@example\.com|mail-a|A_TOKEN/);
  assert.deepEqual(after.roles[0].members, ["nada@example.com"]);
  assert.deepEqual(after.inbox.senders, [config.inbox.senders[1]]);
  assert.deepEqual(after.servers, [config.servers[1]]);
  assert.deepEqual(after.voices[0].servers, ["mail-g"]);
  assert.deepEqual(eraseConfigOps(config, "").ops, []);
});

test("the settings audit trail keeps every entry, names them by the opaque id and still verifies", (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, "audit.key"), "s".repeat(64), { mode: 0o600 });
  const audit = openAudit({ file: join(dir, "audit.jsonl"), keyFile: join(dir, "audit.key") });
  for (const actor of [ada.email, "nada@example.com"]) audit.record({ actor: { email: actor, name: actor }, action: "tenant.change", target: actor, outcome: "ok", detail: {} });
  assert.ok(audit.redact(replacerOf(ada)) > 0);
  const text = readFileSync(join(dir, "audit.jsonl"), "utf8");
  assert.equal(text.trim().split("\n").length, 2);
  assert.doesNotMatch(text, /(?<![a-z])ada@example\.com/);
  assert.match(text, /nada@example\.com/);
  assert.equal(audit.verify().ok, true);
});

test("project pages: their unshared project goes, a shared one stays with no trace of them in any version, the other person's is untouched", async (t) => {
  const dir = temp(t);
  const store = createProjectStore({ root: join(dir, "repos") });
  const proposals = createProposals({ root: join(dir, "proposals") });
  const [MINE, SHARED, THEIRS] = ["1".repeat(24), "2".repeat(24), "3".repeat(24)];
  const by = (email) => ({ kind: "person", email });
  const write = (id, content, email, base) => store.write(id, [{ path: "status.md", content, ...(base ? { base } : {}) }], by(email));
  await write(MINE, "mine\n", ada.email);
  const first = await write(SHARED, `written by ${ada.email}\n`, ada.email);
  await write(SHARED, "rewritten\n", "nada@example.com", first.files[0].version);
  await write(THEIRS, "theirs\n", "nada@example.com");
  const records = { list: async () => [{ id: MINE, userId: ADA, shared: false }, { id: SHARED, userId: ADA, shared: true }, { id: THEIRS, userId: GRACE, shared: false }] };

  const result = await eraseProjectsPerson({ records, store, proposals, pass: null, chatsOf: async () => [] }, ada);
  assert.equal(result.projects.state, "done");
  assert.equal(result.projects.passedOn, 1);
  assert.deepEqual(store.ids().sort(), [SHARED, THEIRS]);
  const log = execFileSync("git", ["log", "--all", "-p", "--format=%an %ae %B"], { cwd: join(dir, "repos", SHARED), encoding: "utf8" });
  assert.doesNotMatch(log, /(?<![a-z])ada@example\.com/);
  assert.match(log, /nada@example\.com/);
  assert.equal(store.ids().includes(THEIRS), true);
});

test("pages and watches: theirs go by account id, the other person's and the owner's unstamped ones stay", async (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, "pages.json"), JSON.stringify({ version: 1, pages: [{ id: "p1", userId: ADA }, { id: "p2", userId: GRACE }, { id: "p3" }] }));
  const pages = createPages({ store: createPageStore(join(dir, "pages.json")), access: {} });
  assert.equal(await pages.erase(ADA), 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "pages.json"), "utf8")).pages.map((page) => page.id), ["p2", "p3"]);
  assert.equal(await pages.erase(ADA), 0);

  writeFileSync(join(dir, "watch.json"), JSON.stringify({ watches: [{ id: "w1", userId: ADA, pending: [] }, { id: "w2", userId: GRACE, pending: [] }, { id: "w3", pending: [] }] }));
  const engine = createEngine({ store: createWatchStore(join(dir, "watch.json")), fetchPage: async () => ({}), alert: async () => {}, access: {} });
  assert.equal(engine.erase(ADA), 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "watch.json"), "utf8")).watches.map((watch) => watch.id), ["w2", "w3"]);
});

test("the secrets broker drops their records and keeps the other person's", (t) => {
  const ledger = openLedger({ file: join(temp(t), "ledger.json") });
  ledger.putJob({ job: "a", person: ada.email, hash: "1" });
  ledger.putJob({ job: "g", person: "nada@example.com", hash: "2" });
  assert.equal(ledger.forget(ada.email), 1);
  assert.deepEqual(ledger.jobs().map((job) => job.job), ["g"]);
});

test("personal skills: theirs leave the library and every version of it, the other person's stay", async (t) => {
  const dir = temp(t);
  const store = createSkillStore({ dir: join(dir, "repo"), knownVoices: ["chat"] });
  await store.init();
  const skill = { name: "checking-ci-before-merge", description: "Use when a change is about to be merged and the CI status has not been read this turn.", body: "Read the check before saying it is green.", audience: { voices: ["chat"], agents: false } };
  await store.library(ADA).write(skill, personActor(ADA));
  await store.library(GRACE).write(skill, personActor(GRACE));

  assert.equal(await store.forgetPerson(ADA, replacerOf(ada)), true);
  const log = execFileSync("git", ["log", "--all", "--name-only", "--format=%B"], { cwd: join(dir, "repo"), encoding: "utf8" });
  assert.doesNotMatch(log, new RegExp(ADA));
  assert.match(log, new RegExp(`people/${GRACE}/`));
  assert.equal(existsSync(join(dir, "repo", "people", ADA)), false);
  assert.equal(await store.forgetPerson(ADA, replacerOf(ada)), false);
});

test("settings: accounts, then the configuration, then the records, and nothing after a part that failed", async (t) => {
  const state = temp(t);
  const tenants = temp(t);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: tenants });
  writeFileSync(join(state, "note.json"), `{"by":"${ada.email}","other":"nada@example.com"}`);
  const calls = [];
  let proxy = () => {
    throw new Error("the subscription proxy does not answer");
  };
  const config = { access: { owner: "owner@example.com" }, roles: [{ name: "staff", members: [ada.email, "nada@example.com"] }] };
  const erase = createSettingsEraser({
    settings: { browsers: { erasePerson: async (email) => (calls.push(`browsers ${email}`), 1) }, change: async () => calls.push("change"), exclusive: (run) => run() },
    accounts: { erasePerson: async (person) => proxy(person) },
    linkedAccounts: { remove: async () => calls.push("linked") },
    store: { init: async () => ({ root: tenants, prefix: "" }) },
    audit: { redact: () => 0, record: () => {} },
    broker: { forget: async () => (calls.push("broker"), { records: 1, entries: 0 }) },
    tenantNow: async () => ({ servers: [], features: {}, credentials: {} }),
    configNow: async () => config,
    context: () => ({ svcState: join(state, "svc"), tenantId: "t" }),
    stateDir: state,
    dataDir: join(state, "data"),
    clientsDir: join(state, "clients"),
    fileOfCredential: () => null,
  });

  const failedRun = await erase(ada);
  assert.equal(failedRun["linked-accounts"].state, "failed");
  assert.equal(failedRun.roster.state, "failed");
  assert.deepEqual(calls, [`browsers ${ada.email}`]);
  assert.match(readFileSync(join(state, "note.json"), "utf8"), new RegExp(ada.email));

  calls.length = 0;
  proxy = () => ({ removed: 0, ungranted: 0 });
  const done = await erase(ada);
  assert.equal(done.roster.state, "done");
  assert.equal(done.records.state, "done");
  assert.deepEqual(calls, [`browsers ${ada.email}`, "change", "broker"]);
  const note = readFileSync(join(state, "note.json"), "utf8");
  assert.doesNotMatch(note, /(?<![a-z])ada@example\.com/);
  assert.match(note, /nada@example\.com/);
});

test("browser profiles: theirs are removed with their logins, the other person's and a shared one stay", async (t) => {
  const file = join(temp(t), "browsers.json");
  writeFileSync(file, JSON.stringify({ "browser-ada": { owner: ada.email }, "browser-nada": { owner: "nada@example.com" } }));
  const removed = [];
  const adapter = {
    list: async () => ({ enabled: true, profiles: ["browser-ada", "browser-nada", "browser-team"].map((name) => ({ name, cdpUrl: "http://127.0.0.1:1" })) }),
    erase: async ({ name }) => removed.push(name),
  };
  const browsers = createBrowsers({ file, audit: { record: () => {} }, tenantNow: async () => ({ servers: [] }), can: () => false, adapterFor: async () => adapter, current: async () => ({}), change: async () => {} });
  t.after(() => browsers.stop());
  assert.equal(await browsers.erasePerson(ada.email), 1);
  assert.deepEqual(removed, ["browser-ada"]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))), ["browser-nada"]);
});
