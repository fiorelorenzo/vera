// A case of the replay is a directory: what the person first asked, the repositories at the commits of that day, the board as it
// was before, what they answered later as facts a scripted person may give, and the cards that were filed in the end
// (docs/evals-planning-replay.md). Loading one checks that nothing of the answer is in what the run may read.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const need = (value, what) => {
  if (value === undefined || value === null || value === "") throw new Error(`the case has no ${what}`);
  return value;
};

/** The words of `text` that name one of `keys`, such as `APP-12`. */
const named = (text, keys) => keys.filter((key) => new RegExp(`(?<![A-Za-z0-9-])${key}(?![A-Za-z0-9])`).test(text ?? ""));

export function loadCase(dir) {
  const root = resolve(dir);
  const spec = readJson(join(root, "case.json"));
  const board = readJson(join(root, "board.json"));
  const filed = readJson(join(root, "filed.json"));
  const at = need(spec.at, "date (at)");
  const repositories = need(spec.repositories, "repositories (an empty list for work with no code)");
  for (const repository of repositories) {
    need(repository.name, "repository name");
    if (!repository.git && !repository.files) throw new Error(`${repository.name}: a repository is \`git\` (with a commit) or \`files\``);
    if (repository.git) need(repository.commit, `commit of ${repository.name}`);
  }

  // What was not there on the day is not there in the replay.
  const late = board.cards.filter((card) => card.createdAt && !(Date.parse(card.createdAt) < Date.parse(at)));
  if (late.length) throw new Error(`the board holds cards made after ${at}: ${late.map((card) => card.key).join(", ")}`);
  const early = filed.filter((card) => card.createdAt && Date.parse(card.createdAt) < Date.parse(at));
  if (early.length) throw new Error(`filed cards older than the case: ${early.map((card) => card.key).join(", ")}`);
  const keys = filed.map((card) => card.key);
  const leaked = board.cards.flatMap((card) => (keys.includes(card.key) ? [card.key] : named(`${card.title}\n${card.summary ?? ""}`, keys).map((key) => `${card.key} names ${key}`)));
  if (leaked.length) throw new Error(`the board gives the answer away: ${leaked.join(", ")}`);

  return {
    id: spec.id ?? basename(root),
    dir: root,
    title: spec.title ?? basename(root),
    at,
    language: spec.language ?? "en",
    project: { name: spec.project ?? repositories[0]?.name.split("/").at(-1) ?? basename(root) },
    repositories: repositories.map((repository) => ({ branch: "main", ...repository })),
    messages: { first: need(spec.messages?.first, "messages.first"), later: spec.messages?.later ?? [] },
    facts: (spec.facts ?? []).map((text, index) => (typeof text === "string" ? { id: `f${index + 1}`, text } : text)),
    board,
    filed,
  };
}

const git = (args, env) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } }).trim();

/**
 * A bare repository under `tmp` for each of the case's, holding its commit and what came before it, and nothing newer: what a
 * later commit says cannot be read, whatever a model asks for. `files` are committed as of a day before the case.
 * @returns `[{ name, branch, gitDir, commit, committed }]`
 */
export function repositoriesOf(spec, tmp) {
  return spec.repositories.map((repository, index) => {
    const gitDir = join(tmp, `repository-${index + 1}.git`);
    git(["init", "--quiet", "--bare", "--initial-branch=main", gitDir]);
    let commit = repository.commit;
    if (repository.git) {
      git([`--git-dir=${gitDir}`, "fetch", "--quiet", "--no-tags", resolve(spec.dir, repository.git), `+${commit}:refs/heads/main`]);
      commit = git([`--git-dir=${gitDir}`, "rev-parse", "refs/heads/main"]);
    } else {
      const date = new Date(Date.parse(spec.at) - 86_400_000).toISOString();
      const who = { GIT_AUTHOR_NAME: "replay", GIT_AUTHOR_EMAIL: "replay@example.com", GIT_COMMITTER_NAME: "replay", GIT_COMMITTER_EMAIL: "replay@example.com", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
      const work = [`--git-dir=${gitDir}`, `--work-tree=${resolve(spec.dir, repository.files)}`, "-c", "core.bare=false"];
      git([...work, "add", "--all", "."], who);
      git([...work, "commit", "--quiet", "--no-gpg-sign", "-m", "The code of the day"], who);
      commit = git([`--git-dir=${gitDir}`, "rev-parse", "HEAD"]);
    }
    const committed = git([`--git-dir=${gitDir}`, "log", "-1", "--format=%cI", commit]);
    if (!(Date.parse(committed) <= Date.parse(spec.at))) throw new Error(`the commit ${commit.slice(0, 10)} of ${repository.name} (${committed}) is newer than the case (${spec.at})`);
    return { name: repository.name, branch: repository.branch, gitDir, commit, committed };
  });
}
