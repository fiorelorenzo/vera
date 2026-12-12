# Opening a pull request in this repository

The workflow kit's `pr-creation` skill (`.agents/skills/pr-creation/SKILL.md`) is the
procedure; this file is the part only this repository does. Read the skill first, then this.
Where the two disagree, this file is the more specific one and wins.

## The worktree

The skill's `git worktree add -b <branch> ../<repo>-<name> origin/main` applies. Then, in it,
`pnpm install --frozen-lockfile` (what `ci` runs). A change under `apps/librechat` also needs
that directory's own `node_modules` laid out as `AGENTS.md`'s Traps section says ("Fork specs in
a linked worktree"): symlinking the main checkout's wholesale resolves `@librechat/*` to its
unbuilt packages. The `edit`, `read` and `grep` tools resolve a relative path against the main
checkout, so give them absolute worktree paths.

## Screenshots

The PR template's last section is `Screenshots`, and it is never deleted. For anything a person
could see, one before-and-after pair per change, each pair composed into a single side-by-side
image, the before from a worktree on `origin/main` with the same data and viewport. The head is
rendered from a build, not from the Vite dev server (`AGENTS.md`, Traps: "Rendering the head from
a worktree"); `docs/design/brief.md`'s render-before-claim rule and the `ui-visual-review` skill
say how to look at it. Attach the image in the command that opens the PR
(`gh pr create ... --attach ./pair-1.png`, or `gh pr edit <n> --attach ./pair-1.png` on a PR
already open), and reference it in the body as `![](./pair-1.png)`. If nothing visible changed,
or a pair cannot be captured, say so and why under the same heading.

## CI and merge

- CI runs on GitHub-hosted runners, a fresh VM per job: a PR run is `check` (secret scan, kit and PR-text lint, syntax, the whole host suite), `fork` (lint, types and the jest specs related to the change, only when the fork changed) and `e2e` (smoke specs and the e2e specs the PR edited, only when the fork changed), then `ci`. A draft runs the secret scan and the kit checks only until it is marked ready. The whole fork suites, the image build, `boot` and `det` run at night (`.github/workflows/nightly.yml`), and a night that fails opens an issue. The isolated install proof is run by hand. PRs do not queue behind one another; a wave of dependent PRs is still integrated into one branch (merge, not rebase, so each PR closes as merged). A failure in a file the PR never touched is rerun alone (`gh run rerun --failed`) before it is called real.
- The required check is `ci` (`.github/workflows/ci.yml`); `kit` is one of its inputs. This
  private repo cannot enforce it with a ruleset, so waiting for it is discipline: do not merge
  on red or on pending.
- Merge with `gh pr merge <n> --merge --delete-branch`, not `--squash`: history here is merge
  commits, and the wave rule above (merge each branch into one, so every PR closes as merged)
  only holds if the wave's own PR lands as a merge commit too.
- No review bot is configured on this repository.
