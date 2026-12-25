// What the code service needs of a tracker, whichever it is (`linear.mjs`, `github-issues.mjs`):
//
//   readCard(id)        -> { title, delegated, closed, canceled, priority, createdAt, labels?, due?, position?, blockedBy? }: the card as it is now.
//                       `due` is `YYYY-MM-DD` or null, `position` its place on the board among those of its priority (lower first), `blockedBy` the `{ id, identifier }` of the
//                       unfinished cards that block it. What a tracker does not give is left out, and what was known of it stays.
//   readCards(ids)      optional: the same for many cards in as few requests as the tracker allows, as a Map by id. One it does not give is left out.
//   describeCard(id)    -> what a run reads of its card: title, description, state and comments.
//   readSource(id)      -> what a card found on this one takes from it: team, project, milestone, labels (`findings.mjs`).
//   searchIssues({ teamId, title }) -> the open cards those words find.
//   createIssue(input)  creates the card under `input.id`, or answers the one already there.
//   write(entry)        applies one outbox entry (`comment`, `activity`, `link`, `state`, `relate` or `archive`). A `comment` and an `activity` are created
//                       under `entry.id`, so the same entry applied twice makes one object.
//   exists(entry)       -> whether the object a `comment` or `activity` entry creates is already there.
//   check()             resolves when the token still works.
//   unarchived()        -> { total, closed: [{ id, closedAt }] }: the cards the plan counts, and which of them are finished.
//   closesOnMerge       true where a merged pull request finishes no card by itself, so the delivery writes `state` when it merged.
//
// Each throws a `TrackerError` whose `kind` says what the outbox does about it.

export class TrackerError extends Error {
  /**
   * @param {"permanent" | "rate-limited" | "auth" | "transient"} kind
   * @param {string} message
   * @param {{ resetAt?: number }} [extra] - for `rate-limited`, when to try again (ms since the epoch).
   */
  constructor(kind, message, { resetAt } = {}) {
    super(message);
    this.name = "TrackerError";
    this.kind = kind;
    this.resetAt = resetAt;
  }
}
