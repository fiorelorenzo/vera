/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Ending a person's access", "Guests").
 *
 * Whether this person's access is over: an administrator ended it (`accessEndedAt` on their account), or they are a guest whose days ran out
 * (`guestExpiresAt`). Every place that lets a person in asks it: the bearer strategies (a request already in flight), the password and company
 * sign-in strategies, and the one function that mints tokens. It reads fields of a document the caller already holds, so it costs no query: a guest
 * is refused on the first request after its time, with no sweep needed, and the sweep (`tenantGuests.js`) then ends its sessions and grants.
 */

/** What a refused person is told: the same sentence wherever they were turned away, and nothing about why. */
const ACCESS_ENDED_MESSAGE = 'Access ended';

/**
 * @param {{ accessEndedAt?: Date | string | null, guestExpiresAt?: Date | string | null } | null | undefined} user
 * @param {number} [now] milliseconds; a spec's clock
 */
const isAccessEnded = (user, now = Date.now()) => {
  if (user?.accessEndedAt != null) {
    return true;
  }
  return user?.guestExpiresAt != null && new Date(user.guestExpiresAt).getTime() <= now;
};

module.exports = { ACCESS_ENDED_MESSAGE, isAccessEnded };
