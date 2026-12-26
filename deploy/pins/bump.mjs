#!/usr/bin/env node
// The manual pin bumps: for every tool `deploy/pins/manifest.json` lists, finds its newest release and, when it is newer than the pin on main, opens ONE pull request that
// moves the pin (and its checksum or digest) in every file that carries it, so CI and the proofs run on the change. Nothing is applied to an installation: a bump is a proposal until a
// person merges it and a release carries it. Run by hand with the local `gh` login when a Vera release is being prepared, never on a schedule; `docs/develop/pins.md`, "Pins", is the how-to.
//
//   node deploy/pins/bump.mjs [--tool <id>]... [--dry-run] [--card LOR-n] [--base main] [--github-repo owner/name]
//
//   --tool          only these tools (repeatable); default every tool of the manifest
//   --dry-run       resolve and report, build no branch and touch no pull request
//   --card          REQUIRED unless --dry-run: the card the pull request's last line names (pr_lint requires one)
//   --base          the branch the pull requests are built on and target (default main)
//   --github-repo   the repository the pull requests are in (default the `origin` remote); pull requests are opened with the local `gh` login
//
// Per tool, in this order of decisions: the pin on `origin/<base>` is read from its files; the newest release is resolved (a release whose files or image are not published yet is
// skipped this week); a tool that is not behind opens nothing, and closes an open bump pull request that has become empty; a pull request closed without merging for exactly this
// version is a decision and is not opened again; an open pull request of the tool (branch `bump/<id>-*`) is reused, rebuilt on the current base and force-pushed, unless a person has
// added a commit of their own to its branch, in which case it is left alone. The title and body are checked with `.github/kit/bin/pr_lint.py` before anything is sent.
// Exit 1 when a tool failed (an unreachable origin, a pattern that no longer matches its file): the other tools are still done.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadManifest, toolsOf, validate } from "./manifest.mjs";
import { branchName, branchPrefix, isBranchOf, BRANCH_PREFIX, prBody, prTitle } from "./pr-text.mjs";
import { createResolver, NotPublished } from "./sources.mjs";
import { readPins, rewritePins } from "./sites.mjs";
import { compareVersions } from "./versions.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "..", "..");

/** The identity of the commits this script writes: a branch whose commits are all this one's has had no hand on it. */
export const BOT = { name: "github-actions[bot]", email: "41898282+github-actions[bot]@users.noreply.github.com" };

function makeGit(root) {
  const run = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const git = (args) => {
    const r = run(args);
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout.trim();
  };
  git.ok = (args) => run(args).status === 0;
  git.maybe = (args) => {
    const r = run(args);
    return r.status === 0 ? r.stdout.trim() : null;
  };
  return git;
}

