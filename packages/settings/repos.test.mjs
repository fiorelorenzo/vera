import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ADMIN, ALICE, BOB, EDITOR, NOBODY, READER, makeSettings } from "./test-support.mjs";

const config = (s) => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
const rejects = async (promise, { status, code }) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.status, status, `${err.status}: ${err.message}`);
    if (code) assert.equal(err.code, code);
    return true;
  });

test("a public repository is added by its address: one change to dispatch.repos, no restart, the folder is the dispatch service's to make", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const done = await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/widgets.git", shared: true });
  assert.deepEqual(done.repo, { name: "widgets", url: "https://github.com/acme/widgets", roles: null });
  assert.deepEqual(config(s).dispatch.repos, [{ url: "https://github.com/acme/widgets" }]);
  assert.equal(config(s).dispatch.branchPrefix, "dispatch", "the rest of dispatch is as it was");
  assert.equal(done.job.restart, "live", "a public repository restarts nothing");
  const second = await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/gadgets", shared: true });
  assert.equal(second.repo.name, "gadgets");
  assert.equal(config(s).dispatch.repos.length, 2);
});

test("only an https address of a GitHub repository, or of the one host the operator configured, is accepted; nothing is written for the rest", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const head = await s.store.head();
  for (const url of [
    "http://github.com/acme/widgets",
    "git@github.com:acme/widgets.git",
    "ssh://git@github.com/acme/widgets",
    "https://gitlab.com/acme/widgets",
    "https://github.com.evil.example/acme/widgets",
    "https://user:pw@github.com/acme/widgets",
    "https://github.com:8443/acme/widgets",
    "https://github.com/acme",
    "https://github.com/acme/widgets/tree/main",
    "https://github.com/acme/widgets?x=1",
    "https://ghe.example.com/acme/widgets",
    "file:///etc/passwd",
    "",
    42,
  ]) {
    await rejects(s.settings.repos.add(ADMIN, { url }), { status: 422, code: "invalid" });
  }
  assert.equal(await s.store.head(), head, "nothing was committed");
  assert.equal(config(s).dispatch.repos, undefined);

  // The operator's one host (`dispatch.repoHost`, not editable from here) is accepted beside GitHub.
  appendFileSync(join(s.dir, "tenant.yaml"), "  repoHost: ghe.example.com\n");
  const ok = await s.settings.repos.add(ADMIN, { url: "https://ghe.example.com/acme/widgets", shared: true });
  assert.equal(ok.repo.url, "https://ghe.example.com/acme/widgets");
  const view = await s.settings.repos.list(ADMIN);
  assert.equal(view.extraHost, "ghe.example.com");
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["dispatch", "repoHost"], value: "evil.example.com" }] }), { status: 403 });
});

test("a repository whose folder name is taken is refused, and a hand-written address that breaks the rule stops the whole file", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/widgets", shared: true });
  await rejects(s.settings.repos.add(ADMIN, { url: "https://github.com/other/widgets", shared: true }), { status: 409, code: "conflict" });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["dispatch", "repos"], value: { url: "http://github.com/a/b" } }] }), { status: 422 });
});

test("without the capability nothing is read, added or removed", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/widgets", shared: true });
  const head = await s.store.head();
  for (const who of [READER, NOBODY]) {
    await rejects(s.settings.repos.add(who, { url: "https://github.com/acme/gadgets" }), { status: 403 });
    await rejects(s.settings.repos.remove(who, "widgets"), { status: 403 });
  }
  await rejects(s.settings.repos.list(NOBODY), { status: 403 });
  assert.equal(await s.store.head(), head);
  assert.equal(config(s).dispatch.repos.length, 1);
  const view = await s.settings.repos.list(READER);
  assert.equal(view.canAdd, false, "a reader sees the list and is told why it cannot add");
});

test("removing a repository is one action, by the one who may change settings", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/secret", shared: true });
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/widgets", shared: true });
  await rejects(s.settings.repos.remove(ADMIN, "nothere"), { status: 404 });
  await rejects(s.settings.repos.remove(READER, "secret"), { status: 403 });
  assert.equal(config(s).dispatch.repos.length, 2);
  const removed = await s.settings.repos.remove(EDITOR, "secret");
  assert.equal(removed.removed, "secret");
  assert.deepEqual(config(s).dispatch.repos, [{ url: "https://github.com/acme/widgets" }]);
  // The last one leaves a valid, empty list.
  await s.settings.repos.remove(EDITOR, "widgets");
  assert.deepEqual(config(s).dispatch.repos, []);
  assert.deepEqual((await s.settings.repos.list(ADMIN)).repos, []);
});

