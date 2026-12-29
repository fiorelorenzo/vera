// Each service's erasure with two people: everything of the one asked goes or is passed on, the other keeps everything. And the door they all open
// (`route.mjs`), which refuses whoever is not the head asking for an account that is not the owner's.
import { openSealed, readCredential, sealFor, writeVaultCredential } from "../secrets/vault.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { signIdentity, IDENTITY_HEADER } from "../secrets/identity.mjs";
import { testIdentity } from "../secrets/identity.fixture.mjs";
import { readServiceIdentityKey } from "../secrets/identity-service.mjs";
import { createArtifactStore } from "../services/artifacts/store.mjs";
import { eraseCodePerson, holdPerson, isBeingErased } from "../services/code/erase.mjs";
import { createReports } from "../services/code-reader/research-tool.mjs";
import { createStore as createCodeStore } from "../services/code/store.mjs";
import { eraseEscalationPerson, escalationRemaining } from "../services/escalation/erase.mjs";
import { createGateBroker } from "../services/escalation/gate-store.mjs";
import { createMemoryEraser } from "../services/memory-gate/erase.mjs";
import { readState, writeState } from "../services/memory-gate/cleanup.mjs";
import { createPages } from "../services/pages/pages.mjs";
import { createPageStore } from "../services/pages/store.mjs";
import { eraseProjectsPerson, projectsRemaining } from "../services/projects/erase.mjs";
import { createRemoved } from "../services/projects/removed.mjs";
import { createProposals } from "../services/projects/proposals.mjs";
import { createStore as createProjectStore } from "../services/projects/store.mjs";
import { openLedger } from "../services/secrets-broker/ledger.mjs";
import { createBrowsers } from "../services/settings/browsers.mjs";
import { eraseConfigOps } from "../services/settings/erase-config.mjs";
import { createSettingsEraser } from "../services/settings/erase.mjs";
import { createStore as createSkillStore } from "../services/skills/store.mjs";
import { personActor, teamActor } from "../services/skills/store.mjs";
import { openAudit } from "../services/settings/audit.mjs";
import { ADMIN, makeSettings } from "../services/settings/test-support.mjs";
import { createEngine } from "../services/watch/engine.mjs";
import { createWatchStore } from "../services/watch/store.mjs";
import { createWorkspace } from "../services/workspace/workspace.mjs";
import { bankFor } from "../tenant/memory-bank.mjs";
import { fieldReplacer, opaqueIdOf, redactText, rewriteAuthors, versionsHolding } from "./forget.mjs";
import { createErasureRoute } from "./route.mjs";
import { needsProc } from "../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const KEY = "k".repeat(64);
const ADA = "a".repeat(24);
const GRACE = "b".repeat(24);
const OWNER = "f".repeat(24);
const ada = { userId: ADA, email: "ada@example.com", addresses: ["ada@example.com"], opaque: opaqueIdOf(ADA, KEY) };
const gitLog = (cwd) => execFileSync("git", ["log", "--all", "-p", "--format=%an <%ae> %B"], { cwd, encoding: "utf8" });
const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "erase-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("a record loses their id and address only where a field is exactly theirs", () => {
  const replace = fieldReplacer(ada);
  const quoted = `o'${ada.email}`;
  const record = { actor: "ADA@example.com", target: ADA, other: ["nada@example.com", quoted, `x${ADA}`], note: `asked by ${ada.email}`, prefs: { [ada.email]: 1 } };
  assert.deepEqual(replace(record), {
    actor: `${ada.opaque}@erased.invalid`,
    target: ada.opaque,
    other: ["nada@example.com", quoted, `x${ADA}`],
    note: `asked by ${ada.email}`,
    prefs: { [`${ada.opaque}@erased.invalid`]: 1 },
  });
  assert.equal(fieldReplacer({ ...ada, addresses: [] })(record).actor, "ADA@example.com", "an address another account holds is not theirs");
});

test("settings: the summary of the job that ended their access loses their address; another person's and what somebody wrote stay", async (t) => {
  const r = settingsRig(t, { config: STAFF });
  const summaries = [`Access ended: ${ada.email}`, `Accesso terminato: ${ada.email}`, "Access ended: nada@example.com", `ask ${ada.email} about it`];
  writeFileSync(join(r.state, "jobs.json"), JSON.stringify(summaries.map((summary) => ({ summary }))));
  assert.equal((await r.erase.erase(ada)).records.state, "done");
  const gone = `${ada.opaque}@erased.invalid`;
  assert.deepEqual(JSON.parse(readFileSync(join(r.state, "jobs.json"), "utf8")).map((job) => job.summary), [`Access ended: ${gone}`, `Accesso terminato: ${gone}`, summaries[2], summaries[3]]);
  assert.equal((await r.erase.remaining(ada)).records, 0);
});

test("a history that stays loses only who made their versions: what was written, theirs and of others, is as it was", async (t) => {
  const dir = temp(t);
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: "x@example.com", GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "x@example.com" } });
  git("init", "-q", "-b", "main");
  const commit = (text, who) => {
    writeFileSync(join(dir, "people.txt"), text);
    git("add", "-A");
    git("commit", "-q", "-m", "a version", `--author=${who} <${who}>`);
  };
  commit(`${ada.email} is the contact\n`, ada.email);
  commit(`${ada.email} is the contact\nwritten by another\n`, "nada@example.com");

  assert.equal(await rewriteAuthors({ dir, person: ada }), 2, "her version and the one that hangs from it");
  assert.deepEqual(git("log", "--all", "--format=%an <%ae>").trim().split("\n"), ["nada@example.com <nada@example.com>", `${ada.opaque} <${ada.opaque}@erased.invalid>`]);
  assert.match(git("log", "--all", "-p", "--format="), /\+ada@example\.com is the contact/, "what was written is not searched or replaced");
  assert.equal(await rewriteAuthors({ dir, person: ada }), 0);
});

