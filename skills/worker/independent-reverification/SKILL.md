---
name: independent-reverification
description: Use when a check passed but the bug is still there, when a claim (a peer's, a subagent's, a CI job's, your own) must be confirmed rather than trusted, when a suite is green on code you do not believe, or before agreeing something is fixed on a health check.
metadata:
  audience: worker
---

# Independent reverification

This is not the completion gate (do not claim done without running something). It is what makes
the thing you run able to find the bug. Every real bug on record was found by refusing the first
pass as full verification and re-deriving the evidence a second way: measured, not narrated.
Narrower cases win: a rendered surface is `skill://ui-visual-review`, a PR's own gates are
`skill://opening-a-pull-request`.

## 1. Re-measure a settled claim from another angle

A stated cause, a stated scope, a green status from a peer or a subagent is a hypothesis. "Pre-existing,
not caused by this branch" is an empirical question that two builds and a bisect settle; an assertion
does not. **A symptom that stopped appearing is a third claim, not a fix**: an input may have moved
instead of the code (a date edited that hour moved a predicate from 0 to 2, and a live duplicate-alert
defect was one filing away from being closed as fixed). Name the mechanism that removed a symptom
before agreeing it is gone. Shapes and evidence: `references/re-measuring-claims.md`.

## 2. Differential testing beats hand-picked cases

For a change claiming to preserve behaviour or arithmetic across a refactor, run both implementations
over 100k to 200k random inputs, diff every pair, fail loudly on the first mismatch and print the
input. Hand-picked cases only prove the cases you already thought of.

## 3. Grep every call site, not the reported one

Before calling a fix done, grep the whole tree for the same pattern and confirm each hit was
corrected. "Fixed once" is the commonest way "fixed" goes wrong. When the pattern is a changed
constant, grep its value (`10 * DAY_MS`), not its name: twelve test files encoded a changed
grace window as arithmetic and were invisible to a grep for the constant.

## 4. Verify against the real build, not isolated units

A unit test validates an assumption in isolation, not in the assembled system. For anything a user
sees or an environment affects, also run the real build across every dimension the change can vary
by (widths, locales, browsers), with a clean console as part of the bar.

## 5. A thin CI check is no check

A job that only curls a health endpoint proves the process started. A release gate should exercise a
real request or flow. **A status-only check can pass against the wrong backend**: before a DNS or edge
cutover the public hostname can still reach an unrelated deployment that answers 200 on the same path.
When a check asks "is the NEW thing live", assert an identity field (build sha, version), not the
response shape.

## 6. A regression test must flip, not merely fail

Same test, same assertion: red before the fix, green after, and read the failure detail rather than the
exit code (a test can fail for an unrelated reason both times and read exactly like a reproduction).
Ablate the fix one clause at a time and record which named assertion each mutation kills: a clause no
assertion kills is decoration, and an assertion kept green by some other mechanism measures that
mechanism. A race test must enter the window it exists for, so assert the stale observation, not only the
outcome. **Restore an ablation from a copy you made first, never `git checkout --` or `git stash`**: both
revert the whole file (and may be unavailable in a scratch tree).

Also: an assertion that a call does not throw is not a test of what it does (a silent no-op satisfies
it), and a double that cannot express the behaviour (a fake that renders once cannot show a re-render)
is the defect, so fix the harness. A value-equality suite is blind to identity bugs (a hook returning a
fresh object each render passes every `toEqual`): assert `toBe` identity, both stable and not pinned.
Detail: `references/regression-tests.md`.

## 7. "It does not have X" is a claim about the artifact

An absence reported by a researcher usually arrives as a conclusion with a citation-shaped URL. A missing
docs page is evidence about the docs; an open issue or an unmerged PR dates what someone wanted, not
today's code. Grep the artifact (source tree, `--help`, config schema) and quote what you found. Ask a
delegated researcher for the search that failed, and re-run the one search any decision rests on.

## 8. A failing probe is a claim about the probe first

Your instrument is the least-reviewed code in the run. **Calibrate on a known positive** (a `grep -c`
answering `0` where another tool finds 8 means the pattern is wrong, not the tree). Prefer a structural
tool to shell text tools, put quoted payloads in a file, print resolved globs. **Name the artifact the
run should have produced** and check for it: a clean exit is a fact about the process, not the work, and
an app can serve an unparseable config as an empty one while its health check says 200. A probe that
imports the code under test lives inside that tree; never repair a failed import by copying the source
beside the probe. Cases: `references/probes-that-lie.md`.

## 9. The engine's capability gate is not the control the user can reach

"Supported in the engine" and "offered in the UI" are decided in different files. Trace inward from the
surface the user touches; to claim a setting exists, grep the code that draws it. Read the state (a
config file, a log) rather than a picture of it. And the precondition an app checks is not always the
permission its syscall needs: when a guard names one permission, check what the guarded code calls.

## 10. When you build the write path, deny the agent the status "verified"

Does this write record work, or certify it? Recording (this case fails, here is the note, I am blocked)
is the agent's; certifying is not, when the agent also wrote the thing under test. Grant every reporting
state, refuse the certifying one in code (an exhaustive map over the status type, a 403 naming the
policy, identity fixed in the route and not read from the request), and write through the app's own write
path, never the table. `references/agent-write-surfaces.md`.

## 11. A precondition check must exercise the capability the work needs

A guard earns its place only if it can fail for the reasons the guarded step can: non-empty is not
usable, readable is not writable, "the command ran" is not "the command exists". Make a real call with the
credential, perform the smallest harmless write, check transport apart from content, and never let a
fallback (`|| echo '[]'`) stand in for an error. A ported gate inherits its old environment's assumptions.
Drive the gate with a matrix of broken inputs and assert exit codes. `references/gates-and-capabilities.md`.

## 12. An agent's account of what reached it is not evidence of delivery

When the subject is a delivery (a note reaching a worker, a hook injecting context, a webhook), the
receiver is the worst witness. The evidence is the sender's record: a delivery counter, a `readAt`, a log
line from the delivering code. A budget counted in model calls is not a timer. Probe while the receiver is
provably busy. `references/re-measuring-claims.md`.

## 13. A pipeline's branch is decided by live state, not its last conclusion

A release pipeline choosing between two paths (an over-the-air update or a native build, deploy or skip)
reads live state, and a failed run may have produced the artifacts that decision reads. If the pipeline
exposes the decision as a script, run it before telling anyone which path a release will take.

## Common slips, for a last scan

Trusting the first plausible explanation. Reading the first success after your change as proof it caused
it (name what else differed: a machine, a warm cache). Assuming your fix can act when the failure happens
(a step inside a job cannot repair what the runner does before its first step). Asserting values where the
bug is identity. Calling a test a reproduction because it is red.