test("the list says how each repository stands from the dispatch service, and says it does not know when it cannot ask", async (t) => {
  const s = await makeSettings({
    dispatchStatus: async () => ({ enabled: true, repos: [{ name: "widgets", url: "https://github.com/acme/widgets", state: "failed", error: { code: "auth", message: "x" }, fetchedAt: null }, { name: "old", url: "https://github.com/acme/old", state: "removing", error: { code: "busy", message: "y" }, fetchedAt: null }] }),
  });
  t.after(s.cleanup);
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/widgets", shared: true });
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/gadgets", shared: true });
  const view = await s.settings.repos.list(ADMIN);
  assert.equal(view.statusKnown, true);
  assert.deepEqual(view.repos.map((r) => [r.name, r.state]), [["widgets", "failed"], ["gadgets", "unknown"], ["old", "removing"]]);
  assert.equal(view.repos[0].error.code, "auth");

  const down = await makeSettings({ dispatchStatus: async () => null });
  t.after(down.cleanup);
  await down.settings.repos.add(ADMIN, { url: "https://github.com/acme/widgets", shared: true });
  const unknown = await down.settings.repos.list(ADMIN);
  assert.equal(unknown.statusKnown, false);
  assert.equal(unknown.repos[0].state, "unknown");
  assert.deepEqual(readdirSync(down.dir).includes("repos"), false);
});

test("the token connection and a repository's own key of the releases before the GitHub App cannot come back: a change that writes either is refused, naming what replaced it", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const head = await s.store.head();
  const keyed = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["dispatch", "repos"], value: [{ url: "https://github.com/acme/widgets", credential: "CONN_REPO_WIDGETS" }] }] }).catch((err) => err);
  assert.ok([403, 422].includes(keyed.status), `${keyed.status}: ${keyed.message}`);
  assert.match(JSON.stringify(keyed.problems ?? keyed.message), /GitHub App|dispatch\.repos\[0\]\.credential|not in credentials/);
  const connected = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["dispatch", "github"], value: { credential: "CONN_GITHUB" } }] }).catch((err) => err);
  assert.ok([403, 422].includes(connected.status), `${connected.status}: ${connected.message}`);
  assert.equal(await s.store.head(), head, "nothing was committed");
});

// LOR-940: repositories each person's own.
test("an administrator's add with shared: true and no roles makes an entry for every role, not a personal one", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/widgets", shared: true });
  await s.settings.repos.add(ADMIN, { urls: ["https://github.com/acme/gadgets"], shared: true });
  assert.deepEqual(config(s).dispatch.repos, [{ url: "https://github.com/acme/widgets" }, { url: "https://github.com/acme/gadgets" }]);
  const view = await s.settings.repos.list(BOB);
  assert.deepEqual(view.repos.map((r) => [r.name, r.mine]), [["widgets", false], ["gadgets", false]], "offered to everyone");
  // Without shared the same call is the administrator's own.
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/mine" });
  assert.deepEqual(config(s).dispatch.repos.at(-1), { url: "https://github.com/acme/mine", owners: ["admin@example.com"] });
});

test("a member adds two repositories in one change and is their owner", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const before = (await s.store.history({ limit: 50 })).length;
  const done = await s.settings.repos.add(ALICE, { urls: ["https://github.com/acme/widgets", "https://github.com/acme/gadgets.git"] });
  assert.deepEqual(done.repos.map((repo) => repo.name), ["widgets", "gadgets"]);
  assert.deepEqual(config(s).dispatch.repos, [
    { url: "https://github.com/acme/widgets", owners: ["alice@example.com"] },
    { url: "https://github.com/acme/gadgets", owners: ["alice@example.com"] },
  ]);
  const after = await s.store.history({ limit: 50 });
  assert.equal(after.length, before + 1, "one change for both");
  assert.equal(after[0].personal, true, "made as a person's own, so it is theirs to undo");
  const mine = await s.settings.repos.list(ALICE);
  assert.deepEqual(mine.repos.map((r) => [r.name, r.mine, r.owners]), [["widgets", true, ["alice@example.com"]], ["gadgets", true, ["alice@example.com"]]]);
  assert.equal(mine.canAdd, true);
  assert.equal(mine.canShare, false);
  // Nothing is judged by settings.write: she holds only dispatch.use. A second person joins an entry the first made, and is shown only themselves.
  await s.settings.repos.add(BOB, { url: "https://github.com/acme/widgets" });
  assert.deepEqual(config(s).dispatch.repos[0].owners, ["alice@example.com", "bob@example.com"]);
  assert.deepEqual((await s.settings.repos.list(BOB)).repos.map((r) => [r.name, r.owners]), [["widgets", ["bob@example.com"]]], "Bob is shown his own and never who else owns it");
  assert.deepEqual((await s.settings.repos.list(ALICE)).repos[0].owners, ["alice@example.com"]);
  // A repository already theirs, or an address that is not one, changes nothing and refuses the whole request.
  const head = await s.store.head();
  await rejects(s.settings.repos.add(ALICE, { urls: ["https://github.com/acme/new", "https://github.com/acme/widgets"] }), { status: 409, code: "already" });
  await rejects(s.settings.repos.add(ALICE, { urls: ["https://github.com/acme/new", "http://github.com/acme/other"] }), { status: 422, code: "invalid" });
  assert.equal(await s.store.head(), head, "entry unchanged");
  // Without repositories.add nothing is added, and a shared add still takes settings.write.
  await rejects(s.settings.repos.add(READER, { url: "https://github.com/acme/new" }), { status: 403 });
  await rejects(s.settings.repos.add(ALICE, { url: "https://github.com/acme/new", shared: true }), { status: 403 });
  await rejects(s.settings.repos.add(ALICE, { url: "https://github.com/acme/new", roles: ["member"], shared: true }), { status: 403 });
  await rejects(s.settings.repos.add(ADMIN, { url: "https://github.com/acme/new", roles: ["member"] }), { status: 422, code: "invalid" });
});

