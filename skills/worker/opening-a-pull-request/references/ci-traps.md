# CI and rebase traps around a pull request

Detail of `skill://opening-a-pull-request`.

## "No checks reported" is not always a broken workflow

- **A conflicting PR gets no run.** A `pull_request` run needs a merge ref, GitHub cannot
  compute one for a conflicting PR, so no run is ever queued and `gh pr checks` keeps answering
  that nothing was reported. Check `gh pr view <n> --json mergeable,mergeStateStatus` before
  debugging the workflow; rebase on the trunk, push, and the run appears. Two runs appending to
  the same decisions or changelog file is the usual cause, and both entries are kept.
- **The `pull_request` event sometimes does not fire on the first push to a new branch.** Push
  an empty commit (`git commit --allow-empty -m "..."`) to retrigger it before assuming CI is
  broken.

## Never push while a rebase is stopped

**Never push while a rebase is stopped on a conflict, and never push `HEAD` by refspec to do
it.** `git push origin HEAD:refs/heads/<branch>` during a stopped rebase pushes the rebase
base, because that is what `HEAD` points at until `rebase --continue` runs. When the base is
the trunk, the PR's head becomes its base and GitHub closes the PR on the spot; a later push
restores the branch but leaves it closed, with no checks and a `mergeStateStatus` of
`UNKNOWN`, which reads like a broken PR rather than a self-inflicted one. Finish or abort the
rebase first and push the branch by name. If it already happened, `gh pr reopen <n>` once the
branch carries the work again, and say in a comment why it closed. A rebased branch needs a
lease, never a plain force: `git push --force-with-lease=refs/heads/<branch>:<sha> origin
<branch>` with the sha you last fetched.

## A workflow that is permanently red lies like a stale board

"It is a known failure, there is already an issue, not mine" is half an answer: a red badge
that never goes green destroys the signal for every other check in that workflow, so the next
real regression arrives invisible. Either narrow the blocked step so the rest reports
honestly, with a comment naming the issue and the exact values to put back, or write in the
issue why it has to stay red. Both are actions; leaving it is not. For a failure outside the
issue you were given, that means saying so on the card and in the report and leaving the PR
open, not widening the branch.

Before narrowing a step that always fails, read the workflow, not just the log: a step that
can never succeed tends to hide a second branch that therefore never runs, and silencing the
noisy half makes the pipeline look fixed while the quiet half stays dead (a release job red on
a credential its profile could not have also left its build-versus-update probe returning empty
on every run, so the branch below it was unreachable the whole time).
