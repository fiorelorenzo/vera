# Linear agent sessions: what was measured

Vera Code's Linear adapter depends on behaviour Linear's developer docs do not state. This page is what a live test showed on 22 December 2026, with a throwaway OAuth app (`actor=app`, scopes `read,write,app:assignable,app:mentionable`, installed on one team of a free-plan workspace) whose webhooks were Agent session events, Inbox notifications, Permission changes, OAuth authorization events and Issues. The payloads, with invented names and ids, are in `src/services/code/fixtures/linear/`. Linear can change any of this: measure again before relying on a line that matters.

A fixture of a webhook is `{ headers, body }`. `linear-signature` is left out, so a test signs the body with a secret of its own. The two `api-*` fixtures are GraphQL answers.

## What it means for the adapter

- **A re-delegation through the API starts no session.** `issueAssignedToYou` is the only sign, so the service creates the session itself (`agentSessionCreateOnIssue`).
- **Unassigning and cancelling send no `AgentSessionEvent`.** Only the Inbox notifications (or the Issues webhook) say so, and the session stays as it was.
- **Only a comment by a person, under a session that has a comment, becomes a `prompted` event through the API.** A session made by delegation has no comment.
- **The deadline for the first activity is 60 seconds**, and a late activity brings a stale session back.
- **Deduplicate on `Linear-Delivery`**, not on the session id: every `prompted` event of a session has the same session id.

## Delegation

| Question | Answer |
| --- | --- |
| Delegation with a personal API key | `AgentSessionEvent` `created`, `creator` the person who owns the key, one `prompt` activity `"Work on [card](url)"` by that person, `commentId: null`, status `pending`. The person also becomes the assignee. The card's state does not move |
| Delegation in the page | The same event and shape. The page also moved the card from Todo to In Progress |
| Delegate again while the delegate is already set | Nothing: no webhook |
| Remove the delegate and set it again while the session is open | `Issue` update and `issueAssignedToYou`. No `AgentSessionEvent`, no new session; the old one stays |
| Remove and set again after the session ended, with an API key or with a person's OAuth token | The same: no session. Tried right after the end, 2 minutes after and 9 minutes after |
| Remove and set again after the session ended, in the page | A new session and a `created` event |
| The app calls `agentSessionCreateOnIssue` | Works: a new session, `creator` null, and a `created` event sent to the app itself, which the service has to recognise (`agentActivity.userId == appUserId`) |
| A person calls `agentSessionCreateOnIssue` | Refused, with an API key and with a person's OAuth token |
| A comment mentioning the app (its profile URL, posted through the API) | A new session with that comment (`commentId`), beside any session already on the card |

## The first activity, and silence

| Question | Answer |
| --- | --- |
| Can a service with no runner post the first thought | Yes. A thought posted 1.1 s after the delegation call turned the session `active`. It can be posted before the webhook has arrived |
| Nobody answers, at 10 s and 30 s | Status `pending`, the card says "Starting agent" with a running clock |
| Nobody answers, at 60 s | Status `stale` (60.1 s after `createdAt`, three sessions). The card says "Agent didn't start. The request may not have reached the agent" and offers Retry. Retry removes the delegate, archives the session and delegates again, which is a new session |
| Nobody answers, at 30 minutes | Still `stale`. A thought posted at 31 minutes was accepted, the status went back to `active` and the card showed the thought |
| One thought, then silence | Still `active` at 30 minutes; `stale` 34 minutes after the thought (one session) |
| A reply arrives and nobody acts on it | The session goes to `pending` and stayed there for 5 minutes: the 60 s rule was not applied to it |

## Replies

| Question | Answer |
| --- | --- |
| A person writes an activity with an API key | Refused: "Using an unexpected authentication method" |
| A person writes an activity with an OAuth token of their own | Refused: "Only app users can create agent activities" |
| The app writes a `prompt` activity | Refused: the types it may write are `thought`, `action`, `response`, `elicitation`, `error` |
| A person comments under the session's comment with an API key | `prompted`, with that person as `agentActivity.userId`, `content.body` the comment, no signal |
| The app comments under the same comment | No event |
| A person comments on the card, outside any session thread | `issueNewComment` only |
| Answer to a `select` elicitation in the page | `prompted`, `content.body` is the option's `value`, not its label |

A delegated session has `comment: null`, so an answer given outside Linear cannot appear in it as the person's prompt; the app can only say so with an activity of its own. A session the app creates on a comment of its own (`agentSessionCreateOnComment`) has a thread a person can answer through the API.

## Stop, unassign, cancel

| Action | What arrives | What the session does |
| --- | --- | --- |
| Stop, in the page | `AgentSessionEvent` `prompted` with `agentActivity.signal: "stop"` and body `stop` | Status `stopping`; the app's `response` makes it `complete` |
| Remove the delegate | `Issue` update (`updatedFrom.delegateId`) and `issueUnassignedFromYou` | Unchanged |
| Remove the delegate in the page, then "Stop and archive" | The two above, then the `stop` prompt | `stopping`; `archivedAt` was still empty after the app answered |
| Move the card to Canceled | `Issue` update and `issueStatusChanged` | Unchanged, and the delegate stays set |

Removing the app's access to the team (on the app's page) sends `PermissionChange` `teamAccessChanged` with `removedTeamIds`; revoking a token sends `OAuthAuthorization` `revoked`. Neither came with an `AgentSessionEvent`.

## Webhook delivery

- **A retry carries the same `Linear-Delivery`**, both after a 500 and after a 200 that took 8 s. `linear-timestamp` and `webhookTimestamp` are those of the retry, so the signature differs and a check against stale timestamps does not refuse it.
- The first retry came 56 to 72 s after the first attempt. The second came 56 to 66 minutes after the first attempt. A third one, hours later, was not waited for.
- A healthy event was delivered 0.1 to 0.7 s after its session was created, also while other deliveries were failing or slow (tried with one and with six 500 answers, and with one and with eight 8 s answers).
- **Once, first deliveries were held for over a minute.** Just after the app was installed, with several deliveries failing at once, the `created` events of two new sessions arrived 62 and 72 s late, one of them after the session had already gone `stale`. It did not happen again. A `created` event can therefore be about a session that is already stale; posting the activity revives it.

## Writes with a chosen id

- `commentCreate` and `agentActivityCreate` accept a client id (the UUID the outbox derives from its key).
- The same id a second time is refused: HTTP 200, `INPUT_ERROR`, `userError: true`, "Entity ... with id ... already exists", also when the body, card or session differ. The adapter reads this as `permanent`, so a resend that slipped past `exists` is recorded as a failure and posts nothing twice.
- `agentActivities(filter: { id: { eq } })` is accepted, with the app's token and with a personal key, and so is the same filter on `comments`.

## Not tried

- Installing the app in a second workspace: the test was limited to one workspace, so whether a private app can be installed elsewhere is still open.
- A private team: it needs a paid plan.