test("adding a repository shared with roles is refused with code shared, and with code already when it is offered to the caller", async (t) => {
  const s = await makeSettings({ tenantText: (text) => `${text}\nroles:\n  - name: ops\n    members: [ops@example.com]\n    grants: [dispatch.use]\n    voices: [chat]\n    capabilities: {}\n` });
  t.after(s.cleanup);
  const roleName = "ops";
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/secret", roles: [roleName], shared: true });
  const head = await s.store.head();
  const refused = await s.settings.repos.add(ALICE, { url: "https://github.com/acme/secret" }).catch((err) => err);
  assert.equal(refused.status, 409);
  assert.equal(refused.code, "shared");
  assert.match(refused.message, /An administrator shares this repository with some roles; ask them for access/);
  assert.equal(await s.store.head(), head, "entry unchanged");
  assert.deepEqual(config(s).dispatch.repos.find((entry) => entry.url.endsWith("/secret")).roles, [roleName]);
  // A shared repository offered to everyone is already hers.
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/open", shared: true });
  await rejects(s.settings.repos.add(ALICE, { url: "https://github.com/acme/open" }), { status: 409, code: "already" });
});

test("an administrator sees another person's repository by name and owners only and cannot remove it or change who is offered it", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await s.settings.repos.add(ALICE, { url: "https://github.com/acme/diary" });
  await s.settings.repos.add(ADMIN, { url: "https://github.com/acme/open", shared: true });
  const seen = await s.settings.repos.list(ADMIN);
  assert.deepEqual(seen.repos.find((r) => r.name === "diary"), { name: "diary", owners: ["alice@example.com"], personal: true, mine: false });
  assert.equal(seen.repos.find((r) => r.name === "open").mine, false);
  assert.equal(JSON.stringify(seen).includes("github.com/acme/diary"), false, "its address is not told");
  const state = await s.settings.state(ADMIN);
  assert.equal(JSON.stringify(state).includes("github.com/acme/diary"), false, "nor in the configuration the administrator reads");
  assert.equal(JSON.stringify(state).includes("github.com/acme/open"), true);
  // A person who may read nothing is told nothing of it, and cannot tell it from a name that is not there.
  assert.deepEqual((await s.settings.repos.list(BOB)).repos.map((r) => r.name), ["open"]);
  const head = await s.store.head();
  await rejects(s.settings.repos.remove(ADMIN, "diary"), { status: 403 });
  await rejects(s.settings.repos.remove(BOB, "diary"), { status: 404 });
  await rejects(s.settings.repos.setRoles(ADMIN, "diary", { roles: null }), { status: 403 });
  // Not through the general change either: the entry is not theirs to touch.
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["dispatch", "repos", 0] }] }), { status: 403 });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["dispatch", "repos", 0, "owners"], value: ["admin@example.com"] }] }), { status: 403 });
  assert.equal(await s.store.head(), head, "nothing was committed");
});

test("the last owner leaving removes the entry; an owner leaving keeps it for the others", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await s.settings.repos.add(ALICE, { url: "https://github.com/acme/widgets" });
  await s.settings.repos.add(BOB, { url: "https://github.com/acme/widgets" });
  await s.settings.repos.add(BOB, { url: "https://github.com/acme/gadgets" });
  const left = await s.settings.repos.remove(ALICE, "widgets");
  assert.equal(left.removed, "widgets");
  assert.deepEqual(config(s).dispatch.repos, [{ url: "https://github.com/acme/widgets", owners: ["bob@example.com"] }, { url: "https://github.com/acme/gadgets", owners: ["bob@example.com"] }]);
  await rejects(s.settings.repos.remove(ALICE, "widgets"), { status: 404 });
  await s.settings.repos.remove(BOB, "widgets");
  assert.deepEqual(config(s).dispatch.repos, [{ url: "https://github.com/acme/gadgets", owners: ["bob@example.com"] }]);
  await s.settings.repos.remove(BOB, "gadgets");
  assert.deepEqual(config(s).dispatch.repos, []);
});