test("what a job printed loses their whole address and id, and nothing of anybody else's", (t) => {
  const dir = temp(t);
  const file = join(dir, "job.json");
  const printed = `${ada.email} bea@example.com n${ada.email} ${ada.email}.au o'${ada.email}\nrole x: ${ada.email.toUpperCase()}. (${ADA})`;
  writeFileSync(file, JSON.stringify({ summary: `ask ${ada.email}`, steps: [{ output: printed }] }));

  assert.equal(redactText(dir, ada, { keys: ["output"], write: false }), 1);
  assert.equal(redactText(dir, ada, { keys: ["output"] }), 1);
  const job = JSON.parse(readFileSync(file, "utf8"));
  const gone = `${ada.opaque}@erased.invalid`;
  assert.equal(job.steps[0].output, `${gone} bea@example.com n${ada.email} ${ada.email}.au o'${ada.email}\nrole x: ${gone}. (${ada.opaque})`);
  assert.equal(job.summary, `ask ${ada.email}`, "a field that is not what a step printed is the field rules' own");
  assert.equal(redactText(dir, ada, { keys: ["output"] }), 0);
});

test("a folder taken out of a history is named nowhere in its repository afterwards, the index included", async (t) => {
  const dir = temp(t);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: "x@example.com", GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "x@example.com" };
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  for (const who of [ADA, GRACE]) {
    mkdirSync(join(dir, "people", who), { recursive: true });
    writeFileSync(join(dir, "people", who, "note.md"), "a note\n");
    git("add", "-A");
    git("commit", "-q", "-m", "a version");
  }
  rmSync(join(dir, "people", ADA), { recursive: true });

  await rewriteAuthors({ dir, person: ada, folder: `people/${ADA}` });
  assert.ok(!readFileSync(join(dir, ".git", "index")).includes(ADA));
  assert.equal(git("status", "--porcelain").trim(), "");
});

test("a rewrite cut off after its refs moved still lets go of what only the reflog holds when it is run again", async (t) => {
  const dir = temp(t);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: "x@example.com", GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "x@example.com" };
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "shared.md"), "a note\n");
  git("add", "-A");
  git("commit", "-q", "-m", "a version");
  const without = git("rev-parse", "HEAD").trim();
  mkdirSync(join(dir, "people", ADA), { recursive: true });
  writeFileSync(join(dir, "people", ADA, "note.md"), "a note\n");
  git("add", "-A");
  git("commit", "-q", "-m", "a version");
  // The refs no longer lead to the folder; the reflog does.
  git("reset", "-q", "--hard", without);

  await rewriteAuthors({ dir, person: ada, folder: `people/${ADA}` });
  assert.equal(await versionsHolding({ dir, folder: `people/${ADA}` }), 0);
});

