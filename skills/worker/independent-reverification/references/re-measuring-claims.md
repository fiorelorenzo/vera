# Re-measuring a claim that looks settled

Detail behind sections 1, 7 and 12 of `skill://independent-reverification`.

## The shapes a settled-looking claim comes in

- A symptom that looks like one thing (a container name clash) can be another (a volume shared across
  parallel checkouts). List the actual containers and volumes; do not re-read the ticket.
- A fix that claims "all N call sites now handle X" can still miss the highest-impact one. Grep every site
  independently of the ones the report names.
- A regression that looks unrelated to any recent change can trace to something mundane and far away, such
  as a test's teardown hook deleting rows a different test depended on. Trace the actual execution
  sequence; do not re-diff the suspected commit.
- "Pre-existing, not caused by this branch" is empirical. Two builds and a bisect settle it.

## A symptom that stopped appearing is a third claim, not a fix

Between two observations of one screen, a disappearance can be caused by an input moving rather than by
anything in the tree, and whoever last worked that area will reasonably read it as their own change.

Measured once: two alert cards duplicated each other, and by the time I looked one was gone, with a
parallel session working in that area and a deploy seventeen minutes old. Two commands settled it. Both
detectors were still registered and the trunk was unchanged, so nothing had merged. The second alert's
predicate was `daysUntilEnd - noticeDays <= 0`, and an unrelated correction to a contract's end date that
same hour had moved that expression from 0 to 2. The duplication was intact and would return on a date
that arithmetic alone decides. Filing it as already fixed would have closed a live defect on a coincidence.

When a reported symptom is absent: `git fetch -p`, check that the code path still exists, then check
whether an input moved under it. "Someone probably fixed it" is a hypothesis, and the report you are about
to close is the thing it has to beat.

## An absence is a claim about the artifact

A delegated researcher gets absences wrong most often, and they are the most expensive to repeat because
they arrive as conclusions ("no equivalent exists", "not supported", "not practical"), not as quotes.

Measured once, three read-only scouts evaluating a tool. One called missing scheduled runs a significant
gap, while a single search for `cron` in that repo returned an `automation-schedules` module, a cron panel
and a CLI scheduler. Another called a tunnelling product impractical for needing a nested reverse proxy,
which its own docs contradict with a one-line form. Both came with citation-shaped URLs.

Another time a scout ruled out image editing in an open-source app from a feature request and a pending PR
while the tree already held a three-provider factory and a 16-image edit path. Read the file the feature
would live in.

Two habits catch this cheaply: ask for the search that failed, not just the conclusion, and re-run the one
search for any negative a decision rests on. A delegated finding you did not re-derive is a hypothesis
wearing a citation.

## Verifying that a message actually arrived

For anything whose subject is a delivery rather than a computation: a note reaching an agent, a job
reaching a queue, a hook injecting context, a webhook reaching a handler.

**The receiver is the worst available witness.** An agent can act on an input and still report the wrong
provenance, because provenance is not what it was attending to. The evidence is the sender's record: a
delivery counter, a `readAt` timestamp, a log line written by the code that performed the delivery.

Measured once, on the first real run of a worker-to-assistant channel. A note was sent while the worker was
inside a 90-second `sleep`. Its final report was explicit and wrong: the note "was not auto-injected into my
context during the run", it had only seen it because it polled for messages. The run record disagreed: three
deliveries, the first 23 seconds after the send, all before the worker's first decision after the sleep.
Acting on the report would have meant rewriting a mechanism that worked. A second run, with a header saying
which channel delivered the note, confirmed it: the note came back quoted verbatim, attributed correctly,
with no poll at any point.

**The record shows defects no report can name.** All three deliveries had been spent inside one burst of
tool-loop calls while the worker slept, so the note's whole budget was gone while the agent was busy
elsewhere. A budget counted in model calls is not a timer. The fix was to require both: stop delivering
only when the count is spent and the message is older than a wall-clock minimum. This generalises to any
"retry N times" policy whose N is consumed by an event the receiver does not control (a render, a poll, a
reconnect).

Two habits:

1. **Probe while the receiver is provably busy.** Send during a long `sleep`, a slow build, a held
   transaction. A probe sent between turns tests the easy path and hides the race that matters.
2. **Tell the receiver which channel delivered the message**, inside the injected text, when it will be
   asked to report how something arrived. An agent cannot introspect its own context assembly, so without
   that line its answer is a guess that reads like an observation.
