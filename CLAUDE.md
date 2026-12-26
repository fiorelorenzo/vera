@AGENTS.md

# Claude Code specifics for this repo

## Skills to read before acting

- The workflow kit's `linear-ticket`, `linear-content` and `pr-creation` (`.claude/skills/`, the
  copy of `.agents/skills/`) before filing or moving a tracker card, writing on the tracker, or
  opening a PR; `docs/develop/agents/pr-creation.md` is this repo's part of the last. A hook refuses a
  Linear write that breaks `linear-content`'s rules: rewrite it and send it again.
- `filing-linear-issues` (the product's own skill, `skills/shared`) before creating or editing an
  issue: the plan caps, the label-group rules and the traps a first write otherwise pays for one at
  a time are in it.
- `opening-a-pull-request` and `ui-visual-review` (in the owner's own skills library, not in this repo)
  for the PR checks and for looking at a UI change rendered before claiming it looks right.

## Hard rules

- **Never print a credential.** `AGENTS.md`'s "Never print a credential" applies in full: name
  the path, never read or echo the content.
- **A file outside this session's own checkout needs its absolute path in the `edit` header,
  every time.** A worktree assigned for a change is not the same tree as the main checkout;
  `edit`'s section header is matched against the session's cwd, not against the path a prior
  `read` displayed, so a bare filename or a cwd-relative header can silently land in the wrong
  checkout while `read` keeps showing the correct one untouched. Re-`read` the absolute worktree
  path before the first `edit` call there, check with `git -C <worktree> status --short` that the
  file shows up, and prefer `write` over `edit` for a file outside cwd once that desync has
  happened once in the session.
