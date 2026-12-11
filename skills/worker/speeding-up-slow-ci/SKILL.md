---
name: speeding-up-slow-ci
description: Use when CI feels slow or you spend a run waiting for a workflow, when Actions minutes run out, when a suite is fast locally and slow on a runner, when a PR needs several CI rounds, or before splitting a workflow job that is also a required status check.
metadata:
  audience: worker
---

# Speeding up slow CI

**Measure the three levels (run, job, step) before changing anything, because each has a different cure and
the wrong cure is invisible.** A slow run is a serial job, a starved runner, a queued slot or a retry loop,
and those look identical from outside. Not for a red CI whose cause is a real bug. What branch protection
requires, and where the repository runs its jobs, is the repository's own `AGENTS.md`.

**Latency and volume are different problems.** Every cure below makes one run faster; none stops a
repository running a suite twice for one change, or at all for a change it cannot affect. When the complaint
is a bill, or waiting on every PR and every merge, read `references/ci-contract.md`: the three-tier shape,
the `ci` aggregate job that keeps the required check stable, and the local gate that runs the expensive half
before the PR exists.

## Measure first, in this order

Run level, per workflow and event, median rather than latest:

```bash
gh api "/repos/$R/actions/runs?per_page=100&created=%3E$(date -d '60 days ago' +%F)" \
  --jq '.workflow_runs[]|select(.status=="completed")|[.name,.event,.conclusion,.run_started_at,.updated_at]|@tsv'
```

Job level, where parallelism and queueing show:

```bash
gh api "/repos/$R/actions/runs/$RUN/jobs" \
  --jq '.jobs[]|[.name,.conclusion,.runner_name,.created_at,.started_at,.completed_at]|@tsv'
```

**Queue time is invisible at run level.** A run starts at once even when its jobs wait, so the wait is
`started_at - created_at` on the job. Measured: one self-hosted runner slot showed 0 run level queue and a 131-minute job level wait. Step level (`.jobs[].steps[]`) is the same two fields and names the offender. When a bill is the complaint:
`references/finding-the-billed-minutes.md`.

## The four cures

**A monolithic job makes the critical path the sum instead of the maximum.** An extra parallel job costs
about 50 seconds with a warm package cache, so splitting anything above about 2 minutes wins (9.9 min to 6.5,
10.6 to 5.2, 8.8 to 6.2 across three repositories, no check removed). On a runner with one slot, a split
serialises and is slower, so check the slot count first.

**A job name is a required-status-check context.** Renaming or splitting one without updating the ruleset in
the same turn makes the trunk unmergeable. Read names off a real finished run:

```bash
gh api repos/$R/commits/$SHA/check-runs --jq '.check_runs[].name'
gh api repos/$R/rules/branches/main --jq '.[]|select(.type=="required_status_checks")|.parameters.required_status_checks[].context'
```

A conditional job (behind an `if:` or a paths filter) must never become required: it is never satisfied on
the PRs that skip it. Keep `strict_required_status_checks_policy` false, or every open PR needs a rebase after
each merge.

**Before buying runner CPU or sharding, find out whether the work is real.** `time` the suite locally and
compare `user` against `real`: that ratio is the parallelism it achieves, and `user` is the CPU bill. A jsdom
vitest suite re-imports its whole module graph per test file because isolation gives each file a fresh
registry: 813s of import out of 1250s for 342 files. `--pool=threads --no-isolate` is the experiment, not the
fix; the files that then fail are the actual bug (module-level state that survives, a `vi.mock` relying on
per-file re-evaluation, an unrestored global stub). Fixing those took 20m46 of CPU to 3m21 and the CI step
from 22.4 min to 2m01 on the same 2-vCPU runner. Sharding (`--shard=i/n`) is the zero-risk fallback and scales
linearly, but buys a divisor where the leak buys an order of magnitude.

**A retry is a full round trip, so order steps cheapest-first.** Lint and format caused 16 of about 41 real CI
failures in one audit, each a 9 to 27 minute rerun to catch what a formatter fixes in seconds. One repository
ran lint after a 6.7-minute type check. Put the seconds-long checks first, and run the format gate before the
push so the round trip never happens.

## Where the wait moved: the pre-push hook and your own waiting

**`git push` in a repository whose pre-push hook runs the local gate takes minutes, so never run it under a
short foreground timeout.** Measured: 394s, and an attempt under a 300s tool timeout was killed mid-suite,
leaving `error: interrupted` and nothing pushed, which reads like a network failure. Run the push as a
background job with a long timeout, or skip the hook only when the same checks already passed in this
worktree. **A check that fails only under the hook is the hook's environment**: git exports `GIT_DIR`, `GIT_INDEX_FILE` and
the rest of `git rev-parse --local-env-vars` to every hook, so a test that runs `git` inside its own temporary
repository operates on the pushed repository instead, and can leave the checkout `core.bare = true` with a CI
identity in its config and a stray commit on the pushed branch. After any check fails under a hook, run
`git config --list --local` and `git log --oneline -1` before anything else. Account:
`references/pre-push-and-agent-waiting.md`.

**When the complaint is "you are slow", GitHub is usually not the bottleneck.** Measured over one session of eight
merged PRs: PR runs averaged 1.7 min, trunk runs 3.2 min, and two local gate runs cost 32 minutes. Measure the local
gate and your own waiting first and do not touch a workflow. In order of cost: a heavy check selected by a path it
cannot read (list what the gate selected and why before running it); blocking on a gate you just started when
independent work exists; watching runs that already report; the full suite as the dev loop; calls burned on traps
already written down. Detail: `references/pre-push-and-agent-waiting.md`.

## A tier that only runs on the trunk is a hole in the local subset

Choose the local covering subset by what a change can break, not by name. **When you change a shared constant,
grep for its value, not its name, and run every file that matches**: a grace window changed from 7 to 14 days
broke twelve test files that encoded it as `10 * DAY_MS` or `7 * 24 * 60 * 60 * 1000`, all invisible to a
grep for the constant. On the trunk-only tier a green PR check is not evidence: for a write path, a shared constant or a migration, run
the full suite locally once before merging. Detail: `references/trunk-only-tier.md`.

## Do not misread these

- **`cancelled` runs are not waste** when `concurrency.cancel-in-progress` is set: a new push superseding an
  old run is the feature working.
- **A `queued` run on a self-hosted runner can ignore `gh run cancel`.** Clear superseded runs with
  `gh api -X POST repos/<owner>/<repo>/actions/runs/<id>/force-cancel`, then re-read the status: `completed
  cancelled` is the proof.
- **A bigger box is not automatically faster.** Per-core speed decides single-threaded steps; make them parallel
  (`eslint --concurrency=auto` cut 2m53 to 1m20) or cached instead of relocating them.
- **`allow_auto_merge` needs a public repository or a paid plan.** The `PATCH` returns 200 on a Free-plan
  private repository and the value stays `false`. Read it back.
- **`gh run list --commit <sha>` can return an empty list even when runs for that sha exist.** A poll loop on
  it printed "no runs yet" for 40 minutes while a plain `gh run list --limit 6 --json
  name,headSha,status,conclusion` showed all four runs, three already `completed/success`. List recent runs
  and match `headSha` yourself.
- **Shared self-hosted runners share ports, locks, docker config and load** (exit code 137 is the OOM killer,
  not a failing test): `references/shared-runner-traps.md`.

## Verification

A CI change is verified by a real workflow run on a PR, with per-job durations compared against the measured
baseline. A local command sequence proves the steps still pass; it does not prove the jobs run in parallel.
Check the `started_at` of the new jobs: identical timestamps are the proof.
