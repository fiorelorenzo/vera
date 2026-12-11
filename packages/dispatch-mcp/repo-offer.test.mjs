// LOR-781: a repository an administrator added from Settings is offered to the roles chosen: `list_repos` and the repo check of a task show it to them, and to an
// administrator, and to nobody else. The tenant file is read afresh, so a change of who is offered a repository applies to the next call.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { repoSyncStateFile } from "./repo-sync.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USERS, writeTenant } from "./multi-user.fixture.mjs";

const home = mkdtempSync(join(tmpdir(), "dispatch-offer-"));
for (const name of ["widgets", "open", "hand-placed", "diary", "shared-diary"]) {
  const dir = join(home, "projects", name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
}
mkdirSync(join(home, ".cache/tmp"), { recursive: true });
const tenantDir = join(home, "tenant");
const dispatchLines = [
  `repoRoots: ["${join(home, "projects")}"]`,
  "repos:",
  "  - url: https://github.com/acme/widgets",
  "    roles: [team]",
  "  - url: https://github.com/acme/open",
  // LOR-940: personal ones, the second joined by two people.
  "  - url: https://github.com/acme/diary",
  "    owners: [alice@example.com]",
  "  - url: https://github.com/acme/shared-diary",
  "    owners: [alice@example.com, carol@example.com]",
];
writeTenant(tenantDir, { dispatch: dispatchLines });
Object.assign(process.env, { HOME: home, TMPDIR: join(home, ".cache/tmp"), ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_CLIENTS_DIR: join(home, "clients") });
// The tenant of the fixture has harness `local`: a real runner lists the folders, and nothing here starts an agent.
const dispatch = await import("./dispatch.mjs");
after(() => rmSync(home, { recursive: true, force: true }));

const caller = (who) => ({ userId: who.uid, email: who.email, via: "identity" });
const names = async (who) => (await dispatch.listTrackedRepos({ caller: who })).map((r) => r.repo);

test("list_repos shows a person the repositories offered to their role, an administrator every shared repository, and one nobody restricted everyone", async () => {
  assert.deepEqual(await names(caller(USERS.alice)), ["diary", "hand-placed", "open", "shared-diary", "widgets"], "Alice is in `team`, and owns two personal ones");
  assert.deepEqual(await names(caller(USERS.carol)), ["hand-placed", "open", "shared-diary"], "Carol is a member: `widgets` is not offered to her, and she joined `shared-diary`");
  assert.deepEqual(await names(caller(USERS.owner)), ["hand-placed", "open", "widgets"], "the owner is an administrator, offered every shared repository");
  assert.deepEqual(await names(undefined), ["diary", "hand-placed", "open", "shared-diary", "widgets"], "the host itself (the command line) sees all");
});

test("a personal repository is offered to its owners only, an administrator included", async () => {
  for (const who of [USERS.owner, USERS.bob, USERS.dan]) {
    const seen = await names(caller(who));
    assert.equal(seen.includes("diary"), false, `${who.email} is not offered diary`);
    assert.equal(seen.includes("shared-diary"), false, `${who.email} is not offered shared-diary`);
  }
});

test("a repository being removed is offered to nobody", async () => {
  const file = repoSyncStateFile(home);
  mkdirSync(join(home, ".local/state/assistant-repos"), { recursive: true });
  const record = (state) => writeFileSync(file, JSON.stringify({ version: 1, repos: { diary: { url: "https://github.com/acme/diary", state }, open: { url: "https://github.com/acme/open", state } } }));
  record("removing");
  assert.deepEqual(await names(caller(USERS.alice)), ["hand-placed", "shared-diary", "widgets"], "diary and open are on their way out");
  assert.deepEqual(await names(caller(USERS.owner)), ["hand-placed", "widgets"]);
  assert.deepEqual(await names(undefined), ["hand-placed", "shared-diary", "widgets"], "not even the host is offered them");
  record("ready");
  assert.deepEqual(await names(caller(USERS.alice)), ["diary", "hand-placed", "open", "shared-diary", "widgets"], "read at each call: once the folder is not leaving it is offered again");
  rmSync(file);
  assert.deepEqual(await names(caller(USERS.carol)), ["hand-placed", "open", "shared-diary"], "a missing record is no folder leaving");
});

test("who is offered a repository is read afresh at each call: a change made from Settings applies to the next one", async () => {
  const text = readFileSync(join(tenantDir, "tenant.yaml"), "utf8");
  // A change made from Settings applies to the next call: `widgets` is now offered to everyone.
  writeFileSync(join(tenantDir, "tenant.yaml"), text.replace(/ +roles: \[team\]\n/, ""));
  assert.deepEqual(await names(caller(USERS.carol)), ["hand-placed", "open", "shared-diary", "widgets"]);
  writeFileSync(join(tenantDir, "tenant.yaml"), text);
  assert.deepEqual(await names(caller(USERS.carol)), ["hand-placed", "open", "shared-diary"]);
});
