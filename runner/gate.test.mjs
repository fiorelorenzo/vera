// What the gate refuses and what it lets a run do, and the checkout preparation that goes with it. No omp needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { judge } from "./gate.mjs";
import { watchdogYml } from "./policy.mjs";
import { hideHarnessFiles, INSTRUCTIONS_LIMIT, repositoryInstructions, RunRefused } from "./run.mjs";

const root = mkdtempSync(join(tmpdir(), "vera-gate-"));
after(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

const worktree = join(root, "work");
mkdirSync(worktree);
git(worktree, "init", "-q", "-b", "card/1");
const policy = { worktree, branch: "card/1", home: join(root, "run", "home"), protected: [join(root, "run", "sessions")] };
const bash = (command, extra = {}) => judge("bash", { command, ...extra }, policy);

test("a run pushes its own branch, by name", () => {
  for (const command of ["git push -u origin card/1", "git push origin HEAD:refs/heads/card/1", "git push --force-with-lease origin card/1", "git add -A && git commit -m 'x; y' && git push origin card/1", "cd sub && git push origin card/1", "git switch main && git merge card/1 && git push origin card/1"]) {
    assert.equal(bash(command), null, command);
  }
  // Where the output goes is no argument of the push.
  for (const command of ["git push origin card/1 2>&1", "git push origin card/1 2>&1 | tail -5", "git push -u origin card/1 > push.log 2>&1", "git push origin card/1 2>/dev/null", "git push origin card/1 &>/dev/null", "git push origin card/1 >&2", "git push origin card/1>>push.log"]) {
    assert.equal(bash(command), null, command);
  }
});

test("nothing else is pushed, however the command is written", () => {
  for (const command of [
    // What these update depends on the branch checked out when they run, which the line itself changes.
    "git switch main && git merge card/1 && git push",
    "git checkout main && git push origin HEAD",
    "git push",
    "git push origin",
    "git push origin HEAD",
    "git remote set-url origin https://example.com/other.git && git push origin card/1",
    "git config remote.origin.push refs/heads/card/1:refs/heads/main",
    "git push origin main",
    "git push origin card/1:main",
    "git push origin card/1 main",
    "git push origin :card/1",
    "git push --all",
    "git push --force origin card/1",
    "git push --delete origin card/1",
    "git push https://example.com/other.git card/1",
    "git push git@example.com:acme/other.git",
    "git -c remote.origin.pushurl=https://example.com/x.git push",
    "git -C /tmp/elsewhere push",
    "GIT_SSH_COMMAND=ssh git push origin main",
    "true; git push origin main",
    "echo $(git push origin main)",
    "bash -c 'git push origin main'",
    "timeout 60 git push origin main",
    "printf main | xargs git push origin",
    "git push origin main 2>&1",
    "git push origin card/1 2>&1 main",
    "git push origin card/1 > main main",
    "git push origin 2>&1",
    "diff <(git push origin main) out.log",
    "echo x > out.log; git push origin main",
  ]) assert.match(bash(command) ?? "", /publishes|push/, command);
});

test("a run does not merge and does not update omp", () => {
  assert.match(bash("gh pr merge 12 --merge"), /merge/);
  assert.match(bash("gh api -X PUT repos/acme/homebase/pulls/12/merge"), /merge/);
  assert.match(bash("gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'"), /merge/);
  assert.match(bash("gh api graphql -F query=@- <<< 'mutation{mergePullRequest(input:{pullRequestId:1}){clientMutationId}}'"), /merge/);
  assert.match(bash(`gh api graphql --input - <<<'{"query":"mutation{updateRef}"}'`), /merge/);
  assert.match(bash("omp update"), /pinned/);
  assert.equal(bash("gh pr create --fill && gh pr view 12 && git merge origin/main"), null);
});

test("credentials and the run's own files are not read or written, through a tool or a command", () => {
  for (const command of ["cat ~/.ssh/id_ed25519", "cat $HOME/.netrc", `tar czf out.tgz ${policy.home}/.aws`, `ls ${policy.protected[0]}`, "cat /proc/self/environ", "echo x >~/.npmrc", "cat --file=/run/secrets/token"]) {
    assert.match(bash(command) ?? "", /credentials/, command);
  }
  assert.match(judge("read", { path: `${policy.home}/.omp/agent/models.yml:1-20` }, policy), /credentials/);
  assert.match(judge("edit", { edits: [{ path: "~/.gitconfig" }, { path: "~/.ssh/config" }] }, policy), /credentials/);
  for (const [tool, input] of [["read", { path: "src/a.mjs:raw" }], ["read", { path: "skill://x" }], ["grep", { path: "/usr/lib", pattern: "x" }], ["write", { path: join(worktree, ".env.example") }]]) {
    assert.equal(judge(tool, input, policy), null, JSON.stringify(input));
  }
});

test("a link in the worktree is read as what it points at", () => {
  symlinkSync("/proc/self/environ", join(worktree, "env"));
  symlinkSync(join(policy.home, ".ssh", "id_ed25519"), join(worktree, "key"));
  for (const command of ["cat env", "cat ./env", "base64 key", "echo x > key"]) assert.match(bash(command) ?? "", /credentials/, command);
  assert.match(judge("read", { path: "env" }, policy), /credentials/);
  assert.match(judge("write", { path: join(worktree, "key") }, policy), /credentials/);
});

test("a run's instructions are the repository's own files and imports, and nothing an import or a link leads to outside the worktree", () => {
  const repo = join(root, "imports");
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(root, "outside.txt"), "not the repository's\n");
  git(repo, "init", "-q", "-b", "card/1");
  assert.equal(repositoryInstructions(repo), "");

  writeFileSync(join(repo, "AGENTS.md"), "\uFEFFRead @docs/rules.md first, @../outside.txt and @/proc/self/environ.\n@linked.md @~/outside.txt\n");
  symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"));
  symlinkSync(join(root, "outside.txt"), join(repo, "linked.md"));
  writeFileSync(join(repo, "docs", "rules.md"), Buffer.from("\uFEFFRules in UTF-16.\n@more.md\n@../../outside.txt\n", "utf16le"));
  writeFileSync(join(repo, "docs", "more.md"), "Two files deep.\0\n");
  writeFileSync(join(repo, "docs", "AGENTS.md"), "Of the folder alone.\n");
  const text = repositoryInstructions(repo);
  assert.deepEqual(text.match(/^## .+$/gm), ["## AGENTS.md", "## docs/rules.md", "## docs/more.md"]);
  assert.ok(text.includes("Read @docs/rules.md first, @../outside.txt and @/proc/self/environ."), "an import stays as it is written");
  assert.ok(text.includes("Rules in UTF-16.") && text.includes("Two files deep."));
  assert.ok(!text.includes("not the repository's") && !text.includes("\uFEFF") && !text.includes("\0"));
  assert.match(text, /read them before you work in one: docs\/AGENTS\.md\./);
  assert.ok(!text.includes("Of the folder alone."));

  writeFileSync(join(repo, "docs", "more.md"), "x".repeat(INSTRUCTIONS_LIMIT + 1));
  const bounded = repositoryInstructions(repo);
  assert.ok(Buffer.byteLength(bounded) < INSTRUCTIONS_LIMIT);
  assert.match(bounded, /Too large to be here.*docs\/more\.md/);

  // The clone's own configuration can hold a token.
  writeFileSync(join(repo, ".git", "config"), "# a-token\n", { flag: "a" });
  // Thousands of empty files: nothing to read, and a heading each, past what one argument of a command line takes.
  mkdirSync(join(repo, "many"));
  const names = Array.from({ length: 4000 }, (_, index) => `many/${"n".repeat(40)}${index}.md`);
  for (const name of names) writeFileSync(join(repo, name), "");
  writeFileSync(join(repo, "AGENTS.md"), `@.git/config\n${names.map((name) => `@${name}`).join("\n")}\n`, { flag: "a" });
  const many = repositoryInstructions(repo);
  assert.ok(!many.includes("a-token"));
  assert.ok(Buffer.byteLength(many) < 128 * 1024, `${Buffer.byteLength(many)} bytes`);
});

test("the harness files the run is started without are not written while it runs", () => {
  for (const command of ["mkdir .omp", "echo 'tools: {}' > .omp/config.yml", "cp x WATCHDOG.yml", "tee packages/a/.omp/settings.json"]) assert.match(bash(command) ?? "", /harness/, command);
  assert.match(judge("write", { path: ".omp/config.yml" }, policy), /harness/);
  assert.match(judge("edit", { path: join(worktree, "WATCHDOG.md") }, policy), /harness/);
  assert.equal(bash("git show HEAD:.omp/config.yml"), null);
});

test("the tools that run code out of the gate's sight are refused", () => {
  for (const tool of ["eval", "computer", "browser", "debug"]) assert.match(judge(tool, {}, policy), /gate cannot see/);
});

test("a reviewer only reads", () => {
  assert.throws(() => watchdogYml([{ name: "eager", tools: ["read", "bash"] }]), /may only read, not bash/);
});

test("the harness files of a repository leave the checkout without leaving git, and an untracked copy refuses the run", () => {
  const repo = join(root, "repo");
  for (const [path, content] of [[".omp/config.yml", "a: 1\n"], ["packages/a/.omp/config.yml", "a: 1\n"], ["WATCHDOG.yml", "a: 1\n"], ["src/app.mjs", "export {};\n"]]) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git(repo, "init", "-q", "-b", "card/1");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  hideHarnessFiles(repo);
  assert.deepEqual([".omp", "packages/a/.omp", "WATCHDOG.yml", "src/app.mjs"].map((path) => existsSync(join(repo, path))), [false, false, false, true]);
  assert.equal(git(repo, "status", "--porcelain"), "");
  writeFileSync(join(repo, "WATCHDOG.md"), "x\n");
  assert.throws(() => hideHarnessFiles(repo), (error) => error instanceof RunRefused && /WATCHDOG\.md/.test(error.message));
});
