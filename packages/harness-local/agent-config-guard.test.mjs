import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentConfigChanges, dropAgentConfigChanges, isAgentConfigPath } from "./agent-config-guard.mjs";
import { git, realWorktree } from "./git-fixture.mjs";

const AUTHOR = ["-c", "user.name=Run Author", "-c", "user.email=run@example.test"];
const put = (wt, file, text) => {
  mkdirSync(dirname(join(wt, file)), { recursive: true });
  writeFileSync(join(wt, file), text);
};
const commit = (wt, message, ...files) => {
  git(wt, "add", ...files);
  git(wt, ...AUTHOR, "commit", "-q", "-m", message);
};

test("agent configuration is a name anywhere in the path, not a lookalike", () => {
  for (const path of [".mcp.json", ".claude/settings.json", ".omp/mcp.json", ".codex/config.toml", ".gemini/settings.json", "pkg/.mcp.json", "a/.claude/skills/x/SKILL.md"]) assert.equal(isAgentConfigPath(path), true, path);
  for (const path of ["mcp.json", "src/.mcpx.json", "docs/claude.md", ".claudeignore", "AGENTS.md", "src/codex/a.js", ".github/workflows/ci.yml"]) assert.equal(isAgentConfigPath(path), false, path);
});

test("a branch that changes no agent configuration finds none, whatever else it changes", () => {
  const f = realWorktree();
  try {
    put(f.wt, "src/a.js", "1\n");
    commit(f.wt, "add a", "src/a.js");
    put(f.wt, "src/untracked.js", "x\n");
    const found = agentConfigChanges(f.wt, { branch: "lor/lor-9" });
    assert.deepEqual(found.files, []);
    assert.equal(found.base.ref, "refs/heads/main", "no remote here: the local main is the base");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("committed, staged, edited and untracked agent configuration are all found, and the fingerprint follows their content", () => {
  const f = realWorktree();
  try {
    put(f.wt, ".mcp.json", '{"mcpServers":{}}\n');
    commit(f.wt, "add the servers", ".mcp.json");
    put(f.wt, ".claude/settings.json", "{}\n");
    put(f.wt, "pkg/.codex/config.toml", "x = 1\n");
    put(f.wt, "src/a.js", "1\n");
    const first = agentConfigChanges(f.wt, { branch: "lor/lor-9" });
    assert.deepEqual(first.files, [".claude/settings.json", ".mcp.json", "pkg/.codex/config.toml"]);
    assert.equal(agentConfigChanges(f.wt, { branch: "lor/lor-9" }).fingerprint, first.fingerprint, "the same content is the same fingerprint");
    put(f.wt, ".claude/settings.json", '{"hooks":{}}\n');
    assert.notEqual(agentConfigChanges(f.wt, { branch: "lor/lor-9" }).fingerprint, first.fingerprint, "an answer is for the content it was given for");
    rmSync(join(f.wt, ".claude"), { recursive: true });
    assert.deepEqual(agentConfigChanges(f.wt, { branch: "lor/lor-9" }).files, [".mcp.json", "pkg/.codex/config.toml"], "a file that is gone is not published");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("what an earlier push already published is not asked about again", () => {
  const f = realWorktree();
  try {
    put(f.wt, ".mcp.json", "{}\n");
    commit(f.wt, "add the servers", ".mcp.json");
    // The run's branch exists on the remote, at this commit.
    git(f.wt, "update-ref", "refs/remotes/origin/lor/lor-9", "HEAD");
    put(f.wt, "src/a.js", "1\n");
    commit(f.wt, "add a", "src/a.js");
    assert.deepEqual(agentConfigChanges(f.wt, { branch: "lor/lor-9" }).files, []);
    put(f.wt, ".mcp.json", '{"changed":true}\n');
    assert.deepEqual(agentConfigChanges(f.wt, { branch: "lor/lor-9" }).files, [".mcp.json"], "a new edit of it is");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("dropping takes the configuration out of the branch and out of the tree, and nothing else", () => {
  const f = realWorktree();
  try {
    put(f.wt, "src/a.js", "1\n");
    commit(f.wt, "add a", "src/a.js");
    put(f.wt, ".mcp.json", '{"mcpServers":{"x":{}}}\n');
    put(f.wt, ".claude/settings.json", "{}\n");
    put(f.wt, "src/b.js", "2\n");
    commit(f.wt, "add b and the config", ".mcp.json", ".claude/settings.json", "src/b.js");
    put(f.wt, ".gemini/settings.json", "{}\n"); // untracked
    put(f.wt, "src/c.js", "3\n"); // untracked, not configuration: stays
    const found = agentConfigChanges(f.wt, { branch: "lor/lor-9" });
    assert.deepEqual(found.files, [".claude/settings.json", ".gemini/settings.json", ".mcp.json"]);

    const out = dropAgentConfigChanges(f.wt, found);
    assert.equal(out.squashed, 2);
    assert.deepEqual(agentConfigChanges(f.wt, { branch: "lor/lor-9" }).files, []);
    for (const gone of [".mcp.json", ".claude/settings.json", ".gemini/settings.json"]) assert.equal(existsSync(join(f.wt, gone)), false, gone);
    assert.equal(readFileSync(join(f.wt, "src/b.js"), "utf8"), "2\n");
    assert.equal(readFileSync(join(f.wt, "src/c.js"), "utf8"), "3\n", "an untracked file that is not configuration is left as it was");
    assert.equal(git(f.wt, "rev-list", "--count", "main..HEAD").trim(), "1", "the commits since the base are one");
    assert.equal(git(f.wt, "rev-parse", "HEAD^").trim(), git(f.wt, "rev-parse", "main").trim());
    assert.deepEqual(git(f.wt, "ls-tree", "-r", "--name-only", "HEAD").trim().split("\n"), ["a.txt", "src/a.js", "src/b.js"]);
    assert.equal(git(f.wt, "log", "-1", "--format=%an <%ae>").trim(), "Run Author <run@example.test>", "the author is the run's");
    assert.match(git(f.wt, "log", "-1", "--format=%B"), /- add a\n- add b and the config\n\nAgent configuration dropped at the person's request: \.claude\/settings\.json, \.gemini\/settings\.json, \.mcp\.json/);
    assert.equal(git(f.wt, "status", "--porcelain").trim(), "?? src/c.js", "the index and the tree agree with the new HEAD");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("dropping puts back the version of a file the base has, and commits nothing when nothing was committed", () => {
  const f = realWorktree();
  try {
    put(f.wt, ".mcp.json", '{"base":true}\n');
    commit(f.wt, "the base has servers", ".mcp.json");
    git(f.repo, "update-ref", "refs/heads/main", git(f.wt, "rev-parse", "HEAD").trim());
    put(f.wt, ".mcp.json", '{"agent":true}\n');
    const found = agentConfigChanges(f.wt, { branch: "lor/lor-9" });
    assert.deepEqual(found.files, [".mcp.json"]);
    assert.equal(dropAgentConfigChanges(f.wt, found).squashed, 0, "nothing was committed: no commit is made");
    assert.equal(readFileSync(join(f.wt, ".mcp.json"), "utf8"), '{"base":true}\n');
    assert.equal(git(f.wt, "status", "--porcelain").trim(), "");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a branch with no base cannot be dropped from", () => {
  const f = realWorktree();
  try {
    assert.throws(() => dropAgentConfigChanges(f.wt, { base: null, files: [".mcp.json"] }), /no base/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
