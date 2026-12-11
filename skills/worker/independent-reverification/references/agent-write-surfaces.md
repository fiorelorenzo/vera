# Designing a write surface an agent may use

Detail behind section 10 of `skill://independent-reverification`. Read this when building the API,
permission set or tool through which an agent will record work in a system a team relies on: a QA board, a
release checklist, a ticket workflow, a deployment log.

## Why the refusal has to be a permission, not a resolution

Measured once, on an internal API I built to update a QA testbook, I made `pass` a 403 while allowing
`in_progress`, `fail` and `blocked`. That was not caution for its own sake. Earlier in the same run, on the
very bug the testbook tracked (a mobile attachment upload failing with a bare `Network Error`), my first
authenticated end-to-end run on a real device concluded the bug did not exist. It was a stale bundle: the
app was executing JS from an earlier edit, the code under test had never run, and the conclusion was false.
I was about to report "the flow works" to the person who filed it.

Had I held `pass` at that moment I would have written it with full confidence, and the board would have said
a human verified a case nobody had. The moment you most want to record a green run is the moment you are
least able to see that you are wrong, which is why the limit cannot live in the agent's judgement at the
time of writing. It has to be in the code, refusing.

## The tell

One question separates the two kinds of write: does this record work, or certify it?

- **Recording** is the agent's to do, and doing it well is most of the value: this case fails, here is the
  note, I am on it, I am blocked on an account I do not have.
- **Certifying** is not, whenever the agent is also the author of the thing under test, which it usually is
  when the same session both fixed and tested.

Grant every reporting state. Refuse the certifying one.

## Implementation details that carry the intent

**Make the allowed set exhaustive over the status type, not a list of strings.**

```ts
// Adding a status is now a compile error here, which forces a decision.
const AGENT_WRITABLE: Record<SubtaskStatus, boolean> = {
  to_do: false,       // not an outcome: erases a real run, clears the retest flag
  in_progress: true,
  pass: false,        // the point of the table
  fail: true,
  blocked: true,
};
```

An array of allowed strings would silently grant nothing and hide the question from whoever adds the sixth
status.

**Refuse with the code that names the policy.** A refused-but-real value is a 403, not a 400. Accept the
full enum at the validation layer so the refusal can be specific:

```
403 { "error": "status_requires_human", "status": "pass" }
```

`400 invalid_body` reads as "pass is not a status" and invites a retry with different syntax, a caller
wasting calls on a wall that will never move.

**Fix the identity in the route, never take it from the request.** If the caller supplies who ran the test,
holding the credential is enough to sign a person's name to a machine's run, and the audit trail stops
distinguishing the two. The token is the identity:

```ts
export const AGENT_ACTOR = 'agent-actor';   // not a request field
await setSubtaskStatus(id, status, AGENT_ACTOR, note, {
  actor: AGENT_ACTOR,
  source: 'system',                                // distinct from 'user' in the audit log
});
```

Give that identity no user row. Here it kept the agent inert in notifications for free, because the fan-out
query inner-joins active users, so the watcher row the write creates never reaches anybody. Verify that
rather than assuming it: the join returning zero rows is the proof, and it costs one query.

## Go through the app's own write path, never the table

A raw `UPDATE` looks like it worked and leaves the record wrong in ways nobody sees for weeks. The status
setter here did six things in one transaction: wrote status and note, cleared the post-release retest flag,
stamped the last runner and run time, wrote up to two audit rows, and subscribed the actor as a watcher. A
direct `UPDATE status = 'fail'` does one of the six. The row then reads correctly while the board still
claims the case needs retesting, nothing appears in the activity log, and the person who owns the case is
never told. Count the effects of the function you are bypassing before you decide the table is simpler.

## Before you build a server for this

Look for the machine-auth convention the app already has. This app already had an internal-token guard plus
an OpenAPI registry, used by 49 files with colocated tests, and one of those routes was already a testbook
route. The work was two route files, not a new deployable with its own auth and version skew. An MCP server
wrapping the same HTTP API earns its place when the surface grows past a handful of tools or a second client
needs it, and nothing done at this layer is wasted when that day comes.
