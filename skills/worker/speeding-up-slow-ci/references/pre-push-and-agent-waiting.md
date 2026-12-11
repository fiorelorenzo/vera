# The pre-push hook, and when the slow thing is the agent

Detail behind `skill://speeding-up-slow-ci`.

## The pre-push hook is where the wait moved

A hook of the form `.git/hooks/pre-push` running the whole selected local gate before the refs leave the
machine takes minutes. Measured: 394s, and an earlier attempt under a 300s tool timeout was killed
mid-suite, leaving `error: interrupted` and nothing pushed, which reads like a network failure and is not
one. Run the push as a background job with a long timeout, or bypass the hook only when the same checks
already passed in this worktree. Running only the named checks is the cheaper way to re-verify one thing.

**A check that fails only under the hook is the hook's environment, not the check.** Git exports its
repo-local variables (`GIT_DIR`, `GIT_INDEX_FILE`, `GIT_PREFIX`, the rest of `git rev-parse
--local-env-vars`) to every hook, and each check inherits them: any test that shells out to git inside a
temporary repository of its own then operates on the pushed repository instead. Evidence: a script test
passed by hand and failed four assertions under the hook with `Command failed: git commit -q -m first
commit`, reproducible in one line with `GIT_DIR=$(git rev-parse --absolute-git-dir) pnpm exec vitest run
<file>`. A gate should drop those variables before any check runs. `GIT_CONFIG*` is kept on purpose, since it
carries `-c` overrides rather than a repository location.

**A failing test is the mild half of that leak: check the repository afterwards.** The same run wrote into
the checkout it was pushing from, because a `git init` with `GIT_DIR` set and no work tree marks the pointed
repository bare. Measured, all three in `.git/config` and on the branch: `core.bare = true` (so every later
`git status` answered "fatal: this operation must be run in a work tree", which reads like a corrupt clone), a
`[user]` block naming the test's own CI identity (so any later commit would be authored as CI), and a real
commit `first commit` adding `file.txt` on the branch being pushed, which I then force-pushed before noticing.
Recovery is three commands: `git config --unset core.bare`, `git config --unset user.email` plus `user.name`,
and `git reset --hard <your last real commit>` followed by a force-push, but only if you look. After any check
fails under a hook, run `git config --list --local` and `git log --oneline -1` in that checkout before doing
anything else.

## When the slow thing is the agent, not the CI

Measured in one monorepo, one session, eight merged PRs, after the owner said the run felt heavy: GitHub was
never the bottleneck. 16 `pull_request` runs averaged 1.7 min and 12 trunk runs 3.2 min (`gh run list --json
name,event,createdAt,updatedAt`, differenced). Two local gate runs cost 32 minutes between them, 1101s and
851s. So when the complaint is "you are slow", measure the local gate and your own waiting first, and do not
touch a workflow.

In order of what it cost, with the fix for each:

1. **A heavy check selected by a path it cannot read.** Both expensive gate runs were changes to unrelated
   apps whose only file in one project was a repository-wide guard test living inside that project's suite;
   the manifest selected that project's three heavy checks on its whole tree, so 702s of the 1101 was a
   Postgres corpus the diff could not break. **List the selection and read why each check was selected before
   running it**, and when one looks wrong, check what the check's command actually reads, not which directory
   it belongs to. Three more of the same shape in the same manifest: a twelve-minute corpus selected by two
   app directories although the two marked files import one core package and nothing else; a two-image
   `docker compose build` selected by `deploy/**` although the build copies exactly one file from there
   (`grep -n 'deploy/' Dockerfile.*` answers that in a second); and Playwright, serial on a fixed port,
   selected by the vitest files under `src/` although its specs live in `e2e/`. A check selected by a path
   that cannot break it is a bug in the manifest's `when`; in a repository that is not yours to change, it is
   a proposal, not a local skip.

   **Prove a selection change one file at a time with a listing against `HEAD`**, which counts only the
   uncommitted diff: a plain listing on a branch mixes in everything already committed and will show the check
   you just narrowed, still selected, for an unrelated reason. Touch one file, list, revert, repeat.

   **And do not express the exclusion as a negated pattern on the CI side.** `dorny/paths-filter` ORs its
   patterns under the default `predicate-quantifier: some`, and picomatch inverts a `!`-prefixed one, so a
   single `'!path/to/file'` line added to a filter matches almost every path in the repository and turns that
   filter permanently true. Either set `predicate-quantifier: some-with-excludes` on the step (which applies
   to every filter in it) or give the narrow job a filter of its own.
2. **Blocking on the gate you just started.** The local gate and `gh pr checks --watch` can run in the
   background; following one with a blocking wait converts a parallelisable 14 minutes into 14 minutes of
   nothing. Start it, then do the independent work that always exists at that point (the decision row, the
   runbook line, the issue comment, the next card's reading), and collect the job afterwards. A run already
   started is not a commitment either: the owner once cut a 20-minute gate off with "that is not acceptable at
   all", and the right answer was to kill it and run only the handful of checks the diff could break, saying in
   the PR which ones were skipped and why.
3. **Watching what already reports.** A merge's trunk run and its deploys announce themselves. Watching them
   added roughly 5 minutes per PR across the session and never once changed a decision. Watch the PR's own
   checks because the merge waits on them; after the merge, stop, and look only if something says otherwise.
4. **The full suite as the dev loop.** Re-running a project's whole vitest or pytest after each edit instead of
   the file under change. Narrow while iterating; the full pass is the gate's job, once.
5. **Calls burned on traps that are already written down.** Three in one session: an unquoted remote heredoc
   (`ssh host 'python3 - <<PY'`) whose backticks were expanded by the remote shell before python saw them,
   which is `<<'PY'`; `--force-with-lease` in a `--branch main` clone, whose fetch refspec maps only `main`, so
   the branch has no tracking ref, the lease is unknown and the push is rejected as `stale info` forever
   (`--force-with-lease=<ref>:<sha>` with the sha from `git ls-remote`, or clone without `--branch`); and an
   edit rejected on a stale tag after an earlier write.

One shape that is not waste: the PR that matches the unit of work the tracker uses (one per issue, or one per
milestone where the repository's model says so; see `skill://opening-a-pull-request`). What is waste is a
second PR for the doc row, the runbook line or the test that describes the same change: those belong in the PR
that changes the behaviour.
