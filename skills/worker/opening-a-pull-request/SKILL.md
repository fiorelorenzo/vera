---
name: opening-a-pull-request
description: Use when a change is green locally and is about to become a pull request, or when one is being titled, described, reviewed, watched through CI or merged, and a tracker card is about to move or close.
metadata:
  audience: worker
---

# Opening a pull request

One shape for every repo, so two runs open the same kind of PR and a reviewer reads the same
four sections every time. What differs per repo (merge method, required check names, commit
scopes, what the preflight covers) is read from that repo's `AGENTS.md`, never assumed; where
the repo and this skill disagree the repo wins. Your dispatch contract says whether you may
merge: this skill never grants what the contract withholds, and never pushes to the trunk.

## Before the push

1. **Run the repo's own format and lint first**, the fixing variant (`format`, `lint --fix`)
   and then the checking one, whatever CI covers: a CI round trip to catch what a formatter
   fixes in two seconds is the commonest red run.
2. **Local checks = what the repo requires minus what CI covers.** Where CI runs typecheck,
   tests and a container boot, local checks of those can be light and CI is the gate; where CI
   runs only unit tests, typecheck is yours too; with no CI, local verification is the gate for
   every category. Scope by amount, never by dropping a kind. A type checker or a build reads
   the whole graph, so run it whole and do not call it scoped.
3. **Regenerate before checking**: committed codegen, compiled catalogues and migrations
   journals fail `git diff --exit-code` guards when the regenerated file is not committed.
4. **Read the first failure before believing a number.** A flag the installed test runner no
   longer accepts exits non-zero like a failing suite. A check with no local form (a job that
   boots the built image, a matrix) belongs to CI: say so, never report a proof you did not make.
5. **A claim needs the command that made it.** Prove the change with the thing itself, as
   your contract says, and write the observation, not "tests pass".
6. **Get a reader who is not the author.** Review the diff cold against this skill, and use a
   fresh read-only reviewer where your harness has one, giving it the worktree path, the diff
   command and the files that give context, and asking for findings ranked by severity with a
   concrete fix each. Apply what you accept in the work commit (amend, or squash a fixup in)
   before the first push, so CI runs once, on the sha that will merge.

## Commits and title

Commit in the repo's own convention, Conventional Commits where it has none, in English. The
subject states what is true after the commit (`feat(web): a draft invoice can be deleted from
its page`), not what you did to the files; the body says why and what you deliberately left
alone. Stage with explicit pathspecs (`git add <files>`), never `-A`. A migration or a file
move gets a commit of its own. If the repo asks for the card id in commits or the PR title,
honour it: automation that reads them goes blind without it.

The PR title is the subject of the commit that is the work, under 72 characters:
`type(scope): what is true now`. `type` is one of `feat`, `fix`, `refactor`, `perf`, `test`,
`docs`, `ci`, `chore`, `style`, `revert`; `scope` is the repo's own vocabulary (usually its
`area:*` labels), never invented. Lowercase after the colon, present tense, no Title Case.

## Body

Use the repo's `.github/PULL_REQUEST_TEMPLATE.md`; where it has none, these four sections in
this order. Write it with `gh pr create --body-file -` and a heredoc so nothing is re-wrapped.

```markdown
## What this changes
<The first sentence names the problem: what was wrong, missing or impossible before. Then what
is true now, in words a product person understands. Example strings, numbers and states beat
descriptions of them.>

## How I verified it
<The commands and what they said: counts, gate names that went green, the URL you opened and
what you saw. If something could not be verified, which part and why.>

## Anything a reviewer should look at twice
<The bit you are least sure about, a decision that could have gone the other way, a path no
test covers. Delete this section if there is genuinely nothing.>

## Screenshots
<Before and after, or why there is none.>

Linear: <ISSUE>.
```

Conditional sections go after "How I verified it", each only when true: **What did not change,
on purpose** (a reviewer could assume a neighbour moved; say where the decision is recorded),
**Migrations** (revision, what it does in plain words, whether it is safe on a populated table,
what the drift check says), **API changes** (`METHOD /path`, fields, status codes, generated
client regenerated), **Design** (tokens used and the decision row added), **MCP surface** (tool
added, removed or renamed, and the test that records what an agent may do). The tracker line
comes last and only for a run that has a card.

**Screenshots is never deleted.** Anything a person could see (a label, a disabled button, a
new pane, a reordered menu) gets one before-and-after pair composed into a single side-by-side
image, same data and viewport, the before taken from a worktree on the trunk and never by
swapping files in place. Never commit the images: attach them (`--attach` on `gh pr create` or
`gh pr edit`, per your `gh` version) and check the body holds as many attachments as pairs. If
nothing visible changed or a pair cannot be captured, the section says so and why. How to
capture and compose a pair: `skill://ui-visual-review`.

Never in a PR: secrets, tokens, a customer's personal data or screenshots of it, a card id you
did not read, a claim no command made, an em dash.

## After `gh pr create`

1. **Card runs:** move the card to `In Review` and comment the evidence, as the contract says
   (`skill://filing-linear-issues` for what a comment is). The GitHub link is not a state
   change. Record the review as a PR comment as well: each finding, what you did with it, and
   what you left as is and why. Most repos squash, so that comment is the record.
2. **Watch CI without blocking yourself**: `gh pr checks <n> --watch` as a background job,
   never a foreground poll. Only the repo's aggregate required context decides; the others may
   skip by path filter. Say a red run and the sha of its fix on the card (or in the report).
3. **Merge only as the contract allows**, with the method the repo allows
   (`gh api repos/<owner>/<repo> --jq '{squash:.allow_squash_merge,merge:.allow_merge_commit}'`),
   after CI is green on the pushed sha. Never merge because CI is green and the repo would
   allow it; the merge command may raise a question to the owner, and a decline stops there.
   Delete the remote branch if the repo does not. The worktree is not yours to remove.
4. **Close a card only against evidence**: run ids, the merge sha, test counts, what you
   opened and saw. If your merge left the project with no open card, the project update is
   part of finishing (`skill://filing-linear-issues`, its project-updates reference).

Two traps that read like a broken workflow, and the rule about a permanently red one:
`skill://opening-a-pull-request/references/ci-traps.md`.