/** The pull requests of the repository through `gh`, which reads its token from GH_TOKEN. */
export function makeGh(repo) {
  const run = (args) => {
    const r = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")}: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout.trim();
  };
  const gh = (args) => run([...args, "-R", repo]);
  const withBody = (body, fn) => {
    const dir = mkdtempSync(join(tmpdir(), "pin-bump-"));
    try {
      writeFileSync(join(dir, "body.md"), body);
      return fn(join(dir, "body.md"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return {
    async openPrs() {
      return JSON.parse(gh(["pr", "list", "--state", "open", "--limit", "200", "--json", "number,title,body,headRefName,url"]));
    },
    /** Whether a pull request of the tool's branches with exactly this title was closed without merging: the title says the version, and a reused branch keeps the name of the first one. */
    async closedUnmerged({ prefix, title }) {
      return JSON.parse(gh(["pr", "list", "--state", "closed", "--limit", "100", "--json", "title,headRefName,mergedAt"])).some((pr) => pr.headRefName.startsWith(prefix) && pr.title === title && !pr.mergedAt);
    },
    async create({ title, body, head, base }) {
      return withBody(body, (file) => gh(["pr", "create", "--base", base, "--head", head, "--title", title, "--body-file", file]));
    },
    async edit(number, { title, body }) {
      // REST, which needs the pull-request permission and nothing else: `gh pr edit` also reads the pull request's projects through GraphQL.
      withBody(body, (file) => run(["api", "--method", "PATCH", `repos/${repo}/pulls/${number}`, "-f", `title=${title}`, "-F", `body=@${file}`]));
    },
    async close(number, comment) {
      gh(["pr", "close", String(number), "--comment", comment]);
    },
  };
}

/** Checks a title and body with the kit's own linter; throws with what it said. */
export function lintPr(root) {
  return async (title, body) => {
    const dir = mkdtempSync(join(tmpdir(), "pin-lint-"));
    try {
      writeFileSync(join(dir, "body.md"), body);
      const r = spawnSync("python3", [join(root, ".github/kit/bin/pr_lint.py"), "--repo", root, "--title", title, "--body-file", join(dir, "body.md")], { encoding: "utf8" });
      if (r.status !== 0) throw new Error(`pr_lint refuses the text it was about to send:\n${r.stdout}${r.stderr}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function runPost(argv, cwd) {
  const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${argv.join(" ")} (in ${cwd}) failed: ${(r.stderr || r.stdout).trim().slice(-600)}`);
}

/** Whether the newest release is a move: a newer version, or for a floating tag another digest. A release older than the pin is never one. */
export function isNewer(current, latest) {
  if (latest.version === null) return current.values.digest !== latest.values.digest;
  return compareVersions(latest.version, current.values.version) > 0;
}

const LEFTOVER_EXCLUDES = [":(exclude)docs/develop/decisions.md", ":(exclude)*lock*", ":(exclude)*.fixture.json"];

/** GitHub stores a body with the line ends it was given or its own; a comparison does not care. */
const normal = (text) => String(text ?? "").replace(/\r\n/g, "\n").trimEnd();

/** The lines of docs, the code, deploy and the workflows that still say `needle`, as `path:line: text`, at most `max`. */
function leftoversOf(git, needle, max = 10) {
  const out = git.maybe(["grep", "-nIF", "-e", needle, "--", "docs", "src", "guard", "connect", "runner", "tools", "sidecars", "deploy", ".github", ...LEFTOVER_EXCLUDES]);
  if (!out) return [];
  const lines = out.split("\n");
  const shown = lines.slice(0, max).map((l) => (l.length > 160 ? `${l.slice(0, 157)}...` : l));
  return lines.length > max ? [...shown, `... and ${lines.length - max} more`] : shown;
}

export async function runBumps({ root = REPO_ROOT, manifest, resolve, gh, lint, only = [], dryRun = false, base = "main", card, log = console.log, post = runPost }) {
  if (!dryRun && !card) throw new Error("--card LOR-n is required: the pull request's last line names a card (use --dry-run to only see what is behind)");
  const git = makeGit(root);
  const baseRef = `origin/${base}`;
  if (git(["status", "--porcelain"])) throw new Error("the working tree is not clean: a bump is built on a branch of its own and would take the changes with it");
  const tools = toolsOf(manifest);
  const unknown = only.filter((id) => !tools.some((t) => t.id === id));
  if (unknown.length) throw new Error(`no such tool in the manifest: ${unknown.join(", ")}`);
  git(["fetch", "--quiet", "origin"]);
  const startedOn = git(["rev-parse", "HEAD"]);
  const open = (await gh.openPrs()).filter((pr) => pr.headRefName.startsWith(BRANCH_PREFIX));
  const results = [];

  async function bump(tool) {
    const current = readPins(tool, root);
    let latest;
    try {
      latest = await resolve(tool);
    } catch (e) {
      if (e instanceof NotPublished) return { tool: tool.id, status: "pending", detail: e.message };
      throw e;
    }
    const existing = open.find((pr) => isBranchOf(tool, pr.headRefName));
    const from = current.values.version ?? `sha256:${current.values.digest.slice(0, 12)}`;
    if (!isNewer(current, latest)) {
      if (existing && !dryRun) {
        await gh.close(existing.number, `${tool.id} is at ${from} on ${base}, which is the newest release: this pull request has nothing left to move.`);
        return { tool: tool.id, status: "closed", detail: `${existing.url} had nothing left to move` };
      }
      return { tool: tool.id, status: "current", detail: from };
    }
    const branch = existing?.headRefName ?? branchName(tool, latest.label);
    const title = prTitle(tool, latest.label);
    const move = `${from} -> ${latest.label}`;
    if (!existing && (await gh.closedUnmerged({ prefix: branchPrefix(tool), title }))) return { tool: tool.id, status: "dismissed", detail: `${move}: a pull request for exactly this version was closed without merging` };
    if (existing) {
      if (!git.ok(["rev-parse", "--verify", "--quiet", `origin/${branch}`])) throw new Error(`${existing.url} is open but origin has no branch ${branch}`);
      const authors = git(["log", "--format=%ae", `${baseRef}..origin/${branch}`]).split("\n").filter(Boolean);
      if (authors.some((a) => a !== BOT.email)) return { tool: tool.id, status: "kept", detail: `${existing.url}: its branch has commits that are not this workflow's, so it is left as it is (${move} is available)` };
    }
    if (dryRun) return { tool: tool.id, status: existing ? "would-update" : "would-open", detail: `${move}, ${title}` };

    git(["switch", "--quiet", "-C", branch, baseRef]);
    const changed = rewritePins(tool, root, latest.values);
    if (!changed.size) throw new Error(`the newest release (${latest.label}) changed no file: the pin and the release disagree about what a value is`);
    for (const step of tool.post ?? []) post(step.run, join(root, step.cwd));
    const leftovers = current.values.version && current.values.version.length >= 4 ? leftoversOf(git, current.values.version) : [];
    const cardId = tool.card ?? card;
    const body = prBody({ tool, current, latest, changed, leftovers, card: cardId });
    await lint(title, body);
    git(["add", "-u"]);
    git(["-c", `user.name=${BOT.name}`, "-c", `user.email=${BOT.email}`, "commit", "--quiet", "-m", `${title}\n\n${cardId}.`]);

    if (existing) {
      const mine = git(["diff", "--no-color", baseRef, "HEAD"]);
      const theirs = git(["diff", "--no-color", git(["merge-base", baseRef, `origin/${branch}`]), `origin/${branch}`]);
      const pushed = mine !== theirs;
      if (pushed) git(["push", "--quiet", `--force-with-lease=${branch}:${git(["rev-parse", `origin/${branch}`])}`, "origin", `HEAD:refs/heads/${branch}`]);
      const stale = existing.title !== title || normal(existing.body) !== normal(body);
      if (pushed || stale) await gh.edit(existing.number, { title, body });
      return { tool: tool.id, status: pushed || stale ? "updated" : "unchanged", detail: `${existing.url}: ${move}` };
    }
    git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
    const url = await gh.create({ title, body, head: branch, base });
    return { tool: tool.id, status: "opened", detail: `${url}: ${move}` };
  }

  try {
    for (const tool of tools.filter((t) => !only.length || only.includes(t.id))) {
      git(["switch", "--quiet", "--detach", "--discard-changes", baseRef]);
      const result = await bump(tool).catch((e) => ({ tool: tool.id, status: "error", detail: e.message }));
      results.push(result);
      log(`${result.tool}: ${result.status}${result.detail ? `: ${result.detail}` : ""}`);
      git(["switch", "--quiet", "--detach", "--discard-changes", baseRef]);
      for (const b of git(["branch", "--list", `${BRANCH_PREFIX}*`, "--format=%(refname:short)"]).split("\n").filter(Boolean)) git(["branch", "-D", b]);
    }
  } finally {
    git(["switch", "--quiet", "--detach", "--discard-changes", startedOn]);
  }
  return results;
}

function parseArgs(argv) {
  const out = { only: [], dryRun: false, base: "main" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--tool") out.only.push(value());
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--card") out.card = value();
    else if (a === "--base") out.base = value();
    else if (a === "--github-repo") out.repo = value();
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

function originSlug(root) {
  const url = spawnSync("git", ["remote", "get-url", "origin"], { cwd: root, encoding: "utf8" }).stdout.trim();
  const m = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/.exec(url);
  if (!m) throw new Error(`cannot tell the GitHub repository from the origin remote ${url}; pass --github-repo owner/name`);
  return m[1];
}

async function main(argv) {
  const args = parseArgs(argv);
  const manifest = loadManifest(join(REPO_ROOT, "deploy/pins/manifest.json"));
  validate(manifest, JSON.parse(readFileSync(join(REPO_ROOT, ".github/workflow.json"), "utf8")).commits.scopes);
  if (args.card && !/^[A-Z]+-\d+$/.test(args.card)) throw new Error(`--card ${args.card} is not a tracker card id like LOR-123`);
  const results = await runBumps({
    root: REPO_ROOT,
    manifest,
    resolve: createResolver(),
    gh: makeGh(args.repo ?? originSlug(REPO_ROOT)),
    lint: lintPr(REPO_ROOT),
    only: args.only,
    dryRun: args.dryRun,
    base: args.base,
    card: args.card,
  });
  const failed = results.filter((r) => r.status === "error");
  for (const f of failed) console.error(`pin bump ${f.tool} failed: ${f.detail}`);
  return failed.length ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e.message);
      process.exit(1);
    },
  );
}
