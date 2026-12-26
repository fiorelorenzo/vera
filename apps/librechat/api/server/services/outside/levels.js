/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Writing, sending, records and limits".
 *
 * Whether a function opened at one level holds what needs another. `send` is what reaches another person and cannot be taken back:
 * a switch of its own, which turning on write never turns on.
 */

/** Sending as a part of writing: off. Whoever wants one switch for both turns this on, and nothing else changes. */
const SEND_COMES_WITH_WRITE = false;

const RANK = Object.freeze({ closed: 0, read: 1, write: 2, send: 3 });

/** `never` and `unknown` are held by no level. */
function covers(open, needed) {
  const top = SEND_COMES_WITH_WRITE && open === 'write' ? 'send' : open;
  return needed !== 'closed' && needed in RANK && RANK[needed] <= (RANK[top] ?? 0);
}

module.exports = { covers, SEND_COMES_WITH_WRITE };
