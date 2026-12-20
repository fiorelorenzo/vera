/**
 * TENANT-ONLY. Never goes upstream: see docs/multi-user.md ("Ending a person's access").
 *
 * Whether an administrator ended this person's access (`accessEndedAt` on their account). Every place that lets a person in asks it: the bearer
 * strategies (a request already in flight), the password and company sign-in strategies, and the one function that mints tokens. It reads a field
 * of a document the caller already holds, so it costs no query.
 */

/** What a refused person is told: the same sentence wherever they were turned away, and nothing about why. */
const ACCESS_ENDED_MESSAGE = 'Access ended';

/** @param {{ accessEndedAt?: Date | string | null } | null | undefined} user */
const isAccessEnded = (user) => user?.accessEndedAt != null;

module.exports = { ACCESS_ENDED_MESSAGE, isAccessEnded };