test("the erasure door opens only to the head's erasure identity, for an account that is not the owner's", async (t) => {
  const calls = [];
  const tenant = { access: { owner: "owner@example.com", ownerUserId: OWNER } };
  const route = createErasureRoute({
    tenant: () => tenant,
    key: () => readServiceIdentityKey("t"),
    secret: () => KEY,
    erased: { add: (userId) => calls.push(`hold ${userId}`), remove: (userId) => calls.push(`release ${userId}`) },
    erase: async (person) => (calls.push(person), { memory: { state: "done", count: 1 }, watches: { state: "nothing" } }),
    remaining: () => ({ memory: 1, watches: 0 }),
  });
  const server = createServer(async (req, res) => {
    if (!(await route(req, res))) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const keys = testIdentity("t");
  const ask = async (claims, key = keys.head, method = "POST") =>
    fetch(`http://127.0.0.1:${server.address().port}/erase`, { method, headers: claims ? { [IDENTITY_HEADER]: signIdentity(claims, key) } : { authorization: `Bearer ${KEY}` } });
  const status = async (...args) => (await ask(...args)).status;
  const identity = { uid: ADA, email: ada.email, aud: "erasure" };

  assert.equal(await status(null), 401);
  assert.equal(await status({ uid: ADA, email: ada.email }), 401, "an identity for no service");
  assert.equal(await status({ ...identity, aud: "memory-gate" }), 401, "an identity for another service");
  assert.equal(await status(identity, keys.signer("memory")), 401, "a service's own key erases nobody");
  assert.equal(await status({ ...identity, uid: "uA" }), 400);
  assert.equal(await status({ ...identity, uid: OWNER }), 403);
  assert.equal(await status({ ...identity, email: "Owner@example.com" }), 403);
  assert.deepEqual(calls, []);

  const { results } = await (await ask({ ...identity, addresses: ada.addresses })).json();
  assert.deepEqual(results, { memory: { state: "failed", detail: "remaining", count: 1 }, watches: { state: "nothing" } }, "nothing says done while something is found again");
  assert.deepEqual(calls, [`hold ${ADA}`, ada], "held before anything is erased");

  calls.length = 0;
  assert.equal(await status(identity, keys.head, "DELETE"), 200);
  assert.deepEqual(calls, [`release ${ADA}`]);
});

test("that access ended is heard with the same identity, only by a service with something of theirs running, and erases nothing", async (t) => {
  const ended = [];
  const tenant = { access: { owner: "owner@example.com", ownerUserId: OWNER } };
  const served = async (options) => {
    const route = createErasureRoute({ tenant: () => tenant, key: () => readServiceIdentityKey("t"), secret: () => KEY, erase: () => assert.fail("nothing is erased"), remaining: () => ({}), ...options });
    const server = createServer(async (req, res) => {
      if (!(await route(req, res))) res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}/erase/access-ended`;
  };
  const keys = testIdentity("t");
  const post = async (url, claims) => (await fetch(url, { method: "POST", headers: claims ? { [IDENTITY_HEADER]: signIdentity(claims, keys.head) } : {} })).status;
  const url = await served({ ended: (person) => ended.push(person.userId) });
  assert.equal(await post(url, null), 401);
  assert.equal(await post(url, { uid: ADA, email: ada.email, aud: "workspace-files" }), 401);
  assert.equal(await post(url, { uid: OWNER, email: "owner@example.com", aud: "erasure" }), 403);
  assert.deepEqual(ended, []);
  assert.equal(await post(url, { uid: ADA, email: ada.email, aud: "erasure" }), 200);
  assert.deepEqual(ended, [ADA]);
  assert.equal(await post(await served({}), { uid: ADA, email: ada.email, aud: "erasure" }), 404);
});

test("artifacts: theirs alone goes, a shared one stays with no name, the other person's is untouched", async (t) => {
  const dir = temp(t);
  const store = createArtifactStore({ dir, access: { owns: () => true } });
  const OWNER = "f".repeat(24);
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

  assert.deepEqual(await store.erase(ADA, OWNER), { removed: 1, passedOn: 1, unnamed: 1 });
  assert.equal(existsSync(join(dir, "mine")), false);
  const shared = readFileSync(join(dir, "shared", "artifact.json"), "utf8");
  assert.doesNotMatch(shared, new RegExp(`${ADA}|publicToken`));
  assert.match(shared, new RegExp(GRACE));
  assert.equal(JSON.parse(shared).userId, OWNER, "passed on to the installation's owner");
  assert.doesNotMatch(readFileSync(join(dir, "theirs", "artifact.json"), "utf8"), new RegExp(ADA));
  assert.equal(readFileSync(join(dir, "other", "artifact.json"), "utf8"), before);
  assert.deepEqual(await store.erase(ADA, OWNER), { removed: 0, passedOn: 0, unnamed: 0 });
  assert.throws(() => store.erase("", OWNER), /account id/);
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
  const OWNER = "f".repeat(24);
  const gates = createGateBroker({ dir: () => join(dir, "gates") });
  await gates.create({ question: "theirs?", userId: ADA });
  await gates.create({ question: "another's?", userId: GRACE });
  await gates.create({ question: "the owner's?", userId: OWNER });
  const handoffs = [{ profile: "browser-a", userId: ADA }, { profile: "browser-g", userId: GRACE }];
  for (const record of handoffs) writeFileSync(join(dir, record.profile), "{}");
  const cancelled = [];
  const signIns = join(dir, "sign-ins.json");
  writeFileSync(signIns, JSON.stringify({ told: [`${ADA}|crm`, `${GRACE}|crm`] }));
  const stores = { gates, secrets: { cancelFor: (userId) => (cancelled.push(userId), 0), waitingFor: () => [] }, handoffs: { list: () => handoffs.filter((record) => existsSync(join(dir, record.profile))), file: (profile) => join(dir, profile) }, signIns };

  const result = await eraseEscalationPerson(stores, ada);
  assert.equal(result.questions.state, "done");
  assert.deepEqual(cancelled, [ADA]);
  assert.deepEqual((await gates.list()).gates.map((gate) => gate.question).sort(), ["another's?", "the owner's?"]);
  assert.equal(existsSync(join(dir, "browser-a")), false);
  assert.equal(existsSync(join(dir, "browser-g")), true);
  assert.deepEqual(JSON.parse(readFileSync(signIns, "utf8")).told, [`${GRACE}|crm`]);
  assert.deepEqual(await escalationRemaining(stores, ada), { questions: 0 });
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

test("workspace files: their folders go, the other person's stay, and no id removes anything", { skip: NO_PROC }, async (t) => {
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
    code: { installations: [{ name: "board", delegators: [{ person: ada.email }, { person: "nada@example.com" }] }] },
    inbox: { senders: [{ name: "a", email: ada.email, tokenRef: "A_TOKEN" }, { name: "g", email: "nada@example.com", tokenRef: "G_TOKEN" }] },
    voices: [{ id: "vera", servers: ["mail-a", "mail-g"] }],
    servers: [
      { name: "mail-a", owner: ada.email, headers: { authorization: "Bearer {{A_MAIL}}" } },
      { name: "mail-g", owner: "nada@example.com", headers: { authorization: "Bearer {{G_MAIL}}" } },
    ],
    credentials: { A_TOKEN: { path: "a" }, G_TOKEN: { path: "g" }, A_MAIL: { path: "am" }, G_MAIL: { path: "gm" } },
  };
  const { ops, connectors, roster } = eraseConfigOps(config, ["Ada@example.com"]);
  assert.equal(connectors, 1);
  assert.equal(roster, 3);
  const after = structuredClone(config);
  for (const { op, path, value } of ops) {
    const node = path.slice(0, -1).reduce((at, key) => at[key], after);
    if (op === "set") node[path.at(-1)] = value;
    else if (Array.isArray(node)) node.splice(path.at(-1), 1);
    else delete node[path.at(-1)];
  }
  assert.doesNotMatch(JSON.stringify(after), /(?<![a-z])ada@example\.com|mail-a|A_TOKEN/);
  assert.deepEqual(after.roles[0].members, ["nada@example.com"]);
  assert.deepEqual(after.code.installations[0].delegators, [{ person: "nada@example.com" }]);
  assert.deepEqual(after.inbox.senders, [config.inbox.senders[1]]);
  assert.deepEqual(after.servers, [config.servers[1]]);
  assert.deepEqual(after.voices[0].servers, ["mail-g"]);
  assert.deepEqual(eraseConfigOps(config, []).ops, []);
});

test("the settings audit trail keeps every entry, names them by the opaque id and still verifies", (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, "audit.key"), "s".repeat(64), { mode: 0o600 });
  const audit = openAudit({ file: join(dir, "audit.jsonl"), keyFile: join(dir, "audit.key") });
  for (const actor of [ada.email, "nada@example.com"]) audit.record({ actor: { email: actor, name: actor }, action: "tenant.change", target: actor, outcome: "ok", detail: {} });
  assert.ok(audit.redact(fieldReplacer(ada)) > 0);
  const text = readFileSync(join(dir, "audit.jsonl"), "utf8");
  assert.equal(text.trim().split("\n").length, 2);
  assert.doesNotMatch(text, /(?<![a-z])ada@example\.com/);
  assert.match(text, /nada@example\.com/);
  assert.equal(audit.verify().ok, true);

  audit.record({ actor: { email: ada.email }, action: "tenant.change", target: "x", outcome: "ok", detail: {} });
  // The newest entry is taken out of the middle of nothing: the one before it no longer leads to it.
  const [first, , third] = readFileSync(join(dir, "audit.jsonl"), "utf8").trim().split("\n");
  writeFileSync(join(dir, "audit.jsonl"), `${first}\n${third}\n`);
  const tampered = readFileSync(join(dir, "audit.jsonl"), "utf8");
  assert.throws(() => audit.redact(fieldReplacer(ada)), /does not verify/);
  assert.equal(readFileSync(join(dir, "audit.jsonl"), "utf8"), tampered);
});

test("project pages: one never shared goes, one ever shared stays with their versions unnamed, another person's private one keeps its text", async (t) => {
  const dir = temp(t);
  const store = createProjectStore({ root: join(dir, "repos") });
  const proposals = createProposals({ root: join(dir, "proposals") });
  const [MINE, SHARED, THEIRS] = ["1".repeat(24), "2".repeat(24), "3".repeat(24)];
  const by = (email) => ({ kind: "person", email });
  const write = (id, content, email, base) => store.write(id, [{ path: "status.md", content, ...(base ? { base } : {}) }], by(email));
  await write(MINE, "mine\n", ada.email);
  const first = await write(SHARED, `call ${ada.email}\n`, ada.email);
  await write(SHARED, "rewritten by a colleague\n", "nada@example.com", first.files[0].version);
  await write(THEIRS, `theirs, mentioning ${ada.email}\n`, "nada@example.com");
  // SHARED is no longer shared: its readers lost their grants, as when an ended account's are inert, but the record says it once was.
  const records = { diesWith: async () => [], list: async () => [{ id: MINE, userId: ADA, shared: false, everShared: false }, { id: SHARED, userId: ADA, shared: false, everShared: true }, { id: THEIRS, userId: GRACE, shared: false, everShared: false }] };
  const theirs = gitLog(join(dir, "repos", THEIRS));

  const result = await eraseProjectsPerson({ records, store, proposals, pass: null, chatsOf: async () => [] }, ada);
  assert.equal(result.projects.state, "done");
  assert.equal(result.projects.passedOn, 1);
  assert.deepEqual(store.ids().sort(), [SHARED, THEIRS]);
  const log = gitLog(join(dir, "repos", SHARED));
  assert.doesNotMatch(log, /<ada@example\.com>/);
  assert.match(log, /nada@example\.com/);
  assert.match(log, /call ada@example\.com/, "what was written stays as written");
  assert.equal(gitLog(join(dir, "repos", THEIRS)), theirs);
});

test("a project others wrote in is kept and remembered as shared, though nothing says it was; one only theirs, a voice's writing included, goes", async (t) => {
  const dir = temp(t);
  const store = createProjectStore({ root: join(dir, "repos") });
  const [ALONE, WRITTEN] = ["4".repeat(24), "5".repeat(24)];
  const person = (email) => ({ kind: "person", email });
  await store.write(ALONE, [{ path: "status.md", content: "hers\n" }], person(ada.email));
  await store.write(ALONE, [{ path: "people.md", content: "for her\n" }], { kind: "voice", voice: "chat", email: ada.email });
  await store.write(WRITTEN, [{ path: "status.md", content: "hers\n" }], person(ada.email));
  await store.write(WRITTEN, [{ path: "people.md", content: "a colleague's\n" }], person("nada@example.com"));
  const remembered = [];
  const records = { diesWith: async () => [], list: async () => [ALONE, WRITTEN].map((id) => ({ id, userId: ADA, shared: false, everShared: remembered.includes(id) })), rememberShared: async (ids) => remembered.push(...ids) };

  const result = await eraseProjectsPerson({ records, store, proposals: createProposals({ root: join(dir, "proposals") }), pass: null, chatsOf: async () => [] }, ada);
  assert.deepEqual(remembered, [WRITTEN]);
  assert.equal(result.projects.passedOn, 1);
  assert.deepEqual(store.ids(), [WRITTEN]);
  assert.match(gitLog(join(dir, "repos", WRITTEN)), /a colleague's/);
});

test("project pages: a team's project that dies with them goes, whoever else wrote in it", async (t) => {
  const dir = temp(t);
  const store = createProjectStore({ root: join(dir, "repos") });
  const TEAMS = "6".repeat(24);
  await store.write(TEAMS, [{ path: "status.md", content: "hers\n" }], { kind: "person", email: ada.email });
  await store.write(TEAMS, [{ path: "people.md", content: "a colleague's\n" }], { kind: "person", email: "nada@example.com" });
  const records = { diesWith: async (userId) => (userId === ADA ? [TEAMS] : []), list: async () => [{ id: TEAMS, userId: ADA, teamId: "7".repeat(24), shared: true, everShared: true }] };

  const result = await eraseProjectsPerson({ records, store, proposals: createProposals({ root: join(dir, "proposals") }), pass: null, chatsOf: async () => [] }, ada);
  assert.equal(result.projects.state, "done");
  assert.deepEqual(store.ids(), []);
});

test("project pages set aside: one only they wrote in goes at once, another keeps the text and loses their name", async (t) => {
  const dir = temp(t);
  const [ALONE, WRITTEN] = ["6".repeat(24), "7".repeat(24)];
  const store = createProjectStore({ root: join(dir, "repos") });
  const proposals = createProposals({ root: join(dir, "proposals") });
  const removed = createRemoved({ stateDir: dir, records: { gone: async (ids) => ids } });
  const person = (email) => ({ kind: "person", email });
  await store.write(ALONE, [{ path: "status.md", content: "hers\n" }], person(ada.email));
  await store.write(WRITTEN, [{ path: "status.md", content: "hers\n" }], person(ada.email));
  await store.write(WRITTEN, [{ path: "people.md", content: "a colleague's\n" }], person("nada@example.com"));
  assert.equal((await removed.sweep([ALONE, WRITTEN])).moved, 2);

  const deps = { records: { diesWith: async () => [], list: async () => [] }, store, proposals, removed, pass: null, chatsOf: async () => [] };
  assert.equal((await eraseProjectsPerson(deps, ada)).projects.state, "done");
  assert.deepEqual([removed.store.ids(), removed.ids()], [[WRITTEN], [WRITTEN]]);
  assert.doesNotMatch(gitLog(join(dir, "removed", "repos", WRITTEN)), /<ada@example\.com>/);
  assert.equal((await projectsRemaining(deps, ada)).projects, 0);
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

test("personal skills: theirs leave the library and every version of it, the other person's and the team's text stay", async (t) => {
  const dir = temp(t);
  const store = createSkillStore({ dir: join(dir, "repo"), knownVoices: ["chat"] });
  await store.init();
  const skill = { name: "checking-ci-before-merge", description: "Use when a change is about to be merged and the CI status has not been read this turn.", body: "Ask Ada before saying it is green.", audience: { voices: ["chat"], agents: false } };
  await store.library(ADA).write(skill, personActor(ADA));
  await store.library(GRACE).write(skill, personActor(GRACE));
  await store.teamWrite(skill, teamActor(ada.email));
  const person = { userId: ADA, addresses: ada.addresses, opaque: ada.opaque };

  assert.equal(await store.forgetPerson(ADA, person), true);
  const log = execFileSync("git", ["log", "--all", "--name-only", "--format=%an <%ae> %B"], { cwd: join(dir, "repo"), encoding: "utf8" });
  assert.doesNotMatch(log, new RegExp(ADA));
  assert.match(log, new RegExp(`people/${GRACE}/`));
  assert.equal(existsSync(join(dir, "repo", "people", ADA)), false);
  assert.doesNotMatch(log, /ada@example\.com> /);
  assert.match(execFileSync("git", ["grep", "-h", "Ask", "HEAD", "--", "team"], { cwd: join(dir, "repo"), encoding: "utf8" }), /Ask Ada before/);
  assert.equal(await store.holdsPerson(ADA, person), 0);
  assert.equal(await store.forgetPerson(ADA, person), false);
});

/** A Settings eraser over a real tenants repository, with everything it asks of others stood in for. */
function settingsRig(t, { config, tenant = { servers: [], features: {}, credentials: {} }, accounts = () => ({ removed: 0, passedOn: 0, ungranted: 0 }), fetchFn, repositories, plans } = {}) {
  const state = temp(t);
  const tenants = temp(t);
  const dataDir = join(state, "data");
  const env = { VERA_VAULT_KEY_FILE: join(temp(t), "vault.key"), VERA_CLIENTS_DIR: join(state, "clients") };
  const git = (...args) => execFileSync("git", ["-c", "user.email=owner@example.com", "-c", "user.name=owner", ...args], { cwd: tenants, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(tenants, "tenant.yaml"), `members: [${ada.email}, nada@example.com]\n`);
  git("add", "-A");
  git("commit", "-q", "-m", `add ${ada.email}`, `--author=${ada.email} <${ada.email}>`);
  writeFileSync(join(state, "note.json"), `{"by":"${ada.email}","other":"nada@example.com"}`);
  const calls = [];
  const erasedEntries = [];
  const erase = createSettingsEraser({
    repositories,
    plans,
    settings: { browsers: { erasePerson: async (addresses) => (calls.push(`browsers ${addresses}`), 1), countPerson: async () => 0 }, change: async () => calls.push("change"), exclusive: (run) => run() },
    accounts: { erasePerson: async (person) => accounts(person), countPerson: async () => 0 },
    linkedAccounts: { remove: async () => calls.push("linked") },
    store: { init: async () => ({ root: tenants, prefix: "" }), head: async () => git("rev-parse", "HEAD").trim() },
    audit: { redact: () => 0, record: () => {} },
    erasedEntries: { add: (person, commit) => erasedEntries.push([person.opaque, commit]), hold: () => {}, release: () => {} },
    broker: { forget: async () => (calls.push("broker"), { records: 0, entries: 0 }) },
    tenantNow: async () => tenant,
    configNow: async () => config,
    context: () => ({ svcState: join(state, "svc"), tenantId: "t" }),
    stateDir: state,
    dataDir,
    clientsDir: join(state, "clients"),
    fileOfCredential: () => null,
    ...(fetchFn ? { fetchFn } : {}),
    env,
  });
  return { erase, state, dataDir, git, calls, erasedEntries, env };
}

const STAFF = { access: { owner: "owner@example.com" }, roles: [{ name: "staff", members: [ada.email, "nada@example.com"] }] };

test("settings: a part that is switched off and still holds something of theirs is a failure; one that holds nothing of theirs is not spoken for", async (t) => {
  const r = settingsRig(t, { config: STAFF });
  const state = join(r.state, "svc", "vera", "t");
  mkdirSync(join(state, "pages"), { recursive: true });
  writeFileSync(join(state, "pages", "pages.json"), JSON.stringify({ pages: [{ userId: ada.userId }] }));
  mkdirSync(join(state, "watch"), { recursive: true });
  writeFileSync(join(state, "watch", "watch.json"), JSON.stringify({ watches: [{ userId: GRACE }] }));
  const results = await r.erase.erase(ada);
  assert.deepEqual(results.pages, { state: "failed", detail: "off" });
  assert.equal(results.watches, undefined);
  assert.equal(results.questions, undefined);

  rmSync(join(state, "pages", "pages.json"));
  assert.equal((await r.erase.erase(ada)).pages, undefined);

  // Refusals alone are a record too: the runs of somebody who was let through nowhere have only that log.
  mkdirSync(join(state, "sandbox-egress", "logs"), { recursive: true });
  writeFileSync(join(state, "sandbox-egress", "logs", `u-${ADA}.deny.log`), "refused\n");
  assert.deepEqual((await r.erase.erase(ada))["sandbox-logs"], { state: "failed", detail: "off" });
});

test("settings: accounts, then the configuration, then the records, and nothing after a part that failed", async (t) => {
  let proxy = () => {
    throw new Error("the subscription proxy does not answer");
  };
  const r = settingsRig(t, { config: STAFF, accounts: () => proxy() });

  const failedRun = await r.erase.erase(ada);
  assert.equal(failedRun["linked-accounts"].state, "failed");
  assert.equal(failedRun.roster.state, "failed");
  assert.deepEqual(r.calls, [`browsers ${ada.email}`]);
  assert.match(readFileSync(join(r.state, "note.json"), "utf8"), new RegExp(ada.email));

  r.calls.length = 0;
  proxy = () => ({ removed: 0, passedOn: 0, ungranted: 0 });
  const done = await r.erase.erase(ada);
  assert.equal(done.roster.state, "done");
  assert.equal(done.records.state, "done");
  assert.deepEqual(r.calls, [`browsers ${ada.email}`, "change", "broker"]);
  const note = readFileSync(join(r.state, "note.json"), "utf8");
  assert.doesNotMatch(note, /(?<![a-z])ada@example\.com/);
  assert.match(note, /nada@example\.com/);
});

test("settings: their own key is destroyed last, only once everything else of theirs is gone, and nobody else's", async (t) => {
  let proxy = () => {
    throw new Error("the subscription proxy does not answer");
  };
  const r = settingsRig(t, { config: STAFF, accounts: () => proxy(), tenant: { id: "t", servers: [], features: {}, credentials: {} } });
  const aad = (userId) => `t/own-keys/${userId}.anthropic`;
  const theirs = sealFor("theirs", { aad: aad(ADA), env: r.env, also: { email: ada.email } });
  const graces = sealFor("graces", { aad: aad(GRACE), env: r.env });

  assert.equal((await r.erase.erase(ada))["sealing-keys"].state, "failed");
  assert.equal(openSealed(theirs, { aad: aad(ADA), env: r.env }), "theirs", "kept while something of theirs may still need it");

  proxy = () => ({ removed: 0, passedOn: 0, ungranted: 0 });
  const done = await r.erase.erase(ada);
  assert.deepEqual(done["sealing-keys"], { state: "done", count: 1 });
  assert.throws(() => openSealed(theirs, { aad: aad(ADA), env: r.env }), /was destroyed/);
  assert.equal(openSealed(graces, { aad: aad(GRACE), env: r.env }), "graces");
  assert.equal((await r.erase.remaining(ada))["sealing-keys"], 0);
});

test("settings: what they shared and is still sealed with their key is moved off it before the key is destroyed", async (t) => {
  const shared = { id: "t", features: {}, credentials: { NOTES: "notes.token" }, servers: [{ name: "notes", auth: { kind: "token", ref: "NOTES" }, transport: { kind: "streamable-http", url: "https://notes.example.test/mcp" } }] };
  const r = settingsRig(t, { config: STAFF, tenant: shared });
  // Sealed while the connector was theirs; nothing has moved it since it became everybody's.
  const theirs = { ...shared, servers: [{ ...shared.servers[0], owner: ada.email }] };
  const file = join(r.env.VERA_CLIENTS_DIR, "t", "notes.token");
  writeVaultCredential(file, "still-used", { aad: "t/NOTES", tenant: theirs, env: r.env });

  assert.deepEqual((await r.erase.erase(ada))["sealing-keys"], { state: "done", count: 1 });
  assert.equal(readCredential(file, { aad: "t/NOTES", tenant: shared, env: r.env }), "still-used");
});

test("settings: the configuration's history holds the same commits after an erasure, and says it is kept", async (t) => {
  const r = settingsRig(t, { config: STAFF });
  const history = () => [r.git("rev-list", "--all"), r.git("reflog", "--all"), r.git("count-objects")];
  const before = history();
  const results = await r.erase.erase(ada);
  assert.deepEqual(history(), before);
  assert.deepEqual(results["config-history"], { state: "kept", detail: "history" });
  assert.deepEqual(r.erasedEntries, [[ada.opaque, r.git("rev-parse", "HEAD").trim()]], "remembered, so an undo cannot put them back");
});

test("settings: a Google account another connection also signs in to is not revoked, and that is not reported as done", async (t) => {
  const revoked = [];
  const tenant = { features: {}, credentials: {}, servers: [{ name: "mail-ada", owner: ada.email, hosted: { kind: "google-workspace" } }] };
  const r = settingsRig(t, { config: STAFF, tenant, fetchFn: async (_url, init) => (revoked.push(String(init.body)), { ok: true, status: 200 }) });
  for (const [home, account, token] of [["mail-ada", "shared@example.com", "t-shared"], ["mail-ada", "ada@example.com", "t-own"], ["mail-team", "shared@example.com", "t-team"]]) {
    mkdirSync(join(r.dataDir, "gws-accounts", home, "tokens"), { recursive: true });
    writeFileSync(join(r.dataDir, "gws-accounts", home, "tokens", `${account}.json`), JSON.stringify({ refresh_token: token }));
  }
  const results = await r.erase.erase(ada);
  assert.deepEqual(revoked, ["token=t-own"]);
  assert.deepEqual(results["linked-accounts"], { state: "kept", detail: "shared_provider", count: 1 });
  assert.equal(existsSync(join(r.dataDir, "gws-accounts", "mail-ada")), false);
  assert.equal(existsSync(join(r.dataDir, "gws-accounts", "mail-team")), true);
});

test("code: the hold is the account's and goes whole, though fewer addresses are sent when it is let go", () => {
  const state = {};
  const store = { state, update: (change) => change(state) };
  holdPerson({ store }, { userId: "u-ada", addresses: ["ada@example.com", "old@example.com"] });
  holdPerson({ store }, { userId: "u-bea", addresses: ["bea@example.com"] });
  assert.equal(isBeingErased(state, "Old@example.com"), true);

  holdPerson({ store }, { userId: "u-ada", addresses: [] }, { release: true });
  assert.equal(isBeingErased(state, "old@example.com"), false);
  assert.equal(isBeingErased(state, "ada@example.com"), false);
  assert.equal(isBeingErased(state, "bea@example.com"), true);
});

test("settings: their GitHub sign-in goes, and one GitHub did not take back is not reported as done", async (t) => {
  const asked = [];
  const repositories = { forgetPerson: async (userId, options) => (asked.push([userId, options]), { had: true, revoked: false, links: 1 }), countPerson: async () => 0 };
  const r = settingsRig(t, { config: STAFF, repositories });
  const results = await r.erase.erase(ada);
  assert.deepEqual(asked, [[ada.userId, { erase: true, opaque: ada.opaque }]]);
  assert.deepEqual(results["linked-accounts"], { state: "kept", detail: "not_revoked", count: 2 });
});

test("settings: with planning switched off their plans are erased from here", async (t) => {
  const erased = [];
  const plans = { erasePerson: async (userId) => (erased.push(userId), 2), find: async () => [] };
  const r = settingsRig(t, { config: STAFF, plans });
  const results = await r.erase.erase(ada);
  assert.deepEqual(erased, [ada.userId]);
  assert.deepEqual(results.plans, { state: "done", count: 2 });
  assert.equal((await r.erase.remaining(ada)).plans, 0);
});

test("settings: a team Google token file is found by the address its name encodes", async (t) => {
  const r = settingsRig(t, { config: STAFF, fetchFn: async () => ({ ok: true, status: 200 }) });
  mkdirSync(join(r.dataDir, "gws", "credentials"), { recursive: true });
  const file = join(r.dataDir, "gws", "credentials", "ada%2Bwork@example.com.json");
  writeFileSync(file, JSON.stringify({ refresh_token: "t-ada" }));

  await r.erase.erase({ ...ada, addresses: [...ada.addresses, "ada+work@example.com"] });
  assert.equal(existsSync(file), false);
});

test("settings: a run cut off after a shared account's file went still says its access stays", async (t) => {
  let cut = true;
  const tenant = { features: {}, credentials: {}, servers: [{ name: "mail-ada", owner: ada.email, hosted: { kind: "google-workspace" } }] };
  const fetchFn = async () => {
    if (cut) throw new Error("cut off");
    return { ok: true, status: 200 };
  };
  const r = settingsRig(t, { config: STAFF, tenant, fetchFn });
  const file = (...path) => join(r.dataDir, ...path);
  for (const [dir, account] of [[["gws", "credentials"], ada.email], [["gws-accounts", "mail-team", "tokens"], ada.email], [["gws-accounts", "mail-ada", "tokens"], "own@example.com"]]) {
    mkdirSync(file(...dir), { recursive: true });
    writeFileSync(file(...dir, `${account}.json`), JSON.stringify({ refresh_token: "t" }));
  }
  assert.equal((await r.erase.erase(ada))["linked-accounts"].state, "failed");
  assert.equal(existsSync(file("gws", "credentials", `${ada.email}.json`)), false);

  cut = false;
  assert.deepEqual((await r.erase.erase(ada))["linked-accounts"], { state: "kept", detail: "shared_provider", count: 1 });
  await r.erase.done(ada);
  assert.equal((await r.erase.erase(ada))["linked-accounts"].state, "nothing");
});

test("the reader drops a person's research reports and leaves the other person's", () => {
  const reports = createReports();
  reports.put({ userId: "u-ada", project: "p", repositories: [], findings: [] });
  const theirs = reports.put({ userId: "u-bea", project: "p", repositories: [], findings: [] });
  assert.equal(reports.erasePerson("u-ada"), 1);
  assert.equal(reports.countPerson("u-ada"), 0);
  assert.ok(reports.get(theirs, { userId: "u-bea", project: "p" }));
});

test("settings: their sign-in to the team Google server is revoked and its file removed, another person's stays", async (t) => {
  const revoked = [];
  const r = settingsRig(t, { config: STAFF, fetchFn: async (_url, init) => (revoked.push(String(init.body)), { ok: true, status: 200 }) });
  const file = (address) => join(r.dataDir, "gws", "credentials", `${address}.json`);
  mkdirSync(join(r.dataDir, "gws", "credentials"), { recursive: true });
  writeFileSync(file(ada.email), JSON.stringify({ refresh_token: "t-ada" }));
  writeFileSync(file("nada@example.com"), JSON.stringify({ refresh_token: "t-nada" }));

  const results = await r.erase.erase(ada);
  assert.deepEqual(revoked, ["token=t-ada"]);
  assert.equal(results["linked-accounts"].state, "done");
  assert.equal(existsSync(file(ada.email)), false);
  assert.equal(existsSync(file("nada@example.com")), true);
  assert.equal((await r.erase.remaining(ada))["linked-accounts"], 0);
});

test("while a person is erased no change names their address anew, an imported file included, and afterwards one may", async (t) => {
  const roles = "\nroles:\n  - { name: Administrators, admin: true, capabilities: {}, members: [admin@example.com] }\n  - { name: Support, capabilities: {}, members: [ada@example.com] }\n";
  const s = await makeSettings({ tenantText: (text) => `${text}${roles}` });
  t.after(s.cleanup);
  const text = () => readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  const members = async (value) => s.settings.change(ADMIN, { ops: [{ op: "set", path: ["roles", 1, "members"], value }], expectedRevision: (await s.settings.state(ADMIN)).revision });
  s.erasedEntries.hold({ opaque: ada.opaque, addresses: [ada.email, "old@example.com"] });

  await assert.rejects(members(["ada@example.com", "old@example.com"]), { status: 409, code: "erasing" });
  await assert.rejects(s.settings.importText(ADMIN, text().replace("members: [ada@example.com]", "members: [ada@example.com, Old@example.com]")), { status: 409, code: "erasing" });
  await members(["sid@example.com"]);

  s.erasedEntries.release(ada.opaque);
  await members(["sid@example.com", "old@example.com"]);
});

test("an undo cannot put back the entries of an erased account, and undoes everything else", async (t) => {
  const roles = "\nroles:\n  - { name: Administrators, admin: true, capabilities: {}, members: [admin@example.com] }\n  - { name: Support, capabilities: {}, members: [ada@example.com, sid@example.com] }\n";
  const s = await makeSettings({ tenantText: (text) => `${text}${roles}` });
  t.after(s.cleanup);
  const members = () => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8")).roles[1].members;
  const set = async (value) => s.settings.change(ADMIN, { ops: [{ op: "set", path: ["roles", 1, "members"], value }], expectedRevision: (await s.settings.state(ADMIN)).revision });
  const last = async () => (await s.settings.history(ADMIN)).entries[0].id;

  await set(["sid@example.com"]);
  const removal = await last();
  s.erasedEntries.add({ opaque: ada.opaque, addresses: ada.addresses }, removal);
  await assert.rejects(s.settings.undo(ADMIN, { commit: removal }), { status: 409, code: "erased" });
  assert.deepEqual(members(), ["sid@example.com"]);

  await set(["sid@example.com", "kim@example.com"]);
  await s.settings.undo(ADMIN, { commit: await last() });
  assert.deepEqual(members(), ["sid@example.com"]);
});

test("browser profiles: theirs are removed with their logins; one now mounted for another, and a shared one, stay", async (t) => {
  const file = join(temp(t), "browsers.json");
  writeFileSync(file, JSON.stringify({ "browser-ada": { owner: ada.email }, "browser-nada": { owner: "nada@example.com" }, "browser-moved": { owner: ada.email } }));
  const removed = [];
  const profiles = [["browser-ada", 9301], ["browser-nada", 9302], ["browser-team", 9303], ["browser-moved", 9304]];
  const adapter = {
    list: async () => ({ enabled: true, profiles: profiles.map(([name, port]) => ({ name, cdpUrl: `http://127.0.0.1:${port}` })) }),
    erase: async ({ name }) => removed.push(name),
  };
  const mount = { name: "browser-moved", owner: "nada@example.com", transport: { kind: "stdio", args: ["--browserUrl", "http://127.0.0.1:9304"] } };
  const browsers = createBrowsers({ file, audit: { record: () => {} }, tenantNow: async () => ({ servers: [mount] }), can: () => false, adapterFor: async () => adapter, current: async () => ({}), change: async () => {} });
  t.after(() => browsers.stop());
  assert.equal(await browsers.erasePerson(ada.addresses), 1);
  assert.deepEqual(removed, ["browser-ada"]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort(), ["browser-moved", "browser-nada"]);
});
