// What the code service needs of a tracker, whichever it is (`linear.mjs` is the one there is):
//
//   readCard(id)        -> { delegated, closed, canceled, priority, createdAt }: the card as it is now.
//   describeCard(id)    -> what a run reads of its card: title, description, state and comments.
//   write(entry)        applies one outbox entry (`comment`, `activity`, `link`, `state` or `archive`). A `comment` and an `activity` are created
//                       under `entry.id`, so the same entry applied twice makes one object.
//   exists(entry)       -> whether the object a `comment` or `activity` entry creates is already there.
//   check()             resolves when the token still works.
//   unarchived()        -> { total, closed: [{ id, closedAt }] }: the cards the plan counts, and which of them are finished.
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
