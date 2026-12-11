import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTenantText } from "./tenant.mjs";
import { coveredRepo, parseRepoUrl } from "./repo-url.mjs";

const FIXTURE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "tenant.homebase.fixture.yaml"), "utf8");

test("an https GitHub address is read into owner, repository and folder, in one canonical form", () => {
  for (const text of ["https://github.com/acme/widgets", "https://github.com/acme/widgets.git", "https://github.com/acme/widgets/", "  https://GitHub.com/acme/widgets  "]) {
    assert.deepEqual(parseRepoUrl(text), { ok: true, host: "github.com", owner: "acme", repo: "widgets", name: "widgets", url: "https://github.com/acme/widgets" }, text);
  }
  assert.equal(parseRepoUrl("https://github.com/acme/a.b_c-d.git").name, "a.b_c-d");
});

test("nothing else is an address: another scheme, host, user name, port, page, query or folder trick", () => {
  for (const text of [
    "http://github.com/acme/widgets",
    "git@github.com:acme/widgets.git",
    "ssh://git@github.com/acme/widgets",
    "git://github.com/acme/widgets",
    "file:///srv/repo",
    "https://gitlab.com/acme/widgets",
    "https://github.com.evil.example/acme/widgets",
    "https://evil.example/github.com/acme/widgets",
    "https://token@github.com/acme/widgets",
    "https://user:pw@github.com/acme/widgets",
    "https://github.com:444/acme/widgets",
    "https://github.com/acme",
    "https://github.com/acme/widgets/issues",
    "https://github.com/acme/widgets?tab=readme",
    "https://github.com/acme/widgets#readme",
    "https://github.com/acme/..",
    "https://github.com/acme/.",
    "https://github.com/../widgets",
    "https://github.com/acme/wid gets",
    "",
    "   ",
    null,
    7,
  ]) {
    assert.equal(parseRepoUrl(text).ok, false, String(text));
  }
});

test("the configured host is accepted beside GitHub and no other", () => {
  assert.equal(parseRepoUrl("https://ghe.example.com/acme/widgets", { host: "ghe.example.com" }).ok, true);
  assert.equal(parseRepoUrl("https://github.com/acme/widgets", { host: "ghe.example.com" }).ok, true);
  assert.equal(parseRepoUrl("https://other.example.com/acme/widgets", { host: "ghe.example.com" }).ok, false);
  assert.equal(parseRepoUrl("https://ghe.example.com/acme/widgets").ok, false, "not accepted unless the tenant names it");
});

test("the tenant file refuses a repository list that breaks the rule or repeats a folder", () => {
  const withRepos = (lines) => `${FIXTURE}\ndispatch:\n${lines}\n`;
  const issues = (text) => {
    try {
      parseTenantText(text, "tenant.yaml");
      return [];
    } catch (err) {
      return (err.issues ?? [{ message: err.message }]).map((i) => i.message);
    }
  };
  assert.deepEqual(issues(withRepos("  repos:\n    - url: https://github.com/acme/widgets")), []);
  assert.match(issues(withRepos("  repos:\n    - url: http://github.com/acme/widgets")).join("\n"), /only https/);
  assert.match(issues(withRepos("  repos:\n    - url: https://github.com/a/widgets\n    - url: https://github.com/b/widgets")).join("\n"), /already uses/);
  assert.match(issues(withRepos("  repoHost: Not A Host")).join("\n"), /host name/);
});

// LOR-813: the two keys the GitHub App replaced are not migrated: a file that names one does not load, and says what to delete.
const loadIssues = (text) => {
  try {
    parseTenantText(text, "tenant.yaml");
    return [];
  } catch (err) {
    return err.issues ?? [{ message: err.message }];
  }
};

test("a tenant file that still names dispatch.github or a repository's credential does not load, naming the key and what to delete", () => {
  const github = loadIssues(`${FIXTURE}\ndispatch:\n  github:\n    credential: CONN_GITHUB\n`);
  assert.equal(github.length, 1);
  assert.deepEqual(github[0].path, ["dispatch", "github"]);
  assert.match(github[0].message, /dispatch\.github was replaced by the GitHub App/);
  assert.match(github[0].message, /Delete the key dispatch\.github and the credential it names \("CONN_GITHUB"/);

  const repo = loadIssues(`${FIXTURE}\ndispatch:\n  repos:\n    - url: https://github.com/acme/widgets\n      credential: CONN_REPO_WIDGETS\n`);
  assert.equal(repo.length, 1);
  assert.deepEqual(repo[0].path, ["dispatch", "repos", 0, "credential"]);
  assert.match(repo[0].message, /dispatch\.repos\[0\]\.credential was replaced by the GitHub App/);
  assert.match(repo[0].message, /"CONN_REPO_WIDGETS"/);
  assert.deepEqual(loadIssues(`${FIXTURE}\ndispatch:\n  repos:\n    - url: https://github.com/acme/widgets\n`), [], "a repository with no key loads");
});

test("the invented fixtures and the example tenant load", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const file of [join(here, "tenant.homebase.fixture.yaml"), join(here, "tenant.acme.fixture.yaml"), join(here, "..", "..", "examples", "tenants", "example", "tenant.yaml")]) {
    assert.doesNotThrow(() => parseTenantText(readFileSync(file, "utf8"), file), file);
  }
});

test("a checkout is a repository of dispatch.repos by its own remotes, never by its folder's name", () => {
  const dispatch = { repos: [{ url: "https://github.com/acme/widgets" }, { url: "https://github.com/Acme/Gadgets" }] };
  assert.equal(coveredRepo(dispatch, ["https://github.com/acme/widgets.git"]).repo, "widgets");
  assert.equal(coveredRepo(dispatch, ["https://github.com/acme/gadgets"]).name, "Gadgets", "the same repository under another case is the listed one");
  assert.equal(coveredRepo(dispatch, ["https://github.com/someone-else/widgets"]), null, "a checkout that only carries a listed repository's name is not covered");
  assert.equal(coveredRepo(dispatch, ["git@github.com:acme/widgets.git", "/srv/widgets.git", ""]), null, "only an https remote counts");
  assert.equal(coveredRepo({ repos: [] }, ["https://github.com/acme/widgets"]), null);
  const ghe = { repoHost: "ghe.example.com", repos: [{ url: "https://ghe.example.com/acme/tools" }] };
  assert.equal(coveredRepo(ghe, ["https://ghe.example.com/acme/tools"]).host, "ghe.example.com");
  assert.equal(coveredRepo(ghe, ["https://github.com/acme/tools"]), null, "the same name on the other host is another repository");
});
