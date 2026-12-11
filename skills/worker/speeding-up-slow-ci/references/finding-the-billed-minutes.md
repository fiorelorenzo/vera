# Finding where the minutes went

Detail behind `skill://speeding-up-slow-ci`. Archaeology you read when a bill is the complaint, not something a
run needs in front of it.

**Only two things are billed: a GitHub-hosted runner on a private repository.** Public repositories are free
on standard runners, and self-hosted is free everywhere (on someone's own hardware), so the search space is
small: list the account's private repositories, then find the jobs in them whose `labels` do not contain
`self-hosted`.

**Do not use `/actions/runs/{id}/timing`.** It answers `{}` for a self-hosted run and
`{"UBUNTU":{"total_ms":0,...}}` for a hosted one, so it reports zero billable minutes for a repository that is
burning them, and reading that as "this repository is not the problem" is how a 6,000-minute offender hides.
Compute it from the job list instead, rounding each job up to the minute and multiplying by the OS rate
(Linux 1, Windows 2, macOS 10):

```
minutes = sum over hosted jobs of ceil((completed_at - started_at) / 60) * rate
```

**The billing endpoints are mostly unavailable to a CLI token.** The per-user one
(`/users/{u}/settings/billing/usage`) needs the `user` OAuth scope, which the CLI token does not carry and
`gh auth refresh` cannot get non-interactively; the old org endpoints answer `410 This endpoint has been
moved`. The current org one, `/organizations/{org}/settings/billing/usage?year=&month=`, does work and is
worth running to rule an organisation out (one answered 0 minutes, storage only; another 81 minutes in a
month).

**A hosted job that dies two seconds in with no steps and no log is the quota, not your workflow.** The
message is "The job was not started because recent account payments have failed or your spending limit needs
to be increased".

**Volume is a first-class measurement.** `?per_page=1&created=>DATE` returns `total_count`, so one call per
repository ranks the whole estate by runs per month. Then group by `(name, event)`: a workflow with roughly
equal `pull_request` and `push` counts is proving the same tree twice, and several workflows with identical
counts on the same repository are firing regardless of what changed.

**Beware the secondary rate limit while doing any of this.** `/rate_limit` reports the full 5000 remaining
while every call answers `403 API rate limit exceeded`, because the limiter that tripped is the concurrency
one. Serialise, sleep about 0.5s between calls, back off exponentially; do not wait for a reset that has
already happened.
