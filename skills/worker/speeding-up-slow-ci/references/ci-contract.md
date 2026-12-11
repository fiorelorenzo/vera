# The three-tier CI contract

Detail behind `skill://speeding-up-slow-ci`. The shape a repository's `.github/workflows/ci.yml` moves to
when volume, not latency, is the problem. A repository that deviates writes the reason into the workflow
file; where the repository's `AGENTS.md` names another shape, that wins.

## Why three tiers

A single tier is what causes the bill. One private repository ran a two-job full suite on a hosted runner for
both `pull_request` and `push: main`: 1,739 hosted jobs and about 6,157 billable minutes in five weeks, three
times any plan's monthly allowance from one repository. No CI workflow in the estate had a `paths` filter, so
a README-only PR paid for Postgres, a vector store, a docker build and a three-OS matrix, and `pull_request`
plus `push: main` proved the same tree twice.

1. **Local, before the PR exists** (the repository's preflight script). Everything expensive: the full suite,
   the image boot, e2e, migrations, multi-OS builds. Free, parallel, and the answer arrives before the push
   rather than minutes after it.
2. **`pull_request`: one cheap change-scoped gate.** Lint, typecheck, affected unit tests. Under two minutes.
3. **`push` to the trunk, and releases: the full suite.** This is the deploy gate. It runs after the merge and
   nobody waits on it.

## The skeleton

```yaml
name: CI

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: ci-${{ github.event_name }}-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  # PR-only. dorny/paths-filter answers from the API on a pull_request, so this job
  # needs no checkout and costs seconds. Deliberately not used on push: main runs
  # everything, which also spares the fetch-depth: 0 that filtering a push needs.
  #
  # That API call is why this job needs `pull-requests: read`, and why the block is
  # repeated here rather than widened at the top: a job-level `permissions` REPLACES
  # the workflow-level one instead of merging, so `contents: read` has to be restated.
  # Without it every pull_request run fails with "Resource not accessible by
  # integration" and `ci` goes red with no test failure anywhere in it.
  changes:
    name: changes
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: read
    outputs:
      app: ${{ steps.filter.outputs.app }}
    steps:
      - uses: dorny/paths-filter@v3
        id: filter
        with:
          filters: |
            app:
              - 'src/**'
              - 'package.json'
              - 'pnpm-lock.yaml'

  # `!cancelled() &&` is NOT decoration, see the cascade-skip rule below: without a
  # status-check function in this `if`, the job is skipped on every push, because
  # `changes` is skipped there and a skipped dependency skips its dependents.
  gate:
    name: lint, typecheck, unit
    needs: changes
    if: ${{ !cancelled() && (github.event_name == 'push' || needs.changes.outputs.app == 'true') }}
    ...

  # No `needs: changes`, so no guard needed here.
  image:
    name: production image boots and serves
    if: github.event_name != 'pull_request'
    ...

  ci:
    name: ci
    if: always()
    needs: [changes, gate, image]
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: A needed job failed or was cancelled
        run: |
          printf '%s\n' '${{ toJSON(needs) }}'
          printf '%s' '${{ toJSON(needs) }}' | jq -e '
            to_entries
            | map(select(.value.result == "failure" or .value.result == "cancelled"))
            | length == 0'
```

## Rules that come with it

- **`ci` is the only required status check, and it is never renamed.** Job names below it then change freely
  without a ruleset edit. Before this, six repositories listed between two and seven job names as required
  contexts, and a rename made the trunk unmergeable.
- **`skipped` counts as passing.** A docs-only PR skips every job and `ci` is green, because the local gate
  is what verified it.
- **A job that `needs` a skipped job is skipped too, whatever its own `if` says**, unless that `if` contains
  a status-check function (`always()`, `!cancelled()`, `failure()`, `success()`). `changes` is PR-only, so it
  is skipped on every push, so without the guard the entire full suite skips on the trunk and `ci` reports
  green, because skipped counts as passing. That is the one defect in this shape that fails silently in the
  safe-looking direction, and it landed on three trunks before it was caught. Use `!cancelled() && (...)`
  rather than `always() && (...)`: both defeat the cascade, but `always()` also keeps jobs running after a
  cancellation and wastes the runner slot this exercise exists to free.
- **The cascade is transitive: it walks the whole dependency closure, not the direct parents.** A job two
  levels down from `changes` is skipped even when both of its own `needs` ran and succeeded. In one webapp,
  `lint` and `typecheck` carried the guard, ran and passed on `push`, and `unit` and `build` were still
  skipped because `changes` sat behind them, so the trunk ran no tests and no build and reported green. Every
  job downstream of a PR-only job needs a status-check function of its own, however many levels down. Name the
  parents' results (`needs.lint.result == 'success' && needs.typecheck.result == 'success'`) rather than a bare
  `!cancelled()`, or the job also runs after its parent failed, a second way to waste the slot.
- **Verify a push run by its job conclusions, never its overall verdict.** `gh api
  /repos/$R/actions/runs/$ID/jobs --jq '.jobs[]|[.name,.conclusion]|@tsv'` must show `success` for the real
  jobs and `skipped` only for `changes`. A green run whose jobs all skipped is exactly what the bug above
  looks like from outside.
- **Wrap that condition in `${{ }}`.** A bare `if: !cancelled() && (...)` is a YAML parse error, because a
  leading `!` on an unquoted scalar is a tag indicator. Inside a `>-` folded block it parses, but write the
  `${{ }}` anyway so the next person copying one line does not hit it.
- `if: always()` on `ci`, or a skipped dependency makes `ci` skip too and the required check never arrives:
  the PR is unmergeable forever.
- **Never put a `paths` filter on `on:`.** A workflow that does not run reports no contexts. Filtering belongs
  in the `changes` job, whose result `ci` aggregates.
- **Name filter outputs with underscores.** `needs.changes.outputs.store-hub` is invalid expression syntax and
  the run dies in seconds with no job started, which reads as a broken workflow rather than a typo.
  `needs.changes.outputs['store-hub']` works, but `store_hub` stops the next person making the same mistake.
- A public repository uses hosted runners and splits jobs for real parallelism. A private repository on a
  self-hosted runner with one slot gets one job on the PR path, because jobs serialise and a split makes it
  slower. Which of these applies is the repository's choice, in its `AGENTS.md`.
- `timeout-minutes` on every job, `permissions: contents: read` at the top, steps ordered cheapest-first
  inside a job.
- **The invariant: a check that stops running on a PR must appear in the repository's local gate manifest.**
  Verification did not get cheaper, it moved. A heavy check in neither tier is a hole.

## Scope inside the job too, or the job count was all you fixed

Cutting a repository from four jobs to one moves nothing if the surviving job does the same work: four
serialised jobs became one and the wall clock went from 6m36s to 6m40s. The second level pays:

- **Typecheck and test only the packages the diff touched.** `pnpm --filter "...[$base]"` is pnpm's own
  "changed since this ref, plus everything that depends on them". One monorepo's typecheck went 6m36s to 26s
  and its tests 5m12s to 34s, PR path 7m19s to 1m29s.
- **`--changed-files-ignore-pattern` makes that real** when the repository root is itself a workspace project
  everything depends on: pnpm attributes any file outside a package to the root, so `...[base]` selected 16 of
  17 projects for a diff whose only file was `.github/workflows/ci.yml`. With `{.github/**,docs/**,**/*.md}`
  ignored, the same diff selects none and exits 0. A lockfile or root `package.json` change still selects
  everything, which is correct.
- **vitest has the same idea one level down**: `--changed <base>` runs the tests related to the diff, from the
  module graph. Keep the unconditional full run on the trunk, where a graph vitest cannot see (a dynamic
  import, a fixture read at runtime) gets caught.
- **`fetch-depth: ${{ cond && 0 || 1 }}` is always 1.** Actions expressions treat the number `0` as falsy, so
  `cond && 0` yields `0` and then `0 || 1` discards it. The PR checkout is shallow on every event, silently,
  while the comment above it claims otherwise. Use the string `'0'`, which is truthy; `actions/checkout`
  parses the input as a number either way. This shipped in three repositories before a real checkout-step log
  caught it.
- **A broader selection changes the concurrency assumptions of the tests you just selected.** Scoping
  `...[base]` started selecting several Postgres-backed packages at once, and their suites raced to create the
  same literal `TEST_DATABASE_URL` database: `duplicate key value violates unique constraint
  pg_database_datname_index`, which reads like a flaky test. Give each package a suffixed database or run the
  step `--sequential`.
- **Both need `fetch-depth: 0` on the PR path**, because both answer "changed since this ref" from git
  history. Against a shallow clone pnpm matches nothing and typechecks nothing while reporting green, and
  vitest treats everything as changed. Fetch the base branch by name too (`git fetch --no-tags origin
  "$base:refs/remotes/origin/$base"`, never `--depth`): `fetch-depth: 0` gives full history for the PR's own
  ref, not necessarily a ref under that name.
- **Make the single-threaded step parallel before moving it.** `eslint .` is 142s single-threaded and 57s with
  `--concurrency=auto` on the same 8-core box. Put it in the package script, not the workflow, so a local gate
  run gets it too.

## Two ways a restructure breaks something that was passing

Both hit on the first real run, neither visible from reading the diff:

- **A test that parses the workflow.** A scheduler test reconstructed the route sweep from `ci.yml` and
  compared it against the scheduler, so extracting that sweep into a script made it throw "could not find the
  sweep in ci.yml". That is the test working: the list it guards moved out from under it. Point it at the new
  file.
- **A step other steps depended on.** Moving `pnpm seed:demo` out of the test job turned four tests red with
  "expected any number of assertion, but got none", which is what a test iterating an empty database looks
  like and reads nothing like a missing fixture. Before moving a setup step, check what reads what it
  produces.

## The local gate (preflight)

A local gate script diffs the branch against its base (committed diff against the merge base, plus
everything uncommitted), matches the changed paths against a JSON manifest, and runs only the checks those
paths can break, in parallel, with one log per check. Where the repository ships one (this product's kit has
`.github/kit/bin/preflight`), its own `--help` and `--list` are the reference; the points below hold for any
manifest-driven gate.

```json
{
  "base": "origin/main",
  "jobs": 4,
  "checks": [
    { "id": "lint", "run": "pnpm lint", "when": ["**/*.ts", "eslint.config.js"] },
    { "id": "image", "run": "scripts/ci-image-boot.sh",
      "when": ["Dockerfile", "compose*.yaml", "src/**"],
      "setup": "docker compose -f compose.test.yaml up -d --wait",
      "teardown": "docker compose -f compose.test.yaml down -v",
      "serial": true }
  ]
}
```

Fields: `id`, `run` (bash from the repository root), `when` (git glob semantics: `**` crosses directories, `*`
does not; omit means always), `unless`, `why`, `setup`, `teardown`, `serial` (for a check binding fixed host
ports or a shared database), `env`.

**List the selection to check the globs rather than assuming them**: it prints which checks would run and
which changed paths selected each one. `serial` is not decoration: several repositories publish service
containers on fixed host ports, so two checks that both want Postgres fight over the port and fail in a way
that looks like a test failure. A pre-push hook that reuses a pass recorded for the HEAD sha makes a push
after a green run cost nothing; the gate's skip switch bypasses it.
